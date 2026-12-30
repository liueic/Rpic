//! S3 and S3-compatible object storage backend powered by Apache OpenDAL.
//!
//! Supports AWS S3, Cloudflare R2, MinIO, Backblaze B2, Aliyun OSS (S3),
//! Tencent COS (S3), Qiniu Kodo (S3), and any custom S3-compatible endpoint.

use opendal::services::S3;
use opendal::Operator;

use crate::opendal_shared::{
    configure_operator, delete_key, encode_key_segments, fingerprint_fields, get_or_build_operator,
    list_dir, probe_connection, read_bytes,
};
use crate::{CloudObject, S3Config, StorageError, StorageProfile, UploadRequest, UploadResult};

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

pub(crate) fn cache_key(config: &S3Config) -> String {
    let region = if config.region.trim().is_empty() {
        "us-east-1"
    } else {
        config.region.trim()
    };
    let path_style = if config.force_path_style { "1" } else { "0" };
    fingerprint_fields(
        "s3",
        &[
            config.bucket.trim(),
            region,
            config.endpoint.trim(),
            config.access_key_id.trim(),
            config.secret_access_key.trim(),
            path_style,
        ],
    )
}

pub(crate) fn build_operator(config: &S3Config) -> Result<Operator, StorageError> {
    validate_s3(config)?;

    let key = cache_key(config);
    get_or_build_operator(key, || {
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

        let op = Operator::new(builder)
            .map_err(|e| StorageError::Init(e.to_string()))?
            .finish();
        configure_operator(op)
    })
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
    list_dir(&op, prefix, limit, |key| {
        build_public_url(config, &profile.url_suffix, key)
    })
    .await
}

pub async fn read(profile: &StorageProfile, key: &str) -> Result<Option<Vec<u8>>, StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    read_bytes(&op, key).await
}

pub async fn delete(profile: &StorageProfile, key: &str) -> Result<(), StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    delete_key(&op, key).await
}

pub async fn test_connection(profile: &StorageProfile) -> Result<String, StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    probe_connection(&op, config.bucket.trim()).await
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
