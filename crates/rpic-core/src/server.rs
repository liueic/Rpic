//! Lightweight local HTTP server compatible with Typora & PicGo / PicList (`POST /upload`).
//!
//! Supported `POST /upload` payloads:
//! 1. JSON file path list (Typora "PicGo (app)" mode & Obsidian Image Auto Upload):
//!    `{ "list": ["C:\\path\\img1.png", ...], "profile_id": "optional" }`
//! 2. `multipart/form-data` binary upload (single or multiple image files, up to 50 MiB).
//! 3. Empty body, `{}`, or `{"list": []}`: reads an image directly from the system clipboard
//!    via `arboard`, encodes RGBA to PNG, compresses, and uploads as `clipboard.png`.
//!
//! Response format:
//!   `{ "success": true, "result": ["https://cdn.example.com/..."] }`

use std::io::{Cursor, Read};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use image::{DynamicImage, ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Semaphore};

use crate::RpicCore;

const MAX_JSON_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_MULTIPART_BODY_BYTES: usize = 50 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_CONCURRENT_UPLOADS: usize = 3;

#[derive(Debug, Deserialize)]
struct UploadRequest {
    #[serde(default)]
    list: Vec<String>,
    #[serde(default)]
    profile_id: Option<String>,
}

#[derive(Debug, Serialize)]
struct UploadResponse {
    success: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    result: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MultipartFile {
    filename: String,
    bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
struct ParsedMultipart {
    files: Vec<MultipartFile>,
    profile_id: Option<String>,
}

pub struct TyporaServerHandle {
    pub port: u16,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl TyporaServerHandle {
    pub fn stop(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Starts the Typora / PicGo-compatible local HTTP server on `127.0.0.1:<port>`.
pub async fn start_typora_server(port: u16) -> Result<TyporaServerHandle, String> {
    start_typora_server_with_dir(port, None).await
}

async fn start_typora_server_with_dir(
    port: u16,
    data_dir: Option<PathBuf>,
) -> Result<TyporaServerHandle, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("无法监听 127.0.0.1:{port}: {e}"))?;
    let bound_port = listener.local_addr().map(|a| a.port()).unwrap_or(port);

    let (tx, mut rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => {
                    break;
                }
                accepted = listener.accept() => {
                    if let Ok((stream, _)) = accepted {
                        let dir_clone = data_dir.clone();
                        tokio::spawn(async move {
                            let _ = handle_connection(stream, dir_clone).await;
                        });
                    }
                }
            }
        }
    });

    Ok(TyporaServerHandle {
        port: bound_port,
        shutdown_tx: Some(tx),
    })
}

fn open_core(data_dir: Option<&PathBuf>) -> Result<RpicCore, crate::CoreError> {
    match data_dir {
        Some(dir) => RpicCore::open_in(dir.clone(), false),
        None => RpicCore::open_default(),
    }
}

enum ReadRequestOutcome {
    Request {
        header_str: String,
        body: Vec<u8>,
        content_type: String,
        allowed_origin: Option<String>,
    },
    Responded,
}

async fn handle_connection(stream: TcpStream, data_dir: Option<PathBuf>) -> std::io::Result<()> {
    handle_connection_with_timeout(stream, data_dir, REQUEST_READ_TIMEOUT).await
}

