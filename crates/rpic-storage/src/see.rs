//! S.EE image & file hosting backend (`https://s.ee/api/v1`).
//!
//! Endpoints:
//! - Upload: `POST {base_url}/file/upload` (`multipart/form-data`, field `file`, optional `domain` / `is_private`)
//! - List:   `GET  {base_url}/files?page=<n>` (SM.MS-compatible paginated upload history, 30 items/page)
//! - Delete: `GET  {base_url}/file/delete/{hash}`
//! - Test:   `GET  {base_url}/file/domains` (read-only token check with zero upload quota usage)

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde_json::Value;
use uuid::Uuid;

use crate::{CloudObject, SeeConfig, StorageError, StorageProfile, UploadRequest, UploadResult};

const DEFAULT_BASE_URL: &str = "https://s.ee/api/v1";
const PAGE_SIZE: usize = 30;
const MAX_LIST_PAGES: usize = 10;

pub fn default_base_url() -> String {
    DEFAULT_BASE_URL.to_owned()
}

pub fn normalized_base_url(config: &SeeConfig) -> String {
    let raw = config.base_url.trim().trim_end_matches('/');
    if raw.is_empty() {
        DEFAULT_BASE_URL.to_owned()
    } else {
        raw.to_owned()
    }
}

pub fn validate_see(config: &SeeConfig) -> Result<(), StorageError> {
    let base = normalized_base_url(config);
    let lower = base.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(StorageError::InvalidConfig(
            "S.EE API 地址必须以 http:// 或 https:// 开头".into(),
        ));
    }
    if config.api_token.trim().is_empty() {
        return Err(StorageError::InvalidConfig(
            "S.EE API Token 不能为空".into(),
        ));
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

/// Official `sdotee/sdk.rs` sends `Authorization: <api_key>` verbatim (no forced `Bearer ` prefix).
fn build_auth_header(token: &str) -> Result<HeaderValue, StorageError> {
    HeaderValue::from_str(token.trim())
        .map_err(|e| StorageError::InvalidConfig(format!("API Token 含非法字符: {e}")))
}

fn encode_path_segment(segment: &str) -> String {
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

pub async fn upload(
    profile: &StorageProfile,
    req: UploadRequest,
) -> Result<UploadResult, StorageError> {
    let config = profile.see_config()?;
    validate_see(config)?;

    let url = format!("{}/file/upload", normalized_base_url(config));
    let auth = build_auth_header(&config.api_token)?;
    let boundary = format!("----RpicSeeBoundary{}", Uuid::new_v4().simple());
    let body = build_upload_multipart(config, &boundary, &req);
    let content_type = format!("multipart/form-data; boundary={boundary}");

    let client = shared_client()?;
    let resp = client
        .post(&url)
        .header(AUTHORIZATION, auth)
        .header(CONTENT_TYPE, content_type)
        .body(body)
        .send()
        .await
        .map_err(|e| StorageError::Upload(format!("S.EE 请求失败: {e}")))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| StorageError::Upload(format!("读取 S.EE 响应失败: {e}")))?;

    if !status.is_success() {
        return Err(StorageError::Upload(format!(
            "S.EE 返回 HTTP {}：{}",
            status.as_u16(),
            extract_message(&text)
        )));
    }

    let (raw_url, object_key) = parse_upload_response(&text, &req.filename)?;
    let public_url = crate::append_url_suffix(raw_url, &profile.url_suffix);

    Ok(UploadResult {
        object_key,
        public_url,
    })
}

pub async fn list(
    profile: &StorageProfile,
    limit: usize,
) -> Result<Vec<CloudObject>, StorageError> {
    let config = profile.see_config()?;
    validate_see(config)?;

    let base = normalized_base_url(config);
    let auth = build_auth_header(&config.api_token)?;
    let client = shared_client()?;

    let target = if limit == 0 { 200 } else { limit };
    let max_pages = target.div_ceil(PAGE_SIZE).clamp(1, MAX_LIST_PAGES);
    let mut all_objects = Vec::new();

    for page in 1..=max_pages {
        let url = format!("{base}/files?page={page}");
        let resp = client
            .get(&url)
            .header(AUTHORIZATION, auth.clone())
            .send()
            .await
            .map_err(|e| StorageError::List(format!("拉取 S.EE 文件列表失败: {e}")))?;

        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| StorageError::List(format!("读取 S.EE 列表响应失败: {e}")))?;

        if !status.is_success() {
            return Err(StorageError::List(format!(
                "S.EE 返回 HTTP {}：{}",
                status.as_u16(),
                extract_message(&text)
            )));
        }

        let batch = parse_list_response(&text, &profile.url_suffix)?;
        let batch_len = batch.len();
        all_objects.extend(batch);

        if batch_len < PAGE_SIZE || all_objects.len() >= target {
            break;
        }
    }

    if all_objects.len() > target {
        all_objects.truncate(target);
    }
    Ok(all_objects)
}

