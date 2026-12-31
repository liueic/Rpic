//! Rpic core orchestrator: connects multi-format compression (`rpic-compress`),
//! S3 object storage (`rpic-storage`), and SQLite gallery persistence (`rpic-gallery`).

pub mod server;

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::Local;
use md5::Md5;
use rpic_compress::{
    compress_image, compress_image_with_thumbnail, is_video_ext, sniff_format, CompressOptions,
    CompressedOutput,
};
use rpic_gallery::{AppSettings, GalleryError, GalleryItem, GalleryQuery, GalleryStore};
use rpic_storage::{
    build_public_url, delete_object, get_object_bytes, list_objects, put_object, test_connection,
    upload_object, CloudObject, S3Profile, StorageError, StorageProfile, UploadRequest,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

const MAX_REMOTE_IMAGE_BYTES: usize = 50 * 1024 * 1024;
const REMOTE_GALLERY_SYNC_KEY: &str = ".rpic-sync/gallery-index.json";

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("尚未配置图床，请先在「图床配置」页面添加配置")]
    NoProfile,
    #[error("文件读取失败 ({path}): {message}")]
    Io { path: String, message: String },
    #[error("压缩失败: {0}")]
    Compress(#[from] rpic_compress::CompressError),
    #[error("{0}")]
    Storage(#[from] StorageError),
    #[error("{0}")]
    Gallery(#[from] GalleryError),
    #[error("下载网络图片失败: {0}")]
    Download(String),
    #[error("导入配置失败: {0}")]
    Import(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadOutcome {
    pub item: GalleryItem,
    pub formatted_link: String,
    pub saved_percent: f64,
    pub was_compression_skipped: bool,
    pub was_deduplicated: bool,
    pub is_hdr_input: bool,
    pub hdr_preserved: bool,
    pub hdr_label: Option<String>,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone)]
pub struct PreparedUpload {
    pub prepared_id: String,
    pub profile: StorageProfile,
    pub settings: AppSettings,
    pub original_name: String,
    pub stem: String,
    pub orig_format_label: String,
    pub thumbnail_bytes: Option<Vec<u8>>,
    pub sha256: String,
    pub compressed: CompressedOutput,
    pub link_format: String,
    pub started_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedUploadInfo {
    pub prepared_id: String,
    pub original_name: String,
    pub original_size: usize,
    pub compressed_size: usize,
    pub original_format: String,
    pub output_format: String,
    pub saved_percent: f64,
    pub width: u32,
    pub height: u32,
    pub is_hdr_input: bool,
    pub hdr_preserved: bool,
    pub hdr_label: Option<String>,
    pub was_deduplicated: bool,
    pub deduplicated_outcome: Option<UploadOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupReport {
    pub profiles_imported: usize,
    pub uploads_imported: usize,
    pub settings_restored: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub pushed_count: usize,
    pub pulled_count: usize,
    pub total_count: usize,
    pub remote_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupBundle {
    version: u32,
    exported_at: String,
    settings: AppSettings,
    profiles: Vec<StorageProfile>,
    uploads: Vec<GalleryItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteGalleryIndex {
    version: u32,
    updated_at: String,
    uploads: Vec<GalleryItem>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RemoteGalleryPayload {
    Wrapped(RemoteGalleryIndex),
    Plain(Vec<GalleryItem>),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressionPreview {
    pub original_size: usize,
    pub compressed_size: usize,
    pub saved_percent: f64,
    pub original_format: String,
    pub output_format: String,
    pub width: u32,
    pub height: u32,
    pub was_skipped: bool,
    pub is_hdr_input: bool,
    pub hdr_preserved: bool,
    pub hdr_label: Option<String>,
}

pub struct RpicCore {
    store: GalleryStore,
}

impl RpicCore {
    pub fn open_default() -> Result<Self, CoreError> {
        Ok(Self {
            store: GalleryStore::open_default()?,
        })
    }

    pub fn open_in(dir: PathBuf, use_keyring: bool) -> Result<Self, CoreError> {
        Ok(Self {
            store: GalleryStore::open_in(dir, use_keyring)?,
        })
    }

    pub fn store(&self) -> &GalleryStore {
        &self.store
    }

    pub fn list_profiles(&self) -> Result<Vec<StorageProfile>, CoreError> {
        Ok(self.store.list_profiles()?)
    }

    pub fn list_profiles_metadata(&self) -> Result<Vec<(StorageProfile, bool)>, CoreError> {
        Ok(self.store.list_profiles_metadata()?)
    }

    pub fn save_profile(&self, profile: StorageProfile) -> Result<StorageProfile, CoreError> {
        let mut p = profile;
        if p.id.trim().is_empty() {
            p.id = Uuid::new_v4().to_string();
        }
        self.store.save_profile(&p)?;
        Ok(p)
    }

    pub fn set_default_profile(&self, id: &str) -> Result<(), CoreError> {
        Ok(self.store.set_default_profile(id)?)
    }

    pub fn delete_profile(&self, id: &str) -> Result<(), CoreError> {
        Ok(self.store.delete_profile(id)?)
    }

    pub async fn test_profile(&self, profile: StorageProfile) -> Result<String, CoreError> {
        let mut resolved = profile;
        if resolved.secret().is_empty() && !resolved.id.is_empty() {
            if let Some(saved) = self.store.get_profile(&resolved.id)? {
                resolved.set_secret(saved.secret().to_owned());
            }
        }
        Ok(test_connection(&resolved).await?)
    }

    pub fn load_settings(&self) -> Result<AppSettings, CoreError> {
        Ok(self.store.load_settings()?)
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), CoreError> {
        Ok(self.store.save_settings(settings)?)
    }

    pub fn query_gallery(&self, query: &GalleryQuery) -> Result<Vec<GalleryItem>, CoreError> {
        Ok(self.store.query_uploads(query)?)
    }

    pub fn gallery_count(&self) -> Result<i64, CoreError> {
        Ok(self.store.count_uploads()?)
    }

    /// Expands a directory or single file path/URI into a flat list of candidate image paths.
    pub fn expand_input_paths(paths_or_uris: &[String]) -> Vec<PathBuf> {
        let mut result = Vec::new();
        for raw in paths_or_uris {
            let p = decode_file_uri_or_path(raw);
            if p.is_dir() {
                collect_images_recursive(&p, &mut result, 3);
            } else if p.is_file() {
                result.push(p);
            }
        }
        result
    }

    fn resolve_profile(&self, profile_id: Option<&str>) -> Result<StorageProfile, CoreError> {
        match profile_id.filter(|s| !s.trim().is_empty()) {
            Some(id) => self.store.get_profile(id)?.ok_or(CoreError::NoProfile),
            None => self.store.get_default_profile()?.ok_or(CoreError::NoProfile),
        }
    }

    /// Phase 1 of two-phase upload for a local file: reads and compresses locally (or returns
    /// deduplicated outcome immediately without uploading).
    pub async fn prepare_upload_file(
        &self,
        path_or_uri: &str,
        profile_id: Option<&str>,
        link_format_override: Option<&str>,
    ) -> Result<(PreparedUploadInfo, Option<PreparedUpload>), CoreError> {
        let path = decode_file_uri_or_path(path_or_uri);
        let bytes = fs::read(&path).map_err(|e| CoreError::Io {
            path: path.display().to_string(),
            message: e.to_string(),
        })?;
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("image")
            .to_owned();
        self.prepare_upload_bytes(bytes, &name, profile_id, link_format_override)
            .await
    }

    /// Phase 1 of two-phase upload for raw bytes: checks SHA-256 deduplication and compresses
    /// locally on Tokio's blocking pool so the caller can inspect metrics or cancel before upload.
    pub async fn prepare_upload_bytes(
        &self,
        raw_bytes: Vec<u8>,
        original_name: &str,
        profile_id: Option<&str>,
        link_format_override: Option<&str>,
    ) -> Result<(PreparedUploadInfo, Option<PreparedUpload>), CoreError> {
        let started_ms = current_time_ms();
        let profile = self.resolve_profile(profile_id)?;
        profile.validate()?;

        let settings = self.store.load_settings()?;
        let ext_hint = Path::new(original_name)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let (orig_ext, orig_format_label, orig_mime) = sniff_format(&raw_bytes, ext_hint);

        let sha256 = sha256_hex(&raw_bytes);
        let stem = Path::new(original_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("image")
            .to_owned();
        let link_format = link_format_override
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&settings.default_link_format)
            .to_owned();

        if settings.deduplicate_by_sha256 {
            if let Some(existing) = self.store.find_upload_by_sha256(&profile.id, &sha256)? {
                let formatted_link = format_link(
                    &link_format,
                    &existing.public_url,
                    &stem,
                    &settings.custom_link_template,
                );
                let saved_percent = if existing.original_size > 0 {
                    ((existing.original_size as f64 - existing.uploaded_size as f64)
                        / existing.original_size as f64)
                        * 100.0
                } else {
                    0.0
                };
                let orig_size = existing.original_size.max(0) as usize;
                let comp_size = existing.uploaded_size.max(0) as usize;
                let orig_fmt = existing.original_format.clone();
                let out_fmt = existing.uploaded_format.clone();
                let width = existing.width.max(0) as u32;
                let height = existing.height.max(0) as u32;
                let outcome = UploadOutcome {
                    item: existing,
                    formatted_link,
                    saved_percent,
                    was_compression_skipped: false,
                    was_deduplicated: true,
                    is_hdr_input: false,
                    hdr_preserved: false,
                    hdr_label: None,
                    elapsed_ms: current_time_ms().saturating_sub(started_ms),
                };
                let info = PreparedUploadInfo {
                    prepared_id: String::new(),
                    original_name: original_name.to_owned(),
                    original_size: orig_size,
                    compressed_size: comp_size,
                    original_format: orig_fmt,
                    output_format: out_fmt,
                    saved_percent,
                    width,
                    height,
                    is_hdr_input: false,
                    hdr_preserved: false,
                    hdr_label: None,
                    was_deduplicated: true,
                    deduplicated_outcome: Some(outcome),
                };
                return Ok((info, None));
            }
        }

        // Zero-copy fast path for video passthrough: avoid cloning tens/hundreds of MB in `compress_image_with_thumbnail`
        let (compressed, thumbnail_bytes) = if is_video_ext(orig_ext) {
            let original_size = raw_bytes.len();
            (
                CompressedOutput {
                    bytes: raw_bytes,
                    extension: orig_ext,
                    format_label: orig_format_label,
                    mime_type: orig_mime,
                    width: 0,
                    height: 0,
                    original_size,
                    compressed_size: original_size,
                    was_skipped: true,
                    is_hdr_input: false,
                    hdr_preserved: false,
                    hdr_label: None,
                },
                None,
            )
        } else {
            let ext_hint_owned = ext_hint.to_owned();
            let compress_opts = settings.compress.clone();

            // Offload CPU-heavy image decode/resize/encode (+ single-pass 320px thumbnail) to Tokio blocking pool
            tokio::task::spawn_blocking(move || {
                compress_image_with_thumbnail(&raw_bytes, &ext_hint_owned, &compress_opts, 320)
            })
            .await
            .map_err(|e| CoreError::Io {
                path: original_name.to_owned(),
                message: format!("后台压缩线程异常: {e}"),
            })??
        };

        let saved_percent = if compressed.original_size > 0 {
            ((compressed.original_size as f64 - compressed.compressed_size as f64)
                / compressed.original_size as f64)
                * 100.0
        } else {
            0.0
        };

        let prepared_id = Uuid::new_v4().to_string();
        let info = PreparedUploadInfo {
            prepared_id: prepared_id.clone(),
            original_name: original_name.to_owned(),
            original_size: compressed.original_size,
            compressed_size: compressed.compressed_size,
            original_format: orig_format_label.to_owned(),
            output_format: compressed.format_label.to_owned(),
            saved_percent,
            width: compressed.width,
            height: compressed.height,
            is_hdr_input: compressed.is_hdr_input,
            hdr_preserved: compressed.hdr_preserved,
            hdr_label: compressed.hdr_label.clone(),
            was_deduplicated: false,
            deduplicated_outcome: None,
        };

        let prepared = PreparedUpload {
            prepared_id,
            profile,
            settings,
            original_name: original_name.to_owned(),
            stem,
            orig_format_label: orig_format_label.to_owned(),
            thumbnail_bytes,
            sha256,
            compressed,
            link_format,
            started_ms,
        };

        Ok((info, Some(prepared)))
    }

    /// Phase 1 of two-phase upload for a remote URL: downloads the remote image and runs local
    /// compression / dedup check.
    pub async fn prepare_upload_url(
        &self,
        url: &str,
        profile_id: Option<&str>,
        link_format_override: Option<&str>,
    ) -> Result<(PreparedUploadInfo, Option<PreparedUpload>), CoreError> {
        let (bytes, filename) = download_remote_image(url).await?;
        self.prepare_upload_bytes(bytes, &filename, profile_id, link_format_override)
            .await
    }

    /// Phase 2 of two-phase upload: uploads the compressed bytes to S3, generates a local
    /// thumbnail, persists the gallery item, and returns the formatted `UploadOutcome`.
    pub async fn commit_prepared_upload(
        &self,
        prepared: PreparedUpload,
    ) -> Result<UploadOutcome, CoreError> {
        let md5 = md5_hex(&prepared.compressed.bytes);
        let uploaded_sha256 = sha256_hex(&prepared.compressed.bytes);
        let hash8 = &prepared.sha256[..prepared.sha256.len().min(8)];
        let object_key = render_path_template(
            &prepared.profile.path_template,
            &prepared.stem,
            prepared.compressed.extension,
            &md5,
            &uploaded_sha256,
            hash8,
        );
        let filename = object_key
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{}.{}" , prepared.stem, prepared.compressed.extension));

        let upload_res = upload_object(
            &prepared.profile,
            UploadRequest {
                key: object_key,
                filename,
                bytes: prepared.compressed.bytes,
                content_type: prepared.compressed.mime_type.to_owned(),
            },
        )
        .await?;
        let object_key = upload_res.object_key;
        let public_url = upload_res.public_url;

        let id = Uuid::new_v4().to_string();

        // Reuse thumbnail produced in Phase 1 (zero second decode of the full image!)
        let (thumb_path, thumb_uri) = match prepared.thumbnail_bytes {
            Some(thumb_bytes) => match self.store.save_thumbnail(&id, &thumb_bytes) {
                Ok((p, u)) => (Some(p), Some(u)),
                Err(_) => (None, None),
            },
            None => (None, None),
        };

        let item = GalleryItem {
            id,
            profile_id: prepared.profile.id.clone(),
            profile_name: prepared.profile.name.clone(),
            object_key,
            public_url: public_url.clone(),
            original_name: prepared.original_name,
            original_format: prepared.orig_format_label,
            original_size: prepared.compressed.original_size as i64,
            uploaded_format: prepared.compressed.format_label.to_owned(),
            uploaded_size: prepared.compressed.compressed_size as i64,
            width: prepared.compressed.width as i64,
            height: prepared.compressed.height as i64,
            thumb_path,
            thumb_uri,
            sha256: prepared.sha256,
            created_at: chrono::Utc::now().to_rfc3339(),
        };

        self.store.insert_upload(&item)?;

        let formatted_link = format_link(
            &prepared.link_format,
            &public_url,
            &prepared.stem,
            &prepared.settings.custom_link_template,
        );

        let saved_percent = if prepared.compressed.original_size > 0 {
            ((prepared.compressed.original_size as f64 - prepared.compressed.compressed_size as f64)
                / prepared.compressed.original_size as f64)
                * 100.0
        } else {
            0.0
        };

        Ok(UploadOutcome {
            item,
            formatted_link,
            saved_percent,
            was_compression_skipped: prepared.compressed.was_skipped,
            was_deduplicated: false,
            is_hdr_input: prepared.compressed.is_hdr_input,
            hdr_preserved: prepared.compressed.hdr_preserved,
            hdr_label: prepared.compressed.hdr_label,
            elapsed_ms: current_time_ms().saturating_sub(prepared.started_ms),
        })
    }

    /// Compresses and uploads a local file (path or `file://` URI) to S3 and saves it in Gallery.
    pub async fn upload_file(
        &self,
        path_or_uri: &str,
        profile_id: Option<&str>,
        link_format_override: Option<&str>,
    ) -> Result<UploadOutcome, CoreError> {
        let (info, prepared) = self
            .prepare_upload_file(path_or_uri, profile_id, link_format_override)
            .await?;
        if let Some(outcome) = info.deduplicated_outcome {
            return Ok(outcome);
        }
        let prepared = prepared.ok_or_else(|| CoreError::Io {
            path: path_or_uri.to_owned(),
            message: "上传准备状态缺失".to_owned(),
        })?;
        self.commit_prepared_upload(prepared).await
    }

    /// Compresses and uploads raw image bytes (e.g. clipboard screenshot) to S3 and saves in Gallery.
    pub async fn upload_bytes(
        &self,
        raw_bytes: Vec<u8>,
        original_name: &str,
        profile_id: Option<&str>,
        link_format_override: Option<&str>,
    ) -> Result<UploadOutcome, CoreError> {
        let (info, prepared) = self
            .prepare_upload_bytes(raw_bytes, original_name, profile_id, link_format_override)
            .await?;
        if let Some(outcome) = info.deduplicated_outcome {
            return Ok(outcome);
        }
        let prepared = prepared.ok_or_else(|| CoreError::Io {
            path: original_name.to_owned(),
            message: "上传准备状态缺失".to_owned(),
        })?;
        self.commit_prepared_upload(prepared).await
    }

    /// Downloads an `http://` or `https://` image (up to 50 MB), derives its filename from the URL
    /// or `Content-Type` header, and runs it through `upload_bytes`.
    pub async fn upload_from_url(
        &self,
        url: &str,
        profile_id: Option<&str>,
        link_format_override: Option<&str>,
    ) -> Result<UploadOutcome, CoreError> {
        let (info, prepared) = self
            .prepare_upload_url(url, profile_id, link_format_override)
            .await?;
        if let Some(outcome) = info.deduplicated_outcome {
            return Ok(outcome);
        }
        let prepared = prepared.ok_or_else(|| CoreError::Download("上传准备状态缺失".to_owned()))?;
        self.commit_prepared_upload(prepared).await
    }

    // ---- Cloud Object Browser ----

    /// Lists folders and objects directly under `prefix` for the given (or default) S3 profile.
    pub async fn list_cloud_objects(
        &self,
        profile_id: Option<&str>,
        prefix: &str,
        limit: usize,
    ) -> Result<Vec<CloudObject>, CoreError> {
        let profile = self.resolve_profile(profile_id)?;
        profile.validate()?;
        Ok(list_objects(&profile, prefix, limit).await?)
    }

    /// Deletes an object directly from the remote S3 bucket.
    pub async fn delete_cloud_object(
        &self,
        profile_id: Option<&str>,
        key: &str,
    ) -> Result<(), CoreError> {
        let profile = self.resolve_profile(profile_id)?;
        profile.validate()?;
        Ok(delete_object(&profile, key).await?)
    }

    /// Imports an existing cloud object into the local Gallery database (deduplicated by
    /// `(profile_id, object_key)`). For non-S3 providers (such as S.EE where `key` is a delete
    /// hash rather than a path), pass `public_url_override` so the stored URL is accurate.
    pub async fn sync_cloud_object_to_gallery(
        &self,
        profile_id: Option<&str>,
        key: &str,
        size: u64,
        public_url_override: Option<&str>,
    ) -> Result<GalleryItem, CoreError> {
        let profile = self.resolve_profile(profile_id)?;
        let clean_key = key.trim().trim_start_matches('/');
        if clean_key.is_empty() {
            return Err(CoreError::Storage(StorageError::InvalidConfig(
                "对象路径不能为空".to_owned(),
            )));
        }

        if let Some(existing) = self
            .store
            .find_upload_by_object_key(&profile.id, clean_key)?
        {
            return Ok(existing);
        }

        let public_url = public_url_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| build_public_url(&profile, clean_key));
        let original_name = clean_key
            .rsplit('/')
            .find(|s| !s.is_empty())
            .map(percent_decode)
            .unwrap_or_else(|| clean_key.to_owned());
        let format_label = infer_format_label_from_filename(
            public_url
                .split(['?', '#'])
                .next()
                .unwrap_or(&original_name),
        );

        let item = GalleryItem {
            id: Uuid::new_v4().to_string(),
            profile_id: profile.id.clone(),
            profile_name: profile.name.clone(),
            object_key: clean_key.to_owned(),
            public_url,
            original_name,
            original_format: format_label.clone(),
            original_size: size as i64,
            uploaded_format: format_label,
            uploaded_size: size as i64,
            width: 0,
            height: 0,
            thumb_path: None,
            thumb_uri: None,
            sha256: String::new(),
            created_at: chrono::Utc::now().to_rfc3339(),
        };

        let inserted = self.store.upsert_upload_if_missing(&item)?;
        if !inserted {
            if let Some(existing) = self
                .store
                .find_upload_by_object_key(&profile.id, clean_key)?
            {
                return Ok(existing);
            }
        }
        Ok(item)
    }

    // ---- Backup / Restore & S3 Gallery Cloud Sync ----

    /// Exports settings, S3 profiles (with optional secrets stripping), and all gallery records
    /// to a portable JSON backup bundle.
    pub fn export_backup(
        &self,
        file_path: &str,
        include_secrets: bool,
    ) -> Result<BackupReport, CoreError> {
        let path = decode_file_uri_or_path(file_path);
        let settings = self.store.load_settings()?;
        let mut profiles = self.store.list_profiles()?;
        if !include_secrets {
            for p in &mut profiles {
                p.clear_secret();
            }
        }
        let mut uploads = self.store.list_all_uploads()?;
        for item in &mut uploads {
            item.thumb_path = None;
            item.thumb_uri = None;
        }

        let profiles_count = profiles.len();
        let uploads_count = uploads.len();

        let bundle = BackupBundle {
            version: 1,
            exported_at: chrono::Utc::now().to_rfc3339(),
            settings,
            profiles,
            uploads,
        };

        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| CoreError::Io {
                    path: parent.display().to_string(),
                    message: e.to_string(),
                })?;
            }
        }

        let json = serde_json::to_string_pretty(&bundle)
            .map_err(|e| CoreError::Import(format!("序列化备份数据失败: {e}")))?;
        fs::write(&path, json).map_err(|e| CoreError::Io {
            path: path.display().to_string(),
            message: e.to_string(),
        })?;

        Ok(BackupReport {
            profiles_imported: profiles_count,
            uploads_imported: uploads_count,
            settings_restored: true,
        })
    }

    /// Restores settings, profiles (preserving existing stored secrets when imported profile
    /// omits `secretAccessKey` for the same `id`), and merges uploads in a single transaction
    /// via `upsert_uploads_batch`.
    pub fn import_backup(&self, file_path: &str) -> Result<BackupReport, CoreError> {
        let path = decode_file_uri_or_path(file_path);
        let raw = fs::read_to_string(&path).map_err(|e| {
            CoreError::Import(format!("无法读取备份文件 ({}): {e}", path.display()))
        })?;
        let bundle: BackupBundle = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| CoreError::Import(format!("备份文件 JSON 格式无效: {e}")))?;

        self.store.save_settings(&bundle.settings)?;

        let mut profiles_imported = 0usize;
        for mut profile in bundle.profiles {
            if profile.secret().trim().is_empty() && !profile.id.trim().is_empty() {
                if let Some(existing) = self.store.get_profile(&profile.id)? {
                    let existing_secret = existing.secret();
                    if !existing_secret.is_empty() {
                        profile.set_secret(existing_secret.to_owned());
                    }
                }
            }
            self.save_profile(profile)?;
            profiles_imported += 1;
        }

        let mut uploads = bundle.uploads;
        for item in &mut uploads {
            item.thumb_path = None;
            item.thumb_uri = None;
        }
        let uploads_imported = self.store.upsert_uploads_batch(&uploads)?;

        Ok(BackupReport {
            profiles_imported,
            uploads_imported,
            settings_restored: true,
        })
    }

    /// Two-way merges local Gallery items with `.rpic-sync/gallery-index.json` stored on S3.
    pub async fn sync_gallery_with_s3(
        &self,
        profile_id: Option<&str>,
    ) -> Result<SyncReport, CoreError> {
        let profile = self.resolve_profile(profile_id)?;
        profile.validate()?;
        if !profile.capabilities().can_sync_index {
            return Err(CoreError::Storage(StorageError::Unsupported(
                "当前默认图床不支持云端索引同步，请切换到 S3 / WebDAV / GitHub 图床后再试".into(),
            )));
        }

        let remote_bytes = get_object_bytes(&profile, REMOTE_GALLERY_SYNC_KEY).await?;
        let mut remote_items: Vec<GalleryItem> = match remote_bytes {
            Some(bytes) if !bytes.is_empty() => {
                let payload: RemoteGalleryPayload = serde_json::from_slice(&bytes)
                    .map_err(|e| CoreError::Import(format!("云端相册索引格式无效: {e}")))?;
                match payload {
                    RemoteGalleryPayload::Wrapped(idx) => idx.uploads,
                    RemoteGalleryPayload::Plain(list) => list,
                }
            }
            _ => Vec::new(),
        };

        let mut remote_ids: HashSet<String> = HashSet::with_capacity(remote_items.len());
        let mut remote_keys: HashSet<(String, String)> = HashSet::with_capacity(remote_items.len());

        for remote_item in &mut remote_items {
            remote_ids.insert(remote_item.id.clone());
            remote_keys.insert((
                remote_item.profile_id.clone(),
                remote_item.object_key.clone(),
            ));
            remote_item.thumb_path = None;
            remote_item.thumb_uri = None;
        }
        let pulled_count = self.store.upsert_uploads_batch(&remote_items)?;

        let all_local = self.store.list_all_uploads()?;
        let mut merged = Vec::with_capacity(all_local.len());
        let mut seen_ids: HashSet<String> = HashSet::with_capacity(all_local.len());
        let mut seen_keys: HashSet<(String, String)> = HashSet::with_capacity(all_local.len());
        let mut pushed_count = 0usize;

        for mut item in all_local {
            let key_pair = (item.profile_id.clone(), item.object_key.clone());
            if !seen_ids.insert(item.id.clone()) || !seen_keys.insert(key_pair.clone()) {
                continue;
            }
            if !remote_ids.contains(&item.id) && !remote_keys.contains(&key_pair) {
                pushed_count += 1;
            }
            item.thumb_path = None;
            item.thumb_uri = None;
            merged.push(item);
        }

        let total_count = merged.len();
        let index = RemoteGalleryIndex {
            version: 1,
            updated_at: chrono::Utc::now().to_rfc3339(),
            uploads: merged,
        };
        let payload_bytes = serde_json::to_vec(&index)
            .map_err(|e| CoreError::Import(format!("序列化云端同步索引失败: {e}")))?;

        let mut sync_profile = profile;
        if let Some(s3) = sync_profile.s3.as_mut() {
            s3.cache_control = "no-cache".to_owned();
        }
        put_object(
            &sync_profile,
            REMOTE_GALLERY_SYNC_KEY,
            payload_bytes,
            "application/json",
        )
        .await?;

        Ok(SyncReport {
            pushed_count,
            pulled_count,
            total_count,
            remote_key: REMOTE_GALLERY_SYNC_KEY.to_owned(),
        })
    }

    /// Imports S3-compatible profiles from a PicList or PicGo `data.json` file path or raw JSON text.
    /// Supports `picBed` entries (`aws-s3`, `s3`, `aws-s3-plist`, `aliyun`, `tcyun`, `qiniu`) as well
    /// as PicList's `uploader.<type>.configList[]` arrays.
    pub fn import_piclist_config(&self, path_or_json: &str) -> Result<Vec<StorageProfile>, CoreError> {
        let trimmed = path_or_json.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() {
            return Err(CoreError::Import(
                "请提供 PicList / PicGo 配置文件路径或 JSON 内容".to_owned(),
            ));
        }

        let raw_json = if trimmed.starts_with('{') {
            trimmed.to_owned()
        } else {
            let path = decode_file_uri_or_path(trimmed);
            fs::read_to_string(&path).map_err(|e| {
                CoreError::Import(format!("无法读取配置文件 ({}): {e}", path.display()))
            })?
        };

        let parsed = parse_piclist_profiles(raw_json.trim_start_matches('\u{feff}'))?;
        if parsed.is_empty() {
            return Err(CoreError::Import(
                "未在配置中找到有效的 S3 / OSS / COS / 七牛云图床配置（请确认 Bucket 与密钥已填写）"
                    .to_owned(),
            ));
        }

        let mut saved = Vec::with_capacity(parsed.len());
        for profile in parsed {
            saved.push(self.save_profile(profile.into())?);
        }
        Ok(saved)
    }

    /// Deletes a Gallery item locally and optionally removes the corresponding S3 object.
    pub async fn delete_gallery_item(
        &self,
        id: &str,
        delete_remote: bool,
    ) -> Result<GalleryItem, CoreError> {
        let item = self
            .store
            .get_upload(id)?
            .ok_or_else(|| CoreError::Gallery(GalleryError::NotFound(id.to_owned())))?;

        if delete_remote {
            if let Some(profile) = self.store.get_profile(&item.profile_id)? {
                delete_object(&profile, &item.object_key).await?;
            }
        }
        Ok(self.store.delete_upload(id)?)
    }

    /// Runs local compression only (without uploading) for testing/previewing compression savings.
    pub fn preview_compression(
        bytes: &[u8],
        ext_hint: &str,
        opts: &CompressOptions,
    ) -> Result<CompressionPreview, CoreError> {
        let (_, orig_fmt, _) = sniff_format(bytes, ext_hint);
        let out = compress_image(bytes, ext_hint, opts)?;
        let saved_percent = if out.original_size > 0 {
            ((out.original_size as f64 - out.compressed_size as f64) / out.original_size as f64)
                * 100.0
        } else {
            0.0
        };
        Ok(CompressionPreview {
            original_size: out.original_size,
            compressed_size: out.compressed_size,
            saved_percent,
            original_format: orig_fmt.to_owned(),
            output_format: out.format_label.to_owned(),
            width: out.width,
            height: out.height,
            was_skipped: out.was_skipped,
            is_hdr_input: out.is_hdr_input,
            hdr_preserved: out.hdr_preserved,
            hdr_label: out.hdr_label,
        })
    }
}

pub fn render_path_template(
    template: &str,
    filename_stem: &str,
    ext: &str,
    md5_hex: &str,
    sha256_hex: &str,
    hash8: &str,
) -> String {
    let tpl = if template.trim().is_empty() {
        rpic_storage::default_path_template()
    } else {
        template.trim().to_owned()
    };
    let now = Local::now();
    let year = now.format("%Y").to_string();
    let month = now.format("%m").to_string();
    let day = now.format("%d").to_string();
    let ts = now.timestamp().to_string();
    let safe_name = sanitize_filename(filename_stem);
    let uuid_short = Uuid::new_v4().simple().to_string();
    let md5_16 = &md5_hex[..md5_hex.len().min(16)];
    let sha256_32 = &sha256_hex[..sha256_hex.len().min(32)];
    let sha256_16 = &sha256_hex[..sha256_hex.len().min(16)];
    let clean_ext = ext.trim_start_matches('.');

    tpl.replace("{year}", &year)
        .replace("{YYYY}", &year)
        .replace("{month}", &month)
        .replace("{MM}", &month)
        .replace("{day}", &day)
        .replace("{DD}", &day)
        .replace("{timestamp}", &ts)
        .replace("{uuid}", &uuid_short)
        .replace("{md5}", md5_hex)
        .replace("{MD5}", md5_hex)
        .replace("{md5_16}", md5_16)
        .replace("{MD5_16}", md5_16)
        .replace("{sha256}", sha256_hex)
        .replace("{SHA256}", sha256_hex)
        .replace("{sha256_32}", sha256_32)
        .replace("{SHA256_32}", sha256_32)
        .replace("{sha256_16}", sha256_16)
        .replace("{SHA256_16}", sha256_16)
        .replace("{hash8}", hash8)
        .replace("{filename}", &safe_name)
        .replace("{ext}", clean_ext)
        .trim_start_matches('/')
        .to_owned()
}

fn current_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

static REMOTE_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn remote_http_client() -> Result<&'static reqwest::Client, CoreError> {
    if let Some(client) = REMOTE_HTTP_CLIENT.get() {
        return Ok(client);
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("Rpic/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| CoreError::Download(format!("初始化 HTTP 客户端失败: {e}")))?;
    let _ = REMOTE_HTTP_CLIENT.set(client);
    Ok(REMOTE_HTTP_CLIENT
        .get()
        .expect("remote HTTP client initialized"))
}

fn is_rejected_remote_content_type(content_type: &str) -> bool {
    let media_type = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        media_type.as_str(),
        "text/html"
            | "application/xhtml+xml"
            | "application/json"
            | "text/plain"
            | "text/css"
            | "application/javascript"
            | "text/javascript"
    )
}

async fn download_remote_image(url: &str) -> Result<(Vec<u8>, String), CoreError> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(CoreError::Download(
            "仅支持 http:// 或 https:// 图片链接".to_owned(),
        ));
    }

    let client = remote_http_client()?;

    let mut resp = client
        .get(trimmed)
        .send()
        .await
        .map_err(|e| CoreError::Download(format!("请求失败: {e}")))?;

    if !resp.status().is_success() {
        return Err(CoreError::Download(format!(
            "服务器返回异常状态码: {}",
            resp.status()
        )));
    }

    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_owned());

    if let Some(ref ct) = content_type
        && is_rejected_remote_content_type(ct)
    {
        let media_type = ct.split(';').next().unwrap_or(ct).trim();
        return Err(CoreError::Download(format!(
            "远程链接返回的不是图片或视频内容（Content-Type: {media_type}）"
        )));
    }

    if let Some(len) = resp.content_length() {
        if len > MAX_REMOTE_IMAGE_BYTES as u64 {
            return Err(CoreError::Download(format!(
                "远程图片体积超过 50 MB 上限（{:.1} MB）",
                len as f64 / (1024.0 * 1024.0)
            )));
        }
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| CoreError::Download(format!("读取响应内容失败: {e}")))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_REMOTE_IMAGE_BYTES {
            return Err(CoreError::Download(
                "远程图片体积超过 50 MB 上限".to_owned(),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }

    if bytes.is_empty() {
        return Err(CoreError::Download("下载到的图片内容为空".to_owned()));
    }

    let filename = derive_filename_from_url(trimmed, content_type.as_deref(), &bytes);
    Ok((bytes, filename))
}

fn infer_format_label_from_filename(name: &str) -> String {
    let ext = Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "PNG".to_owned(),
        "jpg" | "jpeg" => "JPEG".to_owned(),
        "webp" => "WebP".to_owned(),
        "avif" => "AVIF".to_owned(),
        "gif" => "GIF".to_owned(),
        "svg" => "SVG".to_owned(),
        "bmp" => "BMP".to_owned(),
        "tif" | "tiff" => "TIFF".to_owned(),
        "ico" => "ICO".to_owned(),
        "heic" | "heif" => "HEIC".to_owned(),
        "mp4" => "MP4".to_owned(),
        "mov" => "MOV".to_owned(),
        "webm" => "WebM".to_owned(),
        "m4v" => "M4V".to_owned(),
        "mkv" => "MKV".to_owned(),
        "avi" => "AVI".to_owned(),
        "" => "FILE".to_owned(),
        other => other.to_ascii_uppercase(),
    }
}

pub fn format_link(format: &str, url: &str, alt: &str, custom_template: &str) -> String {
    match format {
        "markdown" => format!("![{alt}]({url})"),
        "html" => format!("<img src=\"{url}\" alt=\"{alt}\" />"),
        "ubb" => format!("[IMG]{url}[/IMG]"),
        "custom" => {
            if custom_template.trim().is_empty() {
                url.to_owned()
            } else {
                custom_template
                    .replace("{url}", url)
                    .replace("{alt}", alt)
                    .replace("{name}", alt)
            }
        }
        _ => url.to_owned(),
    }
}

pub fn decode_file_uri_or_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("file://") {
        let decoded = percent_decode(rest);
        if cfg!(windows) {
            let stripped = decoded.strip_prefix('/').unwrap_or(&decoded);
            if stripped.len() >= 2 && stripped.as_bytes()[1] == b':' {
                return PathBuf::from(stripped.replace('/', "\\"));
            }
            if !decoded.starts_with('/') {
                return PathBuf::from(format!("\\\\{}", decoded.replace('/', "\\")));
            }
        }
        return PathBuf::from(decoded);
    }
    PathBuf::from(trimmed)
}

fn sanitize_filename(stem: &str) -> String {
    let cleaned: String = stem
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "image".to_owned()
    } else {
        trimmed.chars().take(64).collect()
    }
}