async fn handle_connection_with_timeout(
    mut stream: TcpStream,
    data_dir: Option<PathBuf>,
    read_timeout: Duration,
) -> std::io::Result<()> {
    let (header_str, body, content_type, allowed_origin) =
        match read_http_request(&mut stream, read_timeout).await? {
            ReadRequestOutcome::Request {
                header_str,
                body,
                content_type,
                allowed_origin,
            } => (header_str, body, content_type, allowed_origin),
            ReadRequestOutcome::Responded => return Ok(()),
        };

    let mut lines = header_str.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_path = parts.next().unwrap_or("/");
    let (path, query_str) = match raw_path.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (raw_path, None),
    };

    if method.eq_ignore_ascii_case("OPTIONS") {
        return write_http_json(&mut stream, 204, "", allowed_origin.as_deref()).await;
    }

    if method.eq_ignore_ascii_case("GET")
        && (path == "/" || path == "/health" || path == "/heartbeat")
    {
        return write_http_json(
            &mut stream,
            200,
            r#"{"success":true,"app":"Rpic","protocol":"picgo-typora"}"#,
            allowed_origin.as_deref(),
        )
        .await;
    }

    if method.eq_ignore_ascii_case("POST") && path == "/upload" {
        let query_profile_id = query_str.and_then(|q| parse_query_param(q, "profile_id"));

        // 1. Multipart binary file upload (`multipart/form-data; boundary=...`)
        if is_multipart_content_type(&content_type) {
            let Some(boundary) = extract_multipart_boundary(&content_type) else {
                let resp = UploadResponse {
                    success: false,
                    result: Vec::new(),
                    message: Some("multipart/form-data 缺少 boundary 参数".to_owned()),
                };
                let json = serde_json::to_string(&resp).unwrap_or_default();
                return write_http_json(&mut stream, 400, &json, allowed_origin.as_deref()).await;
            };

            let parsed = match parse_multipart_form(&body, &boundary) {
                Ok(p) => p,
                Err(msg) => {
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(msg),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 400, &json, allowed_origin.as_deref())
                        .await;
                }
            };

            if parsed.files.is_empty() {
                let resp = UploadResponse {
                    success: false,
                    result: Vec::new(),
                    message: Some("multipart 请求中未包含有效图片文件".to_owned()),
                };
                let json = serde_json::to_string(&resp).unwrap_or_default();
                return write_http_json(&mut stream, 400, &json, allowed_origin.as_deref()).await;
            }

            let core = match open_core(data_dir.as_ref()) {
                Ok(c) => Arc::new(c),
                Err(e) => {
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(e.to_string()),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 500, &json, allowed_origin.as_deref())
                        .await;
                }
            };

            let effective_profile = parsed.profile_id.or(query_profile_id);
            match upload_multipart_batch(core, parsed.files, effective_profile).await {
                Ok(urls) => {
                    let resp = UploadResponse {
                        success: true,
                        result: urls,
                        message: None,
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 200, &json, allowed_origin.as_deref())
                        .await;
                }
                Err((urls, msg)) => {
                    let resp = UploadResponse {
                        success: false,
                        result: urls,
                        message: Some(msg),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 500, &json, allowed_origin.as_deref())
                        .await;
                }
            }
        }

        // 2. JSON `{ "list": [...] }` OR empty body / `{}` / `{"list": []}` clipboard upload
        let body_trimmed = trim_ascii_whitespace(&body);
        let req: UploadRequest = if body_trimmed.is_empty() {
            UploadRequest {
                list: Vec::new(),
                profile_id: None,
            }
        } else {
            match serde_json::from_slice(body_trimmed) {
                Ok(v) => v,
                Err(e) => {
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(format!("JSON 解析失败: {e}")),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 400, &json, allowed_origin.as_deref())
                        .await;
                }
            }
        };

        let effective_profile = req.profile_id.or(query_profile_id);

        // Empty body / `{}` / `{"list": []}` -> PicGo protocol: upload clipboard image
        if req.list.is_empty() {
            let core = match open_core(data_dir.as_ref()) {
                Ok(c) => c,
                Err(e) => {
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(e.to_string()),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 500, &json, allowed_origin.as_deref())
                        .await;
                }
            };

            let png_result = tokio::task::spawn_blocking(read_clipboard_image_png)
                .await
                .map_err(|e| format!("后台读取剪贴板失败: {e}"))
                .and_then(|r| r);

            let png_bytes = match png_result {
                Ok(b) => b,
                Err(msg) => {
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(msg),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 400, &json, allowed_origin.as_deref())
                        .await;
                }
            };

            return match core
                .upload_bytes(
                    png_bytes,
                    "clipboard.png",
                    effective_profile.as_deref(),
                    Some("url"),
                )
                .await
            {
                Ok(outcome) => {
                    let resp = UploadResponse {
                        success: true,
                        result: vec![outcome.item.public_url],
                        message: None,
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    write_http_json(&mut stream, 200, &json, allowed_origin.as_deref()).await
                }
                Err(e) => {
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(e.to_string()),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    write_http_json(&mut stream, 500, &json, allowed_origin.as_deref()).await
                }
            };
        }

        // Validate every local path is a supported image or video before uploading anything
        let paths_to_validate = req.list.clone();
        let validation = tokio::task::spawn_blocking(move || {
            for path_item in &paths_to_validate {
                validate_local_media_path(path_item)?;
            }
            Ok::<(), String>(())
        })
        .await
        .map_err(|e| format!("后台校验文件类型失败: {e}"))
        .and_then(|r| r);

        if let Err(msg) = validation {
            let resp = UploadResponse {
                success: false,
                result: Vec::new(),
                message: Some(msg),
            };
            let json = serde_json::to_string(&resp).unwrap_or_default();
            return write_http_json(&mut stream, 400, &json, allowed_origin.as_deref()).await;
        }

        let core = match open_core(data_dir.as_ref()) {
            Ok(c) => Arc::new(c),
            Err(e) => {
                let resp = UploadResponse {
                    success: false,
                    result: Vec::new(),
                    message: Some(e.to_string()),
                };
                let json = serde_json::to_string(&resp).unwrap_or_default();
                return write_http_json(&mut stream, 500, &json, allowed_origin.as_deref()).await;
            }
        };

        match upload_local_file_batch(core, req.list, effective_profile).await {
            Ok(urls) => {
                let resp = UploadResponse {
                    success: true,
                    result: urls,
                    message: None,
                };
                let json = serde_json::to_string(&resp).unwrap_or_default();
                return write_http_json(&mut stream, 200, &json, allowed_origin.as_deref()).await;
            }
            Err((urls, msg)) => {
                let resp = UploadResponse {
                    success: false,
                    result: urls,
                    message: Some(msg),
                };
                let json = serde_json::to_string(&resp).unwrap_or_default();
                return write_http_json(&mut stream, 500, &json, allowed_origin.as_deref()).await;
            }
        }
    }

    write_http_json(
        &mut stream,
        404,
        r#"{"success":false,"message":"Not Found (use POST /upload)"}"#,
        allowed_origin.as_deref(),
    )
    .await
}

async fn read_http_request(
    stream: &mut TcpStream,
    read_timeout: Duration,
) -> std::io::Result<ReadRequestOutcome> {
    match tokio::time::timeout(read_timeout, read_http_request_inner(stream)).await {
        Ok(res) => res,
        Err(_) => {
            let _ = tokio::time::timeout(
                Duration::from_secs(5),
                write_http_json(
                    stream,
                    408,
                    r#"{"success":false,"message":"读取 HTTP 请求超时"}"#,
                    None,
                ),
            )
            .await;
            Ok(ReadRequestOutcome::Responded)
        }
    }
}