pub async fn delete(profile: &StorageProfile, key: &str) -> Result<(), StorageError> {
    let config = profile.see_config()?;
    validate_see(config)?;

    let hash = key.trim().trim_matches('/');
    if hash.is_empty() {
        return Err(StorageError::Delete(
            "缺少 S.EE 删除 Hash，无法删除远端文件".into(),
        ));
    }

    let url = format!(
        "{}/file/delete/{}",
        normalized_base_url(config),
        encode_path_segment(hash)
    );
    let auth = build_auth_header(&config.api_token)?;
    let client = shared_client()?;

    let resp = client
        .get(&url)
        .header(AUTHORIZATION, auth)
        .send()
        .await
        .map_err(|e| StorageError::Delete(format!("S.EE 删除请求失败: {e}")))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| StorageError::Delete(format!("读取 S.EE 删除响应失败: {e}")))?;

    if !status.is_success() {
        return Err(StorageError::Delete(format!(
            "S.EE 删除失败 HTTP {}：{}",
            status.as_u16(),
            extract_message(&text)
        )));
    }

    if let Ok(json) = serde_json::from_str::<Value>(&text) {
        if json.get("success").and_then(Value::as_bool) == Some(false) {
            return Err(StorageError::Delete(format!(
                "S.EE 删除失败：{}",
                extract_message(&text)
            )));
        }
    }

    Ok(())
}

pub async fn test_connection(profile: &StorageProfile) -> Result<String, StorageError> {
    let config = profile.see_config()?;
    validate_see(config)?;

    let started = Instant::now();
    let url = format!("{}/file/domains", normalized_base_url(config));
    let auth = build_auth_header(&config.api_token)?;
    let client = shared_client()?;

    let resp = client
        .get(&url)
        .header(AUTHORIZATION, auth)
        .send()
        .await
        .map_err(|e| StorageError::TestFailed(format!("请求 S.EE 接口失败: {e}")))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| StorageError::TestFailed(format!("读取 S.EE 响应失败: {e}")))?;

    if !status.is_success() {
        return Err(StorageError::TestFailed(format!(
            "S.EE 验证失败 HTTP {}：{}",
            status.as_u16(),
            extract_message(&text)
        )));
    }

    let ms = started.elapsed().as_millis();
    let domains = parse_domains_response(&text)?;
    if domains.is_empty() {
        Ok(format!("连接成功！已验证 S.EE API Token 有效（耗时 {} ms）", ms))
    } else {
        Ok(format!(
            "连接成功！可用域名：{}（耗时 {} ms）",
            domains.join(", "),
            ms
        ))
    }
}

pub(crate) fn build_upload_multipart(
    config: &SeeConfig,
    boundary: &str,
    req: &UploadRequest,
) -> Vec<u8> {
    let mut body = Vec::with_capacity(req.bytes.len() + 512);

    let domain = config.domain.trim();
    if !domain.is_empty() {
        push_form_field(&mut body, boundary, "domain", domain);
    }

    if config.is_private {
        push_form_field(&mut body, boundary, "is_private", "1");
    }

    let filename = req
        .filename
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(&req.filename)
        .trim();
    let safe_name = if filename.is_empty() {
        "image.png"
    } else {
        filename
    }
    .replace('\\', "\\\\")
    .replace('"', "\\\"");
    let content_type = if req.content_type.trim().is_empty() {
        "application/octet-stream"
    } else {
        req.content_type.trim()
    };

    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\nContent-Type: {content_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(&req.bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

fn push_form_field(body: &mut Vec<u8>, boundary: &str, name: &str, value: &str) {
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes(),
    );
}

pub(crate) fn parse_upload_response(
    text: &str,
    fallback_key: &str,
) -> Result<(String, String), StorageError> {
    let json: Value = serde_json::from_str(text.trim())
        .map_err(|e| StorageError::Upload(format!("S.EE 响应不是有效 JSON（{e}）: {}", truncate(text))))?;

    if json.get("success").and_then(Value::as_bool) == Some(false) {
        return Err(StorageError::Upload(format!(
            "S.EE 上传失败：{}",
            extract_message_from_json(&json, text)
        )));
    }

    let data = json.get("data").unwrap_or(&json);
    let url = data
        .get("url")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            StorageError::Upload(format!("S.EE 响应缺少 data.url：{}", truncate(text)))
        })?
        .trim()
        .to_owned();

    // Store delete hash in `object_key` so Gallery remote delete can call `/file/delete/{hash}`.
    let key = data
        .get("hash")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            data.get("storename")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or(fallback_key)
        .trim()
        .to_owned();

    Ok((url, key))
}

