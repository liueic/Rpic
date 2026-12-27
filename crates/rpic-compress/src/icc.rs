//! ICC color profile extraction (PNG `iCCP`, JPEG `APP2` `"ICC_PROFILE\0"`, WebP `ICCP`)
//! and pure-Rust WebP Extended File Format (`VP8X` + `ICCP`) muxing for wide color gamut
//! (e.g. Display P3) preservation.

use std::io::Read;

use flate2::read::ZlibDecoder;

use crate::CompressError;

/// Maximum decompressed / assembled ICC profile size accepted (16 MiB).
const MAX_ICC_BYTES: usize = 16 * 1024 * 1024;

/// `VP8X` chunk flag bit 5: ICC profile chunk (`ICCP`) is present.
pub const VP8X_FLAG_ICC: u8 = 0x20;
/// `VP8X` chunk flag bit 4: Alpha channel (`ALPH` or `VP8L` alpha) is present.
pub const VP8X_FLAG_ALPHA: u8 = 0x10;
const VP8X_FLAG_EXIF: u8 = 0x08;
const VP8X_FLAG_XMP: u8 = 0x04;
const VP8X_VALID_FLAGS_MASK: u8 = 0x3E;

/// Extracts the raw ICC color profile bytes from a PNG (`iCCP`), JPEG (`APP2` `"ICC_PROFILE\0"`),
/// or WebP (`ICCP`) container, if present and valid.
pub fn extract_icc_profile(data: &[u8]) -> Option<Vec<u8>> {
    if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return extract_png_icc(data);
    }
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return extract_jpeg_icc(data);
    }
    if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return extract_webp_icc(data);
    }
    None
}

fn extract_png_icc(data: &[u8]) -> Option<Vec<u8>> {
    let mut pos = 8usize;

    while pos + 12 <= data.len() {
        let len =
            u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
        let kind = &data[pos + 4..pos + 8];
        let payload_start = pos + 8;
        let payload_end = payload_start.checked_add(len)?;
        if payload_end.checked_add(4)? > data.len() {
            break;
        }
        let payload = &data[payload_start..payload_end];

        if kind == b"iCCP" {
            let nul = payload.iter().position(|&b| b == 0)?;
            // PNG spec: profile_name + NUL + compression_method (0 = zlib/deflate) + compressed_profile
            if nul + 2 > payload.len() || payload[nul + 1] != 0 {
                return None;
            }
            let compressed = &payload[nul + 2..];
            let mut decoder = ZlibDecoder::new(compressed).take((MAX_ICC_BYTES + 1) as u64);
            let mut out = Vec::new();
            decoder.read_to_end(&mut out).ok()?;
            if out.is_empty() || out.len() > MAX_ICC_BYTES {
                return None;
            }
            return Some(out);
        }

        if kind == b"IEND" {
            break;
        }

        pos = payload_end + 4;
    }

    None
}

fn extract_jpeg_icc(data: &[u8]) -> Option<Vec<u8>> {
    const ICC_SIG: &[u8] = b"ICC_PROFILE\0";

    let mut pos = 2usize;
    let mut expected_total: Option<usize> = None;
    let mut segments: Vec<Option<&[u8]>> = Vec::new();

    while pos + 2 <= data.len() {
        if data[pos] != 0xFF {
            break;
        }
        while pos < data.len() && data[pos] == 0xFF {
            pos += 1;
        }
        if pos >= data.len() {
            break;
        }
        let marker = data[pos];
        pos += 1;

        // SOS (0xDA) or EOI (0xD9) ends the metadata marker section.
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        // Standalone markers without a length field.
        if (0xD0..=0xD7).contains(&marker) || marker == 0x01 || marker == 0xD8 {
            continue;
        }
        if pos + 2 > data.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([data[pos], data[pos + 1]]) as usize;
        if seg_len < 2 || pos.checked_add(seg_len).map_or(true, |end| end > data.len()) {
            break;
        }
        let payload = &data[pos + 2..pos + seg_len];

        // APP2 (0xE2): "ICC_PROFILE\0" + seq_no (1-based u8) + total_count (u8) + chunk_bytes
        if marker == 0xE2 && payload.len() > ICC_SIG.len() + 2 && payload.starts_with(ICC_SIG) {
            let seq_no = payload[ICC_SIG.len()] as usize;
            let total = payload[ICC_SIG.len() + 1] as usize;
            if seq_no >= 1 && total >= 1 && seq_no <= total {
                match expected_total {
                    None => {
                        expected_total = Some(total);
                        segments.resize(total, None);
                    }
                    Some(prev) if prev != total => return None,
                    Some(_) => {}
                }
                let idx = seq_no - 1;
                if segments[idx].is_none() {
                    segments[idx] = Some(&payload[ICC_SIG.len() + 2..]);
                }
            }
        }

        pos += seg_len;
    }

    let total = expected_total?;
    if segments.len() != total || segments.iter().any(|s| s.is_none()) {
        return None;
    }

    let total_bytes: usize = segments.iter().flatten().map(|s| s.len()).sum();
    if total_bytes == 0 || total_bytes > MAX_ICC_BYTES {
        return None;
    }

    let mut out = Vec::with_capacity(total_bytes);
    for seg in segments.into_iter().flatten() {
        out.extend_from_slice(seg);
    }
    Some(out)
}

