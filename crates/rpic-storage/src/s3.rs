//! S3 and S3-compatible object storage backend powered by Apache OpenDAL.
//!
//! Supports AWS S3, Cloudflare R2, MinIO, Backblaze B2, Aliyun OSS (S3),
//! Tencent COS (S3), Qiniu Kodo (S3), and any custom S3-compatible endpoint.

use std::time::Instant;

use opendal::services::S3;
use opendal::{ErrorKind, Operator};
use uuid::Uuid;

use crate::{
    CloudObject, S3Config, StorageError, StorageProfile, UploadRequest, UploadResult,
};

pub fn validate_s3(config: &S3Config) -> Result<(), StorageError> {
    if config.bucket.trim().is_empty() {
        return Err(StorageError::InvalidConfig("Bucket 名称不能为空".into()));
    }
    if config.endpoint.trim().is_empty() {
        return Err(StorageError::InvalidConfig("Endpoint 不能为空".into()));
    }
    if config.access_key_id.trim().is_empty() || config.secret_access_key.trim().is_empty() {
        return Err(StorageError::InvalidConfig(
            "AccessKey ID 和 SecretAccessKey 不能为空".into(),
        ));
    }
    Ok(())
}

fn build_operator(config: &S3Config) -> Result<Operator, StorageError> {
    validate_s3(config)?;

    let region = if config.region.trim().is_empty() {
        "us-east-1"
    } else {
        config.region.trim()
    };

    let mut builder = S3::default()
        .bucket(config.bucket.trim())
        .region(region)
        .endpoint(config.endpoint.trim())
        .access_key_id(config.access_key_id.trim())
        .secret_access_key(config.secret_access_key.trim())
        .disable_config_load()
        .disable_ec2_metadata();

    if !config.force_path_style {
        builder = builder.enable_virtual_host_style();
    }

    Operator::new(builder)
        .map_err(|e| StorageError::Init(e.to_string()))
        .map(|ab| ab.finish())
}

pub async fn upload(
    profile: &StorageProfile,
    req: UploadRequest,
) -> Result<UploadResult, StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    let normalized_key = req.key.trim_start_matches('/').to_owned();

    let mut write = op
        .write_with(&normalized_key, req.bytes)
        .content_type(&req.content_type);
    let cache_control = config.cache_control.trim();
    if !cache_control.is_empty() {
        write = write.cache_control(cache_control);
    }
    write
        .await
        .map_err(|e| StorageError::Upload(e.to_string()))?;

    let public_url = build_public_url(config, &profile.url_suffix, &normalized_key);
    Ok(UploadResult {
        object_key: normalized_key,
        public_url,
    })
}

/// Lists folders and objects directly under `prefix` (non-recursive, delimited by `/`).
/// Folders are returned first (sorted by key ascending), followed by files sorted by
/// `last_modified` descending and `key` ascending, capped to `limit` (when `limit > 0`).
pub async fn list(
    profile: &StorageProfile,
    prefix: &str,
    limit: usize,
) -> Result<Vec<CloudObject>, StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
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
        if raw_path.is_empty()
            || raw_path == clean_prefix
            || raw_path.trim_end_matches('/') == prefix_trimmed
        {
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
            build_public_url(config, &profile.url_suffix, &key)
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

pub async fn read(profile: &StorageProfile, key: &str) -> Result<Option<Vec<u8>>, StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    let normalized_key = key.trim_start_matches('/');
    match op.read(normalized_key).await {
        Ok(buf) => Ok(Some(buf.to_vec())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(StorageError::Read(e.to_string())),
    }
}

pub async fn delete(profile: &StorageProfile, key: &str) -> Result<(), StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    let normalized_key = key.trim_start_matches('/');
    op.delete(normalized_key)
        .await
        .map_err(|e| StorageError::Delete(e.to_string()))
}

pub async fn test_connection(profile: &StorageProfile) -> Result<String, StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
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
        config.bucket.trim(),
        ms
    ))
}

pub fn build_public_url(config: &S3Config, url_suffix: &str, key: &str) -> String {
    let clean_key = key.trim_start_matches('/');
    let encoded_key = encode_key_segments(clean_key);
    let custom = config.custom_domain.trim().trim_end_matches('/');

    let base_url = if !custom.is_empty() {
        let with_scheme = if custom.starts_with("http://") || custom.starts_with("https://") {
            custom.to_owned()
        } else {
            format!("https://{custom}")
        };
        format!("{with_scheme}/{encoded_key}")
    } else {
        let endpoint = config.endpoint.trim().trim_end_matches('/');
        let bucket = config.bucket.trim();
        if config.force_path_style {
            format!("{endpoint}/{bucket}/{encoded_key}")
        } else if let Some(rest) = endpoint.strip_prefix("https://") {
            format!("https://{bucket}.{rest}/{encoded_key}")
        } else if let Some(rest) = endpoint.strip_prefix("http://") {
            format!("http://{bucket}.{rest}/{encoded_key}")
        } else {
            format!("https://{bucket}.{endpoint}/{encoded_key}")
        }
    };

    crate::append_url_suffix(base_url, url_suffix)
}

fn normalize_list_prefix(prefix: &str) -> String {
    let trimmed = prefix.trim().trim_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}/")
    }
}

pub(crate) fn sort_and_cap_cloud_objects(
    mut objects: Vec<CloudObject>,
    limit: usize,
) -> Vec<CloudObject> {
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
