//! Generic HTTP POST/PUT `multipart/form-data` image upload backend.
//!
//! Supports REST image hosts such as NodeImage (`POST https://api.nodeimage.com/api/upload`
//! with `X-API-Key` header and `image` multipart field), Lsky Pro, SM.MS, Chevereto,
//! EasyImage, and custom API endpoints.

use std::sync::OnceLock;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};
use reqwest::Method;
use serde_json::Value;
use uuid::Uuid;

use crate::{HttpConfig, HttpMethod, StorageError, StorageProfile, UploadRequest, UploadResult};

pub fn validate_http(config: &HttpConfig) -> Result<(), StorageError> {
    let endpoint = config.endpoint.trim();
    if endpoint.is_empty() {
        return Err(StorageError::InvalidConfig("上传接口 URL 不能为空".into()));
    }
    let lower = endpoint.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(StorageError::InvalidConfig(
            "上传接口 URL 必须以 http:// 或 https:// 开头".into(),
        ));
    }
    if config.file_field.trim().is_empty() {
        return Err(StorageError::InvalidConfig(
            "表单文件字段名不能为空（例如 image 或 file）".into(),
        ));
    }
    if !config.auth_header_name.trim().is_empty() && config.auth_secret.trim().is_empty() {
        return Err(StorageError::InvalidConfig(format!(
            "已配置鉴权 Header「{}」，请填写对应的 API Key / Token",
            config.auth_header_name.trim()
        )));
    }
    Ok(())
}

fn shared_client() -> Result<&'static reqwest::Client, StorageError> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    match CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(8)
            .user_agent(concat!("Rpic/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
    }) {
        Ok(c) => Ok(c),
        Err(msg) => Err(StorageError::Init(msg.clone())),
    }
}

pub async fn upload(
    profile: &StorageProfile,
    req: UploadRequest,
) -> Result<UploadResult, StorageError> {
    let config = profile.http_config()?;
    validate_http(config)?;

    let headers = build_headers(config)?;
    let boundary = format!("----RpicFormBoundary{}", Uuid::new_v4().simple());
    let body = build_multipart_body(config, &boundary, &req);
    let content_type_header = format!("multipart/form-data; boundary={boundary}");

    let method = match config.method {
        HttpMethod::Post => Method::POST,
        HttpMethod::Put => Method::PUT,
    };

    let client = shared_client()?;

    let resp = client
        .request(method, config.endpoint.trim())
        .headers(headers)
        .header(CONTENT_TYPE, content_type_header)
        .body(body)
        .send()
        .await
        .map_err(|e| StorageError::Upload(format!("HTTP 请求失败: {e}")))?;

    let status = resp.status();
    let resp_text = resp
        .text()
        .await
        .map_err(|e| StorageError::Upload(format!("读取响应失败: {e}")))?;

    if !status.is_success() {
        let detail = extract_error_from_text(&resp_text, &config.response_error_path);
        return Err(StorageError::Upload(format!(
            "图床接口返回 HTTP {}：{}",
            status.as_u16(),
            detail
        )));
    }

    let (raw_url, extracted_key) = parse_upload_response(config, &resp_text)?;
    let public_url = crate::append_url_suffix(raw_url, &profile.url_suffix);
    let object_key = extracted_key
        .filter(|k| !k.trim().is_empty())
        .unwrap_or_else(|| {
            let trimmed = req.key.trim_start_matches('/');
            if trimmed.is_empty() {
                req.filename.clone()
            } else {
                trimmed.to_owned()
            }
        });

    Ok(UploadResult {
        object_key,
        public_url,
    })
}

fn build_headers(config: &HttpConfig) -> Result<HeaderMap, StorageError> {
    let mut map = HeaderMap::new();

    for (raw_name, raw_value) in &config.headers {
        let name_str = raw_name.trim();
        if name_str.is_empty() {
            continue;
        }
        let header_name = HeaderName::from_bytes(name_str.as_bytes())
            .map_err(|e| StorageError::InvalidConfig(format!("请求头名称无效「{name_str}」: {e}")))?;
        let substituted = raw_value.replace("{secret}", config.auth_secret.trim());
        let header_value = HeaderValue::from_str(substituted.trim())
            .map_err(|e| StorageError::InvalidConfig(format!("请求头「{name_str}」值无效: {e}")))?;
        map.insert(header_name, header_value);
    }

    let auth_name = config.auth_header_name.trim();
    if !auth_name.is_empty() && !config.auth_secret.trim().is_empty() {
        let header_name = HeaderName::from_bytes(auth_name.as_bytes()).map_err(|e| {
            StorageError::InvalidConfig(format!("鉴权 Header 名称无效「{auth_name}」: {e}"))
        })?;
        let raw_val = format!("{}{}", config.auth_header_prefix, config.auth_secret.trim());
        let header_value = HeaderValue::from_str(raw_val.trim()).map_err(|e| {
            StorageError::InvalidConfig(format!("鉴权 Header「{auth_name}」值无效: {e}"))
        })?;
        map.insert(header_name, header_value);
    }

    Ok(map)
}