fn collect_images_recursive(dir: &Path, out: &mut Vec<PathBuf>, max_depth: usize) {
    if max_depth == 0 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_images_recursive(&path, out, max_depth - 1);
        } else if is_image_extension(&path) {
            out.push(path);
        }
    }
}

pub(crate) fn is_image_extension(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "webp"
            | "avif"
            | "gif"
            | "svg"
            | "bmp"
            | "tiff"
            | "tif"
            | "ico"
            | "heic"
            | "heif"
            | "mp4"
            | "mov"
            | "webm"
            | "m4v"
            | "mkv"
            | "avi"
    )
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn md5_hex(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn extension_from_content_type(content_type: Option<&str>) -> Option<&'static str> {
    let ct = content_type?.split(';').next()?.trim().to_ascii_lowercase();
    match ct.as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/avif" => Some("avif"),
        "image/gif" => Some("gif"),
        "image/svg+xml" => Some("svg"),
        "image/bmp" | "image/x-ms-bmp" => Some("bmp"),
        "image/tiff" => Some("tiff"),
        "image/x-icon" | "image/vnd.microsoft.icon" => Some("ico"),
        "video/mp4" => Some("mp4"),
        "video/quicktime" => Some("mov"),
        "video/webm" => Some("webm"),
        "video/x-m4v" => Some("m4v"),
        "video/x-matroska" => Some("mkv"),
        "video/x-msvideo" => Some("avi"),
        _ => None,
    }
}

