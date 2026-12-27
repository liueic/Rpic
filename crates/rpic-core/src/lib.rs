//! Rpic core orchestrator: connects multi-format compression (`rpic-compress`),
//! S3 object storage (`rpic-storage`), and SQLite gallery persistence (`rpic-gallery`).

pub mod server;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chrono::Local;
use rpic_compress::{compress_image, generate_thumbnail, sniff_format, CompressOptions};
use rpic_gallery::{AppSettings, GalleryError, GalleryItem, GalleryQuery, GalleryStore};
use rpic_storage::{delete_object, put_object, test_connection, S3Profile, StorageError};
use serde::Serialize;
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("尚未配置对象存储，请先在「S3 图床」页面添加配置")]
    NoProfile,
    #[error("文件读取失败 ({path}): {message}")]
    Io { path: String, message: String },
    #[error("压缩失败: {0}")]
    Compress(#[from] rpic_compress::CompressError),
    #[error("{0}")]
    Storage(#[from] StorageError),
    #[error("{0}")]
    Gallery(#[from] GalleryError),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadOutcome {
    pub item: GalleryItem,
    pub formatted_link: String,
    pub saved_percent: f64,
    pub was_compression_skipped: bool,
    pub is_hdr_input: bool,
    pub hdr_preserved: bool,
    pub hdr_label: Option<String>,
    pub elapsed_ms: u64,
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

    pub fn list_profiles(&self) -> Result<Vec<S3Profile>, CoreError> {
        Ok(self.store.list_profiles()?)
    }

    pub fn save_profile(&self, profile: S3Profile) -> Result<S3Profile, CoreError> {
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

    pub async fn test_profile(&self, profile: S3Profile) -> Result<String, CoreError> {
        let mut resolved = profile;
        if resolved.secret_access_key.is_empty() && !resolved.id.is_empty() {
            if let Some(saved) = self.store.get_profile(&resolved.id)? {
                resolved.secret_access_key = saved.secret_access_key;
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

    /// Compresses and uploads a local file (path or `file://` URI) to S3 and saves it in Gallery.
    pub async fn upload_file(
        &self,
        path_or_uri: &str,
        profile_id: Option<&str>,
        link_format_override: Option<&str>,
    ) -> Result<UploadOutcome, CoreError> {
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
        self.upload_bytes(bytes, &name, profile_id, link_format_override)
            .await
    }

    /// Compresses and uploads raw image bytes (e.g. clipboard screenshot) to S3 and saves in Gallery.
    pub async fn upload_bytes(
        &self,
        raw_bytes: Vec<u8>,
        original_name: &str,
        profile_id: Option<&str>,
        link_format_override: Option<&str>,
    ) -> Result<UploadOutcome, CoreError> {
        let started = Instant::now();
        let profile = match profile_id.filter(|s| !s.trim().is_empty()) {
            Some(id) => self
                .store
                .get_profile(id)?
                .ok_or(CoreError::NoProfile)?,
            None => self
                .store
                .get_default_profile()?
                .ok_or(CoreError::NoProfile)?,
        };
        profile.validate()?;

        let settings = self.store.load_settings()?;
        let ext_hint = Path::new(original_name)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let (_, orig_format_label, _) = sniff_format(&raw_bytes, ext_hint);

        let sha256 = sha256_hex(&raw_bytes);
        let hash8 = &sha256[..8];

        let ext_hint_owned = ext_hint.to_owned();
        let compress_opts = settings.compress.clone();
        let raw_for_compress = raw_bytes.clone();

        // Offload CPU-heavy image decode/resize/encode to Tokio blocking pool
        let compressed = tokio::task::spawn_blocking(move || {
            compress_image(&raw_for_compress, &ext_hint_owned, &compress_opts)
        })
        .await
        .map_err(|e| CoreError::Io {
            path: original_name.to_owned(),
            message: format!("后台压缩线程异常: {e}"),
        })??;

        let stem = Path::new(original_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("image");
        let object_key = render_path_template(
            &profile.path_template,
            stem,
            compressed.extension,
            hash8,
        );

        let public_url = put_object(
            &profile,
            &object_key,
            compressed.bytes.clone(),
            compressed.mime_type,
        )
        .await?;

        let id = Uuid::new_v4().to_string();

        // Generate & store 320px WebP thumbnail locally on blocking thread pool (best effort)
        let thumb_result = tokio::task::spawn_blocking(move || generate_thumbnail(&raw_bytes, 320))
            .await
            .ok()
            .and_then(|r| r.ok());

        let (thumb_path, thumb_uri) = match thumb_result {
            Some(thumb_bytes) => match self.store.save_thumbnail(&id, &thumb_bytes) {
                Ok((p, u)) => (Some(p), Some(u)),
                Err(_) => (None, None),
            },
            None => (None, None),
        };

        let item = GalleryItem {
            id,
            profile_id: profile.id.clone(),
            profile_name: profile.name.clone(),
            object_key,
            public_url: public_url.clone(),
            original_name: original_name.to_owned(),
            original_format: orig_format_label.to_owned(),
            original_size: compressed.original_size as i64,
            uploaded_format: compressed.format_label.to_owned(),
            uploaded_size: compressed.compressed_size as i64,
            width: compressed.width as i64,
            height: compressed.height as i64,
            thumb_path,
            thumb_uri,
            sha256,
            created_at: chrono::Utc::now().to_rfc3339(),
        };

        self.store.insert_upload(&item)?;

        let fmt = link_format_override.unwrap_or(&settings.default_link_format);
        let formatted_link = format_link(
            fmt,
            &public_url,
            stem,
            &settings.custom_link_template,
        );

        let saved_percent = if compressed.original_size > 0 {
            ((compressed.original_size as f64 - compressed.compressed_size as f64)
                / compressed.original_size as f64)
                * 100.0
        } else {
            0.0
        };

        Ok(UploadOutcome {
            item,
            formatted_link,
            saved_percent,
            was_compression_skipped: compressed.was_skipped,
            is_hdr_input: compressed.is_hdr_input,
            hdr_preserved: compressed.hdr_preserved,
            hdr_label: compressed.hdr_label,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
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

pub fn render_path_template(template: &str, filename_stem: &str, ext: &str, hash8: &str) -> String {
    let tpl = if template.trim().is_empty() {
        rpic_storage::default_path_template()
    } else {
        template.trim().to_owned()
    };
    let now = Local::now();
    let safe_name = sanitize_filename(filename_stem);
    let uuid_short = Uuid::new_v4().simple().to_string();

    tpl.replace("{year}", &now.format("%Y").to_string())
        .replace("{month}", &now.format("%m").to_string())
        .replace("{day}", &now.format("%d").to_string())
        .replace("{timestamp}", &now.timestamp().to_string())
        .replace("{uuid}", &uuid_short)
        .replace("{hash8}", hash8)
        .replace("{filename}", &safe_name)
        .replace("{ext}", ext.trim_start_matches('.'))
        .trim_start_matches('/')
        .to_owned()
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

fn is_image_extension(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "avif" | "gif" | "svg" | "bmp" | "tiff" | "tif" | "ico"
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_path_template_cleanly() {
        let key = render_path_template(
            "img/{year}/{month}/{hash8}_{filename}.{ext}",
            "my photo (1)",
            "webp",
            "a1b2c3d4",
        );
        assert!(key.starts_with("img/"));
        assert!(key.ends_with("/a1b2c3d4_my_photo__1.webp"));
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
}
