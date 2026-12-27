//! Rpic native Rust bridge (`rpic-native`).
//!
//! Exposes the full Rpic core engine (multi-format image compression,
//! OpenDAL S3 storage, SQLite gallery & thumbnail cache, and OS Keychain)
//! to NSH TSX via typed async `#[module]` commands.

use std::fs;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use nsh_core::prelude::*;
use rpic_core::server::{start_typora_server, TyporaServerHandle};
use rpic_core::{decode_file_uri_or_path, format_link, render_path_template, RpicCore};
use rpic_gallery::{AppSettings, GalleryQuery};
use rpic_storage::S3Profile;
use serde::Serialize;

static TYPORA_SERVER: OnceLock<Mutex<Option<TyporaServerHandle>>> = OnceLock::new();

fn typora_server_slot() -> &'static Mutex<Option<TyporaServerHandle>> {
    TYPORA_SERVER.get_or_init(|| Mutex::new(None))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TyporaServerStatus {
    running: bool,
    port: u16,
    endpoint: String,
    cli_command: String,
}

fn resolve_cli_command() -> String {
    let bin_name = if cfg!(windows) { "rpic-cli.exe" } else { "rpic-cli" };
    // Check workspace build output or executable sibling directory
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(bin_name));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("crates").join("target").join("release").join(bin_name));
        candidates.push(cwd.join("crates").join("target").join("debug").join(bin_name));
    }
    for cand in candidates {
        if cand.exists() {
            return format!("\"{}\" upload", cand.display());
        }
    }
    format!("{bin_name} upload")
}