fn extension_from_sniff_label(label: &str) -> &'static str {
    match label.to_ascii_lowercase().as_str() {
        "png" => "png",
        "jpeg" | "jpg" => "jpg",
        "webp" => "webp",
        "avif" => "avif",
        "gif" => "gif",
        "svg" => "svg",
        "bmp" => "bmp",
        "tiff" => "tiff",
        "ico" => "ico",
        "mp4" => "mp4",
        "mov" => "mov",
        "webm" => "webm",
        "m4v" => "m4v",
        "mkv" => "mkv",
        "avi" => "avi",
        _ => "png",
    }
}

fn derive_filename_from_url(url: &str, content_type: Option<&str>, bytes: &[u8]) -> String {
    let without_query = url
        .split('#')
        .next()
        .unwrap_or(url)
        .split('?')
        .next()
        .unwrap_or(url);

    // Strip `scheme://host` so we only inspect the path component
    let path_part = without_query
        .find("://")
        .and_then(|i| without_query[i + 3..].find('/').map(|j| &without_query[i + 3 + j..]))
        .unwrap_or("");

    let last_seg = path_part
        .rsplit('/')
        .find(|s| !s.is_empty())
        .map(percent_decode)
        .unwrap_or_default();

    let known_exts = [
        "png", "jpg", "jpeg", "webp", "avif", "gif", "svg", "bmp", "tiff", "tif", "ico",
        "mp4", "mov", "webm", "m4v", "mkv", "avi",
    ];

    if !last_seg.is_empty() {
        let p = Path::new(&last_seg);
        if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
            let ext_low = ext.to_ascii_lowercase();
            if known_exts.contains(&ext_low.as_str()) {
                let stem = p
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .map(sanitize_filename)
                    .unwrap_or_else(|| "web-image".to_owned());
                return format!("{stem}.{ext_low}");
            }
        }
    }

    let fallback_ext = extension_from_content_type(content_type).unwrap_or_else(|| {
        let (_, label, _) = sniff_format(bytes, "");
        extension_from_sniff_label(label)
    });

    let stem = if last_seg.is_empty() {
        "web-image".to_owned()
    } else {
        let raw_stem = Path::new(&last_seg)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&last_seg);
        sanitize_filename(raw_stem)
    };

    format!("{stem}.{fallback_ext}")
}

