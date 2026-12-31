//! Local SQLite persistence for Gallery upload history, S3 profiles (with OS
//! Keychain secret protection), application settings, and 320px thumbnail cache.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use chrono::Utc;
use directories::ProjectDirs;
use rpic_compress::CompressOptions;
use rpic_storage::{
    GithubConfig, HttpConfig, ProviderKind, S3Config, SeeConfig, StorageProfile, WebDavConfig,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use thiserror::Error;

const KEYRING_SERVICE: &str = "dev.rpic.app.s3";
const SCHEMA_VERSION: i32 = 1;

const PROFILE_SELECT_COLS: &str = "id, name, endpoint, region, bucket, access_key_id, \
    secret_fallback, force_path_style, custom_domain, \
    path_template, url_suffix, is_default, cache_control, \
    provider, config_json";

type SecretCacheKey = (PathBuf, String);

static MIGRATED_DBS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
static SECRET_CACHE: OnceLock<Mutex<HashMap<SecretCacheKey, String>>> = OnceLock::new();
static KEYRING_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn migrated_dbs() -> &'static Mutex<HashSet<PathBuf>> {
    MIGRATED_DBS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn secret_cache() -> &'static Mutex<HashMap<SecretCacheKey, String>> {
    SECRET_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn keyring_lock() -> &'static Mutex<()> {
    KEYRING_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Error)]
pub enum GalleryError {
    #[error("数据库错误: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("文件读写错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON 序列化错误: {0}")]
    Json(#[from] serde_json::Error),
    #[error("记录不存在: {0}")]
    NotFound(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryItem {
    pub id: String,
    pub profile_id: String,
    pub profile_name: String,
    pub object_key: String,
    pub public_url: String,
    pub original_name: String,
    pub original_format: String,
    pub original_size: i64,
    pub uploaded_format: String,
    pub uploaded_size: i64,
    pub width: i64,
    pub height: i64,
    pub thumb_path: Option<String>,
    pub thumb_uri: Option<String>,
    pub sha256: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub compress: CompressOptions,
    #[serde(default = "default_link_format")]
    pub default_link_format: String,
    #[serde(default)]
    pub custom_link_template: String,
    #[serde(default = "default_true")]
    pub auto_copy: bool,
    #[serde(default)]
    pub delete_remote_by_default: bool,
    /// Built-in PicGo/Typora-compatible local HTTP server (`POST http://127.0.0.1:<port>/upload`).
    #[serde(default = "default_true")]
    pub typora_server_enabled: bool,
    #[serde(default = "default_typora_port")]
    pub typora_server_port: u16,
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default = "default_global_shortcut")]
    pub global_shortcut: String,
    #[serde(default = "default_capture_shortcut")]
    pub capture_shortcut: String,
    #[serde(default = "default_ocr_shortcut")]
    pub ocr_shortcut: String,
    #[serde(default)]
    pub fullscreen_shortcut: String,
    #[serde(default)]
    pub repeat_shortcut: String,
    #[serde(default)]
    pub clipboard_edit_shortcut: String,
    #[serde(default)]
    pub auto_confirm_capture: bool,
    #[serde(default = "default_true")]
    pub enable_notifications: bool,
    #[serde(default)]
    pub deduplicate_by_sha256: bool,
    #[serde(default)]
    pub launch_at_login: bool,
    #[serde(default)]
    pub start_minimized_to_tray: bool,
    #[serde(default)]
    pub show_mini_drop_window: bool,
}

fn default_link_format() -> String {
    "markdown".to_owned()
}
fn default_true() -> bool {
    true
}
fn default_typora_port() -> u16 {
    36677
}
fn default_global_shortcut() -> String {
    "ctrl+alt+u".to_owned()
}
fn default_capture_shortcut() -> String {
    "alt+shift+a".to_owned()
}
fn default_ocr_shortcut() -> String {
    #[cfg(target_os = "macos")]
    {
        "ctrl+alt+cmd+o".to_owned()
    }
    #[cfg(not(target_os = "macos"))]
    {
        "ctrl+alt+o".to_owned()
    }
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            compress: CompressOptions::default(),
            default_link_format: default_link_format(),
            custom_link_template: "![{alt}]({url})".to_owned(),
            auto_copy: true,
            delete_remote_by_default: false,
            typora_server_enabled: true,
            typora_server_port: default_typora_port(),
            close_to_tray: true,
            global_shortcut: default_global_shortcut(),
            capture_shortcut: default_capture_shortcut(),
            ocr_shortcut: default_ocr_shortcut(),
            fullscreen_shortcut: String::new(),
            repeat_shortcut: String::new(),
            clipboard_edit_shortcut: String::new(),
            auto_confirm_capture: false,
            enable_notifications: true,
            deduplicate_by_sha256: false,
            launch_at_login: false,
            start_minimized_to_tray: false,
            show_mini_drop_window: false,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryQuery {
    #[serde(default)]
    pub search: String,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default = "default_limit")]
    pub limit: i64,
    #[serde(default)]
    pub offset: i64,
}

fn default_limit() -> i64 {
    200
}

pub struct GalleryStore {
    data_dir: PathBuf,
    db_path: PathBuf,
    thumbs_dir: PathBuf,
    use_keyring: bool,
}

impl GalleryStore {
    /// Opens the standard OS application data store for Rpic.
    pub fn open_default() -> Result<Self, GalleryError> {
        let data_dir = ProjectDirs::from("dev", "rpic", "Rpic")
            .map(|p| p.data_local_dir().to_path_buf())
            .unwrap_or_else(|| std::env::temp_dir().join("rpic-data"));
        Self::open_in(data_dir, true)
    }

