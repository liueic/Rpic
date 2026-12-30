//! WebDAV storage backend powered by Apache OpenDAL.
//!
//! Works with Nextcloud, ownCloud, Alist / OpenList, Jianguoyun, Synology NAS,
//! Nginx/Apache WebDAV, and any RFC 4918-compatible endpoint.

use opendal::services::Webdav;
use opendal::Operator;

use crate::opendal_shared::{
    configure_operator, delete_key, encode_key_segments, fingerprint_fields, get_or_build_operator,
    join_root_and_key, list_dir, normalize_root, probe_connection, read_bytes,
};
use crate::{CloudObject, StorageError, StorageProfile, UploadRequest, UploadResult, WebDavConfig};

pub fn validate_webdav(config: &WebDavConfig) -> Result<(), StorageError> {
    let endpoint = config.endpoint.trim();
    if endpoint.is_empty() {
        return Err(StorageError::InvalidConfig("WebDAV Endpoint 不能为空".into()));
    }
    if !endpoint.starts_with("http://") && !endpoint.starts_with("https://") {
        return Err(StorageError::InvalidConfig(
            "WebDAV Endpoint 必须以 http:// 或 https:// 开头".into(),
        ));
    }
    if config.use_bearer_token {
        if config.password.trim().is_empty() {
            return Err(StorageError::InvalidConfig(
                "已启用 Bearer Token 认证，请填写 Token".into(),
            ));
        }
    } else if !config.username.trim().is_empty() && config.password.is_empty() {
        return Err(StorageError::InvalidConfig(
            "已填写用户名，请同时填写密码".into(),
        ));
    }
    Ok(())
}

pub(crate) fn cache_key(config: &WebDavConfig) -> String {
    let endpoint = config.endpoint.trim().trim_end_matches('/');
    let root = normalize_root(&config.root);
    let (auth_mode, user, secret) = if config.use_bearer_token {
        ("bearer", "", config.password.trim())
    } else if !config.username.trim().is_empty() {
        ("basic", config.username.trim(), config.password.as_str())
    } else {
        ("anon", "", "")
    };
    fingerprint_fields("webdav", &[endpoint, &root, auth_mode, user, secret])
}

pub(crate) fn build_operator(config: &WebDavConfig) -> Result<Operator, StorageError> {
    validate_webdav(config)?;

    let key = cache_key(config);
    get_or_build_operator(key, || {
        let root = normalize_root(&config.root);
        let mut builder = Webdav::default()
            .endpoint(config.endpoint.trim().trim_end_matches('/'))
            .root(&root);

        if config.use_bearer_token {
            builder = builder.token(config.password.trim());
        } else if !config.username.trim().is_empty() {
            builder = builder
                .username(config.username.trim())
                .password(&config.password);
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
    let config = profile.webdav_config()?;
    let op = build_operator(config)?;
    let normalized_key = req.key.trim_start_matches('/').to_owned();

    op.write(&normalized_key, req.bytes)
        .await
        .map_err(|e| StorageError::Upload(e.to_string()))?;

    let public_url = build_public_url(config, &profile.url_suffix, &normalized_key);
    Ok(UploadResult {
        object_key: normalized_key,
        public_url,
    })
}

pub async fn list(
    profile: &StorageProfile,
    prefix: &str,
    limit: usize,
) -> Result<Vec<CloudObject>, StorageError> {
    let config = profile.webdav_config()?;
    let op = build_operator(config)?;
    list_dir(&op, prefix, limit, |key| {
        build_public_url(config, &profile.url_suffix, key)
    })
    .await
}

pub async fn read(profile: &StorageProfile, key: &str) -> Result<Option<Vec<u8>>, StorageError> {
    let config = profile.webdav_config()?;
    let op = build_operator(config)?;
    read_bytes(&op, key).await
}

pub async fn delete(profile: &StorageProfile, key: &str) -> Result<(), StorageError> {
    let config = profile.webdav_config()?;
    let op = build_operator(config)?;
    delete_key(&op, key).await
}

pub async fn test_connection(profile: &StorageProfile) -> Result<String, StorageError> {
    let config = profile.webdav_config()?;
    let op = build_operator(config)?;
    let label = format!(
        "{}{}",
        config.endpoint.trim().trim_end_matches('/'),
        normalize_root(&config.root)
    );
    probe_connection(&op, &label).await
}

pub fn build_public_url(config: &WebDavConfig, url_suffix: &str, key: &str) -> String {
    let clean_key = key.trim_start_matches('/');
    let custom = config.public_base_url.trim().trim_end_matches('/');

    let base_url = if !custom.is_empty() {
        let with_scheme = if custom.starts_with("http://") || custom.starts_with("https://") {
            custom.to_owned()
        } else {
            format!("https://{custom}")
        };
        let encoded = encode_key_segments(clean_key);
        format!("{with_scheme}/{encoded}")
    } else {
        let endpoint = config.endpoint.trim().trim_end_matches('/');
        let full_path = join_root_and_key(&config.root, clean_key);
        let encoded = encode_key_segments(&full_path);
        format!("{endpoint}/{encoded}")
    };

    crate::append_url_suffix(base_url, url_suffix)
}
