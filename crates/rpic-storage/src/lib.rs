//! Pluggable storage backends for Rpic.
//!
//! Currently provides:
//! - [`ProviderKind::S3`]: S3 and S3-compatible object storage via Apache OpenDAL
//!   (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Aliyun OSS, Tencent COS, Qiniu Kodo).
//! - [`ProviderKind::Webdav`]: WebDAV servers via Apache OpenDAL (Nextcloud, ownCloud,
//!   Alist / OpenList, Jianguoyun, NAS, Nginx/Apache WebDAV).
//! - [`ProviderKind::Github`]: GitHub repository Contents API via Apache OpenDAL
//!   (with optional jsDelivr / custom CDN domain).
//! - [`ProviderKind::See`]: S.EE official API (`https://s.ee/api/v1`) with upload,
//!   history listing, deletion by hash, and read-only domain-based token testing.
//! - [`ProviderKind::Http`]: Generic HTTP POST/PUT `multipart/form-data` image hosts
//!   (NodeImage, Lsky Pro, SM.MS, Chevereto, EasyImage, or any custom upload API).

pub mod github;
pub mod http;
pub mod opendal_shared;
pub mod s3;
pub mod see;
pub mod webdav;

use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize};
use thiserror::Error;

/// Shared process-wide `reqwest::Client` with keep-alive connection pooling.
///
/// Reused by OpenDAL backends (via [`opendal::layers::HttpClientLayer`]), the
/// generic HTTP backend, and the S.EE backend so TCP/TLS connections are pooled
/// instead of spinning up separate pools per provider.
///
/// Intentionally omits a client-wide request timeout so OpenDAL's `TimeoutLayer`
/// (`60s` request / `120s` I/O timeout) remains authoritative while direct HTTP
/// backends set per-request timeouts on each `RequestBuilder`.
pub fn shared_reqwest_client() -> Result<&'static reqwest::Client, StorageError> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    match CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(8)
            .user_agent(concat!("Rpic/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
    }) {
        Ok(client) => Ok(client),
        Err(msg) => Err(StorageError::Init(msg.clone())),
    }
}

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("图床配置不完整: {0}")]
    InvalidConfig(String),
    #[error("初始化存储客户端失败: {0}")]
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
    #[error("当前图床不支持该操作: {0}")]
    Unsupported(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    #[default]
    S3,
    Webdav,
    Github,
    See,
    Http,
}

