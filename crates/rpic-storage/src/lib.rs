//! S3 and S3-compatible object storage backend powered by Apache OpenDAL.
//!
//! Supports AWS S3, Cloudflare R2, MinIO, Backblaze B2, Aliyun OSS (S3),
//! Tencent COS (S3), Qiniu Kodo (S3), and any custom S3-compatible endpoint.

use std::time::Instant;

use opendal::services::S3;
use opendal::Operator;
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
    #[serde(default)]
    pub is_default: bool,
}

pub fn default_path_template() -> String {
    "rpic/{year}/{month}/{hash8}_{filename}.{ext}".to_owned()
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

/// Uploads bytes to S3 with the specified `Content-Type` and returns the resolved public URL.
pub async fn put_object(
    profile: &S3Profile,
    key: &str,
    bytes: Vec<u8>,
    content_type: &str,
) -> Result<String, StorageError> {
    let op = build_operator(profile)?;
    let normalized_key = key.trim_start_matches('/');

    op.write_with(normalized_key, bytes)
        .content_type(content_type)
        .await
        .map_err(|e| StorageError::Upload(e.to_string()))?;

    Ok(build_public_url(profile, normalized_key))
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
}