async fn read_http_request_inner(stream: &mut TcpStream) -> std::io::Result<ReadRequestOutcome> {
    let mut buf = Vec::with_capacity(8192);
    let mut chunk = [0u8; 8192];
    let mut header_end: Option<usize> = None;
    let mut header_str = String::new();
    let mut content_length: usize = 0;
    let mut content_type = String::new();
    let mut allowed_origin: Option<String> = None;
    let mut max_body_bytes = MAX_JSON_BODY_BYTES;

    loop {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if header_end.is_none() {
            if let Some(idx) = find_header_end(&buf) {
                header_end = Some(idx);
                header_str = String::from_utf8_lossy(&buf[..idx]).into_owned();

                // Block DNS rebinding by allowing only local loopback Host headers (when present)
                let hosts = parse_all_header_values(&header_str, "host");
                if hosts.len() > 1 || hosts.iter().any(|h| !is_allowed_host(h)) {
                    write_http_json(
                        stream,
                        403,
                        r#"{"success":false,"message":"拒绝非本地 Host 请求"}"#,
                        None,
                    )
                    .await?;
                    return Ok(ReadRequestOutcome::Responded);
                }

                // Block cross-site web origins while allowing local/app origins and Origin-less clients
                let origins = parse_all_header_values(&header_str, "origin");
                allowed_origin = if origins.is_empty() {
                    None
                } else if origins.len() == 1 && is_allowed_origin(&origins[0]) {
                    Some(origins[0].clone())
                } else {
                    write_http_json(
                        stream,
                        403,
                        r#"{"success":false,"message":"拒绝非本地 Origin 跨域请求"}"#,
                        None,
                    )
                    .await?;
                    return Ok(ReadRequestOutcome::Responded);
                };

                content_length = parse_content_length(&header_str);
                content_type = parse_header_value(&header_str, "content-type").unwrap_or_default();
                if is_multipart_content_type(&content_type) {
                    max_body_bytes = MAX_MULTIPART_BODY_BYTES;
                }
                if content_length > max_body_bytes {
                    let msg = format!(
                        "请求体积超过上限（最大 {} MB）",
                        max_body_bytes / (1024 * 1024)
                    );
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(msg),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    write_http_json(stream, 413, &json, allowed_origin.as_deref()).await?;
                    return Ok(ReadRequestOutcome::Responded);
                }

                let expects_continue = parse_header_value(&header_str, "expect")
                    .map(|v| {
                        v.split(',')
                            .any(|token| token.trim().eq_ignore_ascii_case("100-continue"))
                    })
                    .unwrap_or(false);
                if expects_continue && buf.len() < idx + 4 + content_length {
                    stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await?;
                    stream.flush().await?;
                }
            } else if buf.len() > MAX_HEADER_BYTES {
                write_http_json(
                    stream,
                    400,
                    r#"{"success":false,"message":"HTTP 请求头过大"}"#,
                    None,
                )
                .await?;
                return Ok(ReadRequestOutcome::Responded);
            }
        }
        if let Some(end) = header_end {
            if buf.len() >= end + 4 + content_length {
                break;
            }
            if buf.len() > end + 4 + max_body_bytes {
                let msg = format!(
                    "请求体积超过上限（最大 {} MB）",
                    max_body_bytes / (1024 * 1024)
                );
                let resp = UploadResponse {
                    success: false,
                    result: Vec::new(),
                    message: Some(msg),
                };
                let json = serde_json::to_string(&resp).unwrap_or_default();
                write_http_json(stream, 413, &json, allowed_origin.as_deref()).await?;
                return Ok(ReadRequestOutcome::Responded);
            }
        }
    }

    let Some(end) = header_end else {
        return Ok(ReadRequestOutcome::Responded);
    };

    let body_end = if content_length > 0 {
        (end + 4 + content_length).min(buf.len())
    } else {
        buf.len()
    };
    let body = buf[end + 4..body_end].to_vec();

    Ok(ReadRequestOutcome::Request {
        header_str,
        body,
        content_type,
        allowed_origin,
    })
}

async fn upload_multipart_batch(
    core: Arc<RpicCore>,
    files: Vec<MultipartFile>,
    profile_id: Option<String>,
) -> Result<Vec<String>, (Vec<String>, String)> {
    let total = files.len();
    let semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_UPLOADS));
    let mut handles = Vec::with_capacity(total);

    for (idx, file) in files.into_iter().enumerate() {
        let core = Arc::clone(&core);
        let sem = Arc::clone(&semaphore);
        let profile_id = profile_id.clone();
        handles.push(tokio::spawn(async move {
            let _permit = sem
                .acquire_owned()
                .await
                .map_err(|e| format!("并发信号量异常: {e}"))?;
            let outcome = core
                .upload_bytes(file.bytes, &file.filename, profile_id.as_deref(), Some("url"))
                .await
                .map_err(|e| e.to_string())?;
            Ok::<(usize, String), String>((idx, outcome.item.public_url))
        }));
    }

    collect_ordered_upload_results(total, handles).await
}

async fn upload_local_file_batch(
    core: Arc<RpicCore>,
    paths: Vec<String>,
    profile_id: Option<String>,
) -> Result<Vec<String>, (Vec<String>, String)> {
    let total = paths.len();
    let semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_UPLOADS));
    let mut handles = Vec::with_capacity(total);

    for (idx, path_item) in paths.into_iter().enumerate() {
        let core = Arc::clone(&core);
        let sem = Arc::clone(&semaphore);
        let profile_id = profile_id.clone();
        handles.push(tokio::spawn(async move {
            let _permit = sem
                .acquire_owned()
                .await
                .map_err(|e| format!("并发信号量异常: {e}"))?;
            let outcome = core
                .upload_file(&path_item, profile_id.as_deref(), Some("url"))
                .await
                .map_err(|e| e.to_string())?;
            Ok::<(usize, String), String>((idx, outcome.item.public_url))
        }));
    }

    collect_ordered_upload_results(total, handles).await
}

async fn collect_ordered_upload_results(
    total: usize,
    handles: Vec<tokio::task::JoinHandle<Result<(usize, String), String>>>,
) -> Result<Vec<String>, (Vec<String>, String)> {
    let mut ordered: Vec<Option<String>> = vec![None; total];
    let mut first_error: Option<String> = None;

    for handle in handles {
        match handle.await {
            Ok(Ok((idx, url))) => {
                if idx < ordered.len() {
                    ordered[idx] = Some(url);
                }
            }
            Ok(Err(msg)) => {
                if first_error.is_none() {
                    first_error = Some(msg);
                }
            }
            Err(join_err) => {
                if first_error.is_none() {
                    first_error = Some(format!("上传任务异常中止: {join_err}"));
                }
            }
        }
    }

    let urls: Vec<String> = ordered.into_iter().flatten().collect();
    if let Some(err) = first_error {
        Err((urls, err))
    } else {
        Ok(urls)
    }
}

fn is_allowed_host(host: &str) -> bool {
    let trimmed = host.trim();
    if trimmed.is_empty() || trimmed.contains(['\r', '\n']) {
        return false;
    }
    if let Some(rest) = trimmed.strip_prefix("[::1]") {
        return rest.is_empty()
            || rest
                .strip_prefix(':')
                .is_some_and(|p| !p.is_empty() && p.parse::<u16>().is_ok());
    }
    let (hostname, port_opt) = match trimmed.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (trimmed, None),
    };
    if let Some(port) = port_opt
        && (port.is_empty() || port.parse::<u16>().is_err())
    {
        return false;
    }
    hostname == "127.0.0.1" || hostname.eq_ignore_ascii_case("localhost")
}

