//! S3 and S3-compatible object storage backend powered by Apache OpenDAL.
//!
//! Supports AWS S3, Cloudflare R2, MinIO, Backblaze B2, Aliyun OSS (S3),
//! Tencent COS (S3), Qiniu Kodo (S3), and any custom S3-compatible endpoint.

use opendal::services::S3;
use opendal::Operator;

use crate::opendal_shared::{
    configure_operator, delete_key, encode_key_segments, fingerprint_fields, get_or_build_operator,
    list_dir, probe_connection, read_bytes,
};
use crate::{CloudObject, S3Config, StorageError, StorageProfile, UploadRequest, UploadResult};

/// Payloads larger than 8 MiB automatically switch from single-shot `PutObject` to S3/R2
/// concurrent multipart upload (8 MiB uniform parts, 4 concurrent `UploadPart` tasks).
/// Small images stay on single-shot `PutObject` (1 HTTP round-trip / 1 R2 Class A op).
pub const MULTIPART_THRESHOLD_BYTES: usize = 8 * 1024 * 1024;
pub const MULTIPART_CHUNK_BYTES: usize = 8 * 1024 * 1024;
pub const MULTIPART_CONCURRENT_PARTS: usize = 4;

pub fn validate_s3(config: &S3Config) -> Result<(), StorageError> {
    if config.bucket.trim().is_empty() {
        return Err(StorageError::InvalidConfig("Bucket 名称不能为空".into()));
    }
    if config.endpoint.trim().is_empty() {
        return Err(StorageError::InvalidConfig("Endpoint 不能为空".into()));
    }
    if config.access_key_id.trim().is_empty() || config.secret_access_key.trim().is_empty() {
        return Err(StorageError::InvalidConfig(
            "AccessKey ID 和 SecretAccessKey 不能为空".into(),
        ));
    }
    Ok(())
}

pub(crate) fn cache_key(config: &S3Config) -> String {
    let region = if config.region.trim().is_empty() {
        "us-east-1"
    } else {
        config.region.trim()
    };
    let path_style = if config.force_path_style { "1" } else { "0" };
    fingerprint_fields(
        "s3",
        &[
            config.bucket.trim(),
            region,
            config.endpoint.trim(),
            config.access_key_id.trim(),
            config.secret_access_key.trim(),
            path_style,
        ],
    )
}

pub(crate) fn build_operator(config: &S3Config) -> Result<Operator, StorageError> {
    validate_s3(config)?;

    let key = cache_key(config);
    get_or_build_operator(key, || {
        let region = if config.region.trim().is_empty() {
            "us-east-1"
        } else {
            config.region.trim()
        };

        let mut builder = S3::default()
            .bucket(config.bucket.trim())
            .region(region)
            .endpoint(config.endpoint.trim())
            .access_key_id(config.access_key_id.trim())
            .secret_access_key(config.secret_access_key.trim())
            .disable_config_load()
            .disable_ec2_metadata();

        if !config.force_path_style {
            builder = builder.enable_virtual_host_style();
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
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    let normalized_key = req.key.trim_start_matches('/').to_owned();
    let cache_control = config.cache_control.trim();

    if req.bytes.len() > MULTIPART_THRESHOLD_BYTES {
        upload_multipart_concurrent(
            &op,
            &normalized_key,
            req.bytes,
            &req.content_type,
            cache_control,
            MULTIPART_CHUNK_BYTES,
            MULTIPART_CONCURRENT_PARTS,
        )
        .await?;
    } else {
        let mut write = op
            .write_with(&normalized_key, req.bytes)
            .content_type(&req.content_type);
        if !cache_control.is_empty() {
            write = write.cache_control(cache_control);
        }
        write
            .await
            .map_err(|e| StorageError::Upload(e.to_string()))?;
    }

    let public_url = build_public_url(config, &profile.url_suffix, &normalized_key);
    Ok(UploadResult {
        object_key: normalized_key,
        public_url,
    })
}

async fn upload_multipart_concurrent(
    op: &Operator,
    normalized_key: &str,
    bytes: Vec<u8>,
    content_type: &str,
    cache_control: &str,
    chunk_bytes: usize,
    concurrent_parts: usize,
) -> Result<(), StorageError> {
    let mut writer_builder = op
        .writer_with(normalized_key)
        .content_type(content_type)
        .chunk(chunk_bytes)
        .concurrent(concurrent_parts);
    if !cache_control.is_empty() {
        writer_builder = writer_builder.cache_control(cache_control);
    }

    let mut writer = writer_builder
        .await
        .map_err(|e| StorageError::Upload(e.to_string()))?;

    if let Err(err) = writer.write(bytes).await {
        let _ = writer.abort().await;
        return Err(StorageError::Upload(err.to_string()));
    }

    if let Err(err) = writer.close().await {
        let _ = writer.abort().await;
        return Err(StorageError::Upload(err.to_string()));
    }

    Ok(())
}

/// Lists folders and objects directly under `prefix` (non-recursive, delimited by `/`).
/// Folders are returned first (sorted by key ascending), followed by files sorted by
/// `last_modified` descending and `key` ascending, capped to `limit` (when `limit > 0`).
pub async fn list(
    profile: &StorageProfile,
    prefix: &str,
    limit: usize,
) -> Result<Vec<CloudObject>, StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    list_dir(&op, prefix, limit, |key| {
        build_public_url(config, &profile.url_suffix, key)
    })
    .await
}

pub async fn read(profile: &StorageProfile, key: &str) -> Result<Option<Vec<u8>>, StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    read_bytes(&op, key).await
}

pub async fn delete(profile: &StorageProfile, key: &str) -> Result<(), StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    delete_key(&op, key).await
}

