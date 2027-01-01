//! Rpic native Rust bridge (`rpic-native`).
//!
//! Exposes the full Rpic core engine (multi-format image compression,
//! OpenDAL S3 storage, SQLite gallery & thumbnail cache, and OS Keychain)
//! to NSH TSX via typed async `#[module]` commands.

mod sf_symbol;

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use nsh_core::prelude::*;
use rpic_core::server::{start_typora_server, TyporaServerHandle};
use rpic_core::{
    decode_file_uri_or_path, format_link, render_path_template, PreparedUpload, PreparedUploadInfo,
    RpicCore,
};
use rpic_gallery::{AppSettings, GalleryQuery};
use rpic_storage::{
    GithubConfig, HttpConfig, HttpMethod, ProviderCapabilities, ProviderKind, S3Config, SeeConfig,
    StorageProfile, WebDavConfig,
};
use serde::Serialize;
use tokio::task::AbortHandle;

const PREPARED_UPLOAD_TTL: Duration = Duration::from_secs(600);

type PreparedUploadMap = HashMap<String, (PreparedUpload, Instant)>;

static SHARED_CORE: OnceLock<Result<RpicCore, String>> = OnceLock::new();
static TYPORA_SERVER: OnceLock<Mutex<Option<TyporaServerHandle>>> = OnceLock::new();
static PREPARED_UPLOADS: OnceLock<Arc<Mutex<PreparedUploadMap>>> = OnceLock::new();
static INFLIGHT_TASKS: OnceLock<Arc<Mutex<HashMap<String, AbortHandle>>>> = OnceLock::new();
static TASK_TO_PREPARED: OnceLock<Arc<Mutex<HashMap<String, String>>>> = OnceLock::new();

fn shared_core() -> Result<&'static RpicCore, String> {
    let res = SHARED_CORE.get_or_init(|| RpicCore::open_default().map_err(|e| e.to_string()));
    res.as_ref().map_err(Clone::clone)
}

fn typora_server_slot() -> &'static Mutex<Option<TyporaServerHandle>> {
    TYPORA_SERVER.get_or_init(|| Mutex::new(None))
}

fn prepared_uploads_slot() -> &'static Arc<Mutex<PreparedUploadMap>> {
    PREPARED_UPLOADS.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
}

fn sweep_expired_entries<V>(
    map: &mut HashMap<String, (V, Instant)>,
    now: Instant,
    ttl: Duration,
) -> Vec<String> {
    let expired_ids: Vec<String> = map
        .iter()
        .filter_map(|(id, (_, created_at))| {
            if now.saturating_duration_since(*created_at) >= ttl {
                Some(id.clone())
            } else {
                None
            }
        })
        .collect();
    for id in &expired_ids {
        map.remove(id);
    }
    expired_ids
}

fn sweep_expired_prepared_at(map: &mut PreparedUploadMap, now: Instant) -> Vec<String> {
    sweep_expired_entries(map, now, PREPARED_UPLOAD_TTL)
}

fn purge_expired_task_links(links: &mut HashMap<String, String>, expired_ids: &[String]) {
    if !expired_ids.is_empty() {
        links.retain(|_, pid| !expired_ids.iter().any(|exp| exp == pid));
    }
}

fn inflight_tasks_slot() -> &'static Arc<Mutex<HashMap<String, AbortHandle>>> {
    INFLIGHT_TASKS.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
}

fn task_to_prepared_slot() -> &'static Arc<Mutex<HashMap<String, String>>> {
    TASK_TO_PREPARED.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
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
struct S3ConfigSummary {
    endpoint: String,
    region: String,
    bucket: String,
    access_key_id: String,
    force_path_style: bool,
    custom_domain: String,
    cache_control: String,
}