fn is_allowed_origin(origin: &str) -> bool {
    let trimmed = origin.trim();
    if trimmed.is_empty() || trimmed.contains(['\r', '\n']) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "null"
        || lower.starts_with("file://")
        || lower.starts_with("app://")
        || lower.starts_with("capacitor://")
    {
        return true;
    }
    if let Some(rest) = lower.strip_prefix("http://") {
        let authority = rest.split('/').next().unwrap_or("");
        return is_allowed_host(authority);
    }
    false
}

fn validate_local_media_path(raw: &str) -> Result<(), String> {
    let path = crate::decode_file_uri_or_path(raw);
    if path.as_os_str().is_empty() {
        return Err("文件路径不能为空".to_owned());
    }
    if path.is_dir() {
        return Err(format!("不支持直接上传目录: {}", path.display()));
    }
    if is_supported_local_media_file(&path) {
        return Ok(());
    }
    Err(format!(
        "拒绝上传非图片或视频文件（仅允许常见图片/视频格式）: {}",
        path.display()
    ))
}

fn is_supported_local_media_file(path: &Path) -> bool {
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    if crate::is_image_extension(path) || rpic_compress::is_video_ext(ext) {
        return true;
    }
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut head = [0u8; 4096];
    let Ok(n) = file.read(&mut head) else {
        return false;
    };
    if n == 0 {
        return false;
    }
    let sample = &head[..n];
    if rpic_compress::is_heic_bytes(sample) {
        return true;
    }
    let (sniffed_ext, _, mime) = rpic_compress::sniff_format(sample, ext);
    sniffed_ext != "bin"
        && (mime.starts_with("image/")
            || mime.starts_with("video/")
            || rpic_compress::is_video_ext(sniffed_ext))
}

fn read_clipboard_image_png() -> Result<Vec<u8>, String> {
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("无法打开系统剪贴板: {e}"))?;
    let image = clipboard
        .get_image()
        .map_err(|_| "剪贴板中没有可上传的图片，请先截图或复制图片后再试".to_owned())?;
    let width = u32::try_from(image.width).map_err(|_| "剪贴板图片宽度无效".to_owned())?;
    let height = u32::try_from(image.height).map_err(|_| "剪贴板图片高度无效".to_owned())?;
    let rgba = RgbaImage::from_raw(width, height, image.bytes.into_owned())
        .ok_or_else(|| "剪贴板图片 RGBA 像素缓冲长度无效".to_owned())?;
    let mut out = Vec::new();
    DynamicImage::ImageRgba8(rgba)
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .map_err(|e| format!("剪贴板图片编码为 PNG 失败: {e}"))?;
    Ok(out)
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_header_value(headers: &str, target: &str) -> Option<String> {
    for line in headers.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case(target) {
                return Some(v.trim().to_owned());
            }
        }
    }
    None
}

fn parse_all_header_values(headers: &str, target: &str) -> Vec<String> {
    let mut values = Vec::new();
    for line in headers.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':')
            && k.trim().eq_ignore_ascii_case(target)
        {
            values.push(v.trim().to_owned());
        }
    }
    values
}

fn parse_content_length(headers: &str) -> usize {
    parse_header_value(headers, "content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0)
}

fn is_multipart_content_type(content_type: &str) -> bool {
    let media_type = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    media_type.eq_ignore_ascii_case("multipart/form-data")
}

fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    for param in content_type.split(';').skip(1) {
        let trimmed = param.trim();
        if let Some((key, val)) = trimmed.split_once('=') {
            if key.trim().eq_ignore_ascii_case("boundary") {
                let raw = val.trim();
                let unquoted = if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
                    &raw[1..raw.len() - 1]
                } else {
                    raw
                };
                if !unquoted.is_empty() {
                    return Some(unquoted.to_owned());
                }
            }
        }
    }
    None
}

fn parse_multipart_form(body: &[u8], boundary: &str) -> Result<ParsedMultipart, String> {
    if boundary.is_empty() {
        return Err("multipart boundary 为空".to_owned());
    }

    let delimiter = format!("--{boundary}");
    let delim_bytes = delimiter.as_bytes();
    let positions = find_all_subslices(body, delim_bytes);
    if positions.len() < 2 {
        return Err("multipart 数据格式无效（未找到完整边界）".to_owned());
    }

    let mut files = Vec::new();
    let mut profile_id: Option<String> = None;

    for pair in positions.windows(2) {
        let start = pair[0] + delim_bytes.len();
        let end = pair[1];
        if start >= end {
            continue;
        }
        let mut part = &body[start..end];

        // Closing marker `--boundary--`
        if part.starts_with(b"--") {
            break;
        }

        // Strip leading CRLF / LF right after `--boundary`
        if let Some(rest) = part.strip_prefix(b"\r\n") {
            part = rest;
        } else if let Some(rest) = part.strip_prefix(b"\n") {
            part = rest;
        }

        // Strip trailing CRLF / LF right before the next `--boundary`
        if let Some(rest) = part.strip_suffix(b"\r\n") {
            part = rest;
        } else if let Some(rest) = part.strip_suffix(b"\n") {
            part = rest;
        }

        let (hdr_bytes, payload) = if let Some(idx) = find_header_end(part) {
            (&part[..idx], &part[idx + 4..])
        } else if let Some(idx) = part.windows(2).position(|w| w == b"\n\n") {
            (&part[..idx], &part[idx + 2..])
        } else {
            continue;
        };

        let hdr_str = String::from_utf8_lossy(hdr_bytes);
        let mut disposition: Option<String> = None;
        for line in hdr_str.lines() {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-disposition") {
                    disposition = Some(v.trim().to_owned());
                    break;
                }
            }
        }
        let Some(disp) = disposition else {
            continue;
        };

        if let Some(filename) = extract_disposition_filename(&disp) {
            if !filename.trim().is_empty() && !payload.is_empty() {
                files.push(MultipartFile {
                    filename,
                    bytes: payload.to_vec(),
                });
            }
        } else if let Some(field_name) = extract_disposition_param(&disp, "name") {
            if field_name.eq_ignore_ascii_case("profile_id") {
                let val = String::from_utf8_lossy(payload).trim().to_owned();
                if !val.is_empty() {
                    profile_id = Some(val);
                }
            }
        }
    }

    Ok(ParsedMultipart { files, profile_id })
}

