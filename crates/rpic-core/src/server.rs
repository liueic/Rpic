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

use std::io::Cursor;
use std::net::SocketAddr;
use std::path::PathBuf;

use image::{DynamicImage, ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

use crate::RpicCore;

const MAX_JSON_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_MULTIPART_BODY_BYTES: usize = 50 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;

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

async fn handle_connection(
    mut stream: TcpStream,
    data_dir: Option<PathBuf>,
) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(8192);
    let mut chunk = [0u8; 8192];
    let mut header_end: Option<usize> = None;
    let mut content_length: usize = 0;
    let mut content_type = String::new();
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
                let header_str = String::from_utf8_lossy(&buf[..idx]);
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
                    return write_http_json(&mut stream, 413, &json).await;
                }
            } else if buf.len() > MAX_HEADER_BYTES {
                return write_http_json(
                    &mut stream,
                    400,
                    r#"{"success":false,"message":"HTTP 请求头过大"}"#,
                )
                .await;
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
                return write_http_json(&mut stream, 413, &json).await;
            }
        }
    }

    let Some(end) = header_end else {
        return Ok(());
    };

    let header_str = String::from_utf8_lossy(&buf[..end]).into_owned();
    let body_end = if content_length > 0 {
        (end + 4 + content_length).min(buf.len())
    } else {
        buf.len()
    };
    let body = &buf[end + 4..body_end];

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
        return write_http_json(&mut stream, 204, "").await;
    }

    if method.eq_ignore_ascii_case("GET")
        && (path == "/" || path == "/health" || path == "/heartbeat")
    {
        return write_http_json(
            &mut stream,
            200,
            r#"{"success":true,"app":"Rpic","protocol":"picgo-typora"}"#,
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
                return write_http_json(&mut stream, 400, &json).await;
            };

            let parsed = match parse_multipart_form(body, &boundary) {
                Ok(p) => p,
                Err(msg) => {
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(msg),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 400, &json).await;
                }
            };

            if parsed.files.is_empty() {
                let resp = UploadResponse {
                    success: false,
                    result: Vec::new(),
                    message: Some("multipart 请求中未包含有效图片文件".to_owned()),
                };
                let json = serde_json::to_string(&resp).unwrap_or_default();
                return write_http_json(&mut stream, 400, &json).await;
            }

            let core = match open_core(data_dir.as_ref()) {
                Ok(c) => c,
                Err(e) => {
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(e.to_string()),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 500, &json).await;
                }
            };

            let effective_profile = parsed.profile_id.or(query_profile_id);
            let mut urls = Vec::with_capacity(parsed.files.len());
            for file in parsed.files {
                match core
                    .upload_bytes(
                        file.bytes,
                        &file.filename,
                        effective_profile.as_deref(),
                        Some("url"),
                    )
                    .await
                {
                    Ok(outcome) => urls.push(outcome.item.public_url),
                    Err(e) => {
                        let resp = UploadResponse {
                            success: false,
                            result: urls,
                            message: Some(e.to_string()),
                        };
                        let json = serde_json::to_string(&resp).unwrap_or_default();
                        return write_http_json(&mut stream, 500, &json).await;
                    }
                }
            }

            let resp = UploadResponse {
                success: true,
                result: urls,
                message: None,
            };
            let json = serde_json::to_string(&resp).unwrap_or_default();
            return write_http_json(&mut stream, 200, &json).await;
        }

        // 2. JSON `{ "list": [...] }` OR empty body / `{}` / `{"list": []}` clipboard upload
        let body_trimmed = trim_ascii_whitespace(body);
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
                    return write_http_json(&mut stream, 400, &json).await;
                }
            }
        };

        let effective_profile = req.profile_id.or(query_profile_id);
        let core = match open_core(data_dir.as_ref()) {
            Ok(c) => c,
            Err(e) => {
                let resp = UploadResponse {
                    success: false,
                    result: Vec::new(),
                    message: Some(e.to_string()),
                };
                let json = serde_json::to_string(&resp).unwrap_or_default();
                return write_http_json(&mut stream, 500, &json).await;
            }
        };

        // Empty body / `{}` / `{"list": []}` -> PicGo protocol: upload clipboard image
        if req.list.is_empty() {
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
                    return write_http_json(&mut stream, 400, &json).await;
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
                    write_http_json(&mut stream, 200, &json).await
                }
                Err(e) => {
                    let resp = UploadResponse {
                        success: false,
                        result: Vec::new(),
                        message: Some(e.to_string()),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    write_http_json(&mut stream, 500, &json).await
                }
            };
        }

        let mut urls = Vec::with_capacity(req.list.len());
        for path_item in &req.list {
            match core
                .upload_file(path_item, effective_profile.as_deref(), Some("url"))
                .await
            {
                Ok(outcome) => urls.push(outcome.item.public_url),
                Err(e) => {
                    let resp = UploadResponse {
                        success: false,
                        result: urls,
                        message: Some(e.to_string()),
                    };
                    let json = serde_json::to_string(&resp).unwrap_or_default();
                    return write_http_json(&mut stream, 500, &json).await;
                }
            }
        }

        let resp = UploadResponse {
            success: true,
            result: urls,
            message: None,
        };
        let json = serde_json::to_string(&resp).unwrap_or_default();
        return write_http_json(&mut stream, 200, &json).await;
    }

    write_http_json(
        &mut stream,
        404,
        r#"{"success":false,"message":"Not Found (use POST /upload)"}"#,
    )
    .await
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

async fn write_http_json(stream: &mut TcpStream, status: u16, body: &str) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type\r\n\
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
}