impl ProviderKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::S3 => "s3",
            Self::Webdav => "webdav",
            Self::Github => "github",
            Self::See => "see",
            Self::Http => "http",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "webdav" | "dav" => Self::Webdav,
            "github" | "gh" => Self::Github,
            "see" | "s.ee" => Self::See,
            "http" | "post" | "custom-http" => Self::Http,
            _ => Self::S3,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::S3 => "S3 对象存储",
            Self::Webdav => "WebDAV",
            Self::Github => "GitHub",
            Self::See => "S.EE",
            Self::Http => "HTTP POST 接口",
        }
    }

    pub fn capabilities(&self) -> ProviderCapabilities {
        match self {
            Self::S3 | Self::Webdav | Self::Github => ProviderCapabilities {
                can_upload: true,
                can_list: true,
                can_delete: true,
                can_read: true,
                can_sync_index: true,
                can_test_connection: true,
            },
            Self::See => ProviderCapabilities {
                can_upload: true,
                can_list: true,
                can_delete: true,
                can_read: false,
                can_sync_index: false,
                can_test_connection: true,
            },
            Self::Http => ProviderCapabilities {
                can_upload: true,
                can_list: false,
                can_delete: false,
                can_read: false,
                can_sync_index: false,
                can_test_connection: false,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub can_upload: bool,
    pub can_list: bool,
    pub can_delete: bool,
    pub can_read: bool,
    pub can_sync_index: bool,
    pub can_test_connection: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum HttpMethod {
    #[default]
    Post,
    Put,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Config {
    /// Custom S3 API endpoint, e.g. `https://<account>.r2.cloudflarestorage.com` or `http://127.0.0.1:9000`
    #[serde(default)]
    pub endpoint: String,
    /// Region string, e.g. `auto`, `us-east-1`, `ap-shanghai`
    #[serde(default)]
    pub region: String,
    #[serde(default)]
    pub bucket: String,
    #[serde(default)]
    pub access_key_id: String,
    #[serde(default)]
    pub secret_access_key: String,
    /// Use path-style URLs (`endpoint/bucket/key`) instead of virtual-host (`bucket.endpoint/key`).
    #[serde(default)]
    pub force_path_style: bool,
    /// Optional public CDN / custom domain (e.g. `https://img.example.com`).
    #[serde(default)]
    pub custom_domain: String,
    /// Default `Cache-Control` header applied on uploaded objects.
    #[serde(default = "default_cache_control")]
    pub cache_control: String,
}

impl Default for S3Config {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            region: "us-east-1".to_owned(),
            bucket: String::new(),
            access_key_id: String::new(),
            secret_access_key: String::new(),
            force_path_style: true,
            custom_domain: String::new(),
            cache_control: default_cache_control(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpConfig {
    /// Full upload API URL, e.g. `https://api.nodeimage.com/api/upload`.
    #[serde(default)]
    pub endpoint: String,
    /// HTTP verb (`POST` or `PUT`). Defaults to `POST`.
    #[serde(default)]
    pub method: HttpMethod,
    /// Multipart form field name carrying the image file (e.g. `image`, `file`, `smfile`).
    #[serde(default = "default_http_file_field")]
    pub file_field: String,
    /// Auth header name (e.g. `X-API-Key` or `Authorization`). Leave empty if unauthenticated.
    #[serde(default)]
    pub auth_header_name: String,
    /// Optional prefix prepended to `auth_secret` (e.g. `Bearer `).
    #[serde(default)]
    pub auth_header_prefix: String,
    /// API key / bearer token stored in OS Keychain when available.
    #[serde(default)]
    pub auth_secret: String,
    /// Additional HTTP request headers. Values may include `{secret}`.
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// Additional multipart text fields.
    #[serde(default)]
    pub extra_fields: BTreeMap<String, String>,
    /// Dot-separated JSON path extracting the public image URL (e.g. `links.direct`).
    #[serde(default = "default_http_response_url_path")]
    pub response_url_path: String,
    /// Optional dot-separated JSON path extracting the remote object ID / key (e.g. `image_id`).
    #[serde(default)]
    pub response_key_path: String,
    /// Optional dot-separated JSON path indicating upload success (e.g. `success`).
    #[serde(default)]
    pub response_success_path: String,
    /// Optional dot-separated JSON path extracting error message (e.g. `message`).
    #[serde(default)]
    pub response_error_path: String,
}

impl Default for HttpConfig {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            method: HttpMethod::Post,
            file_field: default_http_file_field(),
            auth_header_name: "X-API-Key".to_owned(),
            auth_header_prefix: String::new(),
            auth_secret: String::new(),
            headers: BTreeMap::new(),
            extra_fields: BTreeMap::new(),
            response_url_path: default_http_response_url_path(),
            response_key_path: String::new(),
            response_success_path: "success".to_owned(),
            response_error_path: "message".to_owned(),
        }
    }
}

impl HttpConfig {
    pub fn nodeimage_preset(api_key: impl Into<String>) -> Self {
        Self {
            endpoint: "https://api.nodeimage.com/api/upload".to_owned(),
            method: HttpMethod::Post,
            file_field: "image".to_owned(),
            auth_header_name: "X-API-Key".to_owned(),
            auth_header_prefix: String::new(),
            auth_secret: api_key.into(),
            headers: BTreeMap::new(),
            extra_fields: BTreeMap::new(),
            response_url_path: "links.direct".to_owned(),
            response_key_path: "image_id".to_owned(),
            response_success_path: "success".to_owned(),
            response_error_path: "message".to_owned(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeeConfig {
    /// API base URL, defaults to `https://s.ee/api/v1`.
    #[serde(default = "see::default_base_url")]
    pub base_url: String,
    /// S.EE API access token stored in OS Keychain when available.
    #[serde(default)]
    pub api_token: String,
    /// Optional domain for file sharing URLs (from `GET /api/v1/file/domains`).
    #[serde(default)]
    pub domain: String,
    /// Upload as private (`is_private=1`) instead of public (`0`).
    #[serde(default)]
    pub is_private: bool,
}

impl Default for SeeConfig {
    fn default() -> Self {
        Self {
            base_url: see::default_base_url(),
            api_token: String::new(),
            domain: String::new(),
            is_private: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConfig {
    /// WebDAV server endpoint, e.g. `https://dav.jianguoyun.com/dav` or `https://nas.example.com/dav`.
    #[serde(default)]
    pub endpoint: String,
    /// Working root directory inside WebDAV storage (e.g. `/images`).
    #[serde(default = "default_root_path")]
    pub root: String,
    /// Basic Auth username (ignored when `use_bearer_token` is true).
    #[serde(default)]
    pub username: String,
    /// Basic Auth password or Bearer token stored in OS Keychain when available.
    #[serde(default)]
    pub password: String,
    /// Use `Authorization: Bearer <password>` instead of Basic Auth.
    #[serde(default)]
    pub use_bearer_token: bool,
    /// Optional public download / CDN base URL mapped to `root` (e.g. `https://cdn.example.com/images`).
    #[serde(default)]
    pub public_base_url: String,
}

impl Default for WebDavConfig {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            root: default_root_path(),
            username: String::new(),
            password: String::new(),
            use_bearer_token: false,
            public_base_url: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubConfig {
    /// GitHub repository owner (user or organization).
    #[serde(default)]
    pub owner: String,
    /// GitHub repository name.
    #[serde(default)]
    pub repo: String,
    /// Working root directory inside the repository (e.g. `/images`).
    #[serde(default = "default_root_path")]
    pub root: String,
    /// GitHub Personal Access Token stored in OS Keychain when available.
    #[serde(default)]
    pub token: String,
    /// Optional CDN / custom domain base URL mapped to `root`
    /// (e.g. `https://cdn.jsdelivr.net/gh/owner/repo@main/images`).
    #[serde(default)]
    pub custom_domain: String,
}

impl Default for GithubConfig {
    fn default() -> Self {
        Self {
            owner: String::new(),
            repo: String::new(),
            root: default_root_path(),
            token: String::new(),
            custom_domain: String::new(),
        }
    }
}

fn default_root_path() -> String {
    "/".to_owned()
}

/// Legacy flat S3 profile retained for backward-compatible JSON import/export and tests.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Profile {
    pub id: String,
    pub name: String,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    #[serde(default)]
    pub secret_access_key: String,
    #[serde(default)]
    pub force_path_style: bool,
    #[serde(default)]
    pub custom_domain: String,
    #[serde(default = "default_path_template")]
    pub path_template: String,
    #[serde(default)]
    pub url_suffix: String,
    #[serde(default = "default_cache_control")]
    pub cache_control: String,
    #[serde(default)]
    pub is_default: bool,
}

/// Unified multi-provider storage profile persisted in SQLite and passed between core & UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub provider: ProviderKind,
    #[serde(default = "default_path_template")]
    pub path_template: String,
    #[serde(default)]
    pub url_suffix: String,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub s3: Option<S3Config>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webdav: Option<WebDavConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github: Option<GithubConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub see: Option<SeeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http: Option<HttpConfig>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaggedStorageProfile {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    provider: ProviderKind,
    #[serde(default = "default_path_template")]
    path_template: String,
    #[serde(default)]
    url_suffix: String,
    #[serde(default)]
    is_default: bool,
    #[serde(default)]
    s3: Option<S3Config>,
    #[serde(default)]
    webdav: Option<WebDavConfig>,
    #[serde(default)]
    github: Option<GithubConfig>,
    #[serde(default)]
    see: Option<SeeConfig>,
    #[serde(default)]
    http: Option<HttpConfig>,
}

impl<'de> Deserialize<'de> for StorageProfile {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = serde_json::Value::deserialize(deserializer)?;
        let has_provider_or_nested = value.get("provider").is_some()
            || value.get("s3").is_some()
            || value.get("webdav").is_some()
            || value.get("github").is_some()
            || value.get("see").is_some()
            || value.get("http").is_some();

        if has_provider_or_nested {
            let tagged: TaggedStorageProfile =
                serde_json::from_value(value).map_err(serde::de::Error::custom)?;
            Ok(StorageProfile {
                id: tagged.id,
                name: tagged.name,
                provider: tagged.provider,
                path_template: if tagged.path_template.trim().is_empty() {
                    default_path_template()
                } else {
                    tagged.path_template
                },
                url_suffix: tagged.url_suffix,
                is_default: tagged.is_default,
                s3: tagged.s3,
                webdav: tagged.webdav,
                github: tagged.github,
                see: tagged.see,
                http: tagged.http,
            })
        } else {
            let legacy: S3Profile =
                serde_json::from_value(value).map_err(serde::de::Error::custom)?;
            Ok(StorageProfile::from(legacy))
        }
    }
}

impl From<S3Profile> for StorageProfile {
    fn from(p: S3Profile) -> Self {
        Self {
            id: p.id,
            name: p.name,
            provider: ProviderKind::S3,
            path_template: if p.path_template.trim().is_empty() {
                default_path_template()
            } else {
                p.path_template
            },
            url_suffix: p.url_suffix,
            is_default: p.is_default,
            s3: Some(S3Config {
                endpoint: p.endpoint,
                region: p.region,
                bucket: p.bucket,
                access_key_id: p.access_key_id,
                secret_access_key: p.secret_access_key,
                force_path_style: p.force_path_style,
                custom_domain: p.custom_domain,
                cache_control: if p.cache_control.trim().is_empty() {
                    default_cache_control()
                } else {
                    p.cache_control
                },
            }),
            webdav: None,
            github: None,
            see: None,
            http: None,
        }
    }
}

impl StorageProfile {
    pub fn capabilities(&self) -> ProviderCapabilities {
        self.provider.capabilities()
    }

    pub fn s3_config(&self) -> Result<&S3Config, StorageError> {
        self.s3
            .as_ref()
            .ok_or_else(|| StorageError::InvalidConfig("缺少 S3 配置参数".into()))
    }

    pub fn webdav_config(&self) -> Result<&WebDavConfig, StorageError> {
        self.webdav
            .as_ref()
            .ok_or_else(|| StorageError::InvalidConfig("缺少 WebDAV 配置参数".into()))
    }

    pub fn github_config(&self) -> Result<&GithubConfig, StorageError> {
        self.github
            .as_ref()
            .ok_or_else(|| StorageError::InvalidConfig("缺少 GitHub 配置参数".into()))
    }

    pub fn see_config(&self) -> Result<&SeeConfig, StorageError> {
        self.see
            .as_ref()
            .ok_or_else(|| StorageError::InvalidConfig("缺少 S.EE 配置参数".into()))
    }

    pub fn http_config(&self) -> Result<&HttpConfig, StorageError> {
        self.http
            .as_ref()
            .ok_or_else(|| StorageError::InvalidConfig("缺少 HTTP 接口配置参数".into()))
    }

    pub fn secret(&self) -> &str {
        match self.provider {
            ProviderKind::S3 => self
                .s3
                .as_ref()
                .map(|c| c.secret_access_key.as_str())
                .unwrap_or(""),
            ProviderKind::Webdav => self
                .webdav
                .as_ref()
                .map(|c| c.password.as_str())
                .unwrap_or(""),
            ProviderKind::Github => self
                .github
                .as_ref()
                .map(|c| c.token.as_str())
                .unwrap_or(""),
            ProviderKind::See => self
                .see
                .as_ref()
                .map(|c| c.api_token.as_str())
                .unwrap_or(""),
            ProviderKind::Http => self
                .http
                .as_ref()
                .map(|c| c.auth_secret.as_str())
                .unwrap_or(""),
        }
    }

    pub fn set_secret(&mut self, secret: String) {
        match self.provider {
            ProviderKind::S3 => {
                self.s3.get_or_insert_with(S3Config::default).secret_access_key = secret;
            }
            ProviderKind::Webdav => {
                self.webdav.get_or_insert_with(WebDavConfig::default).password = secret;
            }
            ProviderKind::Github => {
                self.github.get_or_insert_with(GithubConfig::default).token = secret;
            }
            ProviderKind::See => {
                self.see.get_or_insert_with(SeeConfig::default).api_token = secret;
            }
            ProviderKind::Http => {
                self.http.get_or_insert_with(HttpConfig::default).auth_secret = secret;
            }
        }
    }

    pub fn clear_secret(&mut self) {
        self.set_secret(String::new());
    }

    pub fn subtitle(&self) -> String {
        match self.provider {
            ProviderKind::S3 => self
                .s3
                .as_ref()
                .map(|c| c.bucket.trim().to_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| self.name.clone()),
            ProviderKind::Webdav => self
                .webdav
                .as_ref()
                .map(|c| extract_url_host(&c.endpoint))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "WebDAV".to_owned()),
            ProviderKind::Github => self
                .github
                .as_ref()
                .map(|c| {
                    let owner = c.owner.trim();
                    let repo = c.repo.trim();
                    if !owner.is_empty() && !repo.is_empty() {
                        format!("{owner}/{repo}")
                    } else {
                        String::new()
                    }
                })
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "GitHub".to_owned()),
            ProviderKind::See => self
                .see
                .as_ref()
                .map(|c| c.domain.trim().to_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "s.ee".to_owned()),
            ProviderKind::Http => self
                .http
                .as_ref()
                .map(|c| extract_url_host(&c.endpoint))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "HTTP POST".to_owned()),
        }
    }

    pub fn validate(&self) -> Result<(), StorageError> {
        match self.provider {
            ProviderKind::S3 => s3::validate_s3(self.s3_config()?),
            ProviderKind::Webdav => webdav::validate_webdav(self.webdav_config()?),
            ProviderKind::Github => github::validate_github(self.github_config()?),
            ProviderKind::See => see::validate_see(self.see_config()?),
            ProviderKind::Http => http::validate_http(self.http_config()?),
        }
    }
}

pub fn default_path_template() -> String {
    "{year}/{month}/{day}/{md5}.{ext}".to_owned()
}

pub fn default_cache_control() -> String {
    "public, max-age=31536000, immutable".to_owned()
}

fn default_http_file_field() -> String {
    "image".to_owned()
}

fn default_http_response_url_path() -> String {
    "url".to_owned()
}

pub fn append_url_suffix(base_url: String, url_suffix: &str) -> String {
    let suffix = url_suffix.trim();
    if suffix.is_empty() {
        base_url
    } else {
        format!("{base_url}{suffix}")
    }
}

fn extract_url_host(url: &str) -> String {
    let trimmed = url.trim();
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .to_owned()
}

#[derive(Debug, Clone)]
pub struct UploadRequest {
    /// Rendered object path template (used by S3 as object key and as fallback key for HTTP).
    pub key: String,
    /// Filename with extension sent in multipart uploads (e.g. `d41d8cd9.webp`).
    pub filename: String,
    pub bytes: Vec<u8>,
    pub content_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadResult {
    pub object_key: String,
    pub public_url: String,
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

/// Dispatches an image upload to the backend matching `profile.provider`.
pub async fn upload_object(
    profile: &StorageProfile,
    req: UploadRequest,
) -> Result<UploadResult, StorageError> {
    match profile.provider {
        ProviderKind::S3 => s3::upload(profile, req).await,
        ProviderKind::Webdav => webdav::upload(profile, req).await,
        ProviderKind::Github => github::upload(profile, req).await,
        ProviderKind::See => see::upload(profile, req).await,
        ProviderKind::Http => http::upload(profile, req).await,
    }
}

/// Convenience helper for uploading raw bytes with a target key (used by sync index too).
pub async fn put_object(
    profile: &StorageProfile,
    key: &str,
    bytes: Vec<u8>,
    content_type: &str,
) -> Result<String, StorageError> {
    let filename = key
        .trim_start_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("image")
        .to_owned();
    let res = upload_object(
        profile,
        UploadRequest {
            key: key.to_owned(),
            filename,
            bytes,
            content_type: content_type.to_owned(),
        },
    )
    .await?;
    Ok(res.public_url)
}

pub async fn list_objects(
    profile: &StorageProfile,
    prefix: &str,
    limit: usize,
) -> Result<Vec<CloudObject>, StorageError> {
    match profile.provider {
        ProviderKind::S3 => s3::list(profile, prefix, limit).await,
        ProviderKind::Webdav => webdav::list(profile, prefix, limit).await,
        ProviderKind::Github => github::list(profile, prefix, limit).await,
        ProviderKind::See => see::list(profile, limit).await,
        ProviderKind::Http => Err(StorageError::Unsupported(
            "HTTP POST 图床不支持浏览云端目录".into(),
        )),
    }
}

pub async fn get_object_bytes(
    profile: &StorageProfile,
    key: &str,
) -> Result<Option<Vec<u8>>, StorageError> {
    match profile.provider {
        ProviderKind::S3 => s3::read(profile, key).await,
        ProviderKind::Webdav => webdav::read(profile, key).await,
        ProviderKind::Github => github::read(profile, key).await,
        ProviderKind::See => Err(StorageError::Unsupported(
            "S.EE 不支持读取任意云端索引对象".into(),
        )),
        ProviderKind::Http => Err(StorageError::Unsupported(
            "HTTP POST 图床不支持读取云端对象".into(),
        )),
    }
}

pub async fn delete_object(profile: &StorageProfile, key: &str) -> Result<(), StorageError> {
    match profile.provider {
        ProviderKind::S3 => s3::delete(profile, key).await,
        ProviderKind::Webdav => webdav::delete(profile, key).await,
        ProviderKind::Github => github::delete(profile, key).await,
        ProviderKind::See => see::delete(profile, key).await,
        ProviderKind::Http => Err(StorageError::Unsupported(
            "HTTP POST 图床不支持删除云端对象".into(),
        )),
    }
}

pub async fn test_connection(profile: &StorageProfile) -> Result<String, StorageError> {
    match profile.provider {
        ProviderKind::S3 => s3::test_connection(profile).await,
        ProviderKind::Webdav => webdav::test_connection(profile).await,
        ProviderKind::Github => github::test_connection(profile).await,
        ProviderKind::See => see::test_connection(profile).await,
        ProviderKind::Http => {
            http::validate_http(profile.http_config()?)?;
            Err(StorageError::Unsupported(
                "HTTP POST 图床配置格式有效；为避免写入探测图片消耗配额，请直接上传一张测试图片验证".into(),
            ))
        }
    }
}

pub fn build_public_url(profile: &StorageProfile, key: &str) -> String {
    match profile.provider {
        ProviderKind::S3 => match profile.s3.as_ref() {
            Some(config) => s3::build_public_url(config, &profile.url_suffix, key),
            None => String::new(),
        },
        ProviderKind::Webdav => match profile.webdav.as_ref() {
            Some(config) => webdav::build_public_url(config, &profile.url_suffix, key),
            None => String::new(),
        },
        ProviderKind::Github => match profile.github.as_ref() {
            Some(config) => github::build_public_url(config, &profile.url_suffix, key),
            None => String::new(),
        },
        ProviderKind::See | ProviderKind::Http => key.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn sample_s3_profile() -> StorageProfile {
        StorageProfile::from(S3Profile {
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
        })
    }

    #[test]
    fn builds_virtual_host_and_path_style_urls() {
        let mut p = sample_s3_profile();
        assert_eq!(
            build_public_url(&p, "rpic/2026/a b.webp"),
            "https://my-bucket.s3.us-east-1.amazonaws.com/rpic/2026/a%20b.webp"
        );

        p.s3.as_mut().unwrap().force_path_style = true;
        assert_eq!(
            build_public_url(&p, "rpic/2026/demo.webp"),
            "https://s3.us-east-1.amazonaws.com/my-bucket/rpic/2026/demo.webp"
        );

        p.s3.as_mut().unwrap().custom_domain = "https://img.example.com/".into();
        p.url_suffix = "?v=1".into();
        assert_eq!(
            build_public_url(&p, "rpic/2026/demo.webp"),
            "https://img.example.com/rpic/2026/demo.webp?v=1"
        );
    }

    #[test]
    fn deserializes_legacy_s3_and_tagged_http_profiles() {
        let legacy_json = r#"{
            "id": "p-legacy",
            "name": "Legacy R2",
            "endpoint": "https://acc.r2.cloudflarestorage.com",
            "region": "auto",
            "bucket": "assets",
            "accessKeyId": "ak",
            "secretAccessKey": "sk"
        }"#;
        let parsed: StorageProfile = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.provider, ProviderKind::S3);
        assert_eq!(parsed.subtitle(), "assets");
        assert_eq!(parsed.secret(), "sk");
        assert_eq!(parsed.s3.as_ref().unwrap().cache_control, default_cache_control());
        assert_eq!(parsed.path_template, default_path_template());

        let http_json = r#"{
            "id": "p-node",
            "name": "NodeImage",
            "provider": "http",
            "http": {
                "endpoint": "https://api.nodeimage.com/api/upload",
                "fileField": "image",
                "authHeaderName": "X-API-Key",
                "authSecret": "ni-secret",
                "responseUrlPath": "links.direct",
                "responseKeyPath": "image_id",
                "responseSuccessPath": "success",
                "responseErrorPath": "message"
            }
        }"#;
        let http_prof: StorageProfile = serde_json::from_str(http_json).unwrap();
        assert_eq!(http_prof.provider, ProviderKind::Http);
        assert_eq!(http_prof.subtitle(), "api.nodeimage.com");
        assert_eq!(http_prof.secret(), "ni-secret");
        assert!(http_prof.capabilities().can_upload);
        assert!(!http_prof.capabilities().can_list);
        assert!(!http_prof.capabilities().can_delete);
    }

    #[test]
    fn parses_nodeimage_style_and_nested_array_json_responses() {
        let cfg = HttpConfig::nodeimage_preset("k");
        let ok_body = r#"{
            "success": true,
            "message": "Image uploaded successfully",
            "image_id": "fGl09HA7bhuO8Zy7V6qGXDprXaPzPYmY",
            "filename": "fGl09HA7bhuO8Zy7V6qGXDprXaPzPYmY.png",
            "links": {
                "direct": "https://cdn.nodeimage.com/i/fGl09HA7bhuO8Zy7V6qGXDprXaPzPYmY.png"
            }
        }"#;
        let (url, key) = http::parse_upload_response(&cfg, ok_body).unwrap();
        assert_eq!(
            url,
            "https://cdn.nodeimage.com/i/fGl09HA7bhuO8Zy7V6qGXDprXaPzPYmY.png"
        );
        assert_eq!(key.as_deref(), Some("fGl09HA7bhuO8Zy7V6qGXDprXaPzPYmY"));

        let fail_body = r#"{"success":false,"message":"Invalid API key"}"#;
        let err = http::parse_upload_response(&cfg, fail_body).unwrap_err();
        assert!(err.to_string().contains("Invalid API key"));

        let mut arr_cfg = HttpConfig::default();
        arr_cfg.response_url_path = "$.data.0.src".into();
        arr_cfg.response_success_path = String::new();
        let (arr_url, _) =
            http::parse_upload_response(&arr_cfg, r#"{"data":[{"src":"https://img/1.webp"}]}"#)
                .unwrap();
        assert_eq!(arr_url, "https://img/1.webp");
    }

    #[tokio::test]
    async fn http_backend_uploads_multipart_with_auth_header() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = sock.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(hdr_end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let hdr = String::from_utf8_lossy(&buf[..hdr_end]);
                    let content_len = hdr
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.trim()
                                .eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())?
                        })
                        .unwrap_or(0);
                    if buf.len() >= hdr_end + 4 + content_len {
                        break;
                    }
                }
            }
            let captured = String::from_utf8_lossy(&buf).into_owned();
            let resp_body = r#"{"success":true,"image_id":"img-99","links":{"direct":"https://cdn.nodeimage.com/i/img-99.webp"}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                resp_body.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            captured
        });

        let mut cfg = HttpConfig::nodeimage_preset("secret-api-key-123");
        cfg.endpoint = format!("http://127.0.0.1:{port}/api/upload");
        cfg.extra_fields.insert("album".into(), "blog".into());

        let profile = StorageProfile {
            id: "node-1".into(),
            name: "NodeImage".into(),
            provider: ProviderKind::Http,
            path_template: default_path_template(),
            url_suffix: String::new(),
            is_default: true,
            s3: None,
            webdav: None,
            github: None,
            see: None,
            http: Some(cfg),
        };

        let result = upload_object(
            &profile,
            UploadRequest {
                key: "2026/12/demo.webp".into(),
                filename: "demo.webp".into(),
                bytes: b"fake-webp-bytes".to_vec(),
                content_type: "image/webp".into(),
            },
        )
        .await
        .unwrap();

        assert_eq!(result.object_key, "img-99");
        assert_eq!(
            result.public_url,
            "https://cdn.nodeimage.com/i/img-99.webp"
        );

        let captured = server.await.unwrap();
        let lower = captured.to_ascii_lowercase();
        assert!(lower.starts_with("post /api/upload http/1.1"));
        assert!(lower.contains("x-api-key: secret-api-key-123"));
        assert!(captured.contains("name=\"image\"; filename=\"demo.webp\""));
        assert!(captured.contains("Content-Type: image/webp"));
        assert!(captured.contains("name=\"album\""));
        assert!(captured.contains("blog"));
        assert!(captured.contains("fake-webp-bytes"));
    }

    #[tokio::test]
    async fn see_backend_supports_upload_list_delete_and_domain_test() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for _ in 0..4 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = sock.read(&mut chunk).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(hdr_end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let hdr = String::from_utf8_lossy(&buf[..hdr_end]);
                        let content_len = hdr
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.trim()
                                    .eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())?
                            })
                            .unwrap_or(0);
                        if buf.len() >= hdr_end + 4 + content_len {
                            break;
                        }
                    }
                }
                let raw = String::from_utf8_lossy(&buf).into_owned();
                let first_line = raw.lines().next().unwrap_or("").to_owned();
                seen.push((first_line.clone(), raw));

                let body = if first_line.starts_with("POST /api/v1/file/upload ") {
                    r#"{"code":200,"success":true,"message":"success","data":{"filename":"demo.webp","hash":"del-hash-1","url":"https://i.see.you/2026/12/demo.webp"}}"#
                } else if first_line.starts_with("GET /api/v1/file/domains ") {
                    r#"{"code":200,"success":true,"data":["s.ee","i.see.you"]}"#
                } else if first_line.starts_with("GET /api/v1/files?page=1 ") {
                    r#"{"code":200,"success":true,"data":[{"filename":"demo.webp","hash":"del-hash-1","size":4096,"url":"https://i.see.you/2026/12/demo.webp","created_at":"2026-12-28T07:00:00Z"}]}"#
                } else if first_line.starts_with("GET /api/v1/file/delete/del-hash-1 ") {
                    r#"{"code":200,"success":true,"message":"deleted"}"#
                } else {
                    r#"{"success":false,"message":"unexpected route"}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
            seen
        });

        let profile = StorageProfile {
            id: "see-1".into(),
            name: "S.EE".into(),
            provider: ProviderKind::See,
            path_template: default_path_template(),
            url_suffix: String::new(),
            is_default: true,
            s3: None,
            webdav: None,
            github: None,
            see: Some(SeeConfig {
                base_url: format!("http://127.0.0.1:{port}/api/v1"),
                api_token: "see-token-xyz".into(),
                domain: "i.see.you".into(),
                is_private: true,
            }),
            http: None,
        };

        assert!(profile.capabilities().can_upload);
        assert!(profile.capabilities().can_list);
        assert!(profile.capabilities().can_delete);
        assert!(profile.capabilities().can_test_connection);
        assert!(!profile.capabilities().can_sync_index);
        assert_eq!(profile.subtitle(), "i.see.you");

        let up = upload_object(
            &profile,
            UploadRequest {
                key: "2026/12/demo.webp".into(),
                filename: "demo.webp".into(),
                bytes: b"see-image-bytes".to_vec(),
                content_type: "image/webp".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(up.object_key, "del-hash-1");
        assert_eq!(up.public_url, "https://i.see.you/2026/12/demo.webp");

        let msg = test_connection(&profile).await.unwrap();
        assert!(msg.contains("s.ee, i.see.you"));

        let listed = list_objects(&profile, "", 30).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].key, "del-hash-1");
        assert_eq!(listed[0].public_url, "https://i.see.you/2026/12/demo.webp");

        delete_object(&profile, "del-hash-1").await.unwrap();

        let requests = server.await.unwrap();
        assert!(requests[0]
            .1
            .to_ascii_lowercase()
            .contains("authorization: see-token-xyz"));
        assert!(!requests[0]
            .1
            .to_ascii_lowercase()
            .contains("authorization: bearer see-token-xyz"));
        assert!(requests[0].1.contains("name=\"file\"; filename=\"demo.webp\""));
        assert!(requests[0].1.contains("name=\"domain\""));
        assert!(requests[0].1.contains("i.see.you"));
        assert!(requests[0].1.contains("name=\"is_private\""));
        assert!(requests[0].1.contains("1"));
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

        let sorted = opendal_shared::sort_and_cap_cloud_objects(items.clone(), 0);
        let keys: Vec<&str> = sorted.iter().map(|o| o.key.as_str()).collect();
        assert_eq!(
            keys,
            vec!["2026/sub-a/", "2026/sub-b/", "2026/new.webp", "2026/old.webp"]
        );

        let capped = opendal_shared::sort_and_cap_cloud_objects(items, 2);
        assert_eq!(capped.len(), 2);
        assert!(capped.iter().all(|o| o.is_dir));
    }

    #[test]
    fn builds_webdav_and_github_public_urls_and_deserializes_profiles() {
        let dav_json = r#"{
            "id": "dav-1",
            "name": "My WebDAV",
            "provider": "webdav",
            "urlSuffix": "?raw=1",
            "webdav": {
                "endpoint": "https://dav.example.com/dav/",
                "root": "/pics/",
                "username": "alice",
                "password": "pw",
                "publicBaseUrl": ""
            }
        }"#;
        let mut dav: StorageProfile = serde_json::from_str(dav_json).unwrap();
        assert_eq!(dav.provider, ProviderKind::Webdav);
        assert_eq!(dav.subtitle(), "dav.example.com");
        assert_eq!(dav.secret(), "pw");
        assert!(dav.capabilities().can_sync_index);
        assert_eq!(
            build_public_url(&dav, "2026/a b.webp"),
            "https://dav.example.com/dav/pics/2026/a%20b.webp?raw=1"
        );
        dav.webdav.as_mut().unwrap().public_base_url = "https://cdn.example.com/pics/".into();
        assert_eq!(
            build_public_url(&dav, "2026/demo.webp"),
            "https://cdn.example.com/pics/2026/demo.webp?raw=1"
        );

        let gh_json = r#"{
            "id": "gh-1",
            "name": "GitHub Img",
            "provider": "github",
            "github": {
                "owner": "liueic",
                "repo": "images",
                "root": "/assets/",
                "token": "ghp_xxx"
            }
        }"#;
        let mut gh: StorageProfile = serde_json::from_str(gh_json).unwrap();
        assert_eq!(gh.provider, ProviderKind::Github);
        assert_eq!(gh.subtitle(), "liueic/images");
        assert_eq!(gh.secret(), "ghp_xxx");
        assert!(gh.capabilities().can_list);
        assert_eq!(
            build_public_url(&gh, "2026/12/pic.webp"),
            "https://raw.githubusercontent.com/liueic/images/HEAD/assets/2026/12/pic.webp"
        );
        gh.github.as_mut().unwrap().custom_domain =
            "https://cdn.jsdelivr.net/gh/liueic/images@main/assets".into();
        assert_eq!(
            build_public_url(&gh, "2026/12/pic.webp"),
            "https://cdn.jsdelivr.net/gh/liueic/images@main/assets/2026/12/pic.webp"
        );
    }

    #[tokio::test]
    async fn shared_reqwest_client_is_singleton_and_sends_user_agent() {
        let c1 = shared_reqwest_client().expect("shared client init");
        let c2 = opendal_shared::shared_reqwest_client().expect("re-exported client init");
        assert!(std::ptr::eq(c1, c2));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 2048];
            loop {
                let n = sock.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
            sock.write_all(resp.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        });

        let resp = c1
            .get(format!("http://127.0.0.1:{port}/health"))
            .send()
            .await
            .unwrap();
        assert!(resp.status().is_success());
        assert_eq!(resp.text().await.unwrap(), "ok");

        let raw_req = server.await.unwrap().to_ascii_lowercase();
        let expected_ua = format!("user-agent: rpic/{}", env!("CARGO_PKG_VERSION"));
        assert!(
            raw_req.contains(&expected_ua),
            "expected `{expected_ua}` in request headers, got:\n{raw_req}"
        );
    }

    #[tokio::test]
    async fn opendal_http_client_layer_configures_all_services_and_uses_shared_client() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let mut captured = Vec::new();
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 2048];
                loop {
                    let n = sock.read(&mut chunk).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let raw = String::from_utf8_lossy(&buf).into_owned();
                captured.push(raw);

                let body = b"hello-opendal-054";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                sock.write_all(body).await.unwrap();
            }
            captured
        });

        // Verify S3 and GitHub operators configure cleanly under OpenDAL 0.54 + HttpClientLayer.
        let s3_cfg = S3Config {
            endpoint: format!("http://127.0.0.1:{port}"),
            region: "us-east-1".into(),
            bucket: "test-bucket".into(),
            access_key_id: "ak-layer".into(),
            secret_access_key: "sk-layer".into(),
            force_path_style: true,
            custom_domain: String::new(),
            cache_control: default_cache_control(),
        };
        let s3_op = s3::build_operator(&s3_cfg).expect("s3 operator builds under 0.54");
        assert_eq!(s3_op.info().scheme().into_static(), "s3");

        let gh_cfg = GithubConfig {
            owner: "octocat".into(),
            repo: "assets".into(),
            root: "/img".into(),
            token: "ghp_layer_test".into(),
            custom_domain: String::new(),
        };
        let gh_op = github::build_operator(&gh_cfg).expect("github operator builds under 0.54");
        assert_eq!(gh_op.info().scheme().into_static(), "github");

        // Verify WebDAV operator executes real HTTP requests through HttpClientLayer
        // using the shared reqwest::Client (with Rpic User-Agent) and reuses cached Operator.
        let dav_profile = StorageProfile {
            id: "dav-layer-test".into(),
            name: "Local WebDAV".into(),
            provider: ProviderKind::Webdav,
            path_template: default_path_template(),
            url_suffix: String::new(),
            is_default: false,
            s3: None,
            webdav: Some(WebDavConfig {
                endpoint: format!("http://127.0.0.1:{port}/dav"),
                root: "/pics".into(),
                username: String::new(),
                password: String::new(),
                use_bearer_token: false,
                public_base_url: String::new(),
            }),
            github: None,
            see: None,
            http: None,
        };

        let first = get_object_bytes(&dav_profile, "hello.txt").await.unwrap();
        let second = get_object_bytes(&dav_profile, "hello.txt").await.unwrap();
        assert_eq!(first.as_deref(), Some(b"hello-opendal-054".as_slice()));
        assert_eq!(second.as_deref(), Some(b"hello-opendal-054".as_slice()));

        let requests = server.await.unwrap();
        assert_eq!(requests.len(), 2);
        let expected_ua = format!("user-agent: rpic/{}", env!("CARGO_PKG_VERSION"));
        for req in &requests {
            let lower = req.to_ascii_lowercase();
            assert!(
                lower.starts_with("get /dav/pics/hello.txt "),
                "unexpected WebDAV request line:\n{req}"
            );
            assert!(
                lower.contains(&expected_ua),
                "expected HttpClientLayer to inject shared reqwest client with `{expected_ua}`, got:\n{req}"
            );
        }
    }

    #[test]
    fn operator_cache_hits_evicts_lru_and_fingerprints_provider_configs() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Mutex;

        assert_eq!(opendal_shared::OPERATOR_CACHE_MAX_ENTRIES, 32);

        let cache = Mutex::new(opendal_shared::OperatorCache::new(2));
        let builds = AtomicUsize::new(0);

        let make_op = |bucket: &str| -> Result<opendal::Operator, StorageError> {
            builds.fetch_add(1, Ordering::SeqCst);
            let builder = opendal::services::S3::default()
                .bucket(bucket)
                .region("us-east-1")
                .endpoint("http://127.0.0.1:9000")
                .access_key_id("ak")
                .secret_access_key("sk")
                .disable_config_load()
                .disable_ec2_metadata();
            let op = opendal::Operator::new(builder)
                .map_err(|e| StorageError::Init(e.to_string()))?
                .finish();
            opendal_shared::configure_operator(op)
        };

        // First insert: miss -> builds = 1
        let op_a1 =
            opendal_shared::get_or_build_operator_in(&cache, "k-a".into(), || make_op("bucket-a"))
                .unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 1);
        assert_eq!(op_a1.info().name(), "bucket-a");

        // Second lookup of same key: cache hit -> builds still 1
        let op_a2 =
            opendal_shared::get_or_build_operator_in(&cache, "k-a".into(), || make_op("bucket-a"))
                .unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 1);
        assert_eq!(op_a2.info().name(), "bucket-a");

        // Insert second entry -> reaches cap of 2
        let _op_b =
            opendal_shared::get_or_build_operator_in(&cache, "k-b".into(), || make_op("bucket-b"))
                .unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 2);
        assert_eq!(cache.lock().unwrap().len(), 2);

        // Touch k-a so k-b becomes least recently used
        let _ =
            opendal_shared::get_or_build_operator_in(&cache, "k-a".into(), || make_op("bucket-a"))
                .unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 2);

        // Insert k-c -> must evict k-b (LRU), keeping k-a and k-c
        let _op_c =
            opendal_shared::get_or_build_operator_in(&cache, "k-c".into(), || make_op("bucket-c"))
                .unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 3);
        {
            let guard = cache.lock().unwrap();
            assert_eq!(guard.len(), 2);
            assert!(guard.contains_key("k-a"));
            assert!(!guard.contains_key("k-b"));
            assert!(guard.contains_key("k-c"));
        }

        // Lookup evicted k-b -> rebuilds
        let _op_b2 =
            opendal_shared::get_or_build_operator_in(&cache, "k-b".into(), || make_op("bucket-b"))
                .unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 4);

        // Fingerprint boundary collision safety
        assert_ne!(
            opendal_shared::fingerprint_fields("s3", &["ab", "c"]),
            opendal_shared::fingerprint_fields("s3", &["a", "bc"])
        );

        // S3 config fingerprinting: secret change invalidates, non-operator fields share key
        let mut s3_a = S3Config {
            endpoint: "https://s3.example.com".into(),
            region: "".into(),
            bucket: "photos".into(),
            access_key_id: "ak1".into(),
            secret_access_key: "secret-1".into(),
            force_path_style: true,
            custom_domain: "https://cdn-a.example.com".into(),
            cache_control: "max-age=60".into(),
        };
        let mut s3_b = s3_a.clone();
        s3_b.region = " us-east-1 ".into();
        s3_b.custom_domain = "https://cdn-b.example.com".into();
        s3_b.cache_control = "max-age=3600".into();
        assert_eq!(s3::cache_key(&s3_a), s3::cache_key(&s3_b));

        s3_a.secret_access_key = "secret-2".into();
        assert_ne!(s3::cache_key(&s3_a), s3::cache_key(&s3_b));

        // WebDAV config fingerprinting: trailing slash normalization & credential sensitivity
        let mut dav_a = WebDavConfig {
            endpoint: "https://dav.example.com/dav/".into(),
            root: "pics/".into(),
            username: "alice".into(),
            password: "pw1".into(),
            use_bearer_token: false,
            public_base_url: "https://a.example.com".into(),
        };
        let mut dav_b = dav_a.clone();
        dav_b.endpoint = "https://dav.example.com/dav".into();
        dav_b.root = "/pics".into();
        dav_b.public_base_url = "https://b.example.com".into();
        assert_eq!(webdav::cache_key(&dav_a), webdav::cache_key(&dav_b));

        dav_a.password = "pw2".into();
        assert_ne!(webdav::cache_key(&dav_a), webdav::cache_key(&dav_b));
        dav_a.password = "pw1".into();
        dav_a.use_bearer_token = true;
        assert_ne!(webdav::cache_key(&dav_a), webdav::cache_key(&dav_b));

        // GitHub config fingerprinting: token sensitivity & root normalization
        let mut gh_a = GithubConfig {
            owner: "alice".into(),
            repo: "img".into(),
            root: "/assets/".into(),
            token: "ghp_1".into(),
            custom_domain: String::new(),
        };
        let mut gh_b = gh_a.clone();
        gh_b.root = "assets".into();
        gh_b.custom_domain = "https://cdn.jsdelivr.net/gh/alice/img@main/assets".into();
        assert_eq!(github::cache_key(&gh_a), github::cache_key(&gh_b));

        gh_a.token = "ghp_2".into();
        assert_ne!(github::cache_key(&gh_a), github::cache_key(&gh_b));
    }
}