fn find_all_subslices(haystack: &[u8], needle: &[u8]) -> Vec<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut i = 0;
    while i + needle.len() <= haystack.len() {
        if &haystack[i..i + needle.len()] == needle {
            out.push(i);
            i += needle.len();
        } else {
            i += 1;
        }
    }
    out
}

fn extract_disposition_filename(disposition: &str) -> Option<String> {
    if let Some(ext_val) = extract_disposition_param(disposition, "filename*") {
        // RFC 5987: `UTF-8''encoded%20name.png`
        let encoded = ext_val
            .split("''")
            .nth(1)
            .unwrap_or(&ext_val);
        let decoded = crate::percent_decode(encoded);
        if !decoded.trim().is_empty() {
            return Some(decoded);
        }
    }
    extract_disposition_param(disposition, "filename")
}

fn extract_disposition_param(disposition: &str, target: &str) -> Option<String> {
    for part in disposition.split(';').skip(1) {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim().eq_ignore_ascii_case(target) {
                let raw = v.trim();
                let unquoted = if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
                    raw[1..raw.len() - 1].replace("\\\"", "\"")
                } else {
                    raw.to_owned()
                };
                return Some(unquoted);
            }
        }
    }
    None
}

fn parse_query_param(query: &str, target: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k.trim().eq_ignore_ascii_case(target) {
                let decoded = crate::percent_decode(v.trim());
                if !decoded.is_empty() {
                    return Some(decoded);
                }
            }
        }
    }
    None
}

fn trim_ascii_whitespace(bytes: &[u8]) -> &[u8] {
    let start = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map(|i| i + 1)
        .unwrap_or(start);
    &bytes[start..end]
}