const PICLIST_SUPPORTED_TYPES: &[&str] = &[
    "aws-s3",
    "s3",
    "aws-s3-plist",
    "aliyun",
    "tcyun",
    "qiniu",
];

fn parse_piclist_profiles(raw_json: &str) -> Result<Vec<S3Profile>, CoreError> {
    let root: Value = serde_json::from_str(raw_json)
        .map_err(|e| CoreError::Import(format!("JSON 解析失败: {e}")))?;
    let Some(root_obj) = root.as_object() else {
        return Err(CoreError::Import("配置文件根节点必须是 JSON 对象".to_owned()));
    };

    let mut profiles = Vec::new();
    let mut seen_keys: HashSet<(String, String, String)> = HashSet::new();

    let mut push_unique = |profile: S3Profile| {
        let dedup_key = (
            profile.endpoint.trim().trim_end_matches('/').to_ascii_lowercase(),
            profile.bucket.trim().to_owned(),
            profile.access_key_id.trim().to_owned(),
        );
        if seen_keys.insert(dedup_key) {
            profiles.push(profile);
        }
    };

    // 1. PicList multi-config arrays: `uploader.<type>.configList[]`
    //    (also check `picBed.uploader.<type>.configList[]` if an object)
    let uploader_containers: Vec<&Map<String, Value>> = [
        root_obj.get("uploader").and_then(Value::as_object),
        root_obj
            .get("picBed")
            .and_then(Value::as_object)
            .and_then(|pb| pb.get("uploader"))
            .and_then(Value::as_object),
    ]
    .into_iter()
    .flatten()
    .collect();

    for uploader_map in uploader_containers {
        for &kind in PICLIST_SUPPORTED_TYPES {
            if let Some(list) = uploader_map
                .get(kind)
                .and_then(Value::as_object)
                .and_then(|u| u.get("configList"))
                .and_then(Value::as_array)
            {
                for entry in list {
                    if let Some(obj) = entry.as_object() {
                        if let Some(profile) = map_piclist_entry(kind, obj) {
                            push_unique(profile);
                        }
                    }
                }
            }
        }
    }

    // 2. Classic PicGo / PicList active entries: `picBed.<type>`
    if let Some(pic_bed) = root_obj.get("picBed").and_then(Value::as_object) {
        for &kind in PICLIST_SUPPORTED_TYPES {
            if let Some(obj) = pic_bed.get(kind).and_then(Value::as_object) {
                if let Some(profile) = map_piclist_entry(kind, obj) {
                    push_unique(profile);
                }
            }
        }
    }

    Ok(profiles)
}