pub(crate) fn build_multipart_body(
    config: &HttpConfig,
    boundary: &str,
    req: &UploadRequest,
) -> Vec<u8> {
    let mut body = Vec::with_capacity(req.bytes.len() + 512);

    for (name, value) in &config.extra_fields {
        let field_name = name.trim();
        if field_name.is_empty() {
            continue;
        }
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!(
                "Content-Disposition: form-data; name=\"{}\"\r\n\r\n",
                escape_quotes(field_name)
            )
            .as_bytes(),
        );
        body.extend_from_slice(value.as_bytes());
        body.extend_from_slice(b"\r\n");
    }

    let file_field = config.file_field.trim();
    let filename = sanitize_multipart_filename(&req.filename);
    let content_type = if req.content_type.trim().is_empty() {
        "application/octet-stream"
    } else {
        req.content_type.trim()
    };

    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\n",
            escape_quotes(file_field),
            escape_quotes(&filename)
        )
        .as_bytes(),
    );
    body.extend_from_slice(format!("Content-Type: {content_type}\r\n\r\n").as_bytes());
    body.extend_from_slice(&req.bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

pub(crate) fn parse_upload_response(
    config: &HttpConfig,
    resp_text: &str,
) -> Result<(String, Option<String>), StorageError> {
    let trimmed = resp_text.trim();
    if trimmed.is_empty() {
        return Err(StorageError::Upload("图床接口返回了空响应体".into()));
    }

    let json: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(err) => {
            if config.response_url_path.trim().is_empty()
                && (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
                && !trimmed.contains(char::is_whitespace)
            {
                return Ok((trimmed.to_owned(), None));
            }
            return Err(StorageError::Upload(format!(
                "响应不是有效 JSON（{err}）: {}",
                truncate_preview(trimmed, 240)
            )));
        }
    };

    let success_path = config.response_success_path.trim();
    if !success_path.is_empty() {
        if let Some(flag) = lookup_json_path(&json, success_path) {
            let is_failed = match flag {
                Value::Bool(b) => !b,
                Value::Number(n) => n.as_i64() == Some(0),
                Value::String(s) => {
                    matches!(s.trim().to_ascii_lowercase().as_str(), "false" | "0" | "error" | "fail")
                }
                _ => false,
            };
            if is_failed {
                let err_msg = extract_error_from_json(&json, &config.response_error_path)
                    .unwrap_or_else(|| truncate_preview(trimmed, 240));
                return Err(StorageError::Upload(format!("图床返回失败：{err_msg}")));
            }
        }
    }

    let url_path = config.response_url_path.trim();
    let url_val = if !url_path.is_empty() {
        lookup_json_path(&json, url_path)
    } else {
        None
    };

    let url_str = url_val
        .and_then(value_to_string)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            let hint = if url_path.is_empty() {
                "未配置响应 URL 提取路径"
            } else {
                url_path
            };
            StorageError::Upload(format!(
                "未能从响应 JSON 路径「{hint}」提取图片 URL，实际响应：{}",
                truncate_preview(trimmed, 240)
            ))
        })?;

    let key_path = config.response_key_path.trim();
    let extracted_key = if key_path.is_empty() {
        None
    } else {
        lookup_json_path(&json, key_path).and_then(value_to_string)
    };

    Ok((url_str.trim().to_owned(), extracted_key))
}

/// Traverses a dot-separated path (e.g. `links.direct`, `data.links.url`, `data.0.url`).
/// Also strips an optional leading `$.` or `$` JSONPath prefix for convenience.
pub(crate) fn lookup_json_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let clean = path.trim().trim_start_matches("$.").trim_start_matches('$');
    if clean.is_empty() {
        return None;
    }

    let mut current = root;
    for raw_seg in clean.split('.') {
        let seg = raw_seg.trim();
        if seg.is_empty() {
            continue;
        }
        match current {
            Value::Object(map) => {
                current = map.get(seg)?;
            }
            Value::Array(arr) => {
                let idx: usize = seg.parse().ok()?;
                current = arr.get(idx)?;
            }
            _ => return None,
        }
    }
    Some(current)
}

fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn extract_error_from_json(json: &Value, error_path: &str) -> Option<String> {
    let path = error_path.trim();
    if !path.is_empty() {
        if let Some(msg) = lookup_json_path(json, path).and_then(value_to_string) {
            if !msg.trim().is_empty() {
                return Some(msg.trim().to_owned());
            }
        }
    }
    for fallback in ["message", "msg", "error", "detail"] {
        if let Some(msg) = json.get(fallback).and_then(value_to_string) {
            if !msg.trim().is_empty() {
                return Some(msg.trim().to_owned());
            }
        }
    }
    None
}

fn extract_error_from_text(text: &str, error_path: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "无错误详情".to_owned();
    }
    if let Ok(json) = serde_json::from_str::<Value>(trimmed) {
        if let Some(msg) = extract_error_from_json(&json, error_path) {
            return msg;
        }
    }
    truncate_preview(trimmed, 240)
}

fn escape_quotes(input: &str) -> String {
    input.replace('\\', "\\\\").replace('"', "\\\"")
}

fn sanitize_multipart_filename(raw: &str) -> String {
    let name = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    if name.is_empty() {
        "image.png".to_owned()
    } else {
        name.to_owned()
    }
}

fn truncate_preview(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}