    /// Opens a store in an explicit directory (useful for isolated tests).
    pub fn open_in(data_dir: PathBuf, use_keyring: bool) -> Result<Self, GalleryError> {
        let thumbs_dir = data_dir.join("thumbs");
        fs::create_dir_all(&thumbs_dir)?;
        let db_path = data_dir.join("rpic.db");

        let store = Self {
            data_dir,
            db_path,
            thumbs_dir,
            use_keyring,
        };
        store.ensure_migrated()?;
        store.harden_unix_permissions();
        Ok(store)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn thumbs_dir(&self) -> &Path {
        &self.thumbs_dir
    }

    fn connect(&self) -> Result<Connection, GalleryError> {
        let mut conn = Connection::open(&self.db_path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.set_transaction_behavior(TransactionBehavior::Immediate);
        Ok(conn)
    }

    fn ensure_migrated(&self) -> Result<(), GalleryError> {
        {
            let migrated = migrated_dbs().lock().unwrap_or_else(|e| e.into_inner());
            if migrated.contains(&self.db_path) && self.db_path.exists() {
                return Ok(());
            }
        }

        self.migrate()?;

        let mut migrated = migrated_dbs().lock().unwrap_or_else(|e| e.into_inner());
        migrated.insert(self.db_path.clone());
        Ok(())
    }

    fn migrate(&self) -> Result<(), GalleryError> {
        let mut conn = self.connect()?;
        let current_version: i32 =
            conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if current_version >= SCHEMA_VERSION {
            return Ok(());
        }

        let tx = conn.transaction()?;
        let tx_version: i32 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if tx_version >= SCHEMA_VERSION {
            tx.commit()?;
            return Ok(());
        }

        tx.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS uploads (
                id TEXT PRIMARY KEY,
                profile_id TEXT NOT NULL,
                profile_name TEXT NOT NULL,
                object_key TEXT NOT NULL,
                public_url TEXT NOT NULL,
                original_name TEXT NOT NULL,
                original_format TEXT NOT NULL,
                original_size INTEGER NOT NULL,
                uploaded_format TEXT NOT NULL,
                uploaded_size INTEGER NOT NULL,
                width INTEGER NOT NULL DEFAULT 0,
                height INTEGER NOT NULL DEFAULT 0,
                thumb_path TEXT,
                sha256 TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_uploads_created ON uploads(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_uploads_profile ON uploads(profile_id);
            CREATE INDEX IF NOT EXISTS idx_uploads_profile_sha256 ON uploads(profile_id, sha256);
            CREATE INDEX IF NOT EXISTS idx_uploads_profile_object_key ON uploads(profile_id, object_key);

            CREATE TABLE IF NOT EXISTS profiles (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                endpoint TEXT NOT NULL,
                region TEXT NOT NULL,
                bucket TEXT NOT NULL,
                access_key_id TEXT NOT NULL,
                secret_fallback TEXT NOT NULL DEFAULT '',
                force_path_style INTEGER NOT NULL DEFAULT 0,
                custom_domain TEXT NOT NULL DEFAULT '',
                path_template TEXT NOT NULL,
                url_suffix TEXT NOT NULL DEFAULT '',
                cache_control TEXT NOT NULL DEFAULT 'public, max-age=31536000, immutable',
                provider TEXT NOT NULL DEFAULT 's3',
                config_json TEXT NOT NULL DEFAULT '{}',
                is_default INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS kv_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            UPDATE profiles
            SET path_template = '{year}/{month}/{day}/{md5}.{ext}'
            WHERE path_template = 'rpic/{year}/{month}/{hash8}_{filename}.{ext}';
            "#,
        )?;

        let existing_cols: Vec<String> = {
            let mut stmt = tx.prepare("PRAGMA table_info(profiles)")?;
            let cols = stmt.query_map([], |row| row.get::<_, String>(1))?;
            let mut list = Vec::new();
            for col in cols {
                list.push(col?);
            }
            list
        };
        if !existing_cols.iter().any(|c| c == "cache_control") {
            tx.execute(
                "ALTER TABLE profiles ADD COLUMN cache_control TEXT NOT NULL DEFAULT 'public, max-age=31536000, immutable'",
                [],
            )?;
        }
        if !existing_cols.iter().any(|c| c == "provider") {
            tx.execute(
                "ALTER TABLE profiles ADD COLUMN provider TEXT NOT NULL DEFAULT 's3'",
                [],
            )?;
        }
        if !existing_cols.iter().any(|c| c == "config_json") {
            tx.execute(
                "ALTER TABLE profiles ADD COLUMN config_json TEXT NOT NULL DEFAULT '{}'",
                [],
            )?;
        }

        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
        Ok(())
    }

    /// Saves a WebP thumbnail bytes blob under `thumbs/<id>.webp` and returns `(path, file_uri)`.
    pub fn save_thumbnail(&self, id: &str, webp_bytes: &[u8]) -> Result<(String, String), GalleryError> {
        let path = self.thumbs_dir.join(format!("{id}.webp"));
        fs::write(&path, webp_bytes)?;
        let path_str = path.to_string_lossy().into_owned();
        let uri = path_to_file_uri(&path);
        Ok((path_str, uri))
    }

    pub fn insert_upload(&self, item: &GalleryItem) -> Result<(), GalleryError> {
        let conn = self.connect()?;
        conn.execute(
            r#"
            INSERT INTO uploads (
                id, profile_id, profile_name, object_key, public_url,
                original_name, original_format, original_size,
                uploaded_format, uploaded_size, width, height,
                thumb_path, sha256, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
            "#,
            params![
                item.id,
                item.profile_id,
                item.profile_name,
                item.object_key,
                item.public_url,
                item.original_name,
                item.original_format,
                item.original_size,
                item.uploaded_format,
                item.uploaded_size,
                item.width,
                item.height,
                item.thumb_path,
                item.sha256,
                item.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn get_upload(&self, id: &str) -> Result<Option<GalleryItem>, GalleryError> {
        let conn = self.connect()?;
        conn.query_row(
            r#"
            SELECT id, profile_id, profile_name, object_key, public_url,
                   original_name, original_format, original_size,
                   uploaded_format, uploaded_size, width, height,
                   thumb_path, sha256, created_at
            FROM uploads WHERE id = ?1
            "#,
            params![id],
            row_to_gallery_item,
        )
        .optional()
        .map_err(GalleryError::Db)
    }

    pub fn find_upload_by_sha256(
        &self,
        profile_id: &str,
        sha256: &str,
    ) -> Result<Option<GalleryItem>, GalleryError> {
        if sha256.trim().is_empty() {
            return Ok(None);
        }
        let conn = self.connect()?;
        conn.query_row(
            r#"
            SELECT id, profile_id, profile_name, object_key, public_url,
                   original_name, original_format, original_size,
                   uploaded_format, uploaded_size, width, height,
                   thumb_path, sha256, created_at
            FROM uploads
            WHERE profile_id = ?1 AND sha256 = ?2
            ORDER BY created_at DESC
            LIMIT 1
            "#,
            params![profile_id, sha256],
            row_to_gallery_item,
        )
        .optional()
        .map_err(GalleryError::Db)
    }

    pub fn find_upload_by_object_key(
        &self,
        profile_id: &str,
        object_key: &str,
    ) -> Result<Option<GalleryItem>, GalleryError> {
        if profile_id.trim().is_empty() || object_key.trim().is_empty() {
            return Ok(None);
        }
        let conn = self.connect()?;
        conn.query_row(
            r#"
            SELECT id, profile_id, profile_name, object_key, public_url,
                   original_name, original_format, original_size,
                   uploaded_format, uploaded_size, width, height,
                   thumb_path, sha256, created_at
            FROM uploads
            WHERE profile_id = ?1 AND object_key = ?2
            ORDER BY created_at DESC
            LIMIT 1
            "#,
            params![profile_id, object_key],
            row_to_gallery_item,
        )
        .optional()
        .map_err(GalleryError::Db)
    }

    /// Returns all uploads ordered by `created_at DESC` without pagination limit (for export/sync).
    pub fn list_all_uploads(&self) -> Result<Vec<GalleryItem>, GalleryError> {
        let conn = self.connect()?;
        let mut stmt = conn.prepare(
            r#"
            SELECT id, profile_id, profile_name, object_key, public_url,
                   original_name, original_format, original_size,
                   uploaded_format, uploaded_size, width, height,
                   thumb_path, sha256, created_at
            FROM uploads
            ORDER BY created_at DESC
            "#,
        )?;
        let rows = stmt.query_map([], row_to_gallery_item)?;
        let mut items = Vec::new();
        for r in rows {
            items.push(r?);
        }
        Ok(items)
    }

    /// Inserts `item` if no existing record matches its `id` or `(profile_id, object_key)`.
    /// Returns `Ok(true)` if newly inserted, `Ok(false)` if skipped as duplicate.
    pub fn upsert_upload_if_missing(&self, item: &GalleryItem) -> Result<bool, GalleryError> {
        let conn = self.connect()?;
        let exists: bool = conn
            .query_row(
                r#"
                SELECT 1 FROM uploads
                WHERE id = ?1 OR (profile_id = ?2 AND object_key = ?3)
                LIMIT 1
                "#,
                params![item.id, item.profile_id, item.object_key],
                |_| Ok(()),
            )
            .optional()?
            .is_some();

        if exists {
            return Ok(false);
        }

        let inserted = conn.execute(
            r#"
            INSERT OR IGNORE INTO uploads (
                id, profile_id, profile_name, object_key, public_url,
                original_name, original_format, original_size,
                uploaded_format, uploaded_size, width, height,
                thumb_path, sha256, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
            "#,
            params![
                item.id,
                item.profile_id,
                item.profile_name,
                item.object_key,
                item.public_url,
                item.original_name,
                item.original_format,
                item.original_size,
                item.uploaded_format,
                item.uploaded_size,
                item.width,
                item.height,
                item.thumb_path,
                item.sha256,
                item.created_at,
            ],
        )?;
        Ok(inserted > 0)
    }

    /// Inserts multiple items in a single `Immediate` transaction using a prepared statement,
    /// skipping any item whose `id` or `(profile_id, object_key)` already exists.
    /// Returns the number of newly inserted rows.
    pub fn upsert_uploads_batch(&self, items: &[GalleryItem]) -> Result<usize, GalleryError> {
        if items.is_empty() {
            return Ok(0);
        }
        let mut conn = self.connect()?;
        let tx = conn.transaction()?;
        let mut inserted_count = 0usize;
        {
            let mut stmt = tx.prepare(
                r#"
                INSERT OR IGNORE INTO uploads (
                    id, profile_id, profile_name, object_key, public_url,
                    original_name, original_format, original_size,
                    uploaded_format, uploaded_size, width, height,
                    thumb_path, sha256, created_at
                )
                SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15
                WHERE NOT EXISTS (
                    SELECT 1 FROM uploads
                    WHERE id = ?1 OR (profile_id = ?2 AND object_key = ?4)
                )
                "#,
            )?;
            for item in items {
                let inserted = stmt.execute(params![
                    item.id,
                    item.profile_id,
                    item.profile_name,
                    item.object_key,
                    item.public_url,
                    item.original_name,
                    item.original_format,
                    item.original_size,
                    item.uploaded_format,
                    item.uploaded_size,
                    item.width,
                    item.height,
                    item.thumb_path,
                    item.sha256,
                    item.created_at,
                ])?;
                if inserted > 0 {
                    inserted_count += 1;
                }
            }
        }
        tx.commit()?;
        Ok(inserted_count)
    }

    pub fn query_uploads(&self, query: &GalleryQuery) -> Result<Vec<GalleryItem>, GalleryError> {
        let conn = self.connect()?;
        let mut sql = String::from(
            "SELECT id, profile_id, profile_name, object_key, public_url, \
             original_name, original_format, original_size, \
             uploaded_format, uploaded_size, width, height, \
             thumb_path, sha256, created_at FROM uploads WHERE 1=1",
        );

        let search_like = format!("%{}%", query.search.trim().to_lowercase());
        let has_search = !query.search.trim().is_empty();
        let has_profile = query
            .profile_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let has_format = query
            .format
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty() && s != "all");

        let mut dyn_params: Vec<rusqlite::types::Value> = Vec::new();
        if has_search {
            sql.push_str(
                " AND (LOWER(original_name) LIKE ? OR LOWER(public_url) LIKE ? OR LOWER(object_key) LIKE ?)",
            );
            dyn_params.push(search_like.clone().into());
            dyn_params.push(search_like.clone().into());
            dyn_params.push(search_like.into());
        }
        if has_profile {
            sql.push_str(" AND profile_id = ?");
            dyn_params.push(query.profile_id.clone().unwrap().into());
        }
        if has_format {
            sql.push_str(" AND LOWER(uploaded_format) = LOWER(?)");
            dyn_params.push(query.format.clone().unwrap().into());
        }
        sql.push_str(" ORDER BY created_at DESC LIMIT ? OFFSET ?");
        dyn_params.push(query.limit.max(1).into());
        dyn_params.push(query.offset.max(0).into());

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(dyn_params), row_to_gallery_item)?;
        let mut items = Vec::new();
        for r in rows {
            items.push(r?);
        }
        Ok(items)
    }

    pub fn delete_upload(&self, id: &str) -> Result<GalleryItem, GalleryError> {
        let item = self
            .get_upload(id)?
            .ok_or_else(|| GalleryError::NotFound(id.to_owned()))?;
        let conn = self.connect()?;
        conn.execute("DELETE FROM uploads WHERE id = ?1", params![id])?;
        if let Some(thumb) = &item.thumb_path {
            let _ = fs::remove_file(thumb);
        }
        Ok(item)
    }

    pub fn count_uploads(&self) -> Result<i64, GalleryError> {
        let conn = self.connect()?;
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM uploads", [], |r| r.get(0))?;
        Ok(count)
    }

    // ---- Storage Profiles (S3 / HTTP / future providers) ----

    /// Lists storage profiles with their `has_secret` indicator purely from SQLite + in-memory
    /// cache, **never** invoking the OS Keychain. Safe to call at app startup without triggering
    /// macOS Keychain password prompts on ad-hoc signed builds.
    pub fn list_profiles_metadata(&self) -> Result<Vec<(StorageProfile, bool)>, GalleryError> {
        let conn = self.connect()?;
        let sql = format!(
            "SELECT {PROFILE_SELECT_COLS} FROM profiles ORDER BY is_default DESC, updated_at DESC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], row_to_profile)?;

        let cache = secret_cache().lock().unwrap_or_else(|e| e.into_inner());
        let mut list = Vec::new();
        for r in rows {
            let (profile, fallback) = r?;
            let key = (self.db_path.clone(), profile.id.clone());
            let has_secret = if !fallback.is_empty() {
                true
            } else if let Some(cached) = cache.get(&key) {
                !cached.is_empty()
            } else if self.use_keyring {
                // Legacy rows saved to OS Keychain cleared `secret_fallback`; infer presence
                // without hitting Keychain at startup.
                match profile.provider {
                    ProviderKind::S3 | ProviderKind::Github | ProviderKind::See => true,
                    ProviderKind::Webdav => profile
                        .webdav
                        .as_ref()
                        .is_some_and(|c| !c.username.is_empty() || c.use_bearer_token),
                    ProviderKind::Http => profile
                        .http
                        .as_ref()
                        .is_some_and(|c| !c.auth_header_name.trim().is_empty()),
                }
            } else {
                false
            };
            list.push((profile, has_secret));
        }
        Ok(list)
    }

    pub fn list_profiles(&self) -> Result<Vec<StorageProfile>, GalleryError> {
        let conn = self.connect()?;
        let sql = format!(
            "SELECT {PROFILE_SELECT_COLS} FROM profiles ORDER BY is_default DESC, updated_at DESC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], row_to_profile)?;

        let mut list = Vec::new();
        for r in rows {
            let (mut profile, fallback) = r?;
            let secret = self.read_secret(&profile.id, &fallback);
            profile.set_secret(secret);
            list.push(profile);
        }
        Ok(list)
    }

    pub fn get_profile(&self, id: &str) -> Result<Option<StorageProfile>, GalleryError> {
        let conn = self.connect()?;
        let sql = format!("SELECT {PROFILE_SELECT_COLS} FROM profiles WHERE id = ?1 LIMIT 1");
        let row = conn
            .query_row(&sql, params![id], row_to_profile)
            .optional()?;
        Ok(row.map(|(mut profile, fallback)| {
            let secret = self.read_secret(&profile.id, &fallback);
            profile.set_secret(secret);
            profile
        }))
    }

    pub fn get_default_profile(&self) -> Result<Option<StorageProfile>, GalleryError> {
        let conn = self.connect()?;
        let sql = format!(
            "SELECT {PROFILE_SELECT_COLS} FROM profiles ORDER BY is_default DESC, updated_at DESC LIMIT 1"
        );
        let row = conn.query_row(&sql, [], row_to_profile).optional()?;
        Ok(row.map(|(mut profile, fallback)| {
            let secret = self.read_secret(&profile.id, &fallback);
            profile.set_secret(secret);
            profile
        }))
    }

    pub fn save_profile(&self, profile: &StorageProfile) -> Result<(), GalleryError> {
        // Preserve existing secret when UI submits blank secret during metadata-only edit
        let incoming_secret = profile.secret();
        let secret_to_store = if incoming_secret.is_empty() {
            self.get_profile(&profile.id)?
                .map(|p| p.secret().to_owned())
                .unwrap_or_default()
        } else {
            incoming_secret.to_owned()
        };

        let (endpoint, region, bucket, access_key_id, force_path_style, custom_domain, cache_control, config_json) =
            match profile.provider {
                ProviderKind::S3 => {
                    let mut cfg = profile.s3.clone().unwrap_or_default();
                    cfg.secret_access_key.clear();
                    let json = serde_json::to_string(&cfg)?;
                    (
                        cfg.endpoint,
                        cfg.region,
                        cfg.bucket,
                        cfg.access_key_id,
                        if cfg.force_path_style { 1i64 } else { 0i64 },
                        cfg.custom_domain,
                        if cfg.cache_control.trim().is_empty() {
                            rpic_storage::default_cache_control()
                        } else {
                            cfg.cache_control
                        },
                        json,
                    )
                }
                ProviderKind::Webdav => {
                    let mut cfg = profile.webdav.clone().unwrap_or_default();
                    cfg.password.clear();
                    let json = serde_json::to_string(&cfg)?;
                    (
                        cfg.endpoint,
                        String::new(),
                        cfg.root,
                        cfg.username,
                        0i64,
                        cfg.public_base_url,
                        String::new(),
                        json,
                    )
                }
                ProviderKind::Github => {
                    let mut cfg = profile.github.clone().unwrap_or_default();
                    cfg.token.clear();
                    let json = serde_json::to_string(&cfg)?;
                    (
                        format!("{}/{}", cfg.owner, cfg.repo),
                        String::new(),
                        cfg.root,
                        "Authorization".to_owned(),
                        0i64,
                        cfg.custom_domain,
                        String::new(),
                        json,
                    )
                }
                ProviderKind::See => {
                    let mut cfg = profile.see.clone().unwrap_or_default();
                    cfg.api_token.clear();
                    let json = serde_json::to_string(&cfg)?;
                    (
                        cfg.base_url,
                        String::new(),
                        cfg.domain,
                        "Authorization".to_owned(),
                        0i64,
                        String::new(),
                        String::new(),
                        json,
                    )
                }
                ProviderKind::Http => {
                    let mut cfg = profile.http.clone().unwrap_or_default();
                    cfg.auth_secret.clear();
                    let json = serde_json::to_string(&cfg)?;
                    (
                        cfg.endpoint,
                        String::new(),
                        String::new(),
                        cfg.auth_header_name,
                        0i64,
                        String::new(),
                        String::new(),
                        json,
                    )
                }
            };

        let fallback = self.write_secret(&profile.id, &secret_to_store);
        let now = Utc::now().to_rfc3339();

        let path_template = if profile.path_template.trim().is_empty() {
            rpic_storage::default_path_template()
        } else {
            profile.path_template.clone()
        };

        let mut conn = self.connect()?;
        let tx = conn.transaction()?;
        let existing_count: i64 =
            tx.query_row("SELECT COUNT(*) FROM profiles", [], |r| r.get(0))?;
        let make_default = profile.is_default || existing_count == 0;

        if make_default {
            tx.execute("UPDATE profiles SET is_default = 0", [])?;
        }

        tx.execute(
            r#"
            INSERT INTO profiles (
                id, name, endpoint, region, bucket, access_key_id,
                secret_fallback, force_path_style, custom_domain,
                path_template, url_suffix, cache_control, provider, config_json,
                is_default, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                endpoint = excluded.endpoint,
                region = excluded.region,
                bucket = excluded.bucket,
                access_key_id = excluded.access_key_id,
                secret_fallback = excluded.secret_fallback,
                force_path_style = excluded.force_path_style,
                custom_domain = excluded.custom_domain,
                path_template = excluded.path_template,
                url_suffix = excluded.url_suffix,
                cache_control = excluded.cache_control,
                provider = excluded.provider,
                config_json = excluded.config_json,
                is_default = excluded.is_default,
                updated_at = excluded.updated_at
            "#,
            params![
                profile.id,
                profile.name,
                endpoint,
                region,
                bucket,
                access_key_id,
                fallback,
                force_path_style,
                custom_domain,
                path_template,
                profile.url_suffix,
                cache_control,
                profile.provider.as_str(),
                config_json,
                if make_default { 1i64 } else { 0i64 },
                now,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_default_profile(&self, id: &str) -> Result<(), GalleryError> {
        let mut conn = self.connect()?;
        let tx = conn.transaction()?;
        tx.execute("UPDATE profiles SET is_default = 0", [])?;
        tx.execute("UPDATE profiles SET is_default = 1 WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn delete_profile(&self, id: &str) -> Result<(), GalleryError> {
        let mut conn = self.connect()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM profiles WHERE id = ?1", params![id])?;
        // Ensure another profile becomes default if any remain
        let has_default: i64 =
            tx.query_row("SELECT COUNT(*) FROM profiles WHERE is_default = 1", [], |r| r.get(0))?;
        if has_default == 0 {
            tx.execute(
                "UPDATE profiles SET is_default = 1 WHERE id = (SELECT id FROM profiles ORDER BY updated_at DESC LIMIT 1)",
                [],
            )?;
        }
        tx.commit()?;
        self.delete_secret(id);
        Ok(())
    }

    // ---- Settings ----

    pub fn load_settings(&self) -> Result<AppSettings, GalleryError> {
        let conn = self.connect()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM kv_settings WHERE key = 'app_settings'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        match raw {
            Some(json) => Ok(serde_json::from_str(&json).unwrap_or_default()),
            None => Ok(AppSettings::default()),
        }
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), GalleryError> {
        let conn = self.connect()?;
        let json = serde_json::to_string(settings)?;
        conn.execute(
            "INSERT INTO kv_settings (key, value) VALUES ('app_settings', ?1) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![json],
        )?;
        Ok(())
    }

    fn harden_unix_permissions(&self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.data_dir, fs::Permissions::from_mode(0o700));
            if self.db_path.exists() {
                let _ = fs::set_permissions(&self.db_path, fs::Permissions::from_mode(0o600));
            }
        }
    }

    fn persist_migrated_fallback(&self, profile_id: &str, secret: &str) {
        if secret.is_empty() {
            return;
        }
        if let Ok(conn) = self.connect() {
            let _ = conn.execute(
                "UPDATE profiles SET secret_fallback = ?1 WHERE id = ?2 AND secret_fallback = ''",
                params![secret, profile_id],
            );
            self.harden_unix_permissions();
        }
    }

    fn write_secret(&self, profile_id: &str, secret: &str) -> String {
        let _guard = keyring_lock().lock().unwrap_or_else(|e| e.into_inner());
        // On macOS, open-source ad-hoc signed builds (`codesign --sign -`) and separate `rpic-cli`
        // binaries have distinct CDHashes on every update, which causes legacy macOS Login Keychain
        // to pop up a blocking modal password prompt for every profile on every update. Store
        // directly in owner-only (`0600`) SQLite on macOS, while keeping native OS Keychain on
        // Windows and Linux.
        let use_os_keyring_for_write = self.use_keyring && !cfg!(target_os = "macos");
        let fallback = if use_os_keyring_for_write && !secret.is_empty() {
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, profile_id) {
                if entry.set_password(secret).is_ok() {
                    String::new() // Stored safely in OS Keychain
                } else {
                    secret.to_owned()
                }
            } else {
                secret.to_owned()
            }
        } else {
            secret.to_owned()
        };

        let mut cache = secret_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.insert(
            (self.db_path.clone(), profile_id.to_owned()),
            secret.to_owned(),
        );
        fallback
    }

    fn read_secret(&self, profile_id: &str, fallback: &str) -> String {
        let key = (self.db_path.clone(), profile_id.to_owned());
        {
            let cache = secret_cache().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = cache.get(&key) {
                return cached.clone();
            }
        }

        // Fast path: if SQLite already holds the secret (e.g. macOS 0600 store or fallback),
        // return immediately without touching OS Keychain.
        if !fallback.is_empty() {
            let mut cache = secret_cache().lock().unwrap_or_else(|e| e.into_inner());
            cache.insert(key, fallback.to_owned());
            return fallback.to_owned();
        }

        let _guard = keyring_lock().lock().unwrap_or_else(|e| e.into_inner());
        {
            let cache = secret_cache().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = cache.get(&key) {
                return cached.clone();
            }
        }

        let resolved = if self.use_keyring {
            let from_kr = keyring::Entry::new(KEYRING_SERVICE, profile_id)
                .ok()
                .and_then(|entry| entry.get_password().ok())
                .filter(|pw| !pw.is_empty());
            if let Some(pw) = from_kr {
                // One-time seamless migration on macOS: persist legacy Keychain secret into 0600
                // SQLite so future app updates & `rpic-cli` never trigger Keychain prompts again.
                #[cfg(target_os = "macos")]
                self.persist_migrated_fallback(profile_id, &pw);
                pw
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        let mut cache = secret_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.insert(key, resolved.clone());
        resolved
    }

    fn delete_secret(&self, profile_id: &str) {
        let _guard = keyring_lock().lock().unwrap_or_else(|e| e.into_inner());
        if self.use_keyring
            && let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, profile_id)
        {
            let _ = entry.delete_credential();
        }
        let mut cache = secret_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.remove(&(self.db_path.clone(), profile_id.to_owned()));
    }
}

fn row_to_profile(row: &rusqlite::Row<'_>) -> rusqlite::Result<(StorageProfile, String)> {
    let id: String = row.get(0)?;
    let name: String = row.get(1)?;
    let endpoint: String = row.get(2)?;
    let region: String = row.get(3)?;
    let bucket: String = row.get(4)?;
    let access_key_id: String = row.get(5)?;
    let secret_fallback: String = row.get(6)?;
    let force_path_style: bool = row.get::<_, i64>(7)? != 0;
    let custom_domain: String = row.get(8)?;
    let path_template: String = row.get(9)?;
    let url_suffix: String = row.get(10)?;
    let is_default: bool = row.get::<_, i64>(11)? != 0;
    let cache_control: String = row.get(12)?;
    let provider_str: String = row.get(13)?;
    let config_json: String = row.get(14)?;

    let provider = ProviderKind::from_db_str(&provider_str);
    let (s3, webdav, github, see, http) = match provider {
        ProviderKind::S3 => {
            let mut cfg = serde_json::from_str::<S3Config>(&config_json)
                .ok()
                .filter(|c| {
                    !c.endpoint.is_empty()
                        || !c.bucket.is_empty()
                        || !c.access_key_id.is_empty()
                })
                .unwrap_or_else(|| S3Config {
                    endpoint,
                    region,
                    bucket,
                    access_key_id,
                    secret_access_key: String::new(),
                    force_path_style,
                    custom_domain,
                    cache_control: if cache_control.trim().is_empty() {
                        rpic_storage::default_cache_control()
                    } else {
                        cache_control
                    },
                });
            cfg.secret_access_key.clear();
            (Some(cfg), None, None, None, None)
        }
        ProviderKind::Webdav => {
            let mut cfg = serde_json::from_str::<WebDavConfig>(&config_json).unwrap_or_default();
            cfg.password.clear();
            (None, Some(cfg), None, None, None)
        }
        ProviderKind::Github => {
            let mut cfg = serde_json::from_str::<GithubConfig>(&config_json).unwrap_or_default();
            cfg.token.clear();
            (None, None, Some(cfg), None, None)
        }
        ProviderKind::See => {
            let mut cfg = serde_json::from_str::<SeeConfig>(&config_json).unwrap_or_default();
            cfg.api_token.clear();
            (None, None, None, Some(cfg), None)
        }
        ProviderKind::Http => {
            let mut cfg = serde_json::from_str::<HttpConfig>(&config_json).unwrap_or_default();
            cfg.auth_secret.clear();
            (None, None, None, None, Some(cfg))
        }
    };

    Ok((
        StorageProfile {
            id,
            name,
            provider,
            path_template: if path_template.trim().is_empty() {
                rpic_storage::default_path_template()
            } else {
                path_template
            },
            url_suffix,
            is_default,
            s3,
            webdav,
            github,
            see,
            http,
        },
        secret_fallback,
    ))
}

fn row_to_gallery_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<GalleryItem> {
    let thumb_path: Option<String> = row.get(12)?;
    let thumb_uri = thumb_path
        .as_deref()
        .filter(|p| Path::new(p).exists())
        .map(|p| path_to_file_uri(Path::new(p)));

    Ok(GalleryItem {
        id: row.get(0)?,
        profile_id: row.get(1)?,
        profile_name: row.get(2)?,
        object_key: row.get(3)?,
        public_url: row.get(4)?,
        original_name: row.get(5)?,
        original_format: row.get(6)?,
        original_size: row.get(7)?,
        uploaded_format: row.get(8)?,
        uploaded_size: row.get(9)?,
        width: row.get(10)?,
        height: row.get(11)?,
        thumb_path,
        thumb_uri,
        sha256: row.get(13)?,
        created_at: row.get(14)?,
    })
}

pub fn path_to_file_uri(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        let safe = b.is_ascii_alphanumeric()
            || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~' | b':');
        if safe {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    if out.starts_with('/') {
        format!("file://{out}")
    } else {
        format!("file:///{out}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crud_profiles_uploads_and_settings() {
        let dir = std::env::temp_dir().join(format!("rpic-test-{}", Utc::now().timestamp_nanos_opt().unwrap_or(0)));
        let store = GalleryStore::open_in(dir.clone(), false).unwrap();

        let p: StorageProfile = rpic_storage::S3Profile {
            id: "s3-1".into(),
            name: "My R2".into(),
            endpoint: "https://acc.r2.cloudflarestorage.com".into(),
            region: "auto".into(),
            bucket: "blog".into(),
            access_key_id: "ak123".into(),
            secret_access_key: "sk456".into(),
            force_path_style: false,
            custom_domain: "https://img.example.com".into(),
            path_template: rpic_storage::default_path_template(),
            url_suffix: "".into(),
            cache_control: "public, max-age=86400".into(),
            is_default: true,
        }
        .into();
        store.save_profile(&p).unwrap();
        let list = store.list_profiles().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].secret(), "sk456");
        assert_eq!(
            list[0].s3.as_ref().unwrap().cache_control,
            "public, max-age=86400"
        );
        assert_eq!(
            store
                .get_profile("s3-1")
                .unwrap()
                .unwrap()
                .s3
                .unwrap()
                .cache_control,
            "public, max-age=86400"
        );
        assert_eq!(
            store
                .get_default_profile()
                .unwrap()
                .unwrap()
                .s3
                .unwrap()
                .cache_control,
            "public, max-age=86400"
        );

        // Save and reload an HTTP POST provider (NodeImage preset)
        let http_p = StorageProfile {
            id: "http-1".into(),
            name: "NodeImage".into(),
            provider: ProviderKind::Http,
            path_template: rpic_storage::default_path_template(),
            url_suffix: "".into(),
            is_default: false,
            s3: None,
            webdav: None,
            github: None,
            see: None,
            http: Some(HttpConfig::nodeimage_preset("ni-api-key")),
        };
        store.save_profile(&http_p).unwrap();
        let reloaded_http = store.get_profile("http-1").unwrap().unwrap();
        assert_eq!(reloaded_http.provider, ProviderKind::Http);
        assert_eq!(reloaded_http.secret(), "ni-api-key");
        assert_eq!(
            reloaded_http.http.as_ref().unwrap().endpoint,
            "https://api.nodeimage.com/api/upload"
        );
        assert_eq!(
            reloaded_http.http.as_ref().unwrap().response_url_path,
            "links.direct"
        );

        // Save and reload an S.EE provider
        let see_p = StorageProfile {
            id: "see-1".into(),
            name: "S.EE".into(),
            provider: ProviderKind::See,
            path_template: rpic_storage::default_path_template(),
            url_suffix: "".into(),
            is_default: false,
            s3: None,
            webdav: None,
            github: None,
            see: Some(SeeConfig {
                base_url: "https://s.ee/api/v1".into(),
                api_token: "see-secret-token".into(),
                domain: "i.see.you".into(),
                is_private: true,
            }),
            http: None,
        };
        store.save_profile(&see_p).unwrap();
        let reloaded_see = store.get_profile("see-1").unwrap().unwrap();
        assert_eq!(reloaded_see.provider, ProviderKind::See);
        assert_eq!(reloaded_see.secret(), "see-secret-token");
        assert_eq!(reloaded_see.see.as_ref().unwrap().domain, "i.see.you");
        assert!(reloaded_see.see.as_ref().unwrap().is_private);

        let item = GalleryItem {
            id: "u1".into(),
            profile_id: "s3-1".into(),
            profile_name: "My R2".into(),
            object_key: "rpic/2026/12/test.webp".into(),
            public_url: "https://img.example.com/rpic/2026/12/test.webp".into(),
            original_name: "test.png".into(),
            original_format: "PNG".into(),
            original_size: 204800,
            uploaded_format: "WebP".into(),
            uploaded_size: 24500,
            width: 800,
            height: 600,
            thumb_path: None,
            thumb_uri: None,
            sha256: "abc".into(),
            created_at: Utc::now().to_rfc3339(),
        };
        store.insert_upload(&item).unwrap();

        let found = store
            .query_uploads(&GalleryQuery {
                search: "test".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(found.len(), 1);

        let mut settings = store.load_settings().unwrap();
        settings.compress.quality = 85;
        store.save_settings(&settings).unwrap();
        assert_eq!(store.load_settings().unwrap().compress.quality, 85);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn finds_upload_by_sha256_and_migrates_legacy_settings() {
        let dir = std::env::temp_dir().join(format!(
            "rpic-dedup-test-{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let store = GalleryStore::open_in(dir.clone(), false).unwrap();

        let item1 = GalleryItem {
            id: "u-older".into(),
            profile_id: "p1".into(),
            profile_name: "R2".into(),
            object_key: "rpic/a.webp".into(),
            public_url: "https://cdn.example.com/rpic/a.webp".into(),
            original_name: "a.png".into(),
            original_format: "PNG".into(),
            original_size: 1000,
            uploaded_format: "WebP".into(),
            uploaded_size: 200,
            width: 100,
            height: 100,
            thumb_path: None,
            thumb_uri: None,
            sha256: "deadbeef01".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
        };
        let item2 = GalleryItem {
            id: "u-newer".into(),
            created_at: "2026-06-01T00:00:00Z".into(),
            public_url: "https://cdn.example.com/rpic/a-new.webp".into(),
            ..item1.clone()
        };
        store.insert_upload(&item1).unwrap();
        store.insert_upload(&item2).unwrap();

        let matched = store.find_upload_by_sha256("p1", "deadbeef01").unwrap();
        assert_eq!(matched.as_ref().map(|i| i.id.as_str()), Some("u-newer"));
        assert!(store.find_upload_by_sha256("p2", "deadbeef01").unwrap().is_none());
        assert!(store.find_upload_by_sha256("p1", "otherhash").unwrap().is_none());
        assert!(store.find_upload_by_sha256("p1", "").unwrap().is_none());

        // Legacy settings JSON missing newer fields should deserialize with defaults
        let legacy_json = r#"{"defaultLinkFormat":"url","autoCopy":false}"#;
        let parsed: AppSettings = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.default_link_format, "url");
        assert!(!parsed.auto_copy);
        assert!(parsed.close_to_tray);
        assert_eq!(parsed.global_shortcut, "ctrl+alt+u");
        assert!(parsed.enable_notifications);
        assert!(!parsed.deduplicate_by_sha256);
        assert!(!parsed.launch_at_login);
        assert!(!parsed.start_minimized_to_tray);
        assert!(!parsed.show_mini_drop_window);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn migrates_legacy_profiles_table_without_cache_control() {
        let dir = std::env::temp_dir().join(format!(
            "rpic-migrate-cache-control-{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("rpic.db");

        // Create a legacy database whose `profiles` table does not have `cache_control`.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE profiles (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    endpoint TEXT NOT NULL,
                    region TEXT NOT NULL,
                    bucket TEXT NOT NULL,
                    access_key_id TEXT NOT NULL,
                    secret_fallback TEXT NOT NULL DEFAULT '',
                    force_path_style INTEGER NOT NULL DEFAULT 0,
                    custom_domain TEXT NOT NULL DEFAULT '',
                    path_template TEXT NOT NULL,
                    url_suffix TEXT NOT NULL DEFAULT '',
                    is_default INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO profiles (
                    id, name, endpoint, region, bucket, access_key_id,
                    secret_fallback, force_path_style, custom_domain,
                    path_template, url_suffix, is_default, updated_at
                ) VALUES (
                    'legacy-1', 'Old R2', 'https://acc.r2.cloudflarestorage.com', 'auto', 'blog',
                    'ak', 'sk', 0, '', '{year}/{month}/{day}/{md5}.{ext}', '', 1, '2026-01-01T00:00:00Z'
                );
                "#,
            )
            .unwrap();
        }

        // Opening via GalleryStore should migrate the schema safely and preserve existing rows.
        let store = GalleryStore::open_in(dir.clone(), false).unwrap();
        let profiles = store.list_profiles().unwrap();
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].id, "legacy-1");
        assert_eq!(profiles[0].provider, ProviderKind::S3);
        assert_eq!(
            profiles[0].s3.as_ref().unwrap().cache_control,
            rpic_storage::default_cache_control()
        );

        // Updating `cache_control` (including clearing it) should persist cleanly.
        let mut updated = profiles[0].clone();
        updated.s3.as_mut().unwrap().cache_control = "public, max-age=600".into();
        store.save_profile(&updated).unwrap();
        assert_eq!(
            store
                .get_profile("legacy-1")
                .unwrap()
                .unwrap()
                .s3
                .unwrap()
                .cache_control,
            "public, max-age=600"
        );

        // Re-opening should be idempotent (no duplicate column error).
        let store2 = GalleryStore::open_in(dir.clone(), false).unwrap();
        assert_eq!(
            store2
                .get_default_profile()
                .unwrap()
                .unwrap()
                .s3
                .unwrap()
                .cache_control,
            "public, max-age=600"
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn sync_helpers_list_all_find_by_key_and_upsert_dedup() {
        let dir = std::env::temp_dir().join(format!(
            "rpic-sync-helpers-{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let store = GalleryStore::open_in(dir.clone(), false).unwrap();

        let item1 = GalleryItem {
            id: "sync-1".into(),
            profile_id: "p1".into(),
            profile_name: "R2".into(),
            object_key: "2026/04/a.webp".into(),
            public_url: "https://cdn.example.com/2026/04/a.webp".into(),
            original_name: "a.png".into(),
            original_format: "PNG".into(),
            original_size: 1000,
            uploaded_format: "WebP".into(),
            uploaded_size: 200,
            width: 100,
            height: 100,
            thumb_path: None,
            thumb_uri: None,
            sha256: "hash-a".into(),
            created_at: "2026-04-01T10:00:00Z".into(),
        };

        assert!(store.upsert_upload_if_missing(&item1).unwrap());
        // Same id -> skipped
        assert!(!store.upsert_upload_if_missing(&item1).unwrap());

        // Different id, same (profile_id, object_key) -> skipped
        let dup_key = GalleryItem {
            id: "sync-1-dup-key".into(),
            ..item1.clone()
        };
        assert!(!store.upsert_upload_if_missing(&dup_key).unwrap());

        // Different profile_id, same object_key -> inserted
        let other_profile = GalleryItem {
            id: "sync-2".into(),
            profile_id: "p2".into(),
            created_at: "2026-04-02T10:00:00Z".into(),
            ..item1.clone()
        };
        assert!(store.upsert_upload_if_missing(&other_profile).unwrap());

        // Same profile_id, different object_key -> inserted
        let other_key = GalleryItem {
            id: "sync-3".into(),
            object_key: "2026/04/b.webp".into(),
            created_at: "2026-04-03T10:00:00Z".into(),
            ..item1.clone()
        };
        assert!(store.upsert_upload_if_missing(&other_key).unwrap());

        // find_upload_by_object_key
        let found = store
            .find_upload_by_object_key("p1", "2026/04/a.webp")
            .unwrap();
        assert_eq!(found.as_ref().map(|i| i.id.as_str()), Some("sync-1"));
        assert!(store
            .find_upload_by_object_key("p1", "2026/04/missing.webp")
            .unwrap()
            .is_none());
        assert!(store.find_upload_by_object_key("p1", "").unwrap().is_none());

        // list_all_uploads ordered by created_at DESC
        let all = store.list_all_uploads().unwrap();
        let ids: Vec<&str> = all.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, vec!["sync-3", "sync-2", "sync-1"]);

        let _ = fs::remove_dir_all(dir);
    }

    fn unique_test_dir(prefix: &str) -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "{prefix}-{}-{}-{n}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ))
    }

    fn sample_item(id: &str, profile_id: &str, object_key: &str, created_at: &str) -> GalleryItem {
        GalleryItem {
            id: id.into(),
            profile_id: profile_id.into(),
            profile_name: "R2".into(),
            object_key: object_key.into(),
            public_url: format!("https://cdn.example.com/{object_key}"),
            original_name: format!("{id}.png"),
            original_format: "PNG".into(),
            original_size: 1024,
            uploaded_format: "WebP".into(),
            uploaded_size: 256,
            width: 320,
            height: 240,
            thumb_path: None,
            thumb_uri: None,
            sha256: format!("sha-{id}"),
            created_at: created_at.into(),
        }
    }

    fn sample_s3_profile(id: &str, name: &str, secret: &str, is_default: bool) -> StorageProfile {
        rpic_storage::S3Profile {
            id: id.into(),
            name: name.into(),
            endpoint: "https://acc.r2.cloudflarestorage.com".into(),
            region: "auto".into(),
            bucket: "blog".into(),
            access_key_id: "ak123".into(),
            secret_access_key: secret.into(),
            force_path_style: false,
            custom_domain: "https://img.example.com".into(),
            path_template: rpic_storage::default_path_template(),
            url_suffix: "".into(),
            cache_control: rpic_storage::default_cache_control(),
            is_default,
        }
        .into()
    }

    #[test]
    fn user_version_migration_idempotency() {
        let dir1 = unique_test_dir("rpic-migrate-ver-1");
        let dir2 = unique_test_dir("rpic-migrate-ver-2");

        let store1 = GalleryStore::open_in(dir1.clone(), false).unwrap();
        let conn = store1.connect().unwrap();
        let user_version: i32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        let journal_mode: String = conn
            .pragma_query_value(None, "journal_mode", |r| r.get(0))
            .unwrap();
        let synchronous: i32 = conn
            .pragma_query_value(None, "synchronous", |r| r.get(0))
            .unwrap();
        drop(conn);

        assert_eq!(user_version, SCHEMA_VERSION);
        assert_eq!(journal_mode.to_lowercase(), "wal");
        assert_eq!(synchronous, 1); // NORMAL = 1
        assert!(migrated_dbs()
            .lock()
            .unwrap()
            .contains(&store1.db_path));

        store1
            .insert_upload(&sample_item("m1", "p1", "a.webp", "2026-04-01T00:00:00Z"))
            .unwrap();

        // Re-opening in the same process hits OnceLock cache and stays idempotent
        let store1_reopen = GalleryStore::open_in(dir1.clone(), false).unwrap();
        assert_eq!(store1_reopen.count_uploads().unwrap(), 1);

        // Simulate a fresh process restart by removing db_path from MIGRATED_DBS;
        // PRAGMA user_version >= SCHEMA_VERSION should skip DDL cleanly.
        migrated_dbs().lock().unwrap().remove(&store1.db_path);
        let store1_cold = GalleryStore::open_in(dir1.clone(), false).unwrap();
        assert_eq!(store1_cold.count_uploads().unwrap(), 1);
        assert!(migrated_dbs()
            .lock()
            .unwrap()
            .contains(&store1_cold.db_path));
        let user_version_after: i32 = store1_cold
            .connect()
            .unwrap()
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(user_version_after, SCHEMA_VERSION);

        // A second isolated temp dir must still migrate independently
        let store2 = GalleryStore::open_in(dir2.clone(), false).unwrap();
        assert_eq!(store2.count_uploads().unwrap(), 0);
        let ver2: i32 = store2
            .connect()
            .unwrap()
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(ver2, SCHEMA_VERSION);

        let _ = fs::remove_dir_all(dir1);
        let _ = fs::remove_dir_all(dir2);
    }

    #[test]
    fn concurrent_writes_with_busy_timeout() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let dir = unique_test_dir("rpic-concurrent-writes");
        let store = GalleryStore::open_in(dir.clone(), false).unwrap();

        // 1) Hold an IMMEDIATE write lock on a separate connection for 150ms while a writer thread
        //    attempts to insert; busy_timeout(5s) must wait and succeed without SQLITE_BUSY.
        let lock_acquired = Arc::new(Barrier::new(2));
        let lock_acquired_bg = Arc::clone(&lock_acquired);
        let db_path = store.db_path.clone();
        let blocker = thread::spawn(move || {
            let mut conn = Connection::open(&db_path).unwrap();
            conn.set_transaction_behavior(TransactionBehavior::Immediate);
            let tx = conn.transaction().unwrap();
            lock_acquired_bg.wait();
            thread::sleep(Duration::from_millis(150));
            tx.commit().unwrap();
        });

        lock_acquired.wait();
        store
            .insert_upload(&sample_item(
                "after-lock",
                "p1",
                "lock.webp",
                "2026-04-01T00:00:00Z",
            ))
            .unwrap();
        blocker.join().unwrap();

        // 2) Hammer concurrent writes from 8 threads simultaneously.
        let thread_count = 8usize;
        let per_thread = 15usize;
        let start_barrier = Arc::new(Barrier::new(thread_count));
        let mut handles = Vec::with_capacity(thread_count);

        for t in 0..thread_count {
            let barrier = Arc::clone(&start_barrier);
            let dir_clone = dir.clone();
            handles.push(thread::spawn(move || {
                let s = GalleryStore::open_in(dir_clone, false).unwrap();
                barrier.wait();
                for i in 0..per_thread {
                    let id = format!("t{t}-i{i}");
                    let key = format!("concurrent/{id}.webp");
                    s.insert_upload(&sample_item(&id, "p1", &key, "2026-04-02T00:00:00Z"))
                        .unwrap();
                }
            }));
        }

        for h in handles {
            h.join().unwrap();
        }

        assert_eq!(
            store.count_uploads().unwrap() as usize,
            1 + thread_count * per_thread
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn upsert_uploads_batch_deduplication_and_count() {
        let dir = unique_test_dir("rpic-batch-upsert");
        let store = GalleryStore::open_in(dir.clone(), false).unwrap();

        // Empty batch returns 0
        assert_eq!(store.upsert_uploads_batch(&[]).unwrap(), 0);

        // Batch with intra-batch duplicates (same id, same (profile_id, object_key))
        // and cross-profile same object_key (allowed)
        let batch1 = vec![
            sample_item("b1", "p1", "2026/a.webp", "2026-04-01T01:00:00Z"),
            sample_item("b1", "p1", "2026/a-other.webp", "2026-04-01T02:00:00Z"), // dup id
            sample_item("b1-dup-key", "p1", "2026/a.webp", "2026-04-01T03:00:00Z"), // dup (profile_id, object_key)
            sample_item("b2", "p2", "2026/a.webp", "2026-04-01T04:00:00Z"), // diff profile, same key -> allowed
            sample_item("b3", "p1", "2026/b.webp", "2026-04-01T05:00:00Z"), // new
        ];
        let inserted1 = store.upsert_uploads_batch(&batch1).unwrap();
        assert_eq!(inserted1, 3);
        assert_eq!(store.count_uploads().unwrap(), 3);

        // Second batch mixing existing records and new ones
        let batch2 = vec![
            sample_item("b1", "p1", "2026/a.webp", "2026-04-01T01:00:00Z"), // existing id
            sample_item("b4-dup-key", "p1", "2026/b.webp", "2026-04-01T06:00:00Z"), // existing (profile_id, object_key)
            sample_item("b4", "p1", "2026/c.webp", "2026-04-01T07:00:00Z"), // new
            sample_item("b5", "p2", "2026/d.webp", "2026-04-01T08:00:00Z"), // new
        ];
        let inserted2 = store.upsert_uploads_batch(&batch2).unwrap();
        assert_eq!(inserted2, 2);
        assert_eq!(store.count_uploads().unwrap(), 5);

        let all_ids: Vec<String> = store
            .list_all_uploads()
            .unwrap()
            .into_iter()
            .map(|i| i.id)
            .collect();
        assert_eq!(all_ids, vec!["b5", "b4", "b3", "b2", "b1"]);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn direct_get_profile_and_get_default_profile() {
        let dir = unique_test_dir("rpic-direct-profile");
        let store = GalleryStore::open_in(dir.clone(), false).unwrap();

        assert!(store.get_profile("missing").unwrap().is_none());
        assert!(store.get_default_profile().unwrap().is_none());

        let p1 = sample_s3_profile("p1", "First", "sec-1", true);
        let p2 = sample_s3_profile("p2", "Second", "sec-2", false);
        let p3 = sample_s3_profile("p3", "Third", "sec-3", false);
        store.save_profile(&p1).unwrap();
        store.save_profile(&p2).unwrap();
        store.save_profile(&p3).unwrap();

        let got_p2 = store.get_profile("p2").unwrap().unwrap();
        assert_eq!(got_p2.name, "Second");
        assert_eq!(got_p2.secret(), "sec-2");
        assert!(!got_p2.is_default);
        assert!(store.get_profile("nonexistent").unwrap().is_none());

        let def = store.get_default_profile().unwrap().unwrap();
        assert_eq!(def.id, "p1");
        assert_eq!(def.secret(), "sec-1");

        store.set_default_profile("p3").unwrap();
        let def2 = store.get_default_profile().unwrap().unwrap();
        assert_eq!(def2.id, "p3");
        assert_eq!(def2.secret(), "sec-3");

        // When no profile has is_default = 1, get_default_profile falls back to most recently updated
        let conn = store.connect().unwrap();
        conn.execute("UPDATE profiles SET is_default = 0", []).unwrap();
        conn.execute(
            "UPDATE profiles SET updated_at = '2026-01-01T00:00:00Z' WHERE id = 'p1'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE profiles SET updated_at = '2026-06-01T00:00:00Z' WHERE id = 'p2'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE profiles SET updated_at = '2026-03-01T00:00:00Z' WHERE id = 'p3'",
            [],
        )
        .unwrap();
        drop(conn);

        let fallback_def = store.get_default_profile().unwrap().unwrap();
        assert_eq!(fallback_def.id, "p2");
        assert_eq!(fallback_def.secret(), "sec-2");

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn secret_cache_update_and_eviction() {
        let dir1 = unique_test_dir("rpic-secret-cache-1");
        let dir2 = unique_test_dir("rpic-secret-cache-2");
        let store1 = GalleryStore::open_in(dir1.clone(), false).unwrap();
        let store2 = GalleryStore::open_in(dir2.clone(), false).unwrap();

        let p1 = sample_s3_profile("shared-id", "Store1", "secret-v1", true);
        let p2 = sample_s3_profile("shared-id", "Store2", "other-db-secret", true);
        store1.save_profile(&p1).unwrap();
        store2.save_profile(&p2).unwrap();

        // Write-through cache populated and isolated per (db_path, profile_id)
        {
            let cache = secret_cache().lock().unwrap();
            assert_eq!(
                cache.get(&(store1.db_path.clone(), "shared-id".into())).map(String::as_str),
                Some("secret-v1")
            );
            assert_eq!(
                cache.get(&(store2.db_path.clone(), "shared-id".into())).map(String::as_str),
                Some("other-db-secret")
            );
        }

        // Clear secret_fallback in SQLite directly to verify read_secret serves from cache
        store1
            .connect()
            .unwrap()
            .execute(
                "UPDATE profiles SET secret_fallback = '' WHERE id = 'shared-id'",
                [],
            )
            .unwrap();
        assert_eq!(
            store1.get_profile("shared-id").unwrap().unwrap().secret(),
            "secret-v1"
        );
        assert_eq!(store1.list_profiles().unwrap()[0].secret(), "secret-v1");

        // Updating profile with new secret updates write-through cache
        let p1_v2 = sample_s3_profile("shared-id", "Store1 Updated", "secret-v2", true);
        store1.save_profile(&p1_v2).unwrap();
        assert_eq!(
            secret_cache()
                .lock()
                .unwrap()
                .get(&(store1.db_path.clone(), "shared-id".into()))
                .map(String::as_str),
            Some("secret-v2")
        );
        assert_eq!(
            store1.get_profile("shared-id").unwrap().unwrap().secret(),
            "secret-v2"
        );

        // Metadata-only edit (empty secret) preserves existing secret in DB & cache
        let p1_meta = sample_s3_profile("shared-id", "Store1 Renamed", "", true);
        store1.save_profile(&p1_meta).unwrap();
        assert_eq!(
            store1.get_profile("shared-id").unwrap().unwrap().secret(),
            "secret-v2"
        );

        // Deleting profile evicts only store1's cache entry, leaving store2 intact
        store1.delete_profile("shared-id").unwrap();
        {
            let cache = secret_cache().lock().unwrap();
            assert!(!cache.contains_key(&(store1.db_path.clone(), "shared-id".into())));
            assert_eq!(
                cache.get(&(store2.db_path.clone(), "shared-id".into())).map(String::as_str),
                Some("other-db-secret")
            );
        }
        assert!(store1.get_profile("shared-id").unwrap().is_none());
        assert_eq!(
            store2.get_profile("shared-id").unwrap().unwrap().secret(),
            "other-db-secret"
        );

        let _ = fs::remove_dir_all(dir1);
        let _ = fs::remove_dir_all(dir2);
    }
}
