//! Shared helpers for Apache OpenDAL-backed storage providers (S3, WebDAV, GitHub).

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use opendal::layers::{RetryLayer, TimeoutLayer};
use opendal::raw::HttpClient;
use opendal::{ErrorKind, Operator};
use uuid::Uuid;

use crate::{CloudObject, StorageError};

static SHARED_HTTP_CLIENT: OnceLock<HttpClient> = OnceLock::new();

fn shared_http_client() -> HttpClient {
    SHARED_HTTP_CLIENT
        .get_or_init(|| {
            let client = reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .pool_idle_timeout(Duration::from_secs(90))
                .build()
                .expect("failed to build shared reqwest client for OpenDAL");
            HttpClient::with(client)
        })
        .clone()
}

/// Applies OpenDAL best practices uniformly across S3, WebDAV, and GitHub operators:
/// shared keep-alive HTTP client with connect timeout, `TimeoutLayer`, and `RetryLayer`.
pub(crate) fn configure_operator(op: Operator) -> Operator {
    let client = shared_http_client();
    #[allow(deprecated)]
    op.update_http_client(|_| client);
    // Apply RetryLayer outside TimeoutLayer so each retry attempt gets a fresh timeout.
    op.layer(
        TimeoutLayer::new()
            .with_timeout(Duration::from_secs(60))
            .with_io_timeout(Duration::from_secs(120)),
    )
    .layer(
        RetryLayer::new()
            .with_jitter()
            .with_min_delay(Duration::from_millis(300))
            .with_max_delay(Duration::from_secs(5))
            .with_max_times(3),
    )
}

/// Normalizes a prefix passed to OpenDAL `list_with` (empty string or `foo/bar/`).
pub(crate) fn normalize_list_prefix(prefix: &str) -> String {
    let trimmed = prefix.trim().trim_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}/")
    }
}

/// Normalizes an optional root directory for OpenDAL services like WebDAV / GitHub (`/` or `/sub/dir`).
pub(crate) fn normalize_root(root: &str) -> String {
    let trimmed = root.trim().trim_matches('/');
    if trimmed.is_empty() {
        "/".to_owned()
    } else {
        format!("/{trimmed}")
    }
}

/// Joins an optional root path and relative object key without duplicate slashes.
pub(crate) fn join_root_and_key(root: &str, key: &str) -> String {
    let r = root.trim().trim_matches('/');
    let k = key.trim().trim_start_matches('/');
    if r.is_empty() {
        k.to_owned()
    } else if k.is_empty() {
        r.to_owned()
    } else {
        format!("{r}/{k}")
    }
}

pub(crate) fn encode_key_segments(key: &str) -> String {
    key.split('/')
        .map(encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn encode_segment(segment: &str) -> String {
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

pub(crate) fn sort_and_cap_cloud_objects(
    mut objects: Vec<CloudObject>,
    limit: usize,
) -> Vec<CloudObject> {
    objects.sort_by(|a, b| {
        b.is_dir.cmp(&a.is_dir).then_with(|| {
            if a.is_dir {
                a.key.cmp(&b.key)
            } else {
                b.last_modified
                    .cmp(&a.last_modified)
                    .then_with(|| a.key.cmp(&b.key))
            }
        })
    });
    if limit > 0 && objects.len() > limit {
        objects.truncate(limit);
    }
    objects
}

/// Lists direct children (files & folders) under `prefix` using OpenDAL.
pub(crate) async fn list_dir<F>(
    op: &Operator,
    prefix: &str,
    limit: usize,
    build_url: F,
) -> Result<Vec<CloudObject>, StorageError>
where
    F: Fn(&str) -> String,
{
    let clean_prefix = normalize_list_prefix(prefix);

    let entries = op
        .list_with(&clean_prefix)
        .recursive(false)
        .await
        .map_err(|e| StorageError::List(e.to_string()))?;

    let prefix_trimmed = clean_prefix.trim_end_matches('/');
    let mut objects = Vec::with_capacity(entries.len());

    for entry in entries {
        let raw_path = entry.path().trim_start_matches('/');
        if raw_path.is_empty()
            || raw_path == clean_prefix
            || raw_path.trim_end_matches('/') == prefix_trimmed
        {
            continue;
        }

        let meta = entry.metadata();
        let is_dir = meta.is_dir() || raw_path.ends_with('/');
        let key = if is_dir {
            if raw_path.ends_with('/') {
                raw_path.to_owned()
            } else {
                format!("{raw_path}/")
            }
        } else {
            raw_path.to_owned()
        };

        let relative = key.strip_prefix(&clean_prefix).unwrap_or(&key);
        let rel_trimmed = relative.trim_end_matches('/');
        let name = rel_trimmed
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(rel_trimmed)
            .to_owned();

        let size = if is_dir { 0 } else { meta.content_length() };
        let last_modified = meta.last_modified().map(|dt| dt.to_rfc3339());
        let content_type = if is_dir {
            None
        } else {
            meta.content_type().map(|s| s.to_owned())
        };
        let public_url = if is_dir {
            String::new()
        } else {
            build_url(&key)
        };

        objects.push(CloudObject {
            key,
            name,
            size,
            last_modified,
            public_url,
            is_dir,
            content_type,
        });
    }

    Ok(sort_and_cap_cloud_objects(objects, limit))
}

pub(crate) async fn read_bytes(
    op: &Operator,
    key: &str,
) -> Result<Option<Vec<u8>>, StorageError> {
    let normalized_key = key.trim_start_matches('/');
    match op.read(normalized_key).await {
        Ok(buf) => Ok(Some(buf.to_vec())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(StorageError::Read(e.to_string())),
    }
}

pub(crate) async fn delete_key(op: &Operator, key: &str) -> Result<(), StorageError> {
    let normalized_key = key.trim_start_matches('/');
    op.delete(normalized_key)
        .await
        .map_err(|e| StorageError::Delete(e.to_string()))
}

pub(crate) async fn probe_connection(
    op: &Operator,
    target_label: &str,
) -> Result<String, StorageError> {
    let probe_key = format!(".rpic-probe-{}.txt", Uuid::new_v4());
    let started = Instant::now();

    op.write(&probe_key, b"rpic-connection-probe".to_vec())
        .await
        .map_err(|e| StorageError::TestFailed(format!("写入探测文件失败: {e}")))?;

    let _ = op.delete(&probe_key).await;
    let ms = started.elapsed().as_millis();

    Ok(format!(
        "连接成功！已验证「{}」可写可删（耗时 {} ms）",
        target_label, ms
    ))
}