fn json_str<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> String {
    for &k in keys {
        if let Some(v) = obj.get(k) {
            if let Some(s) = v.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    return t.to_owned();
                }
            } else if let Some(n) = v.as_i64() {
                return n.to_string();
            } else if let Some(n) = v.as_u64() {
                return n.to_string();
            }
        }
    }
    String::new()
}

fn json_bool(obj: &Map<String, Value>, keys: &[&str], default: bool) -> bool {
    for &k in keys {
        if let Some(v) = obj.get(k) {
            if let Some(b) = v.as_bool() {
                return b;
            }
            if let Some(s) = v.as_str() {
                let low = s.trim().to_ascii_lowercase();
                if matches!(low.as_str(), "true" | "1" | "yes") {
                    return true;
                }
                if matches!(low.as_str(), "false" | "0" | "no") {
                    return false;
                }
            }
        }
    }
    default
}

fn ensure_http_scheme(url: &str) -> String {
    let t = url.trim().trim_end_matches('/');
    if t.is_empty() {
        return String::new();
    }
    if t.starts_with("http://") || t.starts_with("https://") {
        t.to_owned()
    } else {
        format!("https://{t}")
    }
}

fn convert_piclist_path_template(raw: &str) -> String {
    let trimmed = raw.trim().trim_start_matches('/');
    if trimmed.is_empty() {
        return rpic_storage::default_path_template();
    }

    let converted = trimmed
        .replace("{fullName}", "{filename}.{ext}")
        .replace("{fileName}", "{filename}")
        .replace("{extName}", "{ext}")
        .replace("{md5-16}", "{md5_16}")
        .replace("{sha256-n}", "{sha256_16}")
        .replace("{rand:6}", "{hash8}")
        .replace("{rand:8}", "{hash8}");

    if converted.contains("{filename}")
        || converted.contains("{ext}")
        || converted.contains("{uuid}")
        || converted.contains("{md5}")
        || converted.contains("{md5_16}")
        || converted.contains("{sha256}")
        || converted.contains("{sha256_16}")
        || converted.contains("{sha256_32}")
    {
        converted
    } else {
        let prefix = converted.trim_end_matches('/');
        format!("{prefix}/{{year}}/{{month}}/{{day}}/{{md5}}.{{ext}}")
    }
}

fn map_qiniu_area_to_region(area: &str) -> String {
    match area.trim().to_ascii_lowercase().as_str() {
        "" | "z0" | "ecn" => "cn-east-1".to_owned(),
        "z1" | "ncn" => "cn-north-1".to_owned(),
        "z2" | "scn" => "cn-south-1".to_owned(),
        "na0" | "na" => "us-north-1".to_owned(),
        "as0" | "ap-southeast-1" => "ap-southeast-1".to_owned(),
        "cn-east-2" => "cn-east-2".to_owned(),
        other => other.to_owned(),
    }
}