pub(crate) fn parse_list_response(
    text: &str,
    url_suffix: &str,
) -> Result<Vec<CloudObject>, StorageError> {
    let json: Value = serde_json::from_str(text.trim())
        .map_err(|e| StorageError::List(format!("S.EE 列表响应不是有效 JSON（{e}）")))?;

    if json.get("success").and_then(Value::as_bool) == Some(false) {
        return Err(StorageError::List(format!(
            "S.EE 获取文件列表失败：{}",
            extract_message_from_json(&json, text)
        )));
    }

    let items = json
        .get("data")
        .and_then(|d| {
            d.as_array()
                .or_else(|| d.get("files").and_then(Value::as_array))
                .or_else(|| d.get("items").and_then(Value::as_array))
        })
        .cloned()
        .unwrap_or_default();

    let mut objects = Vec::with_capacity(items.len());
    for item in items {
        let Some(url_raw) = item.get("url").and_then(Value::as_str) else {
            continue;
        };
        if url_raw.trim().is_empty() {
            continue;
        }
        let hash = item
            .get("hash")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let name = item
            .get("filename")
            .and_then(Value::as_str)
            .or_else(|| item.get("storename").and_then(Value::as_str))
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                url_raw
                    .rsplit('/')
                    .next()
                    .unwrap_or("image")
                    .to_owned()
            });
        let key = if !hash.is_empty() { hash } else { name.clone() };
        let size = item.get("size").and_then(Value::as_u64).unwrap_or(0);
        let last_modified = item.get("created_at").and_then(|v| {
            if let Some(s) = v.as_str() {
                (!s.trim().is_empty()).then(|| s.trim().to_owned())
            } else {
                v.as_i64().and_then(|ts| {
                    DateTime::<Utc>::from_timestamp(ts, 0).map(|dt| dt.to_rfc3339())
                })
            }
        });
        let content_type = item
            .get("mime_type")
            .and_then(Value::as_str)
            .map(str::to_owned);

        objects.push(CloudObject {
            key,
            name,
            size,
            last_modified,
            public_url: crate::append_url_suffix(url_raw.trim().to_owned(), url_suffix),
            is_dir: false,
            content_type,
        });
    }

    Ok(objects)
}

pub(crate) fn parse_domains_response(text: &str) -> Result<Vec<String>, StorageError> {
    let json: Value = serde_json::from_str(text.trim())
        .map_err(|e| StorageError::TestFailed(format!("S.EE 响应不是有效 JSON（{e}）")))?;

    if json.get("success").and_then(Value::as_bool) == Some(false) {
        return Err(StorageError::TestFailed(format!(
            "S.EE Token 校验失败：{}",
            extract_message_from_json(&json, text)
        )));
    }

    let raw_list = json.get("data").and_then(|d| {
        d.as_array()
            .or_else(|| d.get("domains").and_then(Value::as_array))
    });

    let mut domains = Vec::new();
    if let Some(arr) = raw_list {
        for entry in arr {
            if let Some(s) = entry.as_str() {
                if !s.trim().is_empty() {
                    domains.push(s.trim().to_owned());
                }
            } else if let Some(s) = entry
                .get("domain")
                .or_else(|| entry.get("name"))
                .and_then(Value::as_str)
            {
                if !s.trim().is_empty() {
                    domains.push(s.trim().to_owned());
                }
            }
        }
    }

    Ok(domains)
}

fn extract_message(text: &str) -> String {
    if let Ok(json) = serde_json::from_str::<Value>(text.trim()) {
        return extract_message_from_json(&json, text);
    }
    truncate(text)
}

fn extract_message_from_json(json: &Value, fallback: &str) -> String {
    for key in ["message", "msg", "error"] {
        if let Some(s) = json.get(key).and_then(Value::as_str) {
            if !s.trim().is_empty() {
                return s.trim().to_owned();
            }
        }
    }
    truncate(fallback)
}

fn truncate(s: &str) -> String {
    let trimmed = s.trim();
    let mut chars = trimmed.chars();
    let out: String = chars.by_ref().take(240).collect();
    if chars.next().is_some() {
        format!("{out}…")
    } else {
        out
    }
}