pub async fn test_connection(profile: &StorageProfile) -> Result<String, StorageError> {
    let config = profile.s3_config()?;
    let op = build_operator(config)?;
    probe_connection(&op, config.bucket.trim()).await
}

pub fn build_public_url(config: &S3Config, url_suffix: &str, key: &str) -> String {
    let clean_key = key.trim_start_matches('/');
    let encoded_key = encode_key_segments(clean_key);
    let custom = config.custom_domain.trim().trim_end_matches('/');

    let base_url = if !custom.is_empty() {
        let with_scheme = if custom.starts_with("http://") || custom.starts_with("https://") {
            custom.to_owned()
        } else {
            format!("https://{custom}")
        };
        format!("{with_scheme}/{encoded_key}")
    } else {
        let endpoint = config.endpoint.trim().trim_end_matches('/');
        let bucket = config.bucket.trim();
        if config.force_path_style {
            format!("{endpoint}/{bucket}/{encoded_key}")
        } else if let Some(rest) = endpoint.strip_prefix("https://") {
            format!("https://{bucket}.{rest}/{encoded_key}")
        } else if let Some(rest) = endpoint.strip_prefix("http://") {
            format!("http://{bucket}.{rest}/{encoded_key}")
        } else {
            format!("https://{bucket}.{endpoint}/{encoded_key}")
        }
    };

    crate::append_url_suffix(base_url, url_suffix)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    use super::*;

    #[derive(Default)]
    struct MockS3State {
        put_single_count: AtomicUsize,
        create_multipart_count: AtomicUsize,
        complete_multipart_count: AtomicUsize,
        abort_multipart_count: AtomicUsize,
        in_flight_parts: AtomicUsize,
        peak_concurrent_parts: AtomicUsize,
        parts: Mutex<BTreeMap<usize, Vec<u8>>>,
        single_payload: Mutex<Vec<u8>>,
        fail_part_number: AtomicUsize,
    }

    async fn read_http_request(stream: &mut TcpStream) -> Option<(String, String, Vec<u8>)> {
        let mut buf = Vec::with_capacity(8192);
        let mut tmp = [0u8; 65536];
        let header_end = loop {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
        };

        let header_str = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        let mut lines = header_str.lines();
        let req_line = lines.next()?;
        let mut parts = req_line.split_whitespace();
        let method = parts.next()?.to_owned();
        let path = parts.next()?.to_owned();

        let mut content_length = 0usize;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-length") {
                    content_length = v.trim().parse().unwrap_or(0);
                }
            }
        }

        let body_start = header_end + 4;
        while buf.len() < body_start + content_length {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        let body = buf[body_start..(body_start + content_length).min(buf.len())].to_vec();
        Some((method, path, body))
    }

    fn parse_query_usize(path: &str, key: &str) -> Option<usize> {
        let q = path.split_once('?')?.1;
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == key {
                    return v.parse().ok();
                }
            }
        }
        None
    }

    async fn spawn_mock_s3(state: Arc<MockS3State>) -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let st = state.clone();
                tokio::spawn(async move {
                    while let Some((method, path, body)) = read_http_request(&mut stream).await {
                        let (status, resp_headers, resp_body) =
                            if method == "POST" && path.contains("uploads") {
                                st.create_multipart_count.fetch_add(1, Ordering::SeqCst);
                                (
                                    "200 OK",
                                    "Content-Type: application/xml\r\n",
                                    "<InitiateMultipartUploadResult><UploadId>mock-uid-1</UploadId></InitiateMultipartUploadResult>".to_owned(),
                                )
                            } else if method == "PUT" && path.contains("partNumber=") {
                                let part_no = parse_query_usize(&path, "partNumber").unwrap_or(0);
                                let cur = st.in_flight_parts.fetch_add(1, Ordering::SeqCst) + 1;
                                st.peak_concurrent_parts.fetch_max(cur, Ordering::SeqCst);
                                tokio::time::sleep(Duration::from_millis(60)).await;
                                st.in_flight_parts.fetch_sub(1, Ordering::SeqCst);

                                let fail_on = st.fail_part_number.load(Ordering::SeqCst);
                                if fail_on > 0 && part_no == fail_on {
                                    (
                                        "403 Forbidden",
                                        "Content-Type: application/xml\r\n",
                                        "<Error><Code>AccessDenied</Code><Message>forced failure</Message></Error>".to_owned(),
                                    )
                                } else {
                                    st.parts.lock().unwrap().insert(part_no, body);
                                    (
                                        "200 OK",
                                        "ETag: \"mock-etag\"\r\n",
                                        String::new(),
                                    )
                                }
                            } else if method == "POST" && path.contains("uploadId=") {
                                st.complete_multipart_count.fetch_add(1, Ordering::SeqCst);
                                (
                                    "200 OK",
                                    "Content-Type: application/xml\r\n",
                                    "<CompleteMultipartUploadResult><ETag>\"final-etag\"</ETag></CompleteMultipartUploadResult>".to_owned(),
                                )
                            } else if method == "DELETE" && path.contains("uploadId=") {
                                st.abort_multipart_count.fetch_add(1, Ordering::SeqCst);
                                ("204 No Content", "", String::new())
                            } else if method == "PUT" {
                                st.put_single_count.fetch_add(1, Ordering::SeqCst);
                                *st.single_payload.lock().unwrap() = body;
                                ("200 OK", "ETag: \"single-etag\"\r\n", String::new())
                            } else {
                                ("404 Not Found", "", String::new())
                            };

                        let resp = format!(
                            "HTTP/1.1 {status}\r\n{resp_headers}Content-Length: {}\r\nConnection: keep-alive\r\n\r\n{resp_body}",
                            resp_body.len()
                        );
                        if stream.write_all(resp.as_bytes()).await.is_err() {
                            break;
                        }
                        if stream.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        format!("http://{addr}")
    }

    fn mock_s3_profile(endpoint: String) -> StorageProfile {
        StorageProfile {
            id: "mock-r2".into(),
            name: "Mock R2".into(),
            provider: crate::ProviderKind::S3,
            path_template: crate::default_path_template(),
            url_suffix: String::new(),
            is_default: true,
            s3: Some(S3Config {
                endpoint,
                region: "auto".into(),
                bucket: "videos".into(),
                access_key_id: "ak-test".into(),
                secret_access_key: "sk-test".into(),
                force_path_style: true,
                custom_domain: "https://cdn.example.com".into(),
                cache_control: crate::default_cache_control(),
            }),
            webdav: None,
            github: None,
            see: None,
            http: None,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn large_payload_uses_concurrent_8mib_multipart_and_small_uses_single_put() {
        let state = Arc::new(MockS3State::default());
        let endpoint = spawn_mock_s3(state.clone()).await;
        let profile = mock_s3_profile(endpoint);

        // 1) Small payload (<= 8 MiB) must use single-shot PutObject (zero multipart overhead)
        let small = vec![0xABu8; 64 * 1024];
        let small_res = upload(
            &profile,
            UploadRequest {
                key: "img/small.webp".into(),
                filename: "small.webp".into(),
                bytes: small.clone(),
                content_type: "image/webp".into(),
            },
        )
        .await
        .expect("small single-shot upload should succeed");
        assert_eq!(small_res.public_url, "https://cdn.example.com/img/small.webp");
        assert_eq!(state.put_single_count.load(Ordering::SeqCst), 1);
        assert_eq!(state.create_multipart_count.load(Ordering::SeqCst), 0);
        assert_eq!(*state.single_payload.lock().unwrap(), small);

        // 2) Large payload (26 MiB = 8 + 8 + 8 + 2 MiB = 4 parts) must use concurrent multipart
        let total_len = 26 * 1024 * 1024;
        let large: Vec<u8> = (0..total_len).map(|i| (i % 251) as u8).collect();
        let large_res = upload(
            &profile,
            UploadRequest {
                key: "video/demo.mp4".into(),
                filename: "demo.mp4".into(),
                bytes: large.clone(),
                content_type: "video/mp4".into(),
            },
        )
        .await
        .expect("26 MiB concurrent multipart upload should succeed");
        assert_eq!(large_res.public_url, "https://cdn.example.com/video/demo.mp4");
        assert_eq!(state.create_multipart_count.load(Ordering::SeqCst), 1);
        assert_eq!(state.complete_multipart_count.load(Ordering::SeqCst), 1);
        assert_eq!(state.abort_multipart_count.load(Ordering::SeqCst), 0);
        assert!(
            state.peak_concurrent_parts.load(Ordering::SeqCst) >= 2,
            "Expected >= 2 concurrent UploadPart requests, got {}",
            state.peak_concurrent_parts.load(Ordering::SeqCst)
        );

        let parts = state.parts.lock().unwrap();
        assert_eq!(parts.len(), 4, "26 MiB must split into 4 parts (8+8+8+2 MiB)");
        assert_eq!(parts[&1].len(), MULTIPART_CHUNK_BYTES);
        assert_eq!(parts[&2].len(), MULTIPART_CHUNK_BYTES);
        assert_eq!(parts[&3].len(), MULTIPART_CHUNK_BYTES);
        assert_eq!(parts[&4].len(), 2 * 1024 * 1024);

        let mut reassembled = Vec::with_capacity(total_len);
        for part_no in 1..=4 {
            reassembled.extend_from_slice(&parts[&part_no]);
        }
        assert_eq!(reassembled, large, "Reassembled multipart bytes must match input bit-for-bit");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn failed_multipart_upload_aborts_cleanly_to_prevent_orphan_parts() {
        let state = Arc::new(MockS3State::default());
        state.fail_part_number.store(2, Ordering::SeqCst);
        let endpoint = spawn_mock_s3(state.clone()).await;
        let profile = mock_s3_profile(endpoint);

        let large = vec![0x55u8; 18 * 1024 * 1024]; // 3 parts: part 2 fails with 403
        let err = upload(
            &profile,
            UploadRequest {
                key: "video/fail.mp4".into(),
                filename: "fail.mp4".into(),
                bytes: large,
                content_type: "video/mp4".into(),
            },
        )
        .await
        .expect_err("Part 2 failure must abort multipart upload");
        assert!(matches!(err, StorageError::Upload(_)));
        assert_eq!(state.create_multipart_count.load(Ordering::SeqCst), 1);
        assert_eq!(state.complete_multipart_count.load(Ordering::SeqCst), 0);
        assert_eq!(
            state.abort_multipart_count.load(Ordering::SeqCst),
            1,
            "Failed multipart upload must call AbortMultipartUpload"
        );
    }
}
