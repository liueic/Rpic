//! GitHub Contents API storage backend powered by Apache OpenDAL.
//!
//! Uses a GitHub repository's default branch (OpenDAL 0.54 does not expose a
//! branch override on `services::Github`). Optionally pairs with jsDelivr or a
//! custom CDN domain for public URLs.

use opendal::services::Github;
use opendal::Operator;

use crate::opendal_shared::{
    configure_operator, delete_key, encode_key_segments, fingerprint_fields, get_or_build_operator,
    join_root_and_key, list_dir, normalize_root, probe_connection, read_bytes,
};
use crate::{CloudObject, GithubConfig, StorageError, StorageProfile, UploadRequest, UploadResult};

pub fn validate_github(config: &GithubConfig) -> Result<(), StorageError> {
    if config.owner.trim().is_empty() {
        return Err(StorageError::InvalidConfig("GitHub Owner（用户名/组织）不能为空".into()));
    }
    if config.repo.trim().is_empty() {
        return Err(StorageError::InvalidConfig("GitHub 仓库名不能为空".into()));
    }
    if config.token.trim().is_empty() {
        return Err(StorageError::InvalidConfig(
            "GitHub Personal Access Token 不能为空".into(),
        ));
    }
    Ok(())
}

pub(crate) fn cache_key(config: &GithubConfig) -> String {
    let root = normalize_root(&config.root);
    fingerprint_fields(
        "github",
        &[
            config.owner.trim(),
            config.repo.trim(),
            &root,
            config.token.trim(),
        ],
    )
}

pub(crate) fn build_operator(config: &GithubConfig) -> Result<Operator, StorageError> {
    validate_github(config)?;

    let key = cache_key(config);
    get_or_build_operator(key, || {
        let root = normalize_root(&config.root);
        let builder = Github::default()
            .owner(config.owner.trim())
            .repo(config.repo.trim())
            .root(&root)
            .token(config.token.trim());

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
    let config = profile.github_config()?;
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
    let config = profile.github_config()?;
    let op = build_operator(config)?;
    list_dir(&op, prefix, limit, |key| {
        build_public_url(config, &profile.url_suffix, key)
    })
    .await
}

pub async fn read(profile: &StorageProfile, key: &str) -> Result<Option<Vec<u8>>, StorageError> {
    let config = profile.github_config()?;
    let op = build_operator(config)?;
    read_bytes(&op, key).await
}

pub async fn delete(profile: &StorageProfile, key: &str) -> Result<(), StorageError> {
    let config = profile.github_config()?;
    let op = build_operator(config)?;
    delete_key(&op, key).await
}

pub async fn test_connection(profile: &StorageProfile) -> Result<String, StorageError> {
    let config = profile.github_config()?;
    let op = build_operator(config)?;
    let label = format!("{}/{}", config.owner.trim(), config.repo.trim());
    probe_connection(&op, &label).await
}

pub fn build_public_url(config: &GithubConfig, url_suffix: &str, key: &str) -> String {
    let owner = config.owner.trim();
    let repo = config.repo.trim();
    let full_path = join_root_and_key(&config.root, key);
    let encoded_full = encode_key_segments(&full_path);
    let custom = config.custom_domain.trim().trim_end_matches('/');

    let base_url = if !custom.is_empty() {
        let with_scheme = if custom.starts_with("http://") || custom.starts_with("https://") {
            custom.to_owned()
        } else {
            format!("https://{custom}")
        };
        let encoded_rel = encode_key_segments(key.trim_start_matches('/'));
        format!("{with_scheme}/{encoded_rel}")
    } else {
        format!("https://raw.githubusercontent.com/{owner}/{repo}/HEAD/{encoded_full}")
    };

    crate::append_url_suffix(base_url, url_suffix)
}