impl From<S3Config> for S3ConfigSummary {
    fn from(c: S3Config) -> Self {
        Self {
            endpoint: c.endpoint,
            region: c.region,
            bucket: c.bucket,
            access_key_id: c.access_key_id,
            force_path_style: c.force_path_style,
            custom_domain: c.custom_domain,
            cache_control: c.cache_control,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WebDavConfigSummary {
    endpoint: String,
    root: String,
    username: String,
    use_bearer_token: bool,
    public_base_url: String,
}

impl From<WebDavConfig> for WebDavConfigSummary {
    fn from(c: WebDavConfig) -> Self {
        Self {
            endpoint: c.endpoint,
            root: c.root,
            username: c.username,
            use_bearer_token: c.use_bearer_token,
            public_base_url: c.public_base_url,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GithubConfigSummary {
    owner: String,
    repo: String,
    root: String,
    custom_domain: String,
}

impl From<GithubConfig> for GithubConfigSummary {
    fn from(c: GithubConfig) -> Self {
        Self {
            owner: c.owner,
            repo: c.repo,
            root: c.root,
            custom_domain: c.custom_domain,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SeeConfigSummary {
    base_url: String,
    domain: String,
    is_private: bool,
}

impl From<SeeConfig> for SeeConfigSummary {
    fn from(c: SeeConfig) -> Self {
        Self {
            base_url: c.base_url,
            domain: c.domain,
            is_private: c.is_private,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpConfigSummary {
    endpoint: String,
    method: HttpMethod,
    file_field: String,
    auth_header_name: String,
    auth_header_prefix: String,
    headers: BTreeMap<String, String>,
    extra_fields: BTreeMap<String, String>,
    response_url_path: String,
    response_key_path: String,
    response_success_path: String,
    response_error_path: String,
}

impl From<HttpConfig> for HttpConfigSummary {
    fn from(c: HttpConfig) -> Self {
        Self {
            endpoint: c.endpoint,
            method: c.method,
            file_field: c.file_field,
            auth_header_name: c.auth_header_name,
            auth_header_prefix: c.auth_header_prefix,
            headers: c.headers,
            extra_fields: c.extra_fields,
            response_url_path: c.response_url_path,
            response_key_path: c.response_key_path,
            response_success_path: c.response_success_path,
            response_error_path: c.response_error_path,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProfileSummary {
    id: String,
    name: String,
    provider: ProviderKind,
    capabilities: ProviderCapabilities,
    subtitle: String,
    has_secret: bool,
    path_template: String,
    url_suffix: String,
    is_default: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    s3: Option<S3ConfigSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    webdav: Option<WebDavConfigSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    github: Option<GithubConfigSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    see: Option<SeeConfigSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    http: Option<HttpConfigSummary>,
}

impl ProfileSummary {
    fn from_metadata(p: StorageProfile, has_secret: bool) -> Self {
        let capabilities = p.capabilities();
        let subtitle = p.subtitle();
        Self {
            id: p.id,
            name: p.name,
            provider: p.provider,
            capabilities,
            subtitle,
            has_secret,
            path_template: p.path_template,
            url_suffix: p.url_suffix,
            is_default: p.is_default,
            s3: p.s3.map(S3ConfigSummary::from),
            webdav: p.webdav.map(WebDavConfigSummary::from),
            github: p.github.map(GithubConfigSummary::from),
            see: p.see.map(SeeConfigSummary::from),
            http: p.http.map(HttpConfigSummary::from),
        }
    }
}

impl From<StorageProfile> for ProfileSummary {
    fn from(p: StorageProfile) -> Self {
        let has_secret = !p.secret().is_empty();
        Self::from_metadata(p, has_secret)
    }
}

async fn run_cancellable_prepare<F>(task_id: String, fut: F) -> Result<String, String>
where
    F: Future<Output = Result<(PreparedUploadInfo, Option<PreparedUpload>), String>>
        + Send
        + 'static,
{
    let track_key = task_id.trim().to_owned();
    let handle = tokio::spawn(fut);
    if !track_key.is_empty() {
        let abort_handle = handle.abort_handle();
        if let Ok(mut map) = inflight_tasks_slot().lock() {
            if let Some(prev) = map.insert(track_key.clone(), abort_handle) {
                prev.abort();
            }
        }
    }

    let join_res = handle.await;

    let was_removed_by_cancel = if !track_key.is_empty() {
        inflight_tasks_slot()
            .lock()
            .ok()
            .map(|mut map| map.remove(&track_key).is_none())
            .unwrap_or(false)
    } else {
        false
    };

    match join_res {
        Err(e) if e.is_cancelled() => Err("上传已取消".to_owned()),
        Err(e) => Err(format!("上传准备任务异常: {e}")),
        Ok(Err(err)) => Err(err),
        Ok(Ok((info, maybe_prepared))) => {
            if was_removed_by_cancel {
                return Err("上传已取消".to_owned());
            }
            if let Some(prepared) = maybe_prepared {
                let prepared_id = prepared.prepared_id.clone();
                let now = Instant::now();
                let expired = if let Ok(mut map) = prepared_uploads_slot().lock() {
                    let expired = sweep_expired_prepared_at(&mut map, now);
                    map.insert(prepared_id.clone(), (prepared, now));
                    expired
                } else {
                    Vec::new()
                };
                if let Ok(mut map) = task_to_prepared_slot().lock() {
                    purge_expired_task_links(&mut map, &expired);
                    if !track_key.is_empty() {
                        map.insert(track_key, prepared_id);
                    }
                }
            }
            serde_json::to_string(&info).map_err(|e| e.to_string())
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
        let data_dir = shared_core()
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

    /// Lists all configured storage profiles (secrets masked with `hasSecret`, zero Keychain IPC).
    pub async fn list_profiles() -> Result<String, String> {
        blocking(|| {
            let core = shared_core()?;
            let summaries: Vec<ProfileSummary> = core
                .list_profiles_metadata()
                .map_err(|e| e.to_string())?
                .into_iter()
                .map(|(p, has_secret)| ProfileSummary::from_metadata(p, has_secret))
                .collect();
            serde_json::to_string(&summaries).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Creates or updates a storage profile (S3 / HTTP). Secret is stored in OS Keychain when available.
    pub async fn save_profile(profile_json: String) -> Result<String, String> {
        blocking(move || {
            let profile: StorageProfile =
                serde_json::from_str(&profile_json).map_err(|e| format!("配置格式无效: {e}"))?;
            let core = shared_core()?;
            let saved = core.save_profile(profile).map_err(|e| e.to_string())?;
            serde_json::to_string(&ProfileSummary::from(saved)).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Marks the specified S3 profile as default.
    pub async fn set_default_profile(id: String) -> Result<(), String> {
        blocking(move || {
            let core = shared_core()?;
            core.set_default_profile(&id).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Deletes an S3 profile and removes its secret from OS Keychain.
    pub async fn delete_profile(id: String) -> Result<(), String> {
        blocking(move || {
            let core = shared_core()?;
            core.delete_profile(&id).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Tests provider connectivity (for S3 writes & deletes a tiny probe object).
    pub async fn test_profile(profile_json: String) -> Result<String, String> {
        let profile: StorageProfile =
            serde_json::from_str(&profile_json).map_err(|e| format!("配置格式无效: {e}"))?;
        let core = shared_core()?;
        core.test_profile(profile).await.map_err(|e| e.to_string())
    }

    /// Imports S3/OSS/COS/Qiniu profiles from a PicList or PicGo `data.json` path or raw JSON text.
    pub async fn import_piclist_config(path_or_json: String) -> Result<String, String> {
        blocking(move || {
            let core = shared_core()?;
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
            let core = shared_core()?;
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
            let core = shared_core()?;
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
        let core = shared_core()?;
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
        let core = shared_core()?;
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
        let core = shared_core()?;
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

    // ---- Two-Phase Cancelable Upload ----

    /// Phase 1 (file): reads & compresses a local file (cancelable via `cancel_upload(task_id)`).
    pub async fn prepare_upload_file(
        task_id: String,
        path_or_uri: String,
        profile_id: String,
        link_format: String,
    ) -> Result<String, String> {
        run_cancellable_prepare(task_id, async move {
            let core = shared_core()?;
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
            core.prepare_upload_file(&path_or_uri, pid, fmt)
                .await
                .map_err(|e| e.to_string())
        })
        .await
    }

    /// Phase 1 (bytes): compresses raw bytes (cancelable via `cancel_upload(task_id)`).
    pub async fn prepare_upload_bytes(
        task_id: String,
        bytes: Vec<u8>,
        original_name: String,
        profile_id: String,
        link_format: String,
    ) -> Result<String, String> {
        run_cancellable_prepare(task_id, async move {
            let core = shared_core()?;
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
            core.prepare_upload_bytes(bytes, &original_name, pid, fmt)
                .await
                .map_err(|e| e.to_string())
        })
        .await
    }

    /// Phase 1 (URL): downloads a remote image & compresses it (cancelable via `cancel_upload(task_id)`).
    pub async fn prepare_upload_url(
        task_id: String,
        url: String,
        profile_id: String,
        link_format: String,
    ) -> Result<String, String> {
        run_cancellable_prepare(task_id, async move {
            let core = shared_core()?;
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
            core.prepare_upload_url(&url, pid, fmt)
                .await
                .map_err(|e| e.to_string())
        })
        .await
    }

    /// Phase 2: commits a previously prepared upload to S3 and Gallery (cancelable via `cancel_upload(task_id)`).
    pub async fn commit_prepared_upload(
        task_id: String,
        prepared_id: String,
    ) -> Result<String, String> {
        let now = Instant::now();
        let (entry, expired) = {
            let mut map = prepared_uploads_slot()
                .lock()
                .map_err(|_| "上传队列状态锁异常".to_owned())?;
            let expired = sweep_expired_prepared_at(&mut map, now);
            let entry = map.remove(&prepared_id);
            (entry, expired)
        };
        if let Ok(mut map) = task_to_prepared_slot().lock() {
            purge_expired_task_links(&mut map, &expired);
            map.retain(|k, v| k != task_id.trim() && v != &prepared_id);
        }
        let (prepared, _) = match entry {
            Some(pair) => pair,
            None => {
                if expired.iter().any(|e| e == &prepared_id) {
                    return Err("上传准备缓存已过期，请重试".to_owned());
                }
                return Err("上传任务已取消或不存在".to_owned());
            }
        };

        let track_key = if task_id.trim().is_empty() {
            prepared_id.clone()
        } else {
            task_id.trim().to_owned()
        };

        let handle = tokio::spawn(async move {
            let core = shared_core()?;
            core.commit_prepared_upload(prepared)
                .await
                .map_err(|e| e.to_string())
        });

        if !track_key.is_empty() {
            let abort_handle = handle.abort_handle();
            if let Ok(mut map) = inflight_tasks_slot().lock() {
                if let Some(prev) = map.insert(track_key.clone(), abort_handle) {
                    prev.abort();
                }
            }
        }

        let join_res = handle.await;

        if !track_key.is_empty() {
            if let Ok(mut map) = inflight_tasks_slot().lock() {
                map.remove(&track_key);
            }
        }

        match join_res {
            Err(e) if e.is_cancelled() => Err("上传已取消".to_owned()),
            Err(e) => Err(format!("上传提交任务异常: {e}")),
            Ok(Err(err)) => Err(err),
            Ok(Ok(outcome)) => serde_json::to_string(&outcome).map_err(|e| e.to_string()),
        }
    }

    /// Cancels an in-flight upload/prepare task and discards any prepared buffer for `task_id` / `prepared_id`.
    pub fn cancel_upload(task_id: String) -> bool {
        let key = task_id.trim();
        if key.is_empty() {
            return false;
        }
        let mut cancelled = false;

        if let Ok(mut map) = inflight_tasks_slot().lock() {
            if let Some(handle) = map.remove(key) {
                handle.abort();
                cancelled = true;
            }
        }

        let linked_prepared_id = task_to_prepared_slot()
            .lock()
            .ok()
            .and_then(|mut map| map.remove(key));

        if let Ok(mut map) = prepared_uploads_slot().lock() {
            if map.remove(key).is_some() {
                cancelled = true;
            }
            if let Some(pid) = linked_prepared_id {
                if map.remove(&pid).is_some() {
                    cancelled = true;
                }
            }
        }

        cancelled
    }

    /// Runs local compression only (dry run) on a file to preview savings without uploading.
    pub async fn preview_compression_file(path_or_uri: String) -> Result<String, String> {
        blocking(move || {
            let core = shared_core()?;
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
            let core = shared_core()?;
            let items = core.query_gallery(&query).map_err(|e| e.to_string())?;
            serde_json::to_string(&items).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Returns total uploaded item count in Gallery.
    pub async fn gallery_count() -> Result<i64, String> {
        blocking(|| {
            let core = shared_core()?;
            core.gallery_count().map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Deletes a Gallery item locally, and optionally removes the remote object from S3.
    pub async fn delete_gallery_item(id: String, delete_remote: bool) -> Result<String, String> {
        let core = shared_core()?;
        let deleted = core
            .delete_gallery_item(&id, delete_remote)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&deleted).map_err(|e| e.to_string())
    }

    // ---- Cloud Object Browser ----

    /// Lists folders and objects directly under `prefix` in the specified (or default) S3 bucket.
    pub async fn list_cloud_objects(
        profile_id: String,
        prefix: String,
        limit: u32,
    ) -> Result<String, String> {
        let core = shared_core()?;
        let pid = if profile_id.trim().is_empty() {
            None
        } else {
            Some(profile_id.as_str())
        };
        let objects = core
            .list_cloud_objects(pid, &prefix, limit as usize)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&objects).map_err(|e| e.to_string())
    }

    /// Deletes an object directly from the remote S3 bucket.
    pub async fn delete_cloud_object(profile_id: String, key: String) -> Result<(), String> {
        let core = shared_core()?;
        let pid = if profile_id.trim().is_empty() {
            None
        } else {
            Some(profile_id.as_str())
        };
        core.delete_cloud_object(pid, &key)
            .await
            .map_err(|e| e.to_string())
    }

    /// Imports an existing cloud object into the local Gallery database.
    pub async fn sync_cloud_object_to_gallery(
        profile_id: String,
        key: String,
        size: u64,
        public_url: String,
    ) -> Result<String, String> {
        let core = shared_core()?;
        let pid = if profile_id.trim().is_empty() {
            None
        } else {
            Some(profile_id.as_str())
        };
        let url_override = if public_url.trim().is_empty() {
            None
        } else {
            Some(public_url.as_str())
        };
        let item = core
            .sync_cloud_object_to_gallery(pid, &key, size, url_override)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&item).map_err(|e| e.to_string())
    }

    // ---- Backup / Restore & S3 Gallery Cloud Sync ----

    /// Exports settings, S3 profiles, and gallery history to a local JSON backup file.
    pub async fn export_backup(
        file_path: String,
        include_secrets: bool,
    ) -> Result<String, String> {
        blocking(move || {
            let core = shared_core()?;
            let report = core
                .export_backup(&file_path, include_secrets)
                .map_err(|e| e.to_string())?;
            serde_json::to_string(&report).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Restores settings, S3 profiles, and gallery history from a JSON backup file.
    pub async fn import_backup(file_path: String) -> Result<String, String> {
        blocking(move || {
            let core = shared_core()?;
            let report = core.import_backup(&file_path).map_err(|e| e.to_string())?;
            serde_json::to_string(&report).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("后台任务异常: {e}"))?
    }

    /// Two-way syncs the local Gallery with `.rpic-sync/gallery-index.json` in S3.
    pub async fn sync_gallery_with_s3(profile_id: String) -> Result<String, String> {
        let core = shared_core()?;
        let pid = if profile_id.trim().is_empty() {
            None
        } else {
            Some(profile_id.as_str())
        };
        let report = core
            .sync_gallery_with_s3(pid)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&report).map_err(|e| e.to_string())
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
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "a1b2c3d4",
        )
    }

    /// Renders a native Apple SF Symbol to a monochrome template PNG data URI on macOS.
    /// Returns an empty string on non-macOS platforms or if the symbol name is unavailable.
    pub fn sf_symbol_uri(name: String, point_size: u32, weight: String) -> String {
        sf_symbol::sf_symbol_uri(&name, point_size, &weight)
    }

    // ---- Native Screen Capture (Phase 1) ----

    /// Checks OS screen recording permission status without triggering a system prompt.
    pub fn check_screen_permission() -> String {
        let status = rpic_capture::check_screen_permission();
        serde_json::to_string(&status).unwrap_or_else(|_| "{}".to_owned())
    }

    /// Requests OS screen recording permission (may display the macOS system dialog once).
    pub fn request_screen_permission() -> bool {
        rpic_capture::request_screen_permission()
    }

    /// Resets stale macOS TCC ScreenCapture entries for this app bundle so upgraded
    /// ad-hoc signed builds can cleanly re-grant permission in System Settings.
    pub fn reset_screen_permission_cache() -> Result<(), String> {
        rpic_capture::reset_screen_permission_cache().map_err(|e| e.to_string())
    }

    /// Captures the display currently containing the cursor into an in-memory session and
    /// writes a fast temporary preview PNG for instant frozen-overlay rendering.
    pub async fn start_capture_session() -> Result<String, String> {
        blocking(|| {
            let captured = rpic_capture::start_capture_session().map_err(|e| e.to_string())?;
            serde_json::to_string(&captured).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("截屏任务异常: {e}"))?
    }

    /// Samples the center pixel and `(2*radius + 1)^2` RGB patch around display-local logical `(x, y)`.
    pub fn sample_capture_loupe(
        session_id: String,
        x: f64,
        y: f64,
        radius: u32,
    ) -> Result<String, String> {
        let sample =
            rpic_capture::sample_loupe(&session_id, x, y, radius).map_err(|e| e.to_string())?;
        serde_json::to_string(&sample).map_err(|e| e.to_string())
    }

    /// Casts 4 orthogonal edge-gradient rays on the frozen capture frame to measure UI spacing & element sizes.
    pub fn measure_capture_ruler(
        session_id: String,
        x: f64,
        y: f64,
        threshold: u32,
    ) -> Result<String, String> {
        let m = rpic_capture::measure_ruler(&session_id, x, y, threshold.min(255) as u8)
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&m).map_err(|e| e.to_string())
    }

    /// Crops the captured session to a PNG file at `dest_path` (or a managed temp pin file when empty).
    pub async fn crop_capture_to_file(
        session_id: String,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        dest_path: String,
    ) -> Result<String, String> {
        blocking(move || {
            let dest = if dest_path.trim().is_empty() {
                None
            } else {
                Some(Path::new(&dest_path))
            };
            let saved = rpic_capture::crop_session_to_file(&session_id, x, y, width, height, dest)
                .map_err(|e| e.to_string())?;
            serde_json::to_string(&saved).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("裁剪保存失败: {e}"))?
    }

    /// Crops the captured session and writes the RGBA bitmap directly to the system clipboard.
    pub async fn crop_capture_to_clipboard(
        session_id: String,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    ) -> Result<String, String> {
        blocking(move || {
            let (w, h) =
                rpic_capture::crop_session_to_clipboard(&session_id, x, y, width, height)
                    .map_err(|e| e.to_string())?;
            Ok(format!("{{\"pixelWidth\":{w},\"pixelHeight\":{h}}}"))
        })
        .await
        .map_err(|e| format!("复制截图失败: {e}"))?
    }

    /// Copies a PNG file from disk (e.g. a pinned screenshot) to the system clipboard.
    pub async fn copy_image_file_to_clipboard(path: String) -> Result<(), String> {
        blocking(move || {
            rpic_capture::copy_image_file_to_clipboard(Path::new(&path))
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("复制图片失败: {e}"))?
    }

    /// Crops the captured session and feeds the Display-P3-preserved PNG bytes directly into
    /// Rpic's compression + upload + Gallery pipeline.
    pub async fn crop_capture_and_upload(
        session_id: String,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        profile_id: String,
        link_format: String,
    ) -> Result<String, String> {
        let (png_bytes, pw, ph) = blocking(move || {
            let (bytes, pw, ph, _, _) =
                rpic_capture::crop_session_to_png_bytes(&session_id, x, y, width, height)
                    .map_err(|e| e.to_string())?;
            Ok::<(Vec<u8>, u32, u32), String>((bytes, pw, ph))
        })
        .await
        .map_err(|e| format!("裁剪截图失败: {e}"))??;

        let core = shared_core()?;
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
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let original_name = format!("screenshot-{now_ms}-{pw}x{ph}.png");
        let outcome = core
            .upload_bytes(png_bytes, &original_name, pid, fmt)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&outcome).map_err(|e| e.to_string())
    }

    /// Discards an active capture session and deletes its temporary preview PNG.
    pub fn discard_capture_session(session_id: String) -> bool {
        rpic_capture::discard_capture_session(&session_id)
    }

    /// Directly captures the active display (full screen) to a managed PNG file.
    pub async fn capture_fullscreen_to_file() -> Result<String, String> {
        blocking(|| {
            let res = rpic_capture::capture_fullscreen_to_file().map_err(|e| e.to_string())?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("全屏截图失败: {e}"))?
    }

    /// Directly captures a specific logical region on the active display (repeat last selection).
    pub async fn capture_region_to_file(
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    ) -> Result<String, String> {
        blocking(move || {
            let res = rpic_capture::capture_region_to_file(x, y, width, height)
                .map_err(|e| e.to_string())?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("重复选区截图失败: {e}"))?
    }

    /// Directly captures a specific logical region on a given display (0 = active display).
    /// Keeps repeat-last-area captures on the original monitor even after the pointer moves.
    pub async fn capture_region_on_display_to_file(
        display_id: u32,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    ) -> Result<String, String> {
        blocking(move || {
            let res = rpic_capture::capture_region_on_display_to_file(
                display_id, x, y, width, height,
            )
            .map_err(|e| e.to_string())?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("重复选区截图失败: {e}"))?
    }

    /// Reads an image from the system clipboard into a managed PNG file for annotation editing.
    pub async fn save_clipboard_image_to_temp_file() -> Result<String, String> {
        blocking(|| {
            let res =
                rpic_capture::save_clipboard_image_to_temp_file().map_err(|e| e.to_string())?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("读取剪贴板图片失败: {e}"))?
    }

    /// Saves a temporary pin PNG file to a user-chosen path on disk.
    pub async fn save_pin_file_as(src_path: String, dest_path: String) -> Result<u64, String> {
        blocking(move || {
            rpic_capture::save_pin_file_as(Path::new(&src_path), Path::new(&dest_path))
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("保存贴图失败: {e}"))?
    }

    /// Removes a temporary pin PNG file created inside Rpic's capture temp directory.
    pub fn remove_pin_temp_file(path: String) -> bool {
        rpic_capture::remove_temp_pin_file(Path::new(&path))
    }

    /// Sweeps stale Rpic-managed temp PNGs older than `max_age_secs` on startup.
    pub async fn cleanup_capture_temp_files(max_age_secs: u64) -> Result<u32, String> {
        blocking(move || rpic_capture::cleanup_stale_temp_files(max_age_secs) as u32)
            .await
            .map_err(|e| format!("清理临时文件失败: {e}"))
    }

    /// Crops an existing PNG file on disk (Display-P3-preserving) for in-editor secondary crop.
    pub async fn crop_image_file(
        src_path: String,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    ) -> Result<String, String> {
        blocking(move || {
            let cropped = rpic_capture::crop_image_file(Path::new(&src_path), x, y, width, height)
                .map_err(|e| e.to_string())?;
            serde_json::to_string(&cropped).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("二次裁剪失败: {e}"))?
    }

    /// Initiates a native OS file drag-out session (macOS `NSDraggingSession`) for `path`.
    pub fn start_file_drag(path: String) -> Result<bool, String> {
        rpic_capture::start_native_file_drag(Path::new(&path)).map_err(|e| e.to_string())
    }

    // ---- Annotation & Privacy Redaction Export (Phase 2) ----

    /// Renders only privacy redactions (Mosaic / Blur) onto `src_path` into a fast temporary
    /// preview PNG so the annotation editor displays real pixelation/blur live.
    pub async fn render_annotated_preview(
        src_path: String,
        ops_json: String,
    ) -> Result<String, String> {
        blocking(move || {
            let ops: Vec<rpic_capture::AnnotationOp> =
                serde_json::from_str(&ops_json).map_err(|e| format!("标注参数解析失败: {e}"))?;
            let saved = rpic_capture::render_annotated_to_file(
                Path::new(&src_path),
                &ops,
                None,
                true,
            )
            .map_err(|e| e.to_string())?;
            serde_json::to_string(&saved).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("渲染打码预览失败: {e}"))?
    }

    /// Renders all annotations + privacy redactions onto `src_path` and saves to `dest_path`
    /// (or a managed temp pin file when `dest_path` is empty).
    pub async fn export_annotated_to_file(
        src_path: String,
        ops_json: String,
        dest_path: String,
    ) -> Result<String, String> {
        blocking(move || {
            let ops: Vec<rpic_capture::AnnotationOp> =
                serde_json::from_str(&ops_json).map_err(|e| format!("标注参数解析失败: {e}"))?;
            let dest = if dest_path.trim().is_empty() {
                None
            } else {
                Some(Path::new(&dest_path))
            };
            let saved = rpic_capture::render_annotated_to_file(
                Path::new(&src_path),
                &ops,
                dest,
                false,
            )
            .map_err(|e| e.to_string())?;
            serde_json::to_string(&saved).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("导出标注图片失败: {e}"))?
    }

    /// Renders all annotations + privacy redactions and copies the result to the system clipboard.
    pub async fn export_annotated_to_clipboard(
        src_path: String,
        ops_json: String,
    ) -> Result<String, String> {
        blocking(move || {
            let ops: Vec<rpic_capture::AnnotationOp> =
                serde_json::from_str(&ops_json).map_err(|e| format!("标注参数解析失败: {e}"))?;
            let (w, h) =
                rpic_capture::render_annotated_to_clipboard(Path::new(&src_path), &ops)
                    .map_err(|e| e.to_string())?;
            Ok(format!("{{\"pixelWidth\":{w},\"pixelHeight\":{h}}}"))
        })
        .await
        .map_err(|e| format!("复制标注图片失败: {e}"))?
    }

    /// Renders all annotations + privacy redactions and uploads straight through Rpic's
    /// compression + storage + Gallery pipeline.
    pub async fn export_annotated_and_upload(
        src_path: String,
        ops_json: String,
        profile_id: String,
        link_format: String,
    ) -> Result<String, String> {
        let (png_bytes, pw, ph) = blocking(move || {
            let ops: Vec<rpic_capture::AnnotationOp> =
                serde_json::from_str(&ops_json).map_err(|e| format!("标注参数解析失败: {e}"))?;
            rpic_capture::render_annotated_png_bytes(Path::new(&src_path), &ops, false)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("合成标注图片失败: {e}"))??;

        let core = shared_core()?;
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
        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let original_name = format!("annotated-{now_secs}-{pw}x{ph}.png");
        let outcome = core
            .upload_bytes(png_bytes, &original_name, pid, fmt)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_string(&outcome).map_err(|e| e.to_string())
    }

    // ---- Native Apple Vision OCR & Smart Privacy Redaction (+0 KB model bloat) ----

    /// Runs offline native Apple Vision OCR + QR/barcode recognition on an image file.
    pub async fn vision_ocr_file(path: String) -> Result<String, String> {
        blocking(move || {
            let res = rpic_capture::vision::recognize_text_and_barcodes(Path::new(&path))
                .map_err(|e| e.to_string())?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("文字识别任务异常: {e}"))?
    }

    /// Crops a live capture session region to a temp file and runs offline native OCR + QR recognition.
    pub async fn vision_ocr_session_crop(
        session_id: String,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    ) -> Result<String, String> {
        blocking(move || {
            let saved = rpic_capture::crop_session_to_file(&session_id, x, y, width, height, None)
                .map_err(|e| e.to_string())?;
            let res = rpic_capture::vision::recognize_text_and_barcodes(Path::new(&saved.path))
                .map_err(|e| e.to_string());
            rpic_capture::remove_temp_pin_file(Path::new(&saved.path));
            let ocr = res?;
            serde_json::to_string(&ocr).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("选区文字识别失败: {e}"))?
    }

    /// Detects sensitive PII/secrets (token-level bounding boxes), faces/avatars, and QR/barcodes
    /// using macOS native Apple Vision + pure-Rust PII/secret rules.
    pub async fn vision_detect_sensitive(
        path: String,
        options_json: String,
    ) -> Result<String, String> {
        blocking(move || {
            let opts: rpic_capture::SmartRedactOptions = if options_json.trim().is_empty() {
                rpic_capture::SmartRedactOptions::default()
            } else {
                serde_json::from_str(&options_json).map_err(|e| format!("脱敏选项解析失败: {e}"))?
            };
            let report = rpic_capture::vision::detect_sensitive_regions(Path::new(&path), &opts)
                .map_err(|e| e.to_string())?;
            serde_json::to_string(&report).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("智能隐私检测失败: {e}"))?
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
    fn previews_path_template_with_md5_and_sha256_tokens() {
        let key = RpicEngine::preview_path_template(
            "{year}/{month}/{day}/{md5}.{ext}".into(),
            "screenshot".into(),
            "avif".into(),
        );
        assert!(key.ends_with("/d41d8cd98f00b204e9800998ecf8427e.avif"));

        let sha_full = RpicEngine::preview_path_template(
            "{year}/{sha256}.{ext}".into(),
            "screenshot".into(),
            "webp".into(),
        );
        assert!(sha_full.ends_with("/e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.webp"));

        let sha_short = RpicEngine::preview_path_template(
            "{sha256_32}/{sha256_16}.{ext}".into(),
            "screenshot".into(),
            "png".into(),
        );
        assert_eq!(
            sha_short,
            "e3b0c44298fc1c149afbf4c8996fb924/e3b0c44298fc1c14.png"
        );
    }

    #[test]
    fn cancel_upload_returns_false_for_unknown_task() {
        assert!(!RpicEngine::cancel_upload("nonexistent-task".into()));
    }

    #[test]
    fn rpic_core_is_send_and_sync_and_singleton() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<RpicCore>();

        let first = shared_core().expect("shared_core should initialize");
        let second = shared_core().expect("shared_core should return cached singleton");
        assert!(std::ptr::eq(first, second));
    }

    #[test]
    fn prepared_upload_ttl_sweeps_expired_and_keeps_fresh() {
        let base = Instant::now();
        let now = base + Duration::from_secs(700);
        let mut map: HashMap<String, (&'static str, Instant)> = HashMap::new();
        map.insert("expired-old".into(), ("old", base));
        map.insert(
            "expired-boundary".into(),
            ("boundary", base + Duration::from_secs(100)),
        );
        map.insert("fresh".into(), ("new", base + Duration::from_secs(101)));

        let expired = sweep_expired_entries(&mut map, now, PREPARED_UPLOAD_TTL);
        assert_eq!(expired.len(), 2);
        assert!(expired.contains(&"expired-old".to_owned()));
        assert!(expired.contains(&"expired-boundary".to_owned()));
        assert!(!map.contains_key("expired-old"));
        assert!(!map.contains_key("expired-boundary"));
        assert!(map.contains_key("fresh"));

        let mut links: HashMap<String, String> = HashMap::new();
        links.insert("task-1".into(), "expired-old".into());
        links.insert("task-2".into(), "fresh".into());
        purge_expired_task_links(&mut links, &expired);
        assert!(!links.contains_key("task-1"));
        assert_eq!(links.get("task-2").map(String::as_str), Some("fresh"));
    }
}
