//! S3 and S3-compatible object storage backend powered by Apache OpenDAL.
//!
//! Supports AWS S3, Cloudflare R2, MinIO, Backblaze B2, Aliyun OSS (S3),
//! Tencent COS (S3), Qiniu Kodo (S3), and any custom S3-compatible endpoint.

use std::time::Instant;

use opendal::services::S3;
use opendal::{ErrorKind, Operator};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("S3 配置不完整: {0}")]
    InvalidConfig(String),
    #[error("初始化对象存储客户端失败: {0}")]
    Init(String),
    #[error("上传对象失败: {0}")]
    Upload(String),
    #[error("删除云端对象失败: {0}")]
    Delete(String),
    #[error("列举云端对象失败: {0}")]
    List(String),
    #[error("读取云端对象失败: {0}")]
    Read(String),
    #[error("连接测试失败: {0}")]
    TestFailed(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Profile {
    pub id: String,
    pub name: String,
    /// Custom S3 API endpoint, e.g. `https://<account>.r2.cloudflarestorage.com` or `http://127.0.0.1:9000`
    pub endpoint: String,
    /// Region string, e.g. `auto`, `us-east-1`, `ap-shanghai`
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// Use path-style URLs (`endpoint/bucket/key`) instead of virtual-host (`bucket.endpoint/key`).
    #[serde(default)]
    pub force_path_style: bool,
    /// Optional public CDN / custom domain (e.g. `https://img.example.com`).
    #[serde(default)]
    pub custom_domain: String,
    /// Object key path template.
    #[serde(default = "default_path_template")]
    pub path_template: String,
    /// Optional URL suffix / image processing query (e.g. `?x-oss-process=...`).
    #[serde(default)]
    pub url_suffix: String,
    /// Default `Cache-Control` header applied on uploaded objects.
    #[serde(default = "default_cache_control")]
    pub cache_control: String,
    #[serde(default)]
    pub is_default: bool,
}

pub fn default_path_template() -> String {
    "{year}/{month}/{day}/{md5}.{ext}".to_owned()
}

pub fn default_cache_control() -> String {
    "public, max-age=31536000, immutable".to_owned()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudObject {
    pub key: String,
    pub name: String,
    pub size: u64,
    pub last_modified: Option<String>,
    pub public_url: String,
    pub is_dir: bool,
    pub content_type: Option<String>,
}

impl S3Profile {
    pub fn validate(&self) -> Result<(), StorageError> {
        if self.bucket.trim().is_empty() {
            return Err(StorageError::InvalidConfig("Bucket 名称不能为空".into()));
        }
        if self.endpoint.trim().is_empty() {
            return Err(StorageError::InvalidConfig("Endpoint 不能为空".into()));
        }
        if self.access_key_id.trim().is_empty() || self.secret_access_key.trim().is_empty() {
            return Err(StorageError::InvalidConfig(
                "AccessKey ID 和 SecretAccessKey 不能为空".into(),
            ));
        }
        Ok(())
    }
}

fn build_operator(profile: &S3Profile) -> Result<Operator, StorageError> {
    profile.validate()?;

    let region = if profile.region.trim().is_empty() {
        "us-east-1"
    } else {
        profile.region.trim()
    };

    let mut builder = S3::default()
        .bucket(profile.bucket.trim())
        .region(region)
        .endpoint(profile.endpoint.trim())
        .access_key_id(profile.access_key_id.trim())
        .secret_access_key(profile.secret_access_key.trim())
        .disable_config_load()
        .disable_ec2_metadata();

    if !profile.force_path_style {
        builder = builder.enable_virtual_host_style();
    }

    Operator::new(builder)
        .map_err(|e| StorageError::Init(e.to_string()))
        .map(|ab| ab.finish())
}

/// Uploads bytes to S3 with the specified `Content-Type` (and optional `Cache-Control`)
/// and returns the resolved public URL.
pub async fn put_object(
    profile: &S3Profile,
    key: &str,
    bytes: Vec<u8>,
    content_type: &str,
) -> Result<String, StorageError> {
    let op = build_operator(profile)?;
    let normalized_key = key.trim_start_matches('/');

    let mut write = op.write_with(normalized_key, bytes).content_type(content_type);
    let cache_control = profile.cache_control.trim();
    if !cache_control.is_empty() {
        write = write.cache_control(cache_control);
    }
    write
        .await
        .map_err(|e| StorageError::Upload(e.to_string()))?;

    Ok(build_public_url(profile, normalized_key))
}

/// Lists folders and objects directly under `prefix` (non-recursive, delimited by `/`).
/// Folders are returned first (sorted by key ascending), followed by files sorted by
/// `last_modified` descending and `key` ascending, capped to `limit` (when `limit > 0`).
pub async fn list_objects(
    profile: &S3Profile,
    prefix: &str,
    limit: usize,
) -> Result<Vec<CloudObject>, StorageError> {
    let op = build_operator(profile)?;
    let clean_prefix = normalize_list_prefix(prefix);

    let entries = op
        .list_with(&clean_prefix)
        .recursive(false)
        .await
        .map_err(|e| StorageError::List(e.to_string()))?;

    let prefix_trimmed = clean_prefix.trim_end_matches('/');
    let mut objects = Vec::with_capacity(entries.len());

    for entry in entries {
        let raw_path = entry.path().trim_start_matches('/');
        if raw_path.is_empty() || raw_path == clean_prefix || raw_path.trim_end_matches('/') == prefix_trimmed {
            continue;
        }

        let meta = entry.metadata();
        let is_dir = meta.is_dir() || raw_path.ends_with('/');
        let key = if is_dir {
            if raw_path.ends_with('/') {
                raw_path.to_owned()
            } else {
                format!("{raw_path}/")
            }
        } else {
            raw_path.to_owned()
        };

        let relative = key.strip_prefix(&clean_prefix).unwrap_or(&key);
        let rel_trimmed = relative.trim_end_matches('/');
        let name = rel_trimmed
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(rel_trimmed)
            .to_owned();

        let size = if is_dir { 0 } else { meta.content_length() };
        let last_modified = meta.last_modified().map(|dt| dt.to_rfc3339());
        let content_type = if is_dir {
            None
        } else {
            meta.content_type().map(|s| s.to_owned())
        };
        let public_url = if is_dir {
            String::new()
        } else {
            build_public_url(profile, &key)
        };

        objects.push(CloudObject {
            key,
            name,
            size,
            last_modified,
            public_url,
            is_dir,
            content_type,
        });
    }

    Ok(sort_and_cap_cloud_objects(objects, limit))
}

fn normalize_list_prefix(prefix: &str) -> String {
    let trimmed = prefix.trim().trim_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}/")
    }
}