fn map_piclist_entry(kind: &str, obj: &Map<String, Value>) -> Option<S3Profile> {
    let config_name = json_str(obj, &["_configName", "configName", "name"]);

    let profile = match kind {
        "aws-s3" | "s3" | "aws-s3-plist" => {
            let bucket = json_str(obj, &["bucketName", "bucket"]);
            let access_key_id = json_str(obj, &["accessKeyID", "accessKeyId", "accessKey"]);
            let secret_access_key = json_str(obj, &["secretAccessKey", "secretKey"]);
            if bucket.is_empty() || access_key_id.is_empty() || secret_access_key.is_empty() {
                return None;
            }
            let raw_endpoint = json_str(obj, &["endpoint", "customEndpoint"]);
            let mut region = json_str(obj, &["region"]);
            if region.is_empty() {
                if raw_endpoint.to_ascii_lowercase().contains("r2.cloudflarestorage.com") {
                    region = "auto".to_owned();
                } else {
                    region = "us-east-1".to_owned();
                }
            }
            let endpoint = if raw_endpoint.is_empty() {
                format!("https://s3.{region}.amazonaws.com")
            } else {
                ensure_http_scheme(&raw_endpoint)
            };
            let force_path_style =
                json_bool(obj, &["forcePathStyle", "pathStyleAccess"], false);
            let custom_domain = json_str(obj, &["urlPrefix", "customUrl", "customDomain"]);
            let upload_path = json_str(obj, &["uploadPath", "path"]);
            let url_suffix = json_str(obj, &["urlSuffix", "options"]);
            let name = if config_name.is_empty() {
                format!("PicList S3 ({bucket})")
            } else {
                config_name
            };

            S3Profile {
                id: String::new(),
                name,
                endpoint,
                region,
                bucket,
                access_key_id,
                secret_access_key,
                force_path_style,
                custom_domain,
                path_template: convert_piclist_path_template(&upload_path),
                url_suffix,
                cache_control: rpic_storage::default_cache_control(),
                is_default: false,
            }
        }
        "aliyun" => {
            let bucket = json_str(obj, &["bucket", "bucketName"]);
            let access_key_id = json_str(obj, &["accessKeyId", "accessKeyID"]);
            let secret_access_key = json_str(obj, &["accessKeySecret", "secretAccessKey"]);
            if bucket.is_empty() || access_key_id.is_empty() || secret_access_key.is_empty() {
                return None;
            }
            let raw_area = json_str(obj, &["area", "region"]);
            let region = if raw_area.is_empty() {
                "oss-cn-hangzhou".to_owned()
            } else {
                raw_area
            };
            let raw_endpoint = json_str(obj, &["endpoint"]);
            let endpoint = if raw_endpoint.is_empty() {
                let host = if region.starts_with("oss-") {
                    format!("{region}.aliyuncs.com")
                } else {
                    format!("oss-{region}.aliyuncs.com")
                };
                format!("https://{host}")
            } else {
                ensure_http_scheme(&raw_endpoint)
            };
            let custom_domain = json_str(obj, &["customUrl", "customDomain"]);
            let path = json_str(obj, &["path", "uploadPath"]);
            let url_suffix = json_str(obj, &["options", "urlSuffix"]);
            let name = if config_name.is_empty() {
                format!("阿里云 OSS ({bucket})")
            } else {
                config_name
            };

            S3Profile {
                id: String::new(),
                name,
                endpoint,
                region,
                bucket,
                access_key_id,
                secret_access_key,
                force_path_style: false,
                custom_domain,
                path_template: convert_piclist_path_template(&path),
                url_suffix,
                cache_control: rpic_storage::default_cache_control(),
                is_default: false,
            }
        }
        "tcyun" => {
            let mut bucket = json_str(obj, &["bucket", "bucketName"]);
            let app_id = json_str(obj, &["appId"]);
            if !bucket.is_empty() && !app_id.is_empty() && !bucket.ends_with(&format!("-{app_id}")) {
                bucket = format!("{bucket}-{app_id}");
            }
            let access_key_id = json_str(obj, &["secretId", "accessKeyId"]);
            let secret_access_key = json_str(obj, &["secretKey", "secretAccessKey"]);
            if bucket.is_empty() || access_key_id.is_empty() || secret_access_key.is_empty() {
                return None;
            }
            let raw_area = json_str(obj, &["area", "region"]);
            let region = if raw_area.is_empty() {
                "ap-shanghai".to_owned()
            } else {
                raw_area
            };
            let raw_endpoint = json_str(obj, &["endpoint"]);
            let endpoint = if raw_endpoint.is_empty() {
                format!("https://cos.{region}.myqcloud.com")
            } else {
                ensure_http_scheme(&raw_endpoint)
            };
            let custom_domain = json_str(obj, &["customUrl", "customDomain"]);
            let path = json_str(obj, &["path", "uploadPath"]);
            let url_suffix = json_str(obj, &["options", "urlSuffix"]);
            let name = if config_name.is_empty() {
                format!("腾讯云 COS ({bucket})")
            } else {
                config_name
            };

            S3Profile {
                id: String::new(),
                name,
                endpoint,
                region,
                bucket,
                access_key_id,
                secret_access_key,
                force_path_style: false,
                custom_domain,
                path_template: convert_piclist_path_template(&path),
                url_suffix,
                cache_control: rpic_storage::default_cache_control(),
                is_default: false,
            }
        }
        "qiniu" => {
            let bucket = json_str(obj, &["bucket", "bucketName"]);
            let access_key_id = json_str(obj, &["accessKey", "accessKeyId"]);
            let secret_access_key = json_str(obj, &["secretKey", "secretAccessKey"]);
            if bucket.is_empty() || access_key_id.is_empty() || secret_access_key.is_empty() {
                return None;
            }
            let raw_area = json_str(obj, &["area", "region"]);
            let region = map_qiniu_area_to_region(&raw_area);
            let raw_endpoint = json_str(obj, &["endpoint"]);
            let endpoint = if raw_endpoint.is_empty() {
                format!("https://s3.{region}.qiniucs.com")
            } else {
                ensure_http_scheme(&raw_endpoint)
            };
            let custom_domain = json_str(obj, &["url", "customUrl", "customDomain"]);
            let path = json_str(obj, &["path", "uploadPath"]);
            let url_suffix = json_str(obj, &["options", "urlSuffix"]);
            let name = if config_name.is_empty() {
                format!("七牛云 Kodo ({bucket})")
            } else {
                config_name
            };

            S3Profile {
                id: String::new(),
                name,
                endpoint,
                region,
                bucket,
                access_key_id,
                secret_access_key,
                force_path_style: false,
                custom_domain,
                path_template: convert_piclist_path_template(&path),
                url_suffix,
                cache_control: rpic_storage::default_cache_control(),
                is_default: false,
            }
        }
        _ => return None,
    };

    Some(profile)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_path_template_cleanly() {
        let md5 = "d41d8cd98f00b204e9800998ecf8427e";
        let sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        // Default YYYY/MM/DD/MD5.ext (no original filename kept)
        let default_key = render_path_template(
            "",
            "CafeStella_screenshot_2025",
            "avif",
            md5,
            sha256,
            "a1b2c3d4",
        );
        assert!(default_key.ends_with("/d41d8cd98f00b204e9800998ecf8427e.avif"));
        assert!(!default_key.contains("CafeStella"));

        // Uppercase alias support {YYYY}/{MM}/{DD}/{MD5}.{ext}
        let upper_key = render_path_template(
            "{YYYY}/{MM}/{DD}/{MD5}.{ext}",
            "ignored",
            "webp",
            md5,
            sha256,
            "a1b2c3d4",
        );
        assert_eq!(upper_key.split('/').count(), 4);
        assert!(upper_key.ends_with("/d41d8cd98f00b204e9800998ecf8427e.webp"));

        // Explicit custom template with filename
        let custom_key = render_path_template(
            "img/{year}/{month}/{hash8}_{filename}.{ext}",
            "my photo (1)",
            "webp",
            md5,
            sha256,
            "a1b2c3d4",
        );
        assert!(custom_key.starts_with("img/"));
        assert!(custom_key.ends_with("/a1b2c3d4_my_photo__1.webp"));
    }

    #[test]
    fn renders_sha256_path_template_tokens() {
        let md5 = "d41d8cd98f00b204e9800998ecf8427e";
        let sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

        let k_full = render_path_template("{year}/{sha256}.{ext}", "img", "webp", md5, sha256, "a1b2c3d4");
        assert!(k_full.ends_with(&format!("/{sha256}.webp")));

        let k_upper = render_path_template("{SHA256}.{ext}", "img", "avif", md5, sha256, "a1b2c3d4");
        assert_eq!(k_upper, format!("{sha256}.avif"));

        let k_32 = render_path_template("p/{sha256_32}/{SHA256_32}.{ext}", "img", "png", md5, sha256, "a1b2c3d4");
        assert_eq!(k_32, format!("p/{}/{}.png", &sha256[..32], &sha256[..32]));

        let k_16 = render_path_template("{sha256_16}-{SHA256_16}.{ext}", "img", "jpg", md5, sha256, "a1b2c3d4");
        assert_eq!(k_16, format!("{}-{}.jpg", &sha256[..16], &sha256[..16]));
    }

    #[test]
    fn formats_all_link_types() {
        let u = "https://cdn.example.com/a.webp";
        assert_eq!(format_link("markdown", u, "pic", ""), "![pic](https://cdn.example.com/a.webp)");
        assert_eq!(format_link("url", u, "pic", ""), u);
        assert_eq!(format_link("html", u, "pic", ""), "<img src=\"https://cdn.example.com/a.webp\" alt=\"pic\" />");
        assert_eq!(format_link("ubb", u, "pic", ""), "[IMG]https://cdn.example.com/a.webp[/IMG]");
        assert_eq!(format_link("custom", u, "pic", "[[{url}|{alt}]]"), "[[https://cdn.example.com/a.webp|pic]]");
    }

    #[tokio::test]
    async fn upload_bytes_deduplicates_by_sha256_when_enabled() {
        let dir = std::env::temp_dir().join(format!(
            "rpic-core-dedup-{}",
            Uuid::new_v4()
        ));
        let core = RpicCore::open_in(dir.clone(), false).unwrap();

        let profile = core
            .save_profile(
                S3Profile {
                    id: "p-dedup".into(),
                    name: "Test R2".into(),
                    endpoint: "https://acc.r2.cloudflarestorage.com".into(),
                    region: "auto".into(),
                    bucket: "images".into(),
                    access_key_id: "ak-test".into(),
                    secret_access_key: "sk-test".into(),
                    force_path_style: true,
                    custom_domain: "https://img.example.com".into(),
                    path_template: rpic_storage::default_path_template(),
                    url_suffix: String::new(),
                    cache_control: rpic_storage::default_cache_control(),
                    is_default: true,
                }
                .into(),
            )
            .unwrap();

        let payload = b"sample-image-bytes-for-dedup".to_vec();
        let digest = sha256_hex(&payload);
        let existing = GalleryItem {
            id: "existing-id-1".into(),
            profile_id: profile.id.clone(),
            profile_name: profile.name.clone(),
            object_key: "rpic/2026/12/existing.webp".into(),
            public_url: "https://img.example.com/rpic/2026/12/existing.webp".into(),
            original_name: "orig.png".into(),
            original_format: "PNG".into(),
            original_size: 1000,
            uploaded_format: "WebP".into(),
            uploaded_size: 250,
            width: 640,
            height: 480,
            thumb_path: None,
            thumb_uri: None,
            sha256: digest,
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        core.store().insert_upload(&existing).unwrap();

        let mut settings = core.load_settings().unwrap();
        settings.deduplicate_by_sha256 = true;
        core.save_settings(&settings).unwrap();

        let outcome = core
            .upload_bytes(payload, "reupload.png", Some(&profile.id), Some("markdown"))
            .await
            .unwrap();

        assert!(outcome.was_deduplicated);
        assert_eq!(outcome.item.id, "existing-id-1");
        assert_eq!(
            outcome.formatted_link,
            "![reupload](https://img.example.com/rpic/2026/12/existing.webp)"
        );
        assert!((outcome.saved_percent - 75.0).abs() < 0.01);

        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn upload_from_url_rejects_non_http_scheme() {
        let dir = std::env::temp_dir().join(format!("rpic-core-url-{}", Uuid::new_v4()));
        let core = RpicCore::open_in(dir.clone(), false).unwrap();
        let err = core
            .upload_from_url("ftp://example.com/test.png", None, None)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("http://"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn derives_filename_from_url_and_content_type() {
        assert_eq!(
            derive_filename_from_url(
                "https://cdn.example.com/uploads/my%20photo.webp?width=800#top",
                Some("image/webp"),
                b""
            ),
            "my_photo.webp"
        );
        assert_eq!(
            derive_filename_from_url(
                "https://cdn.example.com/image/12345",
                Some("image/jpeg; charset=binary"),
                b""
            ),
            "12345.jpg"
        );
        assert_eq!(
            derive_filename_from_url("https://cdn.example.com/", Some("image/png"), b""),
            "web-image.png"
        );
        assert_eq!(
            derive_filename_from_url("https://cdn.example.com/clip", Some("video/mp4"), b""),
            "clip.mp4"
        );
    }

    #[test]
    fn expand_input_paths_includes_videos() {
        let dir = std::env::temp_dir().join(format!("rpic-expand-video-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let img = dir.join("a.png");
        let mp4 = dir.join("b.mp4");
        let mov = dir.join("c.mov");
        let webm = dir.join("d.webm");
        let txt = dir.join("ignore.txt");
        for f in [&img, &mp4, &mov, &webm, &txt] {
            fs::write(f, b"x").unwrap();
        }
        let expanded = RpicCore::expand_input_paths(&[dir.to_string_lossy().into_owned()]);
        let names: HashSet<String> = expanded
            .iter()
            .filter_map(|p| p.file_name().and_then(|s| s.to_str()).map(str::to_owned))
            .collect();
        assert!(names.contains("a.png"));
        assert!(names.contains("b.mp4"));
        assert!(names.contains("c.mov"));
        assert!(names.contains("d.webm"));
        assert!(!names.contains("ignore.txt"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn imports_piclist_and_picgo_data_json() {
        let dir = std::env::temp_dir().join(format!("rpic-core-import-{}", Uuid::new_v4()));
        let core = RpicCore::open_in(dir.clone(), false).unwrap();

        let sample_json = r#"{
            "picBed": {
                "current": "aws-s3",
                "uploader": "aws-s3",
                "aws-s3": {
                    "accessKeyID": "ak-r2",
                    "secretAccessKey": "sk-r2",
                    "bucketName": "blog-r2",
                    "region": "auto",
                    "endpoint": "https://acct.r2.cloudflarestorage.com",
                    "forcePathStyle": true,
                    "urlPrefix": "https://img.r2.example.com",
                    "uploadPath": "blog/{year}/{month}/{md5}.{extName}"
                },
                "aliyun": {
                    "accessKeyId": "ak-oss",
                    "accessKeySecret": "sk-oss",
                    "bucket": "my-oss",
                    "area": "oss-cn-hangzhou",
                    "path": "notes/",
                    "customUrl": "https://oss.example.com",
                    "options": "?x-oss-process=style/webp"
                },
                "tcyun": {
                    "secretId": "ak-cos",
                    "secretKey": "sk-cos",
                    "bucket": "my-cos",
                    "appId": "1250000001",
                    "area": "ap-shanghai",
                    "path": "img/"
                },
                "qiniu": {
                    "accessKey": "ak-qn",
                    "secretKey": "sk-qn",
                    "bucket": "my-qiniu",
                    "area": "z0",
                    "url": "https://qn.example.com",
                    "path": "qiniu/"
                },
                "s3": {
                    "accessKeyID": "",
                    "secretAccessKey": "",
                    "bucketName": ""
                }
            },
            "uploader": {
                "aws-s3": {
                    "configList": [
                        {
                            "_configName": "Cloudflare R2 Primary",
                            "accessKeyID": "ak-r2",
                            "secretAccessKey": "sk-r2",
                            "bucketName": "blog-r2",
                            "region": "auto",
                            "endpoint": "https://acct.r2.cloudflarestorage.com",
                            "forcePathStyle": true,
                            "urlPrefix": "https://img.r2.example.com",
                            "uploadPath": "blog/{year}/{month}/{md5}.{extName}"
                        },
                        {
                            "_configName": "Local MinIO",
                            "accessKeyID": "minioadmin",
                            "secretAccessKey": "miniosecret",
                            "bucketName": "media",
                            "endpoint": "http://127.0.0.1:9000",
                            "pathStyleAccess": true,
                            "uploadPath": "{year}/{fullName}"
                        }
                    ]
                },
                "aws-s3-plist": {
                    "configList": [
                        {
                            "_configName": "Plist S3",
                            "accessKeyID": "ak-plist",
                            "secretAccessKey": "sk-plist",
                            "bucketName": "plist-bucket",
                            "region": "us-west-2",
                            "forcePathStyle": false
                        }
                    ]
                }
            }
        }"#;

        // Import from raw JSON
        let imported = core.import_piclist_config(sample_json).unwrap();
        // Expect 6 unique profiles: R2 (deduped between configList and picBed), MinIO, Plist S3, Aliyun, Tcyun, Qiniu
        assert_eq!(imported.len(), 6);

        let r2 = imported
            .iter()
            .find(|p| p.s3.as_ref().is_some_and(|s| s.bucket == "blog-r2"))
            .unwrap();
        assert_eq!(r2.name, "Cloudflare R2 Primary");
        assert!(r2.s3.as_ref().unwrap().force_path_style);
        assert_eq!(r2.path_template, "blog/{year}/{month}/{md5}.{ext}");

        let minio = imported
            .iter()
            .find(|p| p.s3.as_ref().is_some_and(|s| s.bucket == "media"))
            .unwrap();
        assert_eq!(minio.s3.as_ref().unwrap().endpoint, "http://127.0.0.1:9000");
        assert!(minio.s3.as_ref().unwrap().force_path_style);
        assert_eq!(minio.path_template, "{year}/{filename}.{ext}");

        let plist = imported
            .iter()
            .find(|p| p.s3.as_ref().is_some_and(|s| s.bucket == "plist-bucket"))
            .unwrap();
        assert_eq!(
            plist.s3.as_ref().unwrap().endpoint,
            "https://s3.us-west-2.amazonaws.com"
        );

        let oss = imported
            .iter()
            .find(|p| p.s3.as_ref().is_some_and(|s| s.bucket == "my-oss"))
            .unwrap();
        assert_eq!(
            oss.s3.as_ref().unwrap().endpoint,
            "https://oss-cn-hangzhou.aliyuncs.com"
        );
        assert_eq!(oss.url_suffix, "?x-oss-process=style/webp");

        let cos = imported
            .iter()
            .find(|p| p.s3.as_ref().is_some_and(|s| s.bucket == "my-cos-1250000001"))
            .unwrap();
        assert_eq!(
            cos.s3.as_ref().unwrap().endpoint,
            "https://cos.ap-shanghai.myqcloud.com"
        );

        let qn = imported
            .iter()
            .find(|p| p.s3.as_ref().is_some_and(|s| s.bucket == "my-qiniu"))
            .unwrap();
        assert_eq!(
            qn.s3.as_ref().unwrap().endpoint,
            "https://s3.cn-east-1.qiniucs.com"
        );
        assert_eq!(qn.s3.as_ref().unwrap().custom_domain, "https://qn.example.com");

        // Also test importing from a local file path
        let json_file = dir.join("data.json");
        fs::write(&json_file, sample_json).unwrap();
        let dir2 = std::env::temp_dir().join(format!("rpic-core-import-file-{}", Uuid::new_v4()));
        let core2 = RpicCore::open_in(dir2.clone(), false).unwrap();
        let from_file = core2
            .import_piclist_config(&json_file.to_string_lossy())
            .unwrap();
        assert_eq!(from_file.len(), 6);
        assert_eq!(core2.list_profiles().unwrap().len(), 6);

        let _ = fs::remove_dir_all(dir);
        let _ = fs::remove_dir_all(dir2);
    }

    #[tokio::test]
    async fn prepare_upload_bytes_compresses_and_handles_dedup() {
        let dir = std::env::temp_dir().join(format!("rpic-core-prepare-{}", Uuid::new_v4()));
        let core = RpicCore::open_in(dir.clone(), false).unwrap();

        let profile = core
            .save_profile(
                S3Profile {
                    id: "p-prep".into(),
                    name: "Prep S3".into(),
                    endpoint: "https://s3.example.com".into(),
                    region: "us-east-1".into(),
                    bucket: "bucket".into(),
                    access_key_id: "ak".into(),
                    secret_access_key: "sk".into(),
                    force_path_style: true,
                    custom_domain: "https://cdn.example.com".into(),
                    path_template: rpic_storage::default_path_template(),
                    url_suffix: String::new(),
                    cache_control: rpic_storage::default_cache_control(),
                    is_default: true,
                }
                .into(),
            )
            .unwrap();

        // Build a small valid PNG in memory
        let mut png_bytes = Vec::new();
        let img = image::RgbaImage::from_pixel(32, 24, image::Rgba([40, 120, 220, 255]));
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();

        let (info, prepared) = core
            .prepare_upload_bytes(png_bytes.clone(), "demo.png", Some(&profile.id), Some("markdown"))
            .await
            .unwrap();

        assert!(!info.was_deduplicated);
        assert!(info.deduplicated_outcome.is_none());
        assert!(!info.prepared_id.is_empty());
        assert_eq!(info.original_name, "demo.png");
        assert_eq!(info.width, 32);
        assert_eq!(info.height, 24);
        assert!(prepared.is_some());

        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sync_cloud_object_and_backup_restore_preserve_secrets() {
        let dir1 = std::env::temp_dir().join(format!("rpic-core-backup-1-{}", Uuid::new_v4()));
        let dir2 = std::env::temp_dir().join(format!("rpic-core-backup-2-{}", Uuid::new_v4()));
        let core1 = RpicCore::open_in(dir1.clone(), false).unwrap();

        let profile = core1
            .save_profile(
                S3Profile {
                    id: "p-sync".into(),
                    name: "Cloud S3".into(),
                    endpoint: "https://s3.example.com".into(),
                    region: "auto".into(),
                    bucket: "media".into(),
                    access_key_id: "ak-1".into(),
                    secret_access_key: "super-secret-value".into(),
                    force_path_style: true,
                    custom_domain: "https://cdn.example.com".into(),
                    path_template: rpic_storage::default_path_template(),
                    url_suffix: String::new(),
                    cache_control: "public, max-age=3600".into(),
                    is_default: true,
                }
                .into(),
            )
            .unwrap();

        // Sync cloud object into gallery (and verify idempotency)
        let synced = core1
            .sync_cloud_object_to_gallery(Some(&profile.id), "2026/05/photo.avif", 12345, None)
            .await
            .unwrap();
        assert_eq!(synced.public_url, "https://cdn.example.com/2026/05/photo.avif");
        assert_eq!(synced.original_name, "photo.avif");
        assert_eq!(synced.uploaded_format, "AVIF");
        assert_eq!(synced.uploaded_size, 12345);

        let synced_again = core1
            .sync_cloud_object_to_gallery(Some(&profile.id), "2026/05/photo.avif", 12345, None)
            .await
            .unwrap();
        assert_eq!(synced_again.id, synced.id);
        assert_eq!(core1.gallery_count().unwrap(), 1);

        // Export backup without secrets
        let backup_file = dir1.join("rpic-backup.json");
        let export_report = core1
            .export_backup(&backup_file.to_string_lossy(), false)
            .unwrap();
        assert_eq!(export_report.profiles_imported, 1);
        assert_eq!(export_report.uploads_imported, 1);
        let raw_backup = fs::read_to_string(&backup_file).unwrap();
        assert!(!raw_backup.contains("super-secret-value"));

        // Pre-populate core2 with the same profile id + existing secret, then import backup
        let core2 = RpicCore::open_in(dir2.clone(), false).unwrap();
        core2
            .save_profile(
                S3Profile {
                    id: "p-sync".into(),
                    name: "Old Name".into(),
                    endpoint: "https://s3.example.com".into(),
                    region: "auto".into(),
                    bucket: "media".into(),
                    access_key_id: "ak-1".into(),
                    secret_access_key: "existing-local-secret".into(),
                    force_path_style: true,
                    custom_domain: String::new(),
                    path_template: rpic_storage::default_path_template(),
                    url_suffix: String::new(),
                    cache_control: rpic_storage::default_cache_control(),
                    is_default: true,
                }
                .into(),
            )
            .unwrap();

        let import_report = core2
            .import_backup(&backup_file.to_string_lossy())
            .unwrap();
        assert!(import_report.settings_restored);
        assert_eq!(import_report.profiles_imported, 1);
        assert_eq!(import_report.uploads_imported, 1);

        // Secret from core2 must be preserved even though backup had empty secret
        let restored_profile = core2.store().get_profile("p-sync").unwrap().unwrap();
        assert_eq!(restored_profile.name, "Cloud S3");
        assert_eq!(
            restored_profile.s3.as_ref().unwrap().cache_control,
            "public, max-age=3600"
        );
        assert_eq!(restored_profile.secret(), "existing-local-secret");

        // Second import skips already-present upload
        let import_again = core2
            .import_backup(&backup_file.to_string_lossy())
            .unwrap();
        assert_eq!(import_again.uploads_imported, 0);

        let _ = fs::remove_dir_all(dir1);
        let _ = fs::remove_dir_all(dir2);
    }

    #[tokio::test]
    async fn download_remote_image_rejects_non_media_content_types_before_body() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            let rejected_cases = [
                ("/page.html", "text/html; charset=utf-8"),
                ("/xhtml", "application/xhtml+xml"),
                ("/api.json", "application/json; charset=utf-8"),
                ("/note.txt", "text/plain"),
                ("/style.css", "text/css"),
                ("/app.js", "application/javascript"),
            ];

            for _ in 0..(rejected_cases.len() + 1) {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut req_buf = [0u8; 2048];
                let n = socket.read(&mut req_buf).await.unwrap();
                let req = String::from_utf8_lossy(&req_buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");

                if path == "/ok.png" {
                    let png_stub = b"\x89PNG\r\n\x1a\nstub-image-data";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        png_stub.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.write_all(png_stub).await;
                    let _ = socket.flush().await;
                } else if let Some((_, ct)) = rejected_cases.iter().find(|(p, _)| *p == path) {
                    // Send headers with a large Content-Length and intentionally stall body
                    // to verify early rejection on headers without downloading the body.
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nContent-Length: 10485760\r\nConnection: close\r\n\r\n"
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.flush().await;
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        });

        for (path, expected_ct) in [
            ("/page.html", "text/html"),
            ("/xhtml", "application/xhtml+xml"),
            ("/api.json", "application/json"),
            ("/note.txt", "text/plain"),
            ("/style.css", "text/css"),
            ("/app.js", "application/javascript"),
        ] {
            let url = format!("http://{addr}{path}");
            let err = tokio::time::timeout(Duration::from_secs(3), download_remote_image(&url))
                .await
                .expect("should reject immediately on headers without waiting for body")
                .unwrap_err();
            let msg = err.to_string();
            assert!(
                msg.contains("不是图片或视频") && msg.contains(expected_ct),
                "unexpected error for {path}: {msg}"
            );
        }

        // Valid image/png should still succeed using the shared OnceLock client
        let ok_url = format!("http://{addr}/ok.png");
        let (bytes, filename) = download_remote_image(&ok_url).await.unwrap();
        assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert_eq!(filename, "ok.png");

        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn sync_gallery_with_s3_unsupported_message_mentions_all_sync_providers() {
        let dir = std::env::temp_dir().join(format!("rpic-core-sync-msg-{}", Uuid::new_v4()));
        let core = RpicCore::open_in(dir.clone(), false).unwrap();

        let http_profile = StorageProfile {
            id: "p-http".into(),
            name: "Custom HTTP".into(),
            provider: rpic_storage::ProviderKind::Http,
            path_template: rpic_storage::default_path_template(),
            url_suffix: String::new(),
            is_default: true,
            s3: None,
            webdav: None,
            github: None,
            see: None,
            http: Some(rpic_storage::HttpConfig {
                endpoint: "https://upload.example.com/api".into(),
                auth_secret: "test-token".into(),
                ..Default::default()
            }),
        };
        core.save_profile(http_profile).unwrap();

        let err = core.sync_gallery_with_s3(Some("p-http")).await.unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("S3 / WebDAV / GitHub"),
            "expected S3 / WebDAV / GitHub in error, got: {msg}"
        );

        let _ = fs::remove_dir_all(dir);
    }
}
