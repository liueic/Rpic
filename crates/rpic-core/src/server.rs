//! Lightweight local HTTP server compatible with Typora & PicGo / PicList (`POST /upload`).
//!
//! Typora "PicGo (app)" mode and Obsidian Image Auto Upload plugin send:
//!   `POST http://127.0.0.1:36677/upload`
//!   Body: `{ "list": ["C:\\path\\img1.png", ...] }`
//! And expect:
//!   `{ "success": true, "result": ["https://cdn.example.com/..."] }`

use std::net::SocketAddr;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

use crate::RpicCore;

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
                        tokio::spawn(async move {
                            let _ = handle_connection(stream).await;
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

async fn handle_connection(mut stream: TcpStream) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_length: usize = 0;

    // Read HTTP request headers + body (capped at 4 MiB for JSON path lists)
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
            }
        }
        if let Some(end) = header_end {
            if buf.len() >= end + 4 + content_length {
                break;
            }
        }
        if buf.len() > 4 * 1024 * 1024 {
            break;
        }
    }

    let Some(end) = header_end else {
        return Ok(());
    };

    let header_str = String::from_utf8_lossy(&buf[..end]).into_owned();
    let body = &buf[end + 4..(end + 4 + content_length).min(buf.len())];
    let mut lines = header_str.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_path = parts.next().unwrap_or("/");
    let path = raw_path.split('?').next().unwrap_or("/");

    if method.eq_ignore_ascii_case("OPTIONS") {
        return write_http_json(&mut stream, 204, "").await;
    }

    if method.eq_ignore_ascii_case("GET") && (path == "/" || path == "/health" || path == "/heartbeat") {
        return write_http_json(
            &mut stream,
            200,
            r#"{"success":true,"app":"Rpic","protocol":"picgo-typora"}"#,
        )
        .await;
    }

    if method.eq_ignore_ascii_case("POST") && path == "/upload" {
        let req: UploadRequest = if body.is_empty() {
            UploadRequest {
                list: Vec::new(),
                profile_id: None,
            }
        } else {
            match serde_json::from_slice(body) {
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

        if req.list.is_empty() {
            let resp = UploadResponse {
                success: false,
                result: Vec::new(),
                message: Some("请求中未包含图片路径 list（请检查 Typora 上传配置）".to_owned()),
            };
            let json = serde_json::to_string(&resp).unwrap_or_default();
            return write_http_json(&mut stream, 400, &json).await;
        }

        let core = match RpicCore::open_default() {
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

        let mut urls = Vec::with_capacity(req.list.len());
        for path_item in &req.list {
            match core
                .upload_file(path_item, req.profile_id.as_deref(), Some("url"))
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

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_content_length(headers: &str) -> usize {
    for line in headers.lines() {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                if let Ok(len) = v.trim().parse::<usize>() {
                    return len;
                }
            }
        }
    }
    0
}

async fn write_http_json(stream: &mut TcpStream, status: u16, body: &str) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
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
}