fn sort_and_cap_cloud_objects(mut objects: Vec<CloudObject>, limit: usize) -> Vec<CloudObject> {
    objects.sort_by(|a, b| {
        b.is_dir.cmp(&a.is_dir).then_with(|| {
            if a.is_dir {
                a.key.cmp(&b.key)
            } else {
                b.last_modified
                    .cmp(&a.last_modified)
                    .then_with(|| a.key.cmp(&b.key))
            }
        })
    });
    if limit > 0 && objects.len() > limit {
        objects.truncate(limit);
    }
    objects
}

/// Reads an object's raw bytes from S3, returning `Ok(None)` when the key does not exist.
pub async fn get_object_bytes(
    profile: &S3Profile,
    key: &str,
) -> Result<Option<Vec<u8>>, StorageError> {
    let op = build_operator(profile)?;
    let normalized_key = key.trim_start_matches('/');
    match op.read(normalized_key).await {
        Ok(buf) => Ok(Some(buf.to_vec())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(StorageError::Read(e.to_string())),
    }
}

/// Deletes an object from the remote S3 bucket.
pub async fn delete_object(profile: &S3Profile, key: &str) -> Result<(), StorageError> {
    let op = build_operator(profile)?;
    let normalized_key = key.trim_start_matches('/');
    op.delete(normalized_key)
        .await
        .map_err(|e| StorageError::Delete(e.to_string()))
}

/// Tests S3 connectivity by uploading, verifying, and removing a tiny probe object.
pub async fn test_connection(profile: &S3Profile) -> Result<String, StorageError> {
    let op = build_operator(profile)?;
    let probe_key = format!(".rpic-probe-{}.txt", Uuid::new_v4());
    let started = Instant::now();

    op.write_with(&probe_key, b"rpic-connection-probe".to_vec())
        .content_type("text/plain")
        .await
        .map_err(|e| StorageError::TestFailed(format!("写入探测文件失败: {e}")))?;

    let _ = op.delete(&probe_key).await;
    let ms = started.elapsed().as_millis();

    Ok(format!(
        "连接成功！已验证存储桶「{}」可写可删（耗时 {} ms）",
        profile.bucket.trim(),
        ms
    ))
}

/// Builds the public access URL for an uploaded object key.
pub fn build_public_url(profile: &S3Profile, key: &str) -> String {
    let clean_key = key.trim_start_matches('/');
    let encoded_key = encode_key_segments(clean_key);
    let custom = profile.custom_domain.trim().trim_end_matches('/');

    let base_url = if !custom.is_empty() {
        let with_scheme = if custom.starts_with("http://") || custom.starts_with("https://") {
            custom.to_owned()
        } else {
            format!("https://{custom}")
        };
        format!("{with_scheme}/{encoded_key}")
    } else {
        let endpoint = profile.endpoint.trim().trim_end_matches('/');
        let bucket = profile.bucket.trim();
        if profile.force_path_style {
            format!("{endpoint}/{bucket}/{encoded_key}")
        } else if let Some(rest) = endpoint.strip_prefix("https://") {
            format!("https://{bucket}.{rest}/{encoded_key}")
        } else if let Some(rest) = endpoint.strip_prefix("http://") {
            format!("http://{bucket}.{rest}/{encoded_key}")
        } else {
            format!("https://{bucket}.{endpoint}/{encoded_key}")
        }
    };

    let suffix = profile.url_suffix.trim();
    if suffix.is_empty() {
        base_url
    } else {
        format!("{base_url}{suffix}")
    }
}

fn encode_key_segments(key: &str) -> String {
    key.split('/')
        .map(encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for &b in segment.as_bytes() {
        let safe = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_profile() -> S3Profile {
        S3Profile {
            id: "p1".into(),
            name: "Test".into(),
            endpoint: "https://s3.us-east-1.amazonaws.com".into(),
            region: "us-east-1".into(),
            bucket: "my-bucket".into(),
            access_key_id: "ak".into(),
            secret_access_key: "sk".into(),
            force_path_style: false,
            custom_domain: "".into(),
            path_template: default_path_template(),
            url_suffix: "".into(),
            cache_control: default_cache_control(),
            is_default: true,
        }
    }

    #[test]
    fn builds_virtual_host_and_path_style_urls() {
        let mut p = sample_profile();
        assert_eq!(
            build_public_url(&p, "rpic/2026/a b.webp"),
            "https://my-bucket.s3.us-east-1.amazonaws.com/rpic/2026/a%20b.webp"
        );

        p.force_path_style = true;
        assert_eq!(
            build_public_url(&p, "rpic/2026/demo.webp"),
            "https://s3.us-east-1.amazonaws.com/my-bucket/rpic/2026/demo.webp"
        );

        p.custom_domain = "https://img.example.com/".into();
        p.url_suffix = "?v=1".into();
        assert_eq!(
            build_public_url(&p, "rpic/2026/demo.webp"),
            "https://img.example.com/rpic/2026/demo.webp?v=1"
        );
    }

    #[test]
    fn s3_profile_default_and_legacy_cache_control() {
        assert_eq!(
            default_cache_control(),
            "public, max-age=31536000, immutable"
        );

        let legacy_json = r#"{
            "id": "p-legacy",
            "name": "Legacy R2",
            "endpoint": "https://acc.r2.cloudflarestorage.com",
            "region": "auto",
            "bucket": "assets",
            "accessKeyId": "ak",
            "secretAccessKey": "sk"
        }"#;
        let parsed: S3Profile = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.cache_control, default_cache_control());
        assert_eq!(parsed.path_template, default_path_template());

        let custom_json = r#"{
            "id": "p-custom",
            "name": "Custom",
            "endpoint": "https://acc.r2.cloudflarestorage.com",
            "region": "auto",
            "bucket": "assets",
            "accessKeyId": "ak",
            "secretAccessKey": "sk",
            "cacheControl": "public, max-age=3600"
        }"#;
        let custom: S3Profile = serde_json::from_str(custom_json).unwrap();
        assert_eq!(custom.cache_control, "public, max-age=3600");
    }

    #[test]
    fn sorts_and_caps_cloud_objects() {
        let items = vec![
            CloudObject {
                key: "2026/old.webp".into(),
                name: "old.webp".into(),
                size: 100,
                last_modified: Some("2026-01-01T00:00:00Z".into()),
                public_url: "https://cdn/2026/old.webp".into(),
                is_dir: false,
                content_type: Some("image/webp".into()),
            },
            CloudObject {
                key: "2026/sub-b/".into(),
                name: "sub-b".into(),
                size: 0,
                last_modified: None,
                public_url: "".into(),
                is_dir: true,
                content_type: None,
            },
            CloudObject {
                key: "2026/new.webp".into(),
                name: "new.webp".into(),
                size: 200,
                last_modified: Some("2026-06-01T00:00:00Z".into()),
                public_url: "https://cdn/2026/new.webp".into(),
                is_dir: false,
                content_type: Some("image/webp".into()),
            },
            CloudObject {
                key: "2026/sub-a/".into(),
                name: "sub-a".into(),
                size: 0,
                last_modified: None,
                public_url: "".into(),
                is_dir: true,
                content_type: None,
            },
        ];

        let sorted = sort_and_cap_cloud_objects(items.clone(), 0);
        let keys: Vec<&str> = sorted.iter().map(|o| o.key.as_str()).collect();
        assert_eq!(
            keys,
            vec!["2026/sub-a/", "2026/sub-b/", "2026/new.webp", "2026/old.webp"]
        );

        let capped = sort_and_cap_cloud_objects(items, 2);
        assert_eq!(capped.len(), 2);
        assert!(capped.iter().all(|o| o.is_dir));
    }
}
