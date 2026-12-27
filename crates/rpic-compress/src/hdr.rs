//! HDR detection, metadata inspection, 10-bit HDR AVIF encoding (`rav1e` + `avif-serialize`),
//! and HDR-safe PNG optimization.

use std::io::Cursor;

use avif_serialize::{constants as avif_c, Aviffy};
use image::{DynamicImage, GenericImageView};
use rav1e::color::{
    ChromaSampling, ColorDescription, ColorPrimaries, MatrixCoefficients, PixelRange,
    TransferCharacteristics,
};
use rav1e::config::SpeedSettings;
use rav1e::prelude::{Config, EncoderConfig};
use serde::{Deserialize, Serialize};

use crate::CompressError;

/// Policy controlling how HDR images are handled during compression.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HdrMode {
    /// Smart HDR preservation (default):
    /// - HDR PNG -> 10-bit BT.2020/P3 PQ/HLG AVIF (when AVIF/WebP/JPEG selected) or HDR-safe 16-bit PNG (`oxipng`).
    /// - Ultra HDR JPEG (Gain Map) & HDR AVIF -> preserved intact without SDR flattening.
    Preserve,
    /// Always pass HDR images through untouched (bit-for-bit original).
    Passthrough,
    /// Explicitly convert HDR images down to standard 8-bit SDR.
    Sdr,
}