#[native_module("rpic-native")]
fn native(registry: &mut Registry) {
    registry.module::<RpicEngine>();
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineInfo {
    version: String,
    os: String,
    arch: String,
    data_dir: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProfileSummary {
    id: String,
    name: String,
    endpoint: String,
    region: String,
    bucket: String,
    access_key_id: String,
    has_secret: bool,
    force_path_style: bool,
    custom_domain: String,
    path_template: String,
    url_suffix: String,
    is_default: bool,
}

impl From<S3Profile> for ProfileSummary {
    fn from(p: S3Profile) -> Self {
        Self {
            id: p.id,
            name: p.name,
            endpoint: p.endpoint,
            region: p.region,
            bucket: p.bucket,
            access_key_id: p.access_key_id,
            has_secret: !p.secret_access_key.is_empty(),
            force_path_style: p.force_path_style,
            custom_domain: p.custom_domain,
            path_template: p.path_template,
            url_suffix: p.url_suffix,
            is_default: p.is_default,
        }
    }
}

/// Core Rust engine exposed to TSX as `RpicEngine`.
#[module]
pub struct RpicEngine;

#[module]
impl RpicEngine {
    /// Returns Rust engine metadata, host OS/arch, and local data directory.
    pub fn engine_info() -> String {
        let data_dir = RpicCore::open_default()
            .map(|c| c.store().data_dir().display().to_string())
            .unwrap_or_else(|_| "".to_owned());
        let info = EngineInfo {
            version: env!("CARGO_PKG_VERSION").to_owned(),
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            data_dir,
        };
        serde_json::to_string(&info).unwrap_or_else(|_| "{}".to_owned())
    }

    // ---- S3 Storage Profiles ----

    /// Lists all configured S3 profiles (secrets masked with `hasSecret`).
    pub async fn list_profiles() -> Result<String, String> {
        blocking(|| {
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            let summaries: Vec<ProfileSummary> = core
                .list_profiles()
                .map_err(|e| e.to_string())?
                .into_iter()
                .map(ProfileSummary::from)
                .collect();
            serde_json::to_string(&summaries).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Creates or updates an S3 storage profile. Secret is stored in OS Keychain when available.
    pub async fn save_profile(profile_json: String) -> Result<String, String> {
        blocking(move || {
            let profile: S3Profile =
                serde_json::from_str(&profile_json).map_err(|e| format!("配置格式无效: {e}"))?;
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            let saved = core.save_profile(profile).map_err(|e| e.to_string())?;
            serde_json::to_string(&ProfileSummary::from(saved)).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Marks the specified S3 profile as default.
    pub async fn set_default_profile(id: String) -> Result<(), String> {
        blocking(move || {
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            core.set_default_profile(&id).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Deletes an S3 profile and removes its secret from OS Keychain.
    pub async fn delete_profile(id: String) -> Result<(), String> {
        blocking(move || {
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            core.delete_profile(&id).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Tests S3 connectivity by writing & deleting a tiny probe object.
    pub async fn test_profile(profile_json: String) -> Result<String, String> {
        let profile: S3Profile =
            serde_json::from_str(&profile_json).map_err(|e| format!("配置格式无效: {e}"))?;
        let core = RpicCore::open_default().map_err(|e| e.to_string())?;
        core.test_profile(profile).await.map_err(|e| e.to_string())
    }

    /// Imports S3/OSS/COS/Qiniu profiles from a PicList or PicGo `data.json` path or raw JSON text.
    pub async fn import_piclist_config(path_or_json: String) -> Result<String, String> {
        blocking(move || {
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            let imported: Vec<ProfileSummary> = core
                .import_piclist_config(&path_or_json)
                .map_err(|e| e.to_string())?
                .into_iter()
                .map(ProfileSummary::from)
                .collect();
            serde_json::to_string(&imported).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    // ---- App & Compression Settings ----

    /// Loads persisted compression and link settings.
    pub async fn load_settings() -> Result<String, String> {
        blocking(|| {
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            let settings = core.load_settings().map_err(|e| e.to_string())?;
            serde_json::to_string(&settings).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Saves compression and link settings.
    pub async fn save_settings(settings_json: String) -> Result<(), String> {
        blocking(move || {
            let settings: AppSettings =
                serde_json::from_str(&settings_json).map_err(|e| format!("设置格式无效: {e}"))?;
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            core.save_settings(&settings).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    // ---- Upload & Compression Pipeline ----

    /// Expands dropped files and folders into a flat JSON list of image file paths.
    pub async fn expand_paths(paths_json: String) -> Result<String, String> {
        blocking(move || {
            let inputs: Vec<String> =
                serde_json::from_str(&paths_json).map_err(|e| format!("路径列表无效: {e}"))?;
            let expanded: Vec<String> = RpicCore::expand_input_paths(&inputs)
                .into_iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            serde_json::to_string(&expanded).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Compresses and uploads a local file (path or `file://` URI) to S3, caching a thumbnail in Gallery.
    pub async fn upload_file(
        path_or_uri: String,
        profile_id: String,
        link_format: String,
    ) -> Result<String, String> {
        let core = RpicCore::open_default().map_err(|e| e.to_string())?;
        let pid = if profile_id.trim().is_empty() {
            None
        } else {
            Some(profile_id.as_str())
        };
        let fmt = if link_format.trim().is_empty() {
            None
        } else {
            Some(link_format.as_str())
        };
        let outcome = core
            .upload_file(&path_or_uri, pid, fmt)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&outcome).map_err(|e| e.to_string())
    }

    /// Compresses and uploads raw image bytes (e.g., clipboard screenshot) to S3.
    pub async fn upload_bytes(
        bytes: Vec<u8>,
        suggested_name: String,
        profile_id: String,
        link_format: String,
    ) -> Result<String, String> {
        let core = RpicCore::open_default().map_err(|e| e.to_string())?;
        let pid = if profile_id.trim().is_empty() {
            None
        } else {
            Some(profile_id.as_str())
        };
        let fmt = if link_format.trim().is_empty() {
            None
        } else {
            Some(link_format.as_str())
        };
        let outcome = core
            .upload_bytes(bytes, &suggested_name, pid, fmt)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&outcome).map_err(|e| e.to_string())
    }

    /// Downloads a remote HTTP/HTTPS image URL, compresses and uploads it to S3, and saves it in Gallery.
    pub async fn upload_url(
        url: String,
        profile_id: String,
        link_format: String,
    ) -> Result<String, String> {
        let core = RpicCore::open_default().map_err(|e| e.to_string())?;
        let pid = if profile_id.trim().is_empty() {
            None
        } else {
            Some(profile_id.as_str())
        };
        let fmt = if link_format.trim().is_empty() {
            None
        } else {
            Some(link_format.as_str())
        };
        let outcome = core
            .upload_from_url(&url, pid, fmt)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&outcome).map_err(|e| e.to_string())
    }

    /// Runs local compression only (dry run) on a file to preview savings without uploading.
    pub async fn preview_compression_file(path_or_uri: String) -> Result<String, String> {
        blocking(move || {
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            let settings = core.load_settings().map_err(|e| e.to_string())?;
            let path = decode_file_uri_or_path(&path_or_uri);
            let bytes = fs::read(&path)
                .map_err(|e| format!("无法读取文件 ({}): {e}", path.display()))?;
            let ext = Path::new(&path)
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            let preview = RpicCore::preview_compression(&bytes, ext, &settings.compress)
                .map_err(|e| e.to_string())?;
            serde_json::to_string(&preview).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    // ---- Gallery ----

    /// Queries Gallery items with optional search keyword, profile filter, and format filter.
    pub async fn query_gallery(query_json: String) -> Result<String, String> {
        blocking(move || {
            let query: GalleryQuery = if query_json.trim().is_empty() {
                GalleryQuery::default()
            } else {
                serde_json::from_str(&query_json).map_err(|e| format!("查询参数无效: {e}"))?
            };
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            let items = core.query_gallery(&query).map_err(|e| e.to_string())?;
            serde_json::to_string(&items).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Returns total uploaded item count in Gallery.
    pub async fn gallery_count() -> Result<i64, String> {
        blocking(|| {
            let core = RpicCore::open_default().map_err(|e| e.to_string())?;
            core.gallery_count().map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Deletes a Gallery item locally, and optionally removes the remote object from S3.
    pub async fn delete_gallery_item(id: String, delete_remote: bool) -> Result<String, String> {
        let core = RpicCore::open_default().map_err(|e| e.to_string())?;
        let deleted = core
            .delete_gallery_item(&id, delete_remote)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&deleted).map_err(|e| e.to_string())
    }

    // ---- Typora / PicGo Local HTTP Server ----

    /// Starts, restarts, or stops the local Typora/PicGo-compatible HTTP upload server (`127.0.0.1:<port>/upload`).
    pub async fn sync_typora_server(enabled: bool, port: u16) -> Result<String, String> {
        let target_port = if port == 0 { 36677 } else { port };
        let existing_matches = {
            let mut guard = typora_server_slot()
                .lock()
                .map_err(|_| "服务状态锁异常".to_owned())?;
            if let Some(handle) = guard.as_ref() {
                if enabled && handle.port == target_port {
                    true
                } else {
                    if let Some(old) = guard.take() {
                        old.stop();
                    }
                    false
                }
            } else {
                false
            }
        };

        if enabled && !existing_matches {
            let handle = start_typora_server(target_port).await?;
            let mut guard = typora_server_slot()
                .lock()
                .map_err(|_| "服务状态锁异常".to_owned())?;
            *guard = Some(handle);
        }

        Ok(Self::typora_server_status())
    }

    /// Returns the current Typora/PicGo HTTP server status and recommended Typora Custom Command.
    pub fn typora_server_status() -> String {
        let (running, port) = typora_server_slot()
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|h| (true, h.port)))
            .unwrap_or((false, 36677));
        let status = TyporaServerStatus {
            running,
            port,
            endpoint: format!("http://127.0.0.1:{port}/upload"),
            cli_command: resolve_cli_command(),
        };
        serde_json::to_string(&status).unwrap_or_else(|_| "{}".to_owned())
    }

    // ---- Helpers ----

    /// Formats an uploaded URL into Markdown, URL, HTML, UBB, or a custom template.
    pub fn format_link(
        format: String,
        url: String,
        alt: String,
        custom_template: String,
    ) -> String {
        format_link(&format, &url, &alt, &custom_template)
    }

    /// Previews what an S3 object key looks like for a given path template.
    pub fn preview_path_template(template: String, sample_name: String, ext: String) -> String {
        render_path_template(
            &template,
            &sample_name,
            &ext,
            "d41d8cd98f00b204e9800998ecf8427e",
            "a1b2c3d4",
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_links_via_bridge() {
        let md = RpicEngine::format_link(
            "markdown".into(),
            "https://cdn.example.com/a.webp".into(),
            "demo".into(),
            "".into(),
        );
        assert_eq!(md, "![demo](https://cdn.example.com/a.webp)");
    }

    #[test]
    fn previews_path_template() {
        let key = RpicEngine::preview_path_template(
            "{year}/{month}/{day}/{md5}.{ext}".into(),
            "screenshot".into(),
            "avif".into(),
        );
        assert!(key.ends_with("/d41d8cd98f00b204e9800998ecf8427e.avif"));
    }
}