async fn write_http_json(
    stream: &mut TcpStream,
    status: u16,
    body: &str,
    allowed_origin: Option<&str>,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    };
    let cors_headers = match allowed_origin {
        Some(origin) => format!(
            "Access-Control-Allow-Origin: {origin}\r\n\
             Vary: Origin\r\n\
             Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
             Access-Control-Allow-Headers: Content-Type\r\n"
        ),
        None => String::new(),
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         {cors_headers}\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n\
         {body}",
        body.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use rpic_gallery::GalleryItem;
    use rpic_storage::S3Profile;
    use uuid::Uuid;

    #[tokio::test]
    async fn health_endpoint_responds_ok() {
        let handle = start_typora_server(0).await.expect("bind ephemeral port");
        let port = handle.port;

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client
            .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.contains("200 OK"));
        assert!(resp.contains("picgo-typora"));

        handle.stop();
    }

    #[test]
    fn parses_multipart_single_and_multi_file_with_quoted_boundary() {
        let ct = r#"multipart/form-data; charset=utf-8; boundary="----RpicBoundary123""#;
        assert!(is_multipart_content_type(ct));
        let boundary = extract_multipart_boundary(ct).unwrap();
        assert_eq!(boundary, "----RpicBoundary123");

        let mut body = Vec::new();
        // Non-file field (profile_id)
        body.extend_from_slice(b"------RpicBoundary123\r\n");
        body.extend_from_slice(b"Content-Disposition: form-data; name=\"profile_id\"\r\n\r\n");
        body.extend_from_slice(b"prof-1\r\n");
        // Empty file (should be skipped)
        body.extend_from_slice(b"------RpicBoundary123\r\n");
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"empty\"; filename=\"empty.png\"\r\nContent-Type: image/png\r\n\r\n",
        );
        body.extend_from_slice(b"\r\n");
        // File 1
        body.extend_from_slice(b"------RpicBoundary123\r\n");
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"file\"; filename=\"first.png\"\r\nContent-Type: image/png\r\n\r\n",
        );
        body.extend_from_slice(&[0x89, b'P', b'N', b'G', 1, 2, 3]);
        body.extend_from_slice(b"\r\n");
        // File 2
        body.extend_from_slice(b"------RpicBoundary123\r\n");
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"file\"; filename=\"second.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n",
        );
        body.extend_from_slice(&[0xFF, 0xD8, 0xFF, 0xE0]);
        body.extend_from_slice(b"\r\n");
        // End boundary
        body.extend_from_slice(b"------RpicBoundary123--\r\n");

        let parsed = parse_multipart_form(&body, &boundary).unwrap();
        assert_eq!(parsed.profile_id.as_deref(), Some("prof-1"));
        assert_eq!(parsed.files.len(), 2);
        assert_eq!(parsed.files[0].filename, "first.png");
        assert_eq!(parsed.files[0].bytes, vec![0x89, b'P', b'N', b'G', 1, 2, 3]);
        assert_eq!(parsed.files[1].filename, "second.jpg");
        assert_eq!(parsed.files[1].bytes, vec![0xFF, 0xD8, 0xFF, 0xE0]);
    }

    #[tokio::test]
    async fn upload_endpoint_accepts_multipart_files() {
        let dir = std::env::temp_dir().join(format!("rpic-server-mp-{}", Uuid::new_v4()));
        let core = RpicCore::open_in(dir.clone(), false).unwrap();

        let profile = core
            .save_profile(
                S3Profile {
                    id: "p-mp".into(),
                    name: "MP Test".into(),
                    endpoint: "https://s3.example.com".into(),
                    region: "auto".into(),
                    bucket: "images".into(),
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

        // Pre-seed SHA-256 dedup record so the HTTP multipart pipeline completes end-to-end without real S3 network
        let sample_payload = b"multipart-binary-image-bytes".to_vec();
        let digest = crate::sha256_hex(&sample_payload);
        core.store()
            .insert_upload(&GalleryItem {
                id: "mp-existing".into(),
                profile_id: profile.id.clone(),
                profile_name: profile.name.clone(),
                object_key: "2026/05/mp.webp".into(),
                public_url: "https://cdn.example.com/2026/05/mp.webp".into(),
                original_name: "shot.png".into(),
                original_format: "PNG".into(),
                original_size: sample_payload.len() as i64,
                uploaded_format: "WebP".into(),
                uploaded_size: 16,
                width: 100,
                height: 80,
                thumb_path: None,
                thumb_uri: None,
                sha256: digest,
                created_at: chrono::Utc::now().to_rfc3339(),
            })
            .unwrap();

        let mut settings = core.load_settings().unwrap();
        settings.deduplicate_by_sha256 = true;
        core.save_settings(&settings).unwrap();

        let handle = start_typora_server_with_dir(0, Some(dir.clone()))
            .await
            .expect("bind ephemeral port");
        let port = handle.port;

        let boundary = "RpicTestBoundary99";
        let mut body = Vec::new();
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"file\"; filename=\"shot.png\"\r\nContent-Type: image/png\r\n\r\n",
        );
        body.extend_from_slice(&sample_payload);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

        let req_headers = format!(
            "POST /upload HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             content-type: multipart/form-data; boundary=\"{boundary}\"\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n",
            body.len()
        );

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(req_headers.as_bytes()).await.unwrap();
        client.write_all(&body).await.unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();

        assert!(resp.contains("200 OK"), "unexpected response: {resp}");
        assert!(resp.contains(r#""success":true"#));
        assert!(resp.contains("https://cdn.example.com/2026/05/mp.webp"));

        handle.stop();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn host_and_origin_validators_block_dns_rebinding_and_remote_origins() {
        // Allowed Host values
        for host in [
            "127.0.0.1",
            "127.0.0.1:36677",
            "localhost",
            "LOCALHOST:8080",
            "[::1]",
            "[::1]:36677",
        ] {
            assert!(is_allowed_host(host), "expected host allowed: {host}");
        }

        // Rejected Host values (DNS rebinding / spoofed suffixes / bad ports)
        for host in [
            "",
            "evil.com",
            "evil.com:36677",
            "localhost.evil.com",
            "localhost.evil.com:36677",
            "127.0.0.1.evil.com",
            "127.0.0.1:notaport",
            "127.0.0.1:99999",
            "127.0.0.1:",
            "[::1]evil",
            "192.168.1.10:36677",
        ] {
            assert!(!is_allowed_host(host), "expected host rejected: {host}");
        }

        // Allowed Origin values
        for origin in [
            "null",
            "file://",
            "file:///Users/demo/note.html",
            "app://obsidian.md",
            "capacitor://localhost",
            "http://127.0.0.1",
            "http://127.0.0.1:5173",
            "http://localhost",
            "http://localhost:3000",
            "http://[::1]:8080",
        ] {
            assert!(is_allowed_origin(origin), "expected origin allowed: {origin}");
        }

        // Rejected Origin values
        for origin in [
            "",
            "https://evil.com",
            "http://evil.com",
            "http://localhost.evil.com",
            "http://127.0.0.1.evil.com:80",
            "http://localhost@evil.com",
            "https://127.0.0.1:36677",
        ] {
            assert!(!is_allowed_origin(origin), "expected origin rejected: {origin}");
        }
    }

    async fn send_raw_http(port: u16, req: &[u8]) -> String {
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(req).await.unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        resp
    }

    #[tokio::test]
    async fn rejects_dns_rebinding_host_and_remote_origin_with_403() {
        let handle = start_typora_server(0).await.expect("bind ephemeral port");
        let port = handle.port;

        // 1. Non-local Host -> 403 Forbidden
        let resp_bad_host = send_raw_http(
            port,
            b"GET /health HTTP/1.1\r\nHost: evil.com:36677\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(
            resp_bad_host.starts_with("HTTP/1.1 403 Forbidden"),
            "expected 403 for evil Host, got: {resp_bad_host}"
        );
        assert!(!resp_bad_host.contains("Access-Control-Allow-Origin"));

        // 2. Spoofed subdomain Host -> 403 Forbidden
        let resp_spoof_host = send_raw_http(
            port,
            b"GET /health HTTP/1.1\r\nHost: localhost.evil.com\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(
            resp_spoof_host.starts_with("HTTP/1.1 403 Forbidden"),
            "expected 403 for spoofed Host, got: {resp_spoof_host}"
        );

        // 3. Remote web Origin -> 403 Forbidden on both POST and OPTIONS
        let resp_bad_origin = send_raw_http(
            port,
            format!(
                "POST /upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.com\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
            )
            .as_bytes(),
        )
        .await;
        assert!(
            resp_bad_origin.starts_with("HTTP/1.1 403 Forbidden"),
            "expected 403 for remote Origin, got: {resp_bad_origin}"
        );
        assert!(!resp_bad_origin.contains("Access-Control-Allow-Origin"));

        let resp_bad_options = send_raw_http(
            port,
            format!(
                "OPTIONS /upload HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: https://evil.com\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert!(
            resp_bad_options.starts_with("HTTP/1.1 403 Forbidden"),
            "expected 403 for OPTIONS remote Origin, got: {resp_bad_options}"
        );

        handle.stop();
    }

    #[tokio::test]
    async fn accepts_local_origin_echo_and_no_origin_without_wildcard_cors() {
        let handle = start_typora_server(0).await.expect("bind ephemeral port");
        let port = handle.port;

        // 1. No Origin header (Typora / curl / CLI) -> 200 OK without wildcard CORS
        let resp_no_origin = send_raw_http(
            port,
            format!("GET /health HTTP/1.1\r\nHost: [::1]:{port}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await;
        assert!(resp_no_origin.starts_with("HTTP/1.1 200 OK"));
        assert!(!resp_no_origin.contains("Access-Control-Allow-Origin"));

        // 2. Allowed app Origin -> echoed back, never `*`
        let resp_app_origin = send_raw_http(
            port,
            format!(
                "OPTIONS /upload HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: app://obsidian.md\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert!(resp_app_origin.starts_with("HTTP/1.1 204 No Content"));
        assert!(resp_app_origin.contains("Access-Control-Allow-Origin: app://obsidian.md\r\n"));
        assert!(!resp_app_origin.contains("Access-Control-Allow-Origin: *"));

        // 3. Allowed local HTTP Origin -> echoed back
        let resp_local_origin = send_raw_http(
            port,
            format!(
                "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://localhost:5173\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert!(resp_local_origin.starts_with("HTTP/1.1 200 OK"));
        assert!(resp_local_origin.contains("Access-Control-Allow-Origin: http://localhost:5173\r\n"));

        handle.stop();
    }

    #[tokio::test]
    async fn json_upload_rejects_non_media_local_files_with_400_and_allows_magic_sniffed_media() {
        let dir = std::env::temp_dir().join(format!("rpic-server-sec-{}", Uuid::new_v4()));
        let core = RpicCore::open_in(dir.clone(), false).unwrap();

        let profile = core
            .save_profile(
                S3Profile {
                    id: "p-sec".into(),
                    name: "Sec Test".into(),
                    endpoint: "https://s3.example.com".into(),
                    region: "auto".into(),
                    bucket: "images".into(),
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

        let mut settings = core.load_settings().unwrap();
        settings.deduplicate_by_sha256 = true;
        core.save_settings(&settings).unwrap();

        let env_file = dir.join(".env");
        let key_file = dir.join("id_rsa");
        let txt_file = dir.join("secret.txt");
        let no_ext_png = dir.join("temp_clipboard_image");
        std::fs::write(&env_file, b"AWS_SECRET_ACCESS_KEY=supersecret\n").unwrap();
        std::fs::write(&key_file, b"-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n").unwrap();
        std::fs::write(&txt_file, b"plain text notes").unwrap();

        let png_bytes = b"\x89PNG\r\n\x1a\nmagic-sniffed-image".to_vec();
        std::fs::write(&no_ext_png, &png_bytes).unwrap();
        core.store()
            .insert_upload(&GalleryItem {
                id: "magic-png-1".into(),
                profile_id: profile.id.clone(),
                profile_name: profile.name.clone(),
                object_key: "2026/05/magic.webp".into(),
                public_url: "https://cdn.example.com/2026/05/magic.webp".into(),
                original_name: "temp_clipboard_image".into(),
                original_format: "PNG".into(),
                original_size: png_bytes.len() as i64,
                uploaded_format: "WebP".into(),
                uploaded_size: 12,
                width: 10,
                height: 10,
                thumb_path: None,
                thumb_uri: None,
                sha256: crate::sha256_hex(&png_bytes),
                created_at: chrono::Utc::now().to_rfc3339(),
            })
            .unwrap();

        let handle = start_typora_server_with_dir(0, Some(dir.clone()))
            .await
            .expect("bind ephemeral port");
        let port = handle.port;

        // Non-media files and mixed batches must all be rejected with 400 Bad Request
        for list in [
            vec![env_file.to_string_lossy().into_owned()],
            vec![key_file.to_string_lossy().into_owned()],
            vec![txt_file.to_string_lossy().into_owned()],
            vec![
                no_ext_png.to_string_lossy().into_owned(),
                env_file.to_string_lossy().into_owned(),
            ],
        ] {
            let body = serde_json::json!({ "list": list }).to_string();
            let req = format!(
                "POST /upload HTTP/1.1\r\n\
                 Host: 127.0.0.1:{port}\r\n\
                 Content-Type: application/json\r\n\
                 Content-Length: {}\r\n\
                 Connection: close\r\n\r\n\
                 {body}",
                body.len()
            );
            let resp = send_raw_http(port, req.as_bytes()).await;
            assert!(
                resp.starts_with("HTTP/1.1 400 Bad Request"),
                "expected 400 for non-media list {list:?}, got: {resp}"
            );
            assert!(resp.contains(r#""success":false"#));
        }

        // Extensionless file with valid PNG magic bytes must be allowed
        let ok_body = serde_json::json!({
            "list": [no_ext_png.to_string_lossy().into_owned()]
        })
        .to_string();
        let ok_req = format!(
            "POST /upload HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Content-Type: application/json\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n\
             {ok_body}",
            ok_body.len()
        );
        let ok_resp = send_raw_http(port, ok_req.as_bytes()).await;
        assert!(ok_resp.starts_with("HTTP/1.1 200 OK"), "got: {ok_resp}");
        assert!(ok_resp.contains("https://cdn.example.com/2026/05/magic.webp"));

        handle.stop();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn handles_expect_100_continue_before_reading_body() {
        let dir = std::env::temp_dir().join(format!("rpic-server-100c-{}", Uuid::new_v4()));
        let core = RpicCore::open_in(dir.clone(), false).unwrap();

        let profile = core
            .save_profile(
                S3Profile {
                    id: "p-100c".into(),
                    name: "100c Test".into(),
                    endpoint: "https://s3.example.com".into(),
                    region: "auto".into(),
                    bucket: "images".into(),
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

        let mut settings = core.load_settings().unwrap();
        settings.deduplicate_by_sha256 = true;
        core.save_settings(&settings).unwrap();

        let img_path = dir.join("expect.png");
        let img_bytes = b"\x89PNG\r\n\x1a\nexpect-100-continue".to_vec();
        std::fs::write(&img_path, &img_bytes).unwrap();
        core.store()
            .insert_upload(&GalleryItem {
                id: "exp-1".into(),
                profile_id: profile.id.clone(),
                profile_name: profile.name.clone(),
                object_key: "2026/05/expect.webp".into(),
                public_url: "https://cdn.example.com/2026/05/expect.webp".into(),
                original_name: "expect.png".into(),
                original_format: "PNG".into(),
                original_size: img_bytes.len() as i64,
                uploaded_format: "WebP".into(),
                uploaded_size: 16,
                width: 64,
                height: 64,
                thumb_path: None,
                thumb_uri: None,
                sha256: crate::sha256_hex(&img_bytes),
                created_at: chrono::Utc::now().to_rfc3339(),
            })
            .unwrap();

        let handle = start_typora_server_with_dir(0, Some(dir.clone()))
            .await
            .expect("bind ephemeral port");
        let port = handle.port;

        let body = serde_json::json!({
            "list": [img_path.to_string_lossy().into_owned()]
        })
        .to_string();

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let headers = format!(
            "POST /upload HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Content-Type: application/json\r\n\
             Expect: 100-continue\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n",
            body.len()
        );
        client.write_all(headers.as_bytes()).await.unwrap();
        client.flush().await.unwrap();

        // Wait for `HTTP/1.1 100 Continue\r\n\r\n` BEFORE sending the body
        let mut interim = [0u8; 64];
        let n = tokio::time::timeout(Duration::from_secs(2), client.read(&mut interim))
            .await
            .expect("timed out waiting for 100 Continue")
            .unwrap();
        let interim_str = String::from_utf8_lossy(&interim[..n]);
        assert_eq!(interim_str, "HTTP/1.1 100 Continue\r\n\r\n");

        // Now send the body and verify final 200 OK response
        client.write_all(body.as_bytes()).await.unwrap();
        client.flush().await.unwrap();

        let mut final_resp = String::new();
        client.read_to_string(&mut final_resp).await.unwrap();
        assert!(final_resp.starts_with("HTTP/1.1 200 OK"), "got: {final_resp}");
        assert!(final_resp.contains("https://cdn.example.com/2026/05/expect.webp"));

        // Also verify rejected Origin does NOT get 100 Continue
        let mut bad_client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let bad_headers = format!(
            "POST /upload HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Origin: https://evil.com\r\n\
             Expect: 100-continue\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n",
            body.len()
        );
        bad_client.write_all(bad_headers.as_bytes()).await.unwrap();
        let mut bad_resp = String::new();
        bad_client.read_to_string(&mut bad_resp).await.unwrap();
        assert!(bad_resp.starts_with("HTTP/1.1 403 Forbidden"));
        assert!(!bad_resp.contains("100 Continue"));

        handle.stop();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn multi_file_uploads_preserve_input_order_for_json_and_multipart() {
        let dir = std::env::temp_dir().join(format!("rpic-server-order-{}", Uuid::new_v4()));
        let core = RpicCore::open_in(dir.clone(), false).unwrap();

        let profile = core
            .save_profile(
                S3Profile {
                    id: "p-order".into(),
                    name: "Order Test".into(),
                    endpoint: "https://s3.example.com".into(),
                    region: "auto".into(),
                    bucket: "images".into(),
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

        let mut settings = core.load_settings().unwrap();
        settings.deduplicate_by_sha256 = true;
        core.save_settings(&settings).unwrap();

        // Prepare 5 files (> MAX_CONCURRENT_UPLOADS = 3) to exercise bounded concurrency
        let mut file_paths = Vec::new();
        let mut payloads = Vec::new();
        let mut expected_urls = Vec::new();

        for i in 1..=5usize {
            let path = dir.join(format!("img_{i}.png"));
            let mut data = b"\x89PNG\r\n\x1a\n".to_vec();
            data.extend_from_slice(format!("payload-{i}").as_bytes());
            let url = format!("https://cdn.example.com/order/{i}.webp");
            std::fs::write(&path, &data).unwrap();
            core.store()
                .insert_upload(&GalleryItem {
                    id: format!("ord-{i}"),
                    profile_id: profile.id.clone(),
                    profile_name: profile.name.clone(),
                    object_key: format!("order/{i}.webp"),
                    public_url: url.clone(),
                    original_name: format!("img_{i}.png"),
                    original_format: "PNG".into(),
                    original_size: data.len() as i64,
                    uploaded_format: "WebP".into(),
                    uploaded_size: 16,
                    width: 100,
                    height: 100,
                    thumb_path: None,
                    thumb_uri: None,
                    sha256: crate::sha256_hex(&data),
                    created_at: chrono::Utc::now().to_rfc3339(),
                })
                .unwrap();
            file_paths.push(path.to_string_lossy().into_owned());
            payloads.push((format!("img_{i}.png"), data));
            expected_urls.push(url);
        }

        let handle = start_typora_server_with_dir(0, Some(dir.clone()))
            .await
            .expect("bind ephemeral port");
        let port = handle.port;

        // 1. JSON list upload in forward order [1, 2, 3, 4, 5]
        let json_body = serde_json::json!({ "list": file_paths }).to_string();
        let json_req = format!(
            "POST /upload HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Content-Type: application/json\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n\
             {json_body}",
            json_body.len()
        );
        let json_resp = send_raw_http(port, json_req.as_bytes()).await;
        assert!(json_resp.starts_with("HTTP/1.1 200 OK"), "got: {json_resp}");
        let json_payload = json_resp.split("\r\n\r\n").nth(1).unwrap();
        let parsed_json: serde_json::Value = serde_json::from_str(json_payload).unwrap();
        assert_eq!(parsed_json["success"], true);
        assert_eq!(
            parsed_json["result"],
            serde_json::json!(expected_urls)
        );

        // 2. Multipart upload in reverse order [5, 4, 3, 2, 1]
        let boundary = "RpicOrderBoundary";
        let mut mp_body = Vec::new();
        for (name, data) in payloads.iter().rev() {
            mp_body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
            mp_body.extend_from_slice(
                format!(
                    "Content-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\n\
                     Content-Type: image/png\r\n\r\n"
                )
                .as_bytes(),
            );
            mp_body.extend_from_slice(data);
            mp_body.extend_from_slice(b"\r\n");
        }
        mp_body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());

        let mut mp_req = format!(
            "POST /upload HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Content-Type: multipart/form-data; boundary={boundary}\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n",
            mp_body.len()
        )
        .into_bytes();
        mp_req.extend_from_slice(&mp_body);

        let mp_resp = send_raw_http(port, &mp_req).await;
        assert!(mp_resp.starts_with("HTTP/1.1 200 OK"), "got: {mp_resp}");
        let mp_payload = mp_resp.split("\r\n\r\n").nth(1).unwrap();
        let parsed_mp: serde_json::Value = serde_json::from_str(mp_payload).unwrap();
        assert_eq!(parsed_mp["success"], true);
        let reversed_expected: Vec<String> = expected_urls.into_iter().rev().collect();
        assert_eq!(parsed_mp["result"], serde_json::json!(reversed_expected));

        handle.stop();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn slow_half_open_connection_times_out_with_408() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let _ = handle_connection_with_timeout(stream, None, Duration::from_millis(120)).await;
        });

        let mut client = TcpStream::connect(addr).await.unwrap();
        // Send incomplete headers and hold socket open
        client.write_all(b"GET /health HTTP/1.1\r\n").await.unwrap();
        let mut resp = String::new();
        tokio::time::timeout(Duration::from_secs(2), client.read_to_string(&mut resp))
            .await
            .expect("server should time out connection quickly")
            .unwrap();
        assert!(
            resp.starts_with("HTTP/1.1 408 Request Timeout"),
            "expected 408 Request Timeout, got: {resp}"
        );

        server_task.await.unwrap();
    }
}