impl Default for HdrMode {
    fn default() -> Self {
        Self::Preserve
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cicp {
    pub primaries: u8,
    pub transfer: u8,
    pub matrix: u8,
    pub full_range: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HdrInfo {
    pub is_hdr: bool,
    /// Human-readable HDR kind, e.g. `"HDR10 (BT.2020 PQ)"`, `"HLG"`, `"Ultra HDR (Gain Map)"`, `"HDR PNG (16-bit)"`.
    pub label: Option<String>,
    pub bit_depth: u8,
    pub cicp: Option<Cicp>,
    pub has_gain_map: bool,
    pub has_clli: bool,
    pub has_mdcv: bool,
    pub icc_name: Option<String>,
}

/// Inspects container chunks/markers to detect HDR PNG (`cICP`/`cLLi`/`mDCv`/`iCCP`),
/// Ultra HDR / Apple ISO Gain Map JPEG (`hdrgm`/`HDRGainMap`/`MPF`), and HDR AVIF (`nclx`/`tmap`).
pub fn detect_hdr_info(data: &[u8]) -> HdrInfo {
    if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return detect_png_hdr(data);
    }
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return detect_jpeg_hdr(data);
    }
    if data.len() >= 12 && &data[4..8] == b"ftyp" {
        return detect_isobmff_hdr(data);
    }
    HdrInfo::default()
}

fn detect_png_hdr(data: &[u8]) -> HdrInfo {
    let mut info = HdrInfo::default();
    let mut pos = 8usize;

    while pos + 12 <= data.len() {
        let len = u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
        let kind = &data[pos + 4..pos + 8];
        let payload_start = pos + 8;
        let payload_end = payload_start.saturating_add(len);
        if payload_end + 4 > data.len() {
            break;
        }
        let payload = &data[payload_start..payload_end];

        match kind {
            b"IHDR" if payload.len() >= 9 => {
                info.bit_depth = payload[8];
            }
            b"cICP" if payload.len() >= 4 => {
                let cicp = Cicp {
                    primaries: payload[0],
                    transfer: payload[1],
                    matrix: payload[2],
                    full_range: payload[3] != 0,
                };
                info.cicp = Some(cicp);
                if cicp.transfer == 16 {
                    info.is_hdr = true;
                    info.label = Some(format!("HDR ({} PQ)", primaries_name(cicp.primaries)));
                } else if cicp.transfer == 18 {
                    info.is_hdr = true;
                    info.label = Some(format!("HDR ({} HLG)", primaries_name(cicp.primaries)));
                }
            }
            b"cLLi" | b"cLLI" => {
                info.has_clli = true;
                info.is_hdr = true;
            }
            b"mDCv" | b"mDCV" => {
                info.has_mdcv = true;
                info.is_hdr = true;
            }
            b"iCCP" => {
                if let Some(nul) = payload.iter().position(|&b| b == 0) {
                    let name = String::from_utf8_lossy(&payload[..nul]).into_owned();
                    let upper = name.to_ascii_uppercase();
                    if upper.contains("2100")
                        || upper.contains("PQ")
                        || upper.contains("HLG")
                        || upper.contains("HDR")
                        || upper.contains("SCRGB")
                        || upper.contains("2020")
                    {
                        info.is_hdr = true;
                        if info.label.is_none() {
                            info.label = Some(format!("HDR ({name})"));
                        }
                    }
                    info.icc_name = Some(name);
                }
            }
            b"IEND" => break,
            _ => {}
        }

        pos = payload_end + 4;
    }

    if info.is_hdr && info.label.is_none() {
        info.label = Some(if info.bit_depth >= 16 {
            "HDR PNG (16-bit)".to_owned()
        } else {
            "HDR PNG".to_owned()
        });
    }
    info
}

fn detect_jpeg_hdr(data: &[u8]) -> HdrInfo {
    let mut info = HdrInfo {
        bit_depth: 8,
        ..Default::default()
    };

    let mut pos = 2usize;
    let mut has_mpf = false;
    let mut has_hdr_xmp = false;

    while pos + 4 <= data.len() {
        if data[pos] != 0xFF {
            break;
        }
        // Skip padding 0xFF bytes
        while pos < data.len() && data[pos] == 0xFF {
            pos += 1;
        }
        if pos >= data.len() {
            break;
        }
        let marker = data[pos];
        pos += 1;
        // Start of Scan or End of Image ends metadata markers
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        if (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
            continue;
        }
        if pos + 2 > data.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([data[pos], data[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > data.len() {
            break;
        }
        let payload = &data[pos + 2..pos + seg_len];

        // APP1: XMP metadata (Google Ultra HDR `hdrgm` / Adobe / Apple `HDRGainMap`)
        if marker == 0xE1 {
            if let Ok(text) = std::str::from_utf8(payload) {
                if text.contains("hdrgm:")
                    || text.contains("hdr-gain-map")
                    || text.contains("HDRGainMap")
                    || text.contains("GainMap")
                {
                    has_hdr_xmp = true;
                }
            }
        }
        // APP2: Multi-Picture Format (`MPF\0`)
        if marker == 0xE2 && payload.starts_with(b"MPF\0") {
            has_mpf = true;
        }

        pos += seg_len;
    }

    if has_hdr_xmp || (has_mpf && contains_subslice(data, b"hdrgm")) {
        info.is_hdr = true;
        info.has_gain_map = true;
        info.label = Some("Ultra HDR JPEG (Gain Map)".to_owned());
    }
    info
}

fn detect_isobmff_hdr(data: &[u8]) -> HdrInfo {
    let mut info = HdrInfo::default();
    let scan_limit = data.len().min(65536);
    let head = &data[..scan_limit];

    // Look for `colr` + `nclx` box (primaries u16, transfer u16, matrix u16, flags u8)
    let mut i = 0usize;
    while i + 15 <= head.len() {
        if &head[i..i + 8] == b"colrnclx" {
            let primaries = u16::from_be_bytes([head[i + 8], head[i + 9]]);
            let transfer = u16::from_be_bytes([head[i + 10], head[i + 11]]);
            let matrix = u16::from_be_bytes([head[i + 12], head[i + 13]]);
            let full_range = (head[i + 14] & 0x80) != 0;
            info.cicp = Some(Cicp {
                primaries: primaries as u8,
                transfer: transfer as u8,
                matrix: matrix as u8,
                full_range,
            });
            if transfer == 16 {
                info.is_hdr = true;
                info.bit_depth = 10;
                info.label = Some(format!("HDR AVIF ({} PQ)", primaries_name(primaries as u8)));
            } else if transfer == 18 {
                info.is_hdr = true;
                info.bit_depth = 10;
                info.label = Some(format!("HDR AVIF ({} HLG)", primaries_name(primaries as u8)));
            }
            break;
        }
        i += 1;
    }

    if contains_subslice(head, b"tmap") {
        info.is_hdr = true;
        info.has_gain_map = true;
        if info.label.is_none() {
            info.label = Some("HDR AVIF (Gain Map)".to_owned());
        }
    }
    info
}

fn primaries_name(code: u8) -> &'static str {
    match code {
        1 => "BT.709",
        9 => "BT.2020",
        12 => "Display P3",
        _ => "WCG",
    }
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Optimizes an HDR PNG directly from original bytes without down-converting 16-bit depth
/// or stripping HDR color/luminance chunks (`cICP`, `cLLi`, `mDCv`, `iCCP`, `gAMA`, `cHRM`).
pub fn optimize_hdr_png(input: &[u8], strip_exif: bool) -> Result<Vec<u8>, CompressError> {
    let mut opt = oxipng::Options::from_preset(2);
    opt.bit_depth_reduction = false;
    opt.color_type_reduction = false;
    opt.palette_reduction = false;
    opt.grayscale_reduction = false;
    opt.strip = if strip_exif {
        // Strip only privacy/text chunks; strictly keep cICP, cLLi, mDCv, iCCP, gAMA, cHRM, sRGB
        let mut to_strip = oxipng::IndexSet::new();
        to_strip.insert(*b"eXIf");
        to_strip.insert(*b"tEXt");
        to_strip.insert(*b"iTXt");
        to_strip.insert(*b"zTXt");
        to_strip.insert(*b"tIME");
        oxipng::StripChunks::Strip(to_strip)
    } else {
        oxipng::StripChunks::None
    };

    oxipng::optimize_from_memory(input, &opt).map_err(|e| CompressError::Encode {
        format: "HDR PNG",
        message: e.to_string(),
    })
}

/// Encodes a 16-bit or 8-bit HDR image into a true **10-bit HDR AVIF** (BT.2020 / Display P3 + PQ / HLG)
/// using pure-Rust `rav1e` + `avif-serialize`, preserving `nclx` HDR signaling.
pub fn encode_hdr_avif_10bit(
    img: &DynamicImage,
    hdr: &HdrInfo,
    quality: u8,
    speed: u8,
) -> Result<Vec<u8>, CompressError> {
    let (w, h) = img.dimensions();
    let rgba16 = img.to_rgba16();
    let w_usize = w as usize;
    let h_usize = h as usize;

    let cicp = hdr.cicp.unwrap_or(Cicp {
        primaries: 9,  // BT.2020
        transfer: 16,  // SMPTE ST 2084 (PQ)
        matrix: 9,     // BT.2020 NCL
        full_range: true,
    });

    let (rav_primaries, avif_primaries) = match cicp.primaries {
        1 => (ColorPrimaries::BT709, avif_c::ColorPrimaries::Bt709),
        12 => (ColorPrimaries::SMPTE432, avif_c::ColorPrimaries::DisplayP3),
        _ => (ColorPrimaries::BT2020, avif_c::ColorPrimaries::Bt2020),
    };

    let (rav_transfer, avif_transfer) = match cicp.transfer {
        18 => (
            TransferCharacteristics::HLG,
            avif_c::TransferCharacteristics::Hlg,
        ),
        _ => (
            TransferCharacteristics::SMPTE2084,
            avif_c::TransferCharacteristics::Smpte2084,
        ),
    };

    // Convert 16-bit non-linear HDR RGB to 10-bit Full-Range BT.2020 NCL YCbCr (4:4:4)
    let mut y_plane = Vec::with_capacity(w_usize * h_usize);
    let mut u_plane = Vec::with_capacity(w_usize * h_usize);
    let mut v_plane = Vec::with_capacity(w_usize * h_usize);
    let mut a_plane = Vec::with_capacity(w_usize * h_usize);
    let mut has_transparency = false;

    for px in rgba16.pixels() {
        let r = px[0] as f64 / 65535.0;
        let g = px[1] as f64 / 65535.0;
        let b = px[2] as f64 / 65535.0;
        let a = px[3];
        if a < 65535 {
            has_transparency = true;
        }

        // ITU-R BT.2020 NCL coefficients: Kr = 0.2627, Kg = 0.6780, Kb = 0.0593
        let y = 0.2627 * r + 0.6780 * g + 0.0593 * b;
        let cb = (b - y) / 1.8814;
        let cr = (r - y) / 1.4746;

        y_plane.push((y * 1023.0).round().clamp(0.0, 1023.0) as u16);
        u_plane.push(((cb + 0.5) * 1023.0).round().clamp(0.0, 1023.0) as u16);
        v_plane.push(((cr + 0.5) * 1023.0).round().clamp(0.0, 1023.0) as u16);
        a_plane.push(((a as f64 / 65535.0) * 1023.0).round().clamp(0.0, 1023.0) as u16);
    }

    // Map quality (1..=100) to rav1e quantizer (255..=12)
    let q_clamped = quality.clamp(1, 100) as f32;
    let quantizer = ((100.0 - q_clamped) * 2.2 + 12.0).round().clamp(10.0, 240.0) as usize;

    let color_av1 = encode_rav1e_10bit_plane(
        w_usize,
        h_usize,
        quantizer,
        speed.clamp(1, 10),
        ChromaSampling::Cs444,
        Some(ColorDescription {
            color_primaries: rav_primaries,
            transfer_characteristics: rav_transfer,
            matrix_coefficients: MatrixCoefficients::BT2020NCL,
        }),
        &y_plane,
        Some((&u_plane, &v_plane)),
    )?;

    let alpha_av1 = if has_transparency {
        Some(encode_rav1e_10bit_plane(
            w_usize,
            h_usize,
            quantizer.min(60),
            speed.clamp(1, 10),
            ChromaSampling::Cs400,
            None,
            &a_plane,
            None,
        )?)
    } else {
        None
    };

    let avif_bytes = Aviffy::new()
        .set_color_primaries(avif_primaries)
        .set_transfer_characteristics(avif_transfer)
        .set_matrix_coefficients(avif_c::MatrixCoefficients::Bt2020Ncl)
        .set_full_color_range(true)
        .to_vec(&color_av1, alpha_av1.as_deref(), w, h, 10);

    Ok(avif_bytes)
}

#[allow(clippy::too_many_arguments)]
fn encode_rav1e_10bit_plane(
    width: usize,
    height: usize,
    quantizer: usize,
    speed: u8,
    chroma_sampling: ChromaSampling,
    color_description: Option<ColorDescription>,
    y_plane: &[u16],
    uv_planes: Option<(&[u16], &[u16])>,
) -> Result<Vec<u8>, CompressError> {
    let enc = EncoderConfig {
        width,
        height,
        bit_depth: 10,
        chroma_sampling,
        pixel_range: PixelRange::Full,
        color_description,
        still_picture: true,
        quantizer,
        min_quantizer: (quantizer / 2) as u8,
        speed_settings: SpeedSettings::from_preset(speed),
        low_latency: true,
        ..Default::default()
    };

    let cfg = Config::new().with_encoder_config(enc);
    let mut ctx: rav1e::Context<u16> = cfg.new_context().map_err(|e| CompressError::Encode {
        format: "HDR AVIF",
        message: format!("创建 rav1e 10-bit 上下文失败: {e}"),
    })?;

    let mut frame = ctx.new_frame();
    for (dst_row, src_row) in frame.planes[0]
        .rows_iter_mut()
        .zip(y_plane.chunks_exact(width))
    {
        dst_row[..width].copy_from_slice(src_row);
    }
    if let Some((u, v)) = uv_planes {
        for (dst_row, src_row) in frame.planes[1].rows_iter_mut().zip(u.chunks_exact(width)) {
            dst_row[..width].copy_from_slice(src_row);
        }
        for (dst_row, src_row) in frame.planes[2].rows_iter_mut().zip(v.chunks_exact(width)) {
            dst_row[..width].copy_from_slice(src_row);
        }
    }

    ctx.send_frame(frame).map_err(|e| CompressError::Encode {
        format: "HDR AVIF",
        message: format!("发送 10-bit 帧失败: {e}"),
    })?;
    ctx.flush();

    let packet = ctx.receive_packet().map_err(|e| CompressError::Encode {
        format: "HDR AVIF",
        message: format!("编码 10-bit AV1 包失败: {e}"),
    })?;
    Ok(packet.data)
}

/// Builds a synthetic 16-bit BT.2020 PQ HDR PNG with valid `cICP` + `cLLi` chunks
/// (useful for HDR compression verification tests & sample test assets).
pub fn build_sample_hdr_png(width: u32, height: u32) -> Vec<u8> {
    use image::{ImageBuffer, ImageFormat, Rgba};

    // Gradient spanning dark shadows up to bright specular PQ highlights (> 1000 nits encoded in PQ)
    let img = ImageBuffer::from_fn(width, height, |x, y| {
        let fx = x as f64 / width.max(1) as f64;
        let fy = y as f64 / height.max(1) as f64;
        // Center sun-like HDR highlight peaking near PQ 0.85 (~2500 nits)
        let dx = fx - 0.5;
        let dy = fy - 0.45;
        let dist = (dx * dx + dy * dy).sqrt();
        let sun = (1.0 - (dist * 3.2).min(1.0)).powf(2.0);

        let r = (0.15 + 0.35 * fx + 0.48 * sun).clamp(0.0, 1.0);
        let g = (0.12 + 0.25 * fy + 0.52 * sun).clamp(0.0, 1.0);
        let b = (0.20 + 0.40 * (1.0 - fx) + 0.35 * sun).clamp(0.0, 1.0);

        Rgba([
            (r * 65535.0).round() as u16,
            (g * 65535.0).round() as u16,
            (b * 65535.0).round() as u16,
            65535u16,
        ])
    });

    let mut base_png = Vec::new();
    DynamicImage::ImageRgba16(img)
        .write_to(&mut Cursor::new(&mut base_png), ImageFormat::Png)
        .expect("encode 16-bit PNG");

    // Inject standard PNG 3rd-ed HDR chunks right after IHDR (byte offset 33 = 8 sig + 25 IHDR):
    // cICP: primaries=9 (BT.2020), transfer=16 (PQ / SMPTE ST 2084), matrix=0 (RGB), full_range=1
    let cicp_chunk = make_png_chunk(b"cICP", &[9, 16, 0, 1]);
    // cLLi: MaxCLL = 1000 nits (10_000_000 in 0.0001 cd/m²), MaxFALL = 400 nits (4_000_000)
    let mut clli_data = Vec::with_capacity(8);
    clli_data.extend_from_slice(&10_000_000u32.to_be_bytes());
    clli_data.extend_from_slice(&4_000_000u32.to_be_bytes());
    let clli_chunk = make_png_chunk(b"cLLi", &clli_data);

    let insert_at = 8 + 4 + 4 + 13 + 4; // right after IHDR
    let mut out = Vec::with_capacity(base_png.len() + cicp_chunk.len() + clli_chunk.len());
    out.extend_from_slice(&base_png[..insert_at]);
    out.extend_from_slice(&cicp_chunk);
    out.extend_from_slice(&clli_chunk);
    out.extend_from_slice(&base_png[insert_at..]);
    out
}

fn make_png_chunk(chunk_type: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(12 + data.len());
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let crc = crc32_ieee(&out[4..]);
    out.extend_from_slice(&crc.to_be_bytes());
    out
}

fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in bytes {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}