fn extract_webp_icc(data: &[u8]) -> Option<Vec<u8>> {
    if data.len() < 12 || &data[0..4] != b"RIFF" || &data[8..12] != b"WEBP" {
        return None;
    }
    let riff_size = u32::from_le_bytes([data[4], data[5], data[6], data[7]]) as usize;
    let riff_end = riff_size.saturating_add(8).min(data.len());
    let mut pos = 12usize;

    while pos + 8 <= riff_end {
        let fourcc = &data[pos..pos + 4];
        let chunk_size =
            u32::from_le_bytes([data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]])
                as usize;
        let payload_start = pos + 8;
        let payload_end = payload_start.checked_add(chunk_size)?;
        if payload_end > riff_end {
            break;
        }
        if fourcc == b"ICCP" {
            if chunk_size == 0 || chunk_size > MAX_ICC_BYTES {
                return None;
            }
            return Some(data[payload_start..payload_end].to_vec());
        }
        pos = payload_end.checked_add(chunk_size & 1)?;
    }

    None
}

/// Muxes an ICC profile into a WebP bitstream using the WebP Extended File Format
/// (`VP8X` with ICC flag `0x20` + `ICCP` chunk + image chunks such as `ALPH`/`VP8 `/`VP8L`).
///
/// Works for both Simple WebP (`VP8 `, `VP8L`) and Extended WebP (`VP8X` + `ALPH` + `VP8 `).
pub fn mux_webp_with_icc(
    webp_bytes: &[u8],
    icc_profile: &[u8],
    width: u32,
    height: u32,
) -> Result<Vec<u8>, CompressError> {
    if icc_profile.is_empty() {
        return Ok(webp_bytes.to_vec());
    }
    if webp_bytes.len() < 12 || &webp_bytes[0..4] != b"RIFF" || &webp_bytes[8..12] != b"WEBP" {
        return Err(CompressError::Encode {
            format: "WebP",
            message: "无效的 WebP RIFF 头，无法封装 ICC 色彩配置文件".to_owned(),
        });
    }
    if width == 0 || height == 0 || width > (1 << 24) || height > (1 << 24) {
        return Err(CompressError::Encode {
            format: "WebP",
            message: format!("WebP VP8X 画布尺寸超出范围: {width}x{height}"),
        });
    }

    let riff_size =
        u32::from_le_bytes([webp_bytes[4], webp_bytes[5], webp_bytes[6], webp_bytes[7]]) as usize;
    let riff_end = riff_size.saturating_add(8).min(webp_bytes.len());

    let mut vp8x_flags: u8 = VP8X_FLAG_ICC;
    let mut image_chunks: Vec<([u8; 4], &[u8])> = Vec::new();
    let mut trailing_chunks: Vec<([u8; 4], &[u8])> = Vec::new();

    let mut pos = 12usize;
    while pos + 8 <= riff_end {
        let fourcc: [u8; 4] = webp_bytes[pos..pos + 4].try_into().unwrap();
        let chunk_size = u32::from_le_bytes([
            webp_bytes[pos + 4],
            webp_bytes[pos + 5],
            webp_bytes[pos + 6],
            webp_bytes[pos + 7],
        ]) as usize;
        let payload_start = pos + 8;
        let Some(payload_end) = payload_start.checked_add(chunk_size) else {
            break;
        };
        if payload_end > riff_end {
            break;
        }
        let payload = &webp_bytes[payload_start..payload_end];

        match &fourcc {
            b"VP8X" => {
                if payload.len() >= 10 {
                    vp8x_flags |= payload[0] & VP8X_VALID_FLAGS_MASK;
                }
            }
            b"ICCP" => {
                // Replace any existing ICCP chunk with the new ICC profile.
            }
            b"ALPH" => {
                vp8x_flags |= VP8X_FLAG_ALPHA;
                image_chunks.push((fourcc, payload));
            }
            b"VP8L" => {
                // VP8L bitstream header: byte 0 == 0x2F, bit 28 of u32 LE at bytes 1..5 is alpha_is_used.
                if payload.len() >= 5 && payload[0] == 0x2F {
                    let bits = u32::from_le_bytes([payload[1], payload[2], payload[3], payload[4]]);
                    if ((bits >> 28) & 1) != 0 {
                        vp8x_flags |= VP8X_FLAG_ALPHA;
                    }
                }
                image_chunks.push((fourcc, payload));
            }
            b"VP8 " | b"ANIM" | b"ANMF" => {
                image_chunks.push((fourcc, payload));
            }
            b"EXIF" => {
                vp8x_flags |= VP8X_FLAG_EXIF;
                trailing_chunks.push((fourcc, payload));
            }
            b"XMP " => {
                vp8x_flags |= VP8X_FLAG_XMP;
                trailing_chunks.push((fourcc, payload));
            }
            _ => {
                trailing_chunks.push((fourcc, payload));
            }
        }

        let Some(next_pos) = payload_end.checked_add(chunk_size & 1) else {
            break;
        };
        pos = next_pos;
    }

    if image_chunks.is_empty() {
        return Err(CompressError::Encode {
            format: "WebP",
            message: "WebP 流中缺少图像数据块 (VP8 / VP8L)".to_owned(),
        });
    }

    let est_size = webp_bytes.len() + 18 + 8 + icc_profile.len() + 1;
    let mut out = Vec::with_capacity(est_size);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&[0u8; 4]); // placeholder for RIFF payload size
    out.extend_from_slice(b"WEBP");

    // 1. VP8X chunk (10-byte payload)
    let w_m1 = width - 1;
    let h_m1 = height - 1;
    let vp8x_payload = [
        vp8x_flags,
        0,
        0,
        0,
        (w_m1 & 0xFF) as u8,
        ((w_m1 >> 8) & 0xFF) as u8,
        ((w_m1 >> 16) & 0xFF) as u8,
        (h_m1 & 0xFF) as u8,
        ((h_m1 >> 8) & 0xFF) as u8,
        ((h_m1 >> 16) & 0xFF) as u8,
    ];
    write_riff_chunk(&mut out, b"VP8X", &vp8x_payload)?;

    // 2. ICCP chunk (must precede image chunks per WebP Extended File Format spec)
    write_riff_chunk(&mut out, b"ICCP", icc_profile)?;

    // 3. Image data chunks (ALPH + VP8 , or VP8L, etc.)
    for (fourcc, payload) in image_chunks {
        write_riff_chunk(&mut out, &fourcc, payload)?;
    }

    // 4. Optional trailing metadata chunks (EXIF, XMP , etc.)
    for (fourcc, payload) in trailing_chunks {
        write_riff_chunk(&mut out, &fourcc, payload)?;
    }

    let riff_payload_size = u32::try_from(out.len() - 8).map_err(|_| CompressError::Encode {
        format: "WebP",
        message: "WebP 文件超出 RIFF 4GB 限制".to_owned(),
    })?;
    out[4..8].copy_from_slice(&riff_payload_size.to_le_bytes());

    Ok(out)
}

fn write_riff_chunk(out: &mut Vec<u8>, fourcc: &[u8; 4], payload: &[u8]) -> Result<(), CompressError> {
    let chunk_size = u32::try_from(payload.len()).map_err(|_| CompressError::Encode {
        format: "WebP",
        message: "WebP 块大小超出 32 位范围".to_owned(),
    })?;
    out.extend_from_slice(fourcc);
    out.extend_from_slice(&chunk_size.to_le_bytes());
    out.extend_from_slice(payload);
    if payload.len() % 2 == 1 {
        out.push(0);
    }
    Ok(())
}
