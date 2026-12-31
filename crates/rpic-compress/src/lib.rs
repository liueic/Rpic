//! Multi-format image compression, HDR detection & 10-bit HDR AVIF / HDR PNG preservation,
//! EXIF orientation correction, SIMD resizing, and local thumbnail generation for Rpic.

pub mod hdr;
pub mod heic;
pub mod icc;
pub mod macos_imageio;
pub mod watermark;

use std::io::Cursor;
use std::time::Duration;

use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::gif::GifDecoder;
use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::{AnimationDecoder, DynamicImage, GenericImageView, RgbaImage};
use ravif::{Encoder as AvifEncoder, Img};
use rgb::FromSlice;
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use hdr::{build_sample_hdr_png, detect_hdr_info, Cicp, HdrChroma, HdrInfo, HdrMode};
pub use heic::{decode_heic_to_png_bytes, is_heic_bytes};
pub use icc::{extract_icc_profile, mux_webp_with_icc};
pub use watermark::{apply_watermark, WatermarkOptions, WatermarkPosition};

#[derive(Debug, Error)]
pub enum CompressError {
    #[error("图片数据为空")]
    EmptyInput,
    #[error("无法解码图片: {0}")]
    Decode(String),
    #[error("图片缩放失败: {0}")]
    Resize(String),
    #[error("图片编码失败 ({format}): {message}")]
    Encode { format: &'static str, message: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetFormat {
    Original,
    Webp,
    Avif,
    Jpeg,
    Png,
}

impl Default for TargetFormat {
    fn default() -> Self {
        Self::Webp
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressOptions {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub target_format: TargetFormat,
    #[serde(default = "default_quality")]
    pub quality: u8,
    #[serde(default)]
    pub lossless_webp: bool,
    #[serde(default = "default_avif_speed")]
    pub avif_speed: u8,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub max_height: Option<u32>,
    #[serde(default = "default_true")]
    pub strip_exif: bool,
    #[serde(default = "default_true")]
    pub skip_if_larger: bool,
    #[serde(default = "default_true")]
    pub passthrough_animated_gif: bool,
    #[serde(default = "default_true")]
    pub passthrough_svg: bool,
    /// HDR preservation mode: `"preserve"` (default), `"passthrough"`, or `"sdr"`.
    #[serde(default)]
    pub hdr_mode: HdrMode,
    /// HDR AVIF chroma subsampling: `"yuv420"` (default) or `"yuv444"`.
    #[serde(default)]
    pub hdr_chroma: HdrChroma,
    /// Optional maximum output file size budget in kilobytes (KB).
    #[serde(default)]
    pub max_file_size_kb: Option<u32>,
    /// Optional pure-Rust text watermark overlay settings.
    #[serde(default)]
    pub watermark: WatermarkOptions,
}

fn default_true() -> bool {
    true
}
fn default_quality() -> u8 {
    80
}
fn default_avif_speed() -> u8 {
    8
}

impl Default for CompressOptions {
    fn default() -> Self {
        Self {
            enabled: true,
            target_format: TargetFormat::Webp,
            quality: 80,
            lossless_webp: false,
            avif_speed: 8,
            max_width: None,
            max_height: None,
            strip_exif: true,
            skip_if_larger: true,
            passthrough_animated_gif: true,
            passthrough_svg: true,
            hdr_mode: HdrMode::Preserve,
            hdr_chroma: HdrChroma::Yuv420,
            max_file_size_kb: None,
            watermark: WatermarkOptions::default(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct CompressedOutput {
    pub bytes: Vec<u8>,
    pub extension: &'static str,
    pub format_label: &'static str,
    pub mime_type: &'static str,
    pub width: u32,
    pub height: u32,
    pub original_size: usize,
    pub compressed_size: usize,
    pub was_skipped: bool,
    pub is_hdr_input: bool,
    pub hdr_preserved: bool,
    pub hdr_label: Option<String>,
}

/// Returns `true` for supported video container extensions (uploaded as-is without image decoding).
pub fn is_video_ext(ext: &str) -> bool {
    matches!(
        ext.trim_start_matches('.').to_ascii_lowercase().as_str(),
        "mp4" | "mov" | "webm" | "m4v" | "mkv" | "avi"
    )
}

/// Sniffs basic format info from header bytes and optional extension.
pub fn sniff_format(data: &[u8], ext_hint: &str) -> (&'static str, &'static str, &'static str) {
    let ext_lower = ext_hint.trim_start_matches('.').to_ascii_lowercase();
    if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return ("png", "PNG", "image/png");
    }
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return ("jpg", "JPEG", "image/jpeg");
    }
    if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return ("webp", "WebP", "image/webp");
    }
    if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"AVI " {
        return ("avi", "AVI", "video/x-msvideo");
    }
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return ("gif", "GIF", "image/gif");
    }
    if data.starts_with(b"BM") {
        return ("bmp", "BMP", "image/bmp");
    }
    if heic::is_avif_bytes(data) {
        return ("avif", "AVIF", "image/avif");
    }
    if heic::is_heic_bytes(data) {
        return ("heic", "HEIC", "image/heic");
    }
    if let Some(video) = sniff_video_container(data, &ext_lower) {
        return video;
    }
    if is_svg_bytes(data, &ext_lower) {
        return ("svg", "SVG", "image/svg+xml");
    }
    match ext_lower.as_str() {
        "png" => ("png", "PNG", "image/png"),
        "jpg" | "jpeg" => ("jpg", "JPEG", "image/jpeg"),
        "webp" => ("webp", "WebP", "image/webp"),
        "avif" => ("avif", "AVIF", "image/avif"),
        "heic" | "heif" | "hif" => ("heic", "HEIC", "image/heic"),
        "gif" => ("gif", "GIF", "image/gif"),
        "bmp" => ("bmp", "BMP", "image/bmp"),
        "mp4" => ("mp4", "MP4", "video/mp4"),
        "mov" => ("mov", "MOV", "video/quicktime"),
        "webm" => ("webm", "WebM", "video/webm"),
        "m4v" => ("m4v", "M4V", "video/x-m4v"),
        "mkv" => ("mkv", "MKV", "video/x-matroska"),
        "avi" => ("avi", "AVI", "video/x-msvideo"),
        _ => ("bin", "Unknown", "application/octet-stream"),
    }
}

fn sniff_video_container(
    data: &[u8],
    ext_lower: &str,
) -> Option<(&'static str, &'static str, &'static str)> {
    // EBML header: WebM / Matroska (MKV)
    if data.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        let head = &data[..data.len().min(64)];
        if head.windows(4).any(|w| w.eq_ignore_ascii_case(b"webm")) || ext_lower == "webm" {
            return Some(("webm", "WebM", "video/webm"));
        }
        if head.windows(8).any(|w| w.eq_ignore_ascii_case(b"matroska")) || ext_lower == "mkv" {
            return Some(("mkv", "MKV", "video/x-matroska"));
        }
    }

    // ISOBMFF `ftyp` video containers (checked after AVIF & HEIC so image brands win)
    if data.len() >= 12 && &data[4..8] == b"ftyp" {
        let box_size = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
        let ftyp_end = if box_size >= 16 {
            box_size.min(data.len()).min(128)
        } else {
            data.len().min(64)
        };
        let major = &data[8..12];
        let mut is_qt = major == b"qt  ";
        let mut is_m4v = matches!(major, b"M4V " | b"M4VH" | b"M4VP");
        let mut is_mp4 = matches!(
            major,
            b"isom" | b"iso2" | b"iso3" | b"iso4" | b"iso5" | b"iso6" | b"mp41" | b"mp42" | b"avc1" | b"dash" | b"MSNV" | b"f4v "
        );

        let mut offset = 16usize;
        while offset + 4 <= ftyp_end {
            let compat = &data[offset..offset + 4];
            if compat == b"qt  " {
                is_qt = true;
            } else if matches!(compat, b"M4V " | b"M4VH" | b"M4VP") {
                is_m4v = true;
            } else if matches!(
                compat,
                b"isom" | b"iso2" | b"iso3" | b"iso4" | b"iso5" | b"iso6" | b"mp41" | b"mp42" | b"avc1" | b"dash" | b"MSNV" | b"f4v "
            ) {
                is_mp4 = true;
            }
            offset += 4;
        }

        if is_qt || (is_mp4 && ext_lower == "mov") {
            return Some(("mov", "MOV", "video/quicktime"));
        }
        if is_m4v || (is_mp4 && ext_lower == "m4v") {
            return Some(("m4v", "M4V", "video/x-m4v"));
        }
        if is_mp4 {
            return Some(("mp4", "MP4", "video/mp4"));
        }
    }

    None
}

fn is_svg_bytes(data: &[u8], ext_lower: &str) -> bool {
    if ext_lower == "svg" {
        return true;
    }
    let prefix_len = data.len().min(512);
    if let Ok(text) = std::str::from_utf8(&data[..prefix_len]) {
        let trimmed = text.trim_start();
        return trimmed.contains("<svg")
            || (trimmed.starts_with("<?xml") && text.contains("<svg"));
    }
    false
}

fn is_animated_gif(data: &[u8]) -> bool {
    if !(data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a")) {
        return false;
    }
    let Ok(decoder) = GifDecoder::new(Cursor::new(data)) else {
        return false;
    };
    let mut frames = decoder.into_frames();
    frames.next().is_some() && frames.next().is_some()
}

/// Processes and compresses an image according to `CompressOptions`, including smart HDR handling.
pub fn compress_image(
    input: &[u8],
    ext_hint: &str,
    opts: &CompressOptions,
) -> Result<CompressedOutput, CompressError> {
    let (out, _) = compress_image_inner(input, ext_hint, opts, None)?;
    Ok(out)
}

/// Same as [`compress_image`], but also generates a compact WebP thumbnail in the same decode
/// pass when possible so upload pipelines do not decode the full source image twice.
pub fn compress_image_with_thumbnail(
    input: &[u8],
    ext_hint: &str,
    opts: &CompressOptions,
    thumb_max_edge: u32,
) -> Result<(CompressedOutput, Option<Vec<u8>>), CompressError> {
    compress_image_inner(input, ext_hint, opts, Some(thumb_max_edge))
}

fn compress_image_inner(
    input: &[u8],
    ext_hint: &str,
    opts: &CompressOptions,
    thumb_max_edge: Option<u32>,
) -> Result<(CompressedOutput, Option<Vec<u8>>), CompressError> {
    if input.is_empty() {
        return Err(CompressError::EmptyInput);
    }

    let original_size = input.len();
    let (orig_ext, orig_label, orig_mime) = sniff_format(input, ext_hint);
    let hdr_info = detect_hdr_info(input);

    // SVG passthrough
    if orig_ext == "svg" && opts.passthrough_svg {
        return Ok((
            CompressedOutput {
                bytes: input.to_vec(),
                extension: "svg",
                format_label: "SVG",
                mime_type: "image/svg+xml",
                width: 0,
                height: 0,
                original_size,
                compressed_size: original_size,
                was_skipped: true,
                is_hdr_input: false,
                hdr_preserved: false,
                hdr_label: None,
            },
            None,
        ));
    }

    // Video passthrough (MP4 / MOV / WebM / M4V / MKV / AVI): upload directly with accurate MIME
    if is_video_ext(orig_ext) {
        return Ok((
            CompressedOutput {
                bytes: input.to_vec(),
                extension: orig_ext,
                format_label: orig_label,
                mime_type: orig_mime,
                width: 0,
                height: 0,
                original_size,
                compressed_size: original_size,
                was_skipped: true,
                is_hdr_input: false,
                hdr_preserved: false,
                hdr_label: None,
            },
            None,
        ));
    }

    // Animated GIF passthrough
    if orig_ext == "gif" && opts.passthrough_animated_gif && is_animated_gif(input) {
        let (w, h) = image_dims::from_bytes(input).unwrap_or((0, 0));
        return Ok((
            CompressedOutput {
                bytes: input.to_vec(),
                extension: "gif",
                format_label: "GIF",
                mime_type: "image/gif",
                width: w,
                height: h,
                original_size,
                compressed_size: original_size,
                was_skipped: true,
                is_hdr_input: false,
                hdr_preserved: false,
                hdr_label: None,
            },
            thumb_max_edge.and_then(|edge| generate_thumbnail(input, edge).ok()),
        ));
    }

    // Compression disabled -> pass through while still reporting dimensions & HDR info
    if !opts.enabled {
        let (w, h) = image_dims::from_bytes(input).unwrap_or((0, 0));
        return Ok((
            CompressedOutput {
                bytes: input.to_vec(),
                extension: orig_ext,
                format_label: orig_label,
                mime_type: orig_mime,
                width: w,
                height: h,
                original_size,
                compressed_size: original_size,
                was_skipped: true,
                is_hdr_input: hdr_info.is_hdr,
                hdr_preserved: hdr_info.is_hdr,
                hdr_label: hdr_info.label,
            },
            thumb_max_edge.and_then(|edge| generate_thumbnail(input, edge).ok()),
        ));
    }

    let target_bytes = opts
        .max_file_size_kb
        .filter(|&kb| kb > 0)
        .map(|kb| (kb as usize).saturating_mul(1024));
    let watermark_active = opts.watermark.is_active();

    // ---- Smart HDR Path ----
    if hdr_info.is_hdr && opts.hdr_mode != HdrMode::Sdr {
        // Explicit HDR passthrough mode: keep bit-for-bit original
        if opts.hdr_mode == HdrMode::Passthrough {
            let (w, h) = image_dims::from_bytes(input).unwrap_or((0, 0));
            return Ok((
                CompressedOutput {
                    bytes: input.to_vec(),
                    extension: orig_ext,
                    format_label: orig_label,
                    mime_type: orig_mime,
                    width: w,
                    height: h,
                    original_size,
                    compressed_size: original_size,
                    was_skipped: true,
                    is_hdr_input: true,
                    hdr_preserved: true,
                    hdr_label: hdr_info.label,
                },
                thumb_max_edge.and_then(|edge| generate_thumbnail(input, edge).ok()),
            ));
        }

        // Ultra HDR JPEG (Gain Map) or already-HDR AVIF: preserve Gain Map / 10-bit PQ container intact
        if hdr_info.has_gain_map || orig_ext == "avif" {
            let (w, h) = image_dims::from_bytes(input).unwrap_or((0, 0));
            return Ok((
                CompressedOutput {
                    bytes: input.to_vec(),
                    extension: orig_ext,
                    format_label: orig_label,
                    mime_type: orig_mime,
                    width: w,
                    height: h,
                    original_size,
                    compressed_size: original_size,
                    was_skipped: true,
                    is_hdr_input: true,
                    hdr_preserved: true,
                    hdr_label: hdr_info.label,
                },
                thumb_max_edge.and_then(|edge| generate_thumbnail(input, edge).ok()),
            ));
        }

        // HDR PNG (e.g. 16-bit BT.2020 PQ/HLG screenshot or Lightroom HDR PNG):
        if orig_ext == "png" {
            let want_png = matches!(opts.target_format, TargetFormat::Png | TargetFormat::Original);
            if want_png && opts.max_width.is_none() && opts.max_height.is_none() {
                if !watermark_active {
                    let opt_bytes = hdr::optimize_hdr_png(input, opts.strip_exif)?;
                    let (w, h) = image_dims::from_bytes(&opt_bytes).unwrap_or((0, 0));
                    let use_orig = opts.skip_if_larger && opt_bytes.len() >= original_size;
                    let final_bytes = if use_orig { input.to_vec() } else { opt_bytes };
                    let final_len = final_bytes.len();
                    return Ok((
                        CompressedOutput {
                            bytes: final_bytes,
                            extension: "png",
                            format_label: "HDR PNG",
                            mime_type: "image/png",
                            width: w,
                            height: h,
                            original_size,
                            compressed_size: final_len,
                            was_skipped: use_orig,
                            is_hdr_input: true,
                            hdr_preserved: true,
                            hdr_label: hdr_info.label,
                        },
                        thumb_max_edge.and_then(|edge| generate_thumbnail(input, edge).ok()),
                    ));
                }

                // Watermarked HDR PNG: preserve 16-bit channel precision and original HDR chunks
                let mut img = decode_with_exif_orient(input)?;
                watermark::apply_watermark(&mut img, &opts.watermark);
                let (w, h) = img.dimensions();
                let mut raw_png = Vec::new();
                let encoder = PngEncoder::new_with_quality(
                    &mut raw_png,
                    CompressionType::Fast,
                    PngFilterType::NoFilter,
                );
                img.write_with_encoder(encoder)
                    .map_err(|e| CompressError::Encode {
                        format: "HDR PNG",
                        message: e.to_string(),
                    })?;
                let with_hdr_chunks = hdr::copy_hdr_png_chunks(input, &raw_png);
                let opt_bytes = hdr::optimize_hdr_png(&with_hdr_chunks, opts.strip_exif)?;
                let final_len = opt_bytes.len();
                let mut resizer = Resizer::new();
                let thumb = thumb_max_edge.and_then(|edge| {
                    generate_thumbnail_from_image(&mut resizer, &img, edge, None).ok()
                });
                return Ok((
                    CompressedOutput {
                        bytes: opt_bytes,
                        extension: "png",
                        format_label: "HDR PNG",
                        mime_type: "image/png",
                        width: w,
                        height: h,
                        original_size,
                        compressed_size: final_len,
                        was_skipped: false,
                        is_hdr_input: true,
                        hdr_preserved: true,
                        hdr_label: hdr_info.label,
                    },
                    thumb,
                ));
            }

            // Encode true 10-bit HDR AVIF (auto-upgrades WebP/JPEG targets so HDR is never crushed to SDR!)
            let mut resizer = Resizer::new();
            let mut img = decode_with_exif_orient(input)?;
            if let Some(resized) =
                maybe_resize_preserve_depth(&mut resizer, &img, opts.max_width, opts.max_height)?
            {
                img = resized;
            }
            if watermark_active {
                watermark::apply_watermark(&mut img, &opts.watermark);
            }
            let avif_speed = opts.avif_speed.clamp(1, 10);
            let hdr_chroma = opts.hdr_chroma;
            let (avif_bytes, final_img, _) = encode_with_size_target(
                img,
                opts.quality.clamp(1, 100),
                target_bytes,
                |candidate, q| {
                    hdr::encode_hdr_avif_10bit(candidate, &hdr_info, q, avif_speed, hdr_chroma)
                },
                |candidate, nw, nh| {
                    resize_exact_preserve_depth(&mut resizer, candidate, nw, nh)
                },
            )?;
            let (out_w, out_h) = final_img.dimensions();
            let out_len = avif_bytes.len();
            let thumb = thumb_max_edge.and_then(|edge| {
                generate_thumbnail_from_image(&mut resizer, &final_img, edge, None).ok()
            });
            return Ok((
                CompressedOutput {
                    bytes: avif_bytes,
                    extension: "avif",
                    format_label: "AVIF (10-bit HDR)",
                    mime_type: "image/avif",
                    width: out_w,
                    height: out_h,
                    original_size,
                    compressed_size: out_len,
                    was_skipped: false,
                    is_hdr_input: true,
                    hdr_preserved: true,
                    hdr_label: hdr_info.label,
                },
                thumb,
            ));
        }
    }

    // ---- Standard SDR Compression Path ----
    let mut resizer = Resizer::new();
    let want_icc = matches!(
        opts.target_format,
        TargetFormat::Webp | TargetFormat::Avif | TargetFormat::Original
    ) || thumb_max_edge.is_some();
    let (mut img, decoded_icc) = decode_input_with_exif_and_icc(input, orig_ext, want_icc)?;
    let (orig_w, orig_h) = img.dimensions();

    let resized = maybe_resize(&mut resizer, &img, opts.max_width, opts.max_height)?;
    let mut was_resized = resized.is_some();
    if let Some(new_img) = resized {
        img = new_img;
    }

    let watermark_applied = watermark::apply_watermark(&mut img, &opts.watermark);

    let resolved_target = match opts.target_format {
        TargetFormat::Original => match orig_ext {
            "jpg" => TargetFormat::Jpeg,
            "png" => TargetFormat::Png,
            "webp" => TargetFormat::Webp,
            "avif" => TargetFormat::Avif,
            _ => TargetFormat::Webp,
        },
        explicit => explicit,
    };

    let quality = opts.quality.clamp(1, 100);
    let icc_profile = if matches!(resolved_target, TargetFormat::Webp | TargetFormat::Avif)
        || thumb_max_edge.is_some()
    {
        decoded_icc
    } else {
        None
    };
    let thumb_icc = icc_profile.as_deref().filter(|p| p.len() <= 16 * 1024);

    let (encoded, final_img, did_target_downscale, out_ext, out_label, out_mime) =
        match resolved_target {
            TargetFormat::Webp if opts.lossless_webp => {
                let bytes = encode_webp(&img, quality, true, icc_profile.as_deref())?;
                (bytes, img, false, "webp", "WebP", "image/webp")
            }
            TargetFormat::Webp => {
                let (bytes, final_img, downscaled) = encode_with_size_target(
                    img,
                    quality,
                    target_bytes,
                    |candidate, q| encode_webp(candidate, q, false, icc_profile.as_deref()),
                    |candidate, nw, nh| resize_exact_fast(&mut resizer, candidate, nw, nh),
                )?;
                (bytes, final_img, downscaled, "webp", "WebP", "image/webp")
            }
            TargetFormat::Avif => {
                let speed = opts.avif_speed.clamp(1, 10);
                let (bytes, final_img, downscaled) = encode_with_size_target(
                    img,
                    quality,
                    target_bytes,
                    |candidate, q| encode_avif(candidate, q, speed, icc_profile.as_deref()),
                    |candidate, nw, nh| resize_exact_fast(&mut resizer, candidate, nw, nh),
                )?;
                (bytes, final_img, downscaled, "avif", "AVIF", "image/avif")
            }
            TargetFormat::Jpeg => {
                let (bytes, final_img, downscaled) = encode_with_size_target(
                    img,
                    quality,
                    target_bytes,
                    encode_jpeg,
                    |candidate, nw, nh| resize_exact_fast(&mut resizer, candidate, nw, nh),
                )?;
                (bytes, final_img, downscaled, "jpg", "JPEG", "image/jpeg")
            }
            TargetFormat::Png => {
                let bytes = encode_png(&img, opts.strip_exif)?;
                (bytes, img, false, "png", "PNG", "image/png")
            }
            TargetFormat::Original => unreachable!(),
        };

    let thumb = thumb_max_edge.and_then(|edge| {
        generate_thumbnail_from_image(&mut resizer, &final_img, edge, thumb_icc).ok()
    });

    if did_target_downscale {
        was_resized = true;
    }
    let (out_w, out_h) = final_img.dimensions();

    let same_format = out_ext == orig_ext;
    let has_size_target = target_bytes.is_some();
    let should_fallback = opts.skip_if_larger
        && !was_resized
        && !has_size_target
        && !watermark_applied
        && encoded.len() >= original_size
        && (same_format || opts.target_format == TargetFormat::Original);

    if should_fallback {
        return Ok((
            CompressedOutput {
                bytes: input.to_vec(),
                extension: orig_ext,
                format_label: orig_label,
                mime_type: orig_mime,
                width: orig_w,
                height: orig_h,
                original_size,
                compressed_size: original_size,
                was_skipped: true,
                is_hdr_input: hdr_info.is_hdr,
                hdr_preserved: hdr_info.is_hdr,
                hdr_label: hdr_info.label,
            },
            thumb,
        ));
    }

    let compressed_size = encoded.len();
    Ok((
        CompressedOutput {
            bytes: encoded,
            extension: out_ext,
            format_label: out_label,
            mime_type: out_mime,
            width: out_w,
            height: out_h,
            original_size,
            compressed_size,
            was_skipped: false,
            is_hdr_input: hdr_info.is_hdr,
            hdr_preserved: false,
            hdr_label: hdr_info.label,
        },
        thumb,
    ))
}

/// Generates a compact WebP thumbnail (max edge e.g. 320px) for fast offline Gallery previews.
pub fn generate_thumbnail(input: &[u8], max_edge: u32) -> Result<Vec<u8>, CompressError> {
    if input.is_empty() {
        return Err(CompressError::EmptyInput);
    }
    let (orig_ext, _, _) = sniff_format(input, "");
    let (img, decoded_icc) = decode_input_with_exif_and_icc(input, orig_ext, true)?;
    let icc = decoded_icc.filter(|p| p.len() <= 16 * 1024);
    let mut resizer = Resizer::new();
    generate_thumbnail_from_image(&mut resizer, &img, max_edge, icc.as_deref())
}

fn generate_thumbnail_from_image(
    resizer: &mut Resizer,
    img: &DynamicImage,
    max_edge: u32,
    icc: Option<&[u8]>,
) -> Result<Vec<u8>, CompressError> {
    let (w, h) = img.dimensions();
    if let Some((dst_w, dst_h)) = compute_target_dims(w, h, Some(max_edge), Some(max_edge)) {
        let thumb = resize_exact_with_filter(resizer, img, dst_w, dst_h, FilterType::CatmullRom)?;
        encode_webp(&thumb, 76, false, icc)
    } else {
        encode_webp(img, 76, false, icc)
    }
}

fn decode_input_with_exif_and_icc(
    input: &[u8],
    orig_ext: &str,
    want_icc: bool,
) -> Result<(DynamicImage, Option<Vec<u8>>), CompressError> {
    if orig_ext == "heic" || heic::is_heic_bytes(input) {
        // On macOS, prefer in-memory ImageIO FFI (~5x faster than `sips`, zero temp files,
        // natively bakes EXIF/`irot`/`imir` orientation and extracts ICC profile).
        #[cfg(target_os = "macos")]
        {
            if let Ok(decoded) = macos_imageio::decode_heic_in_memory(input, want_icc) {
                return Ok(decoded);
            }
        }

        let png_bytes = heic::decode_heic_to_png_bytes(input)?;
        // macOS `sips` leaves raw pixels unrotated and writes the unified ImageIO orientation
        // into the PNG `eXIf` chunk, so we MUST apply EXIF orientation on the decoded PNG bytes.
        let img = decode_with_exif_orient(&png_bytes).map_err(|e| match e {
            CompressError::Decode(msg) => {
                CompressError::Decode(format!("HEIC 转换后的 PNG 解码失败: {msg}"))
            }
            other => other,
        })?;
        let icc = if want_icc {
            extract_icc_profile(&png_bytes)
        } else {
            None
        };
        return Ok((img, icc));
    }
    let img = decode_with_exif_orient(input)?;
    let icc = if want_icc {
        extract_icc_profile(input)
    } else {
        None
    };
    Ok((img, icc))
}

fn decode_with_exif_orient(input: &[u8]) -> Result<DynamicImage, CompressError> {
    let orientation = read_exif_orientation(input);
    let img = image::load_from_memory(input).map_err(|e| CompressError::Decode(e.to_string()))?;
    Ok(apply_exif_orientation(img, orientation))
}

/// Encodes an image to fit within an optional `target_bytes` budget via bounded binary search on
/// quality (down to `min_q = 20`, up to 5 iterations) followed by up to 2 progressive 0.75x
/// downscale passes when dimensions exceed 640px.
fn encode_with_size_target<E, R>(
    img: DynamicImage,
    initial_quality: u8,
    target_bytes: Option<usize>,
    mut encode_fn: E,
    mut resize_fn: R,
) -> Result<(Vec<u8>, DynamicImage, bool), CompressError>
where
    E: FnMut(&DynamicImage, u8) -> Result<Vec<u8>, CompressError>,
    R: FnMut(&DynamicImage, u32, u32) -> Result<DynamicImage, CompressError>,
{
    let mut best_bytes = encode_fn(&img, initial_quality)?;
    let Some(limit) = target_bytes else {
        return Ok((best_bytes, img, false));
    };
    if best_bytes.len() <= limit {
        return Ok((best_bytes, img, false));
    }

    let min_q = 20u8.min(initial_quality);
    if min_q < initial_quality {
        let mut lo = min_q;
        let mut hi = initial_quality - 1;
        let mut best_fit: Option<Vec<u8>> = None;
        let mut tested_min_q = false;

        for _ in 0..5 {
            if lo > hi {
                break;
            }
            let mid = lo + (hi - lo) / 2;
            if mid == min_q {
                tested_min_q = true;
            }
            let cand = encode_fn(&img, mid)?;
            if cand.len() <= limit {
                best_fit = Some(cand);
                lo = mid.saturating_add(1);
            } else {
                if cand.len() < best_bytes.len() {
                    best_bytes = cand;
                }
                if mid == 0 {
                    break;
                }
                hi = mid - 1;
            }
        }

        if best_fit.is_none() && !tested_min_q {
            let cand = encode_fn(&img, min_q)?;
            if cand.len() <= limit {
                best_fit = Some(cand);
            } else if cand.len() < best_bytes.len() {
                best_bytes = cand;
            }
        }

        if let Some(fit) = best_fit {
            return Ok((fit, img, false));
        }
    }

    // Even quality = min_q exceeded target: perform up to 2 progressive 0.75x downscale passes
    // while the longer edge exceeds 640px.
    let mut cur_img = img;
    let mut did_downscale = false;
    for _ in 0..2 {
        let (cw, ch) = cur_img.dimensions();
        if cw.max(ch) <= 640 {
            break;
        }
        let nw = ((cw as f64 * 0.75).round() as u32).max(1);
        let nh = ((ch as f64 * 0.75).round() as u32).max(1);
        if nw == cw && nh == ch {
            break;
        }

        cur_img = resize_fn(&cur_img, nw, nh)?;
        did_downscale = true;

        let low_cand = encode_fn(&cur_img, min_q)?;
        if low_cand.len() <= limit {
            let mut best_fit = low_cand;
            if min_q < initial_quality {
                let mut lo = min_q.saturating_add(1);
                let mut hi = initial_quality;
                for _ in 0..4 {
                    if lo > hi {
                        break;
                    }
                    let mid = lo + (hi - lo) / 2;
                    let cand = encode_fn(&cur_img, mid)?;
                    if cand.len() <= limit {
                        best_fit = cand;
                        lo = mid.saturating_add(1);
                    } else {
                        if mid == 0 {
                            break;
                        }
                        hi = mid - 1;
                    }
                }
            }
            return Ok((best_fit, cur_img, true));
        } else if low_cand.len() < best_bytes.len() {
            best_bytes = low_cand;
        }
    }

    Ok((best_bytes, cur_img, did_downscale))
}

fn read_exif_orientation(input: &[u8]) -> u32 {
    let mut cursor = Cursor::new(input);
    let Ok(exif) = exif::Reader::new().read_from_container(&mut cursor) else {
        return 1;
    };
    exif.get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|f| f.value.get_uint(0))
        .unwrap_or(1)
}

fn apply_exif_orientation(img: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

fn compute_target_dims(
    w: u32,
    h: u32,
    max_width: Option<u32>,
    max_height: Option<u32>,
) -> Option<(u32, u32)> {
    if w == 0 || h == 0 {
        return None;
    }
    let mut scale = 1.0_f64;
    if let Some(mw) = max_width.filter(|&v| v > 0 && w > v) {
        scale = scale.min(mw as f64 / w as f64);
    }
    if let Some(mh) = max_height.filter(|&v| v > 0 && h > v) {
        scale = scale.min(mh as f64 / h as f64);
    }
    if scale >= 1.0 {
        return None;
    }
    Some((
        ((w as f64 * scale).round() as u32).max(1),
        ((h as f64 * scale).round() as u32).max(1),
    ))
}

fn has_transparent_pixels(img: &DynamicImage) -> bool {
    if !img.color().has_alpha() {
        return false;
    }
    match img {
        DynamicImage::ImageRgba8(rgba) => rgba.chunks_exact(4).any(|px| px[3] < 255),
        DynamicImage::ImageRgba16(rgba16) => rgba16.chunks_exact(4).any(|px| px[3] < u16::MAX),
        DynamicImage::ImageLumaA8(la) => la.chunks_exact(2).any(|px| px[1] < 255),
        DynamicImage::ImageLumaA16(la16) => la16.chunks_exact(2).any(|px| px[1] < u16::MAX),
        _ => true,
    }
}

fn resize_exact_fast(
    resizer: &mut Resizer,
    img: &DynamicImage,
    dst_w: u32,
    dst_h: u32,
) -> Result<DynamicImage, CompressError> {
    resize_exact_with_filter(resizer, img, dst_w, dst_h, FilterType::Lanczos3)
}

fn resize_exact_with_filter(
    resizer: &mut Resizer,
    img: &DynamicImage,
    dst_w: u32,
    dst_h: u32,
    filter: FilterType,
) -> Result<DynamicImage, CompressError> {
    let resize_opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(filter));

    if !img.color().has_alpha() {
        let mut dst_rgb = DynamicImage::ImageRgb8(image::RgbImage::new(dst_w, dst_h));
        match img {
            DynamicImage::ImageRgb8(_) => {
                resizer
                    .resize(img, &mut dst_rgb, &resize_opts)
                    .map_err(|e| CompressError::Resize(e.to_string()))?;
            }
            other => {
                let src_rgb = DynamicImage::ImageRgb8(other.to_rgb8());
                resizer
                    .resize(&src_rgb, &mut dst_rgb, &resize_opts)
                    .map_err(|e| CompressError::Resize(e.to_string()))?;
            }
        }
        return Ok(dst_rgb);
    }

    let mut dst_img = DynamicImage::ImageRgba8(RgbaImage::new(dst_w, dst_h));
    match img {
        DynamicImage::ImageRgba8(_) => {
            resizer
                .resize(img, &mut dst_img, &resize_opts)
                .map_err(|e| CompressError::Resize(e.to_string()))?;
        }
        other => {
            let src_img = DynamicImage::ImageRgba8(other.to_rgba8());
            resizer
                .resize(&src_img, &mut dst_img, &resize_opts)
                .map_err(|e| CompressError::Resize(e.to_string()))?;
        }
    }
    Ok(dst_img)
}

fn maybe_resize(
    resizer: &mut Resizer,
    img: &DynamicImage,
    max_width: Option<u32>,
    max_height: Option<u32>,
) -> Result<Option<DynamicImage>, CompressError> {
    let (w, h) = img.dimensions();
    let Some((dst_w, dst_h)) = compute_target_dims(w, h, max_width, max_height) else {
        return Ok(None);
    };
    resize_exact_fast(resizer, img, dst_w, dst_h).map(Some)
}

fn resize_exact_preserve_depth(
    resizer: &mut Resizer,
    img: &DynamicImage,
    dst_w: u32,
    dst_h: u32,
) -> Result<DynamicImage, CompressError> {
    let resize_opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));

    if !img.color().has_alpha() {
        let mut dst_16 = DynamicImage::ImageRgb16(image::ImageBuffer::new(dst_w, dst_h));
        match img {
            DynamicImage::ImageRgb16(_) => {
                resizer
                    .resize(img, &mut dst_16, &resize_opts)
                    .map_err(|e| CompressError::Resize(e.to_string()))?;
            }
            other => {
                let src_16 = DynamicImage::ImageRgb16(other.to_rgb16());
                resizer
                    .resize(&src_16, &mut dst_16, &resize_opts)
                    .map_err(|e| CompressError::Resize(e.to_string()))?;
            }
        }
        return Ok(dst_16);
    }

    let mut dst_16 = DynamicImage::ImageRgba16(image::ImageBuffer::new(dst_w, dst_h));
    match img {
        DynamicImage::ImageRgba16(_) => {
            resizer
                .resize(img, &mut dst_16, &resize_opts)
                .map_err(|e| CompressError::Resize(e.to_string()))?;
        }
        other => {
            let src_16 = DynamicImage::ImageRgba16(other.to_rgba16());
            resizer
                .resize(&src_16, &mut dst_16, &resize_opts)
                .map_err(|e| CompressError::Resize(e.to_string()))?;
        }
    }

    Ok(dst_16)
}

/// Resizes while preserving full 16-bit channel precision for HDR images.
fn maybe_resize_preserve_depth(
    resizer: &mut Resizer,
    img: &DynamicImage,
    max_width: Option<u32>,
    max_height: Option<u32>,
) -> Result<Option<DynamicImage>, CompressError> {
    let (w, h) = img.dimensions();
    let Some((dst_w, dst_h)) = compute_target_dims(w, h, max_width, max_height) else {
        return Ok(None);
    };
    resize_exact_preserve_depth(resizer, img, dst_w, dst_h).map(Some)
}

fn encode_webp_inner(
    encoder: &webp::Encoder<'_>,
    quality: u8,
    lossless: bool,
) -> Result<Vec<u8>, CompressError> {
    if lossless {
        return Ok(encoder.encode_lossless().to_vec());
    }
    if let Ok(mut cfg) = webp::WebPConfig::new() {
        cfg.lossless = 0;
        cfg.quality = quality as f32;
        cfg.thread_level = 1;
        cfg.method = 4;
        if let Ok(mem) = encoder.encode_advanced(&cfg) {
            return Ok(mem.to_vec());
        }
    }
    Ok(encoder.encode(quality as f32).to_vec())
}

fn encode_webp(
    img: &DynamicImage,
    quality: u8,
    lossless: bool,
    icc_profile: Option<&[u8]>,
) -> Result<Vec<u8>, CompressError> {
    let (w, h) = img.dimensions();
    let raw_webp = if !has_transparent_pixels(img) {
        match img {
            DynamicImage::ImageRgb8(rgb) => {
                let encoder = webp::Encoder::from_rgb(rgb.as_raw(), w, h);
                encode_webp_inner(&encoder, quality, lossless)?
            }
            other => {
                let rgb = other.to_rgb8();
                let encoder = webp::Encoder::from_rgb(rgb.as_raw(), w, h);
                encode_webp_inner(&encoder, quality, lossless)?
            }
        }
    } else {
        match img {
            DynamicImage::ImageRgba8(rgba) => {
                let encoder = webp::Encoder::from_rgba(rgba.as_raw(), w, h);
                encode_webp_inner(&encoder, quality, lossless)?
            }
            other => {
                let rgba = other.to_rgba8();
                let encoder = webp::Encoder::from_rgba(rgba.as_raw(), w, h);
                encode_webp_inner(&encoder, quality, lossless)?
            }
        }
    };
    if let Some(icc) = icc_profile.filter(|p| !p.is_empty()) {
        mux_webp_with_icc(&raw_webp, icc, w, h)
    } else {
        Ok(raw_webp)
    }
}

fn encode_avif(
    img: &DynamicImage,
    quality: u8,
    speed: u8,
    icc_profile: Option<&[u8]>,
) -> Result<Vec<u8>, CompressError> {
    // On macOS 14+, Apple ImageIO `public.avif` is 5x–8x faster than pure-Rust `ravif`
    // and natively preserves wide-gamut ICC profiles (e.g. Display P3).
    #[cfg(target_os = "macos")]
    if macos_imageio::supports_avif_encode() {
        if let Ok(bytes) = macos_imageio::encode_avif_sdr(img, quality, icc_profile) {
            return Ok(bytes);
        }
    }
    let _ = icc_profile;

    let (w, h) = img.dimensions();
    let encoder = AvifEncoder::new()
        .with_quality(quality as f32)
        .with_speed(speed)
        .with_num_threads(None);

    let encoded = if !has_transparent_pixels(img) {
        match img {
            DynamicImage::ImageRgb8(rgb) => {
                let buf = Img::new(rgb.as_raw().as_rgb(), w as usize, h as usize);
                encoder.encode_rgb(buf)
            }
            other => {
                let rgb = other.to_rgb8();
                let buf = Img::new(rgb.as_raw().as_rgb(), w as usize, h as usize);
                encoder.encode_rgb(buf)
            }
        }
    } else {
        match img {
            DynamicImage::ImageRgba8(rgba) => {
                let buf = Img::new(rgba.as_raw().as_rgba(), w as usize, h as usize);
                encoder.encode_rgba(buf)
            }
            other => {
                let rgba = other.to_rgba8();
                let buf = Img::new(rgba.as_raw().as_rgba(), w as usize, h as usize);
                encoder.encode_rgba(buf)
            }
        }
    }
    .map_err(|e| CompressError::Encode {
        format: "AVIF",
        message: e.to_string(),
    })?;
    Ok(encoded.avif_file)
}

pub(crate) const OXIPNG_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const MAX_PNG_DECOMPRESSED_SIZE: usize = 256 * 1024 * 1024;

/// Rejects PNG payloads whose `IHDR` implies a decompressed pixel buffer exceeding `max_bytes`.
/// Acts as a decompression-bomb guard (note: `oxipng` 9.1.5 does not yet expose
/// `Options::max_decompressed_size`, which was added in `oxipng` 10.x).
pub(crate) fn check_png_decompressed_size_limit(
    png_bytes: &[u8],
    max_bytes: usize,
    format: &'static str,
) -> Result<(), CompressError> {
    const PNG_SIG: &[u8; 8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if png_bytes.len() < 29 || !png_bytes.starts_with(PNG_SIG) || &png_bytes[12..16] != b"IHDR" {
        return Ok(());
    }
    let width = u32::from_be_bytes([png_bytes[16], png_bytes[17], png_bytes[18], png_bytes[19]]);
    let height = u32::from_be_bytes([png_bytes[20], png_bytes[21], png_bytes[22], png_bytes[23]]);
    let bit_depth = png_bytes[24];
    let color_type = png_bytes[25];

    let channels: u64 = match color_type {
        0 | 3 => 1,
        2 => 3,
        4 => 2,
        6 => 4,
        _ => return Ok(()),
    };
    if !matches!(bit_depth, 1 | 2 | 4 | 8 | 16) {
        return Ok(());
    }

    let decompressed = (width as u64)
        .checked_mul(channels)
        .and_then(|v| v.checked_mul(bit_depth as u64))
        .map(|bits| bits.div_ceil(8))
        .and_then(|row| row.checked_add(1)) // 1 filter byte per scanline
        .and_then(|row_with_filter| row_with_filter.checked_mul(height as u64));

    match decompressed {
        Some(size) if size <= max_bytes as u64 => Ok(()),
        _ => Err(CompressError::Encode {
            format,
            message: format!(
                "PNG 解压后像素数据超过安全上限 ({} MiB)",
                max_bytes / (1024 * 1024)
            ),
        }),
    }
}

fn validate_jpeg_dimensions(w: u32, h: u32) -> Result<(u16, u16), CompressError> {
    let w16 = u16::try_from(w).map_err(|_| CompressError::Encode {
        format: "JPEG",
        message: format!("图片宽度 {w} 超过 JPEG 最大支持尺寸 (65535)"),
    })?;
    let h16 = u16::try_from(h).map_err(|_| CompressError::Encode {
        format: "JPEG",
        message: format!("图片高度 {h} 超过 JPEG 最大支持尺寸 (65535)"),
    })?;
    Ok((w16, h16))
}

fn encode_jpeg(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, CompressError> {
    let (w, h) = img.dimensions();
    let (w16, h16) = validate_jpeg_dimensions(w, h)?;
    let mut out = Vec::new();
    let mut encoder = jpeg_encoder::Encoder::new(&mut out, quality);
    encoder.set_progressive(true);

    if !has_transparent_pixels(img) {
        match img {
            DynamicImage::ImageRgb8(rgb) => {
                encoder
                    .encode(rgb.as_raw(), w16, h16, jpeg_encoder::ColorType::Rgb)
                    .map_err(|e| CompressError::Encode {
                        format: "JPEG",
                        message: e.to_string(),
                    })?;
            }
            other => {
                let rgb = other.to_rgb8();
                encoder
                    .encode(rgb.as_raw(), w16, h16, jpeg_encoder::ColorType::Rgb)
                    .map_err(|e| CompressError::Encode {
                        format: "JPEG",
                        message: e.to_string(),
                    })?;
            }
        }
        return Ok(out);
    }

    let rgba = img.to_rgba8();
    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for px in rgba.chunks_exact(4) {
        let a = px[3] as u32;
        if a == 255 {
            rgb.push(px[0]);
            rgb.push(px[1]);
            rgb.push(px[2]);
        } else {
            let inv = 255 - a;
            rgb.push(((px[0] as u32 * a + 255 * inv) / 255) as u8);
            rgb.push(((px[1] as u32 * a + 255 * inv) / 255) as u8);
            rgb.push(((px[2] as u32 * a + 255 * inv) / 255) as u8);
        }
    }
    encoder
        .encode(&rgb, w16, h16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| CompressError::Encode {
            format: "JPEG",
            message: e.to_string(),
        })?;
    Ok(out)
}

fn build_oxipng_options(strip_exif: bool) -> oxipng::Options {
    let mut opt = oxipng::Options::from_preset(2);
    opt.optimize_alpha = true;
    opt.timeout = Some(OXIPNG_TIMEOUT);
    opt.strip = if strip_exif {
        oxipng::StripChunks::Safe
    } else {
        oxipng::StripChunks::None
    };
    opt
}

fn encode_png(img: &DynamicImage, strip_exif: bool) -> Result<Vec<u8>, CompressError> {
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Err(CompressError::Encode {
            format: "PNG",
            message: "图片尺寸为 0".to_owned(),
        });
    }

    let opt = build_oxipng_options(strip_exif);

    // Fast path for standard 8-bit color types: feed raw pixels directly into oxipng::RawImage
    // to skip the redundant PNG deflate + inflate round-trip.
    let raw_spec: Option<(oxipng::ColorType, &[u8])> = match img {
        DynamicImage::ImageRgb8(buf) => Some((
            oxipng::ColorType::RGB {
                transparent_color: None,
            },
            buf.as_raw().as_slice(),
        )),
        DynamicImage::ImageRgba8(buf) => Some((oxipng::ColorType::RGBA, buf.as_raw().as_slice())),
        DynamicImage::ImageLuma8(buf) => Some((
            oxipng::ColorType::Grayscale {
                transparent_shade: None,
            },
            buf.as_raw().as_slice(),
        )),
        DynamicImage::ImageLumaA8(buf) => {
            Some((oxipng::ColorType::GrayscaleAlpha, buf.as_raw().as_slice()))
        }
        _ => None,
    };

    if let Some((color_type, pixels)) = raw_spec {
        let est_decompressed = pixels.len().checked_add(h as usize);
        if est_decompressed.is_none_or(|n| n > MAX_PNG_DECOMPRESSED_SIZE) {
            return Err(CompressError::Encode {
                format: "PNG",
                message: format!(
                    "PNG 解压后像素数据超过安全上限 ({} MiB)",
                    MAX_PNG_DECOMPRESSED_SIZE / (1024 * 1024)
                ),
            });
        }
        let raw = oxipng::RawImage::new(w, h, color_type, oxipng::BitDepth::Eight, pixels.to_vec())
            .map_err(|e| CompressError::Encode {
                format: "PNG",
                message: e.to_string(),
            })?;
        return raw
            .create_optimized_png(&opt)
            .map_err(|e| CompressError::Encode {
                format: "PNG",
                message: e.to_string(),
            });
    }

    // Fallback for non-8-bit color types (e.g., 16-bit Luma16/Rgb16/Rgba16): encode quickly
    // without row filtering so oxipng performs the sole real compression pass.
    let mut raw_png = Vec::new();
    let encoder = PngEncoder::new_with_quality(
        &mut raw_png,
        CompressionType::Fast,
        PngFilterType::NoFilter,
    );
    img.write_with_encoder(encoder)
        .map_err(|e| CompressError::Encode {
            format: "PNG",
            message: e.to_string(),
        })?;

    check_png_decompressed_size_limit(&raw_png, MAX_PNG_DECOMPRESSED_SIZE, "PNG")?;

    oxipng::optimize_from_memory(&raw_png, &opt).map_err(|e| CompressError::Encode {
        format: "PNG",
        message: e.to_string(),
    })
}

mod image_dims {
    use image::ImageReader;
    use std::io::Cursor;

    pub fn from_bytes(bytes: &[u8]) -> Option<(u32, u32)> {
        ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .ok()?
            .into_dimensions()
            .ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, ImageFormat, Luma, LumaA, Rgb, Rgba};

    fn sample_png(w: u32, h: u32) -> Vec<u8> {
        let img = ImageBuffer::from_fn(w, h, |x, y| {
            Rgba([
                ((x * 3) % 255) as u8,
                ((y * 5) % 255) as u8,
                (((x + y) * 2) % 255) as u8,
                255,
            ])
        });
        let mut buf = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
            .unwrap();
        buf
    }

    #[test]
    fn compresses_to_webp_avif_jpeg_png() {
        let png = sample_png(128, 96);

        for fmt in [
            TargetFormat::Webp,
            TargetFormat::Avif,
            TargetFormat::Jpeg,
            TargetFormat::Png,
        ] {
            let opts = CompressOptions {
                target_format: fmt,
                quality: 75,
                skip_if_larger: false,
                ..Default::default()
            };
            let out = compress_image(&png, "png", &opts).expect("compression succeeds");
            assert_eq!((out.width, out.height), (128, 96));
            assert!(!out.bytes.is_empty());
        }
    }

    #[test]
    fn resizes_large_image_preserving_aspect_ratio() {
        let png = sample_png(400, 200);
        let opts = CompressOptions {
            target_format: TargetFormat::Webp,
            max_width: Some(100),
            ..Default::default()
        };
        let out = compress_image(&png, "png", &opts).unwrap();
        assert_eq!((out.width, out.height), (100, 50));
    }

    #[test]
    fn svg_is_passed_through_unchanged() {
        let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"></svg>";
        let out = compress_image(svg, "svg", &CompressOptions::default()).unwrap();
        assert_eq!(out.extension, "svg");
        assert!(out.was_skipped);
        assert_eq!(out.bytes, svg);
    }

    #[test]
    fn generates_thumbnail_webp() {
        let png = sample_png(600, 300);
        let thumb = generate_thumbnail(&png, 160).unwrap();
        assert!(thumb.starts_with(b"RIFF"));
        let decoded = image::load_from_memory(&thumb).unwrap();
        assert_eq!(decoded.dimensions(), (160, 80));
    }

    #[test]
    fn preserves_hdr_png_as_10bit_hdr_avif_and_hdr_png() {
        let hdr_png = build_sample_hdr_png(256, 160);
        let detected = detect_hdr_info(&hdr_png);
        assert!(detected.is_hdr);
        assert_eq!(detected.bit_depth, 16);
        assert!(detected.has_clli);
        assert_eq!(detected.cicp.unwrap().transfer, 16);

        // 1) Target WebP/AVIF with HdrMode::Preserve -> encodes 10-bit BT.2020 PQ AVIF!
        let opts_avif = CompressOptions {
            target_format: TargetFormat::Webp,
            quality: 80,
            hdr_mode: HdrMode::Preserve,
            ..Default::default()
        };
        let out_avif = compress_image(&hdr_png, "png", &opts_avif).expect("HDR AVIF succeeds");
        assert_eq!(out_avif.extension, "avif");
        assert!(out_avif.is_hdr_input);
        assert!(out_avif.hdr_preserved);
        assert!(out_avif.compressed_size < out_avif.original_size);
        let out_hdr = detect_hdr_info(&out_avif.bytes);
        assert!(out_hdr.is_hdr, "Output AVIF must retain HDR nclx metadata");
        assert_eq!(out_hdr.cicp.unwrap().transfer, 16);

        // 2) Target PNG with HdrMode::Preserve -> preserves 16-bit depth + cICP + cLLi chunks!
        let opts_png = CompressOptions {
            target_format: TargetFormat::Png,
            hdr_mode: HdrMode::Preserve,
            skip_if_larger: false,
            ..Default::default()
        };
        let out_png = compress_image(&hdr_png, "png", &opts_png).expect("HDR PNG succeeds");
        assert_eq!(out_png.extension, "png");
        assert!(out_png.hdr_preserved);
        let out_png_hdr = detect_hdr_info(&out_png.bytes);
        assert!(out_png_hdr.is_hdr);
        assert_eq!(out_png_hdr.bit_depth, 16);
        assert!(out_png_hdr.has_clli);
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

    fn inject_png_iccp(png: &[u8], profile_name: &str, icc_bytes: &[u8]) -> Vec<u8> {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write;

        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(icc_bytes).unwrap();
        let compressed = encoder.finish().unwrap();

        let mut payload = Vec::with_capacity(profile_name.len() + 2 + compressed.len());
        payload.extend_from_slice(profile_name.as_bytes());
        payload.push(0); // NUL terminator
        payload.push(0); // Compression method 0 (zlib/deflate)
        payload.extend_from_slice(&compressed);

        let mut chunk = Vec::with_capacity(12 + payload.len());
        chunk.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        chunk.extend_from_slice(b"iCCP");
        chunk.extend_from_slice(&payload);
        let crc = crc32_ieee(&chunk[4..]);
        chunk.extend_from_slice(&crc.to_be_bytes());

        // Insert immediately after PNG signature (8) + IHDR chunk (4 len + 4 type + 13 data + 4 crc = 25)
        let insert_at = 33;
        let mut out = Vec::with_capacity(png.len() + chunk.len());
        out.extend_from_slice(&png[..insert_at]);
        out.extend_from_slice(&chunk);
        out.extend_from_slice(&png[insert_at..]);
        out
    }

    fn inject_jpeg_icc_multichunk(jpeg: &[u8], icc_bytes: &[u8], parts: usize) -> Vec<u8> {
        assert!(jpeg.starts_with(&[0xFF, 0xD8]));
        let chunk_len = icc_bytes.len().div_ceil(parts);
        let slices: Vec<&[u8]> = icc_bytes.chunks(chunk_len).collect();
        let total = slices.len() as u8;

        // Emit chunks out of order (2, 1, 3, ...) to verify sequence reassembly
        let mut order: Vec<usize> = (0..slices.len()).collect();
        if order.len() >= 2 {
            order.swap(0, 1);
        }

        let mut out = Vec::with_capacity(jpeg.len() + icc_bytes.len() + parts * 20);
        out.extend_from_slice(&jpeg[..2]); // SOI
        for idx in order {
            let slice = slices[idx];
            let seg_payload_len = 12 + 2 + slice.len();
            let seg_len = (seg_payload_len + 2) as u16;
            out.extend_from_slice(&[0xFF, 0xE2]); // APP2
            out.extend_from_slice(&seg_len.to_be_bytes());
            out.extend_from_slice(b"ICC_PROFILE\0");
            out.push((idx + 1) as u8); // 1-based sequence number
            out.push(total);
            out.extend_from_slice(slice);
        }
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    fn parse_webp_chunks(data: &[u8]) -> Vec<([u8; 4], Vec<u8>)> {
        assert!(data.len() >= 12);
        assert_eq!(&data[0..4], b"RIFF");
        assert_eq!(&data[8..12], b"WEBP");
        let riff_size = u32::from_le_bytes([data[4], data[5], data[6], data[7]]) as usize;
        assert_eq!(riff_size, data.len() - 8, "RIFF size must equal file len - 8");

        let mut chunks = Vec::new();
        let mut pos = 12usize;
        while pos < data.len() {
            assert!(pos + 8 <= data.len());
            let fourcc: [u8; 4] = data[pos..pos + 4].try_into().unwrap();
            let size =
                u32::from_le_bytes([data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]])
                    as usize;
            let payload_end = pos + 8 + size;
            assert!(payload_end <= data.len());
            chunks.push((fourcc, data[pos + 8..payload_end].to_vec()));
            pos = payload_end + (size & 1);
        }
        chunks
    }

    fn sample_display_p3_icc() -> Vec<u8> {
        // Synthetic odd-length (537 bytes) ICC-like profile to also exercise RIFF odd-byte padding
        let mut icc = vec![0u8; 537];
        icc[0..4].copy_from_slice(&(537u32).to_be_bytes());
        icc[36..40].copy_from_slice(b"acsp");
        icc[40..44].copy_from_slice(b"APPL");
        let tag = b"Display P3 Synthetic Test Profile";
        icc[128..128 + tag.len()].copy_from_slice(tag);
        for (i, b) in icc[200..].iter_mut().enumerate() {
            *b = ((i * 37 + 11) % 251) as u8;
        }
        icc
    }

    #[test]
    fn preserves_png_icc_profile_in_lossy_and_lossless_webp() {
        use image::codecs::webp::WebPDecoder;
        use image::ImageDecoder;

        let base_png = sample_png(96, 64);
        let expected_icc = sample_display_p3_icc();
        let p3_png = inject_png_iccp(&base_png, "Display P3", &expected_icc);

        assert_eq!(extract_icc_profile(&p3_png).as_deref(), Some(expected_icc.as_slice()));

        for lossless in [false, true] {
            let opts = CompressOptions {
                target_format: TargetFormat::Webp,
                quality: 82,
                lossless_webp: lossless,
                skip_if_larger: false,
                ..Default::default()
            };
            let out = compress_image(&p3_png, "png", &opts).expect("WebP compression succeeds");
            assert_eq!(out.extension, "webp");
            assert_eq!((out.width, out.height), (96, 64));

            let chunks = parse_webp_chunks(&out.bytes);
            assert_eq!(&chunks[0].0, b"VP8X", "First chunk must be VP8X");
            assert_eq!(chunks[0].1.len(), 10);
            assert_ne!(
                chunks[0].1[0] & icc::VP8X_FLAG_ICC,
                0,
                "VP8X must set ICC flag (0x20)"
            );
            let w_m1 = u32::from_le_bytes([chunks[0].1[4], chunks[0].1[5], chunks[0].1[6], 0]);
            let h_m1 = u32::from_le_bytes([chunks[0].1[7], chunks[0].1[8], chunks[0].1[9], 0]);
            assert_eq!((w_m1 + 1, h_m1 + 1), (96, 64));

            assert_eq!(&chunks[1].0, b"ICCP", "Second chunk must be ICCP");
            assert_eq!(chunks[1].1, expected_icc, "ICCP bytes must match input ICC");

            let expected_img_chunk = if lossless { b"VP8L" } else { b"VP8 " };
            assert!(
                chunks.iter().any(|(tag, _)| tag == expected_img_chunk),
                "Expected bitstream chunk {:?}",
                std::str::from_utf8(expected_img_chunk)
            );

            // Independently verify with `image`'s WebPDecoder that pixels & ICC profile decode cleanly
            let mut decoder = WebPDecoder::new(Cursor::new(&out.bytes)).expect("valid extended WebP");
            assert_eq!(decoder.dimensions(), (96, 64));
            assert_eq!(
                decoder.icc_profile().expect("read icc").as_deref(),
                Some(expected_icc.as_slice())
            );
        }
    }

    #[test]
    fn preserves_icc_and_alpha_in_extended_webp() {
        use image::codecs::webp::WebPDecoder;
        use image::ImageDecoder;

        // Semi-transparent RGBA PNG -> triggers ALPH + VP8 (lossy) and VP8L alpha (lossless)
        let img = ImageBuffer::from_fn(64, 48, |x, y| {
            Rgba([
                ((x * 4) % 255) as u8,
                ((y * 5) % 255) as u8,
                180,
                if x < 32 { 128 } else { 255 },
            ])
        });
        let mut base_png = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut base_png), ImageFormat::Png)
            .unwrap();

        let expected_icc = sample_display_p3_icc();
        let p3_alpha_png = inject_png_iccp(&base_png, "Display P3", &expected_icc);

        for lossless in [false, true] {
            let opts = CompressOptions {
                target_format: TargetFormat::Webp,
                quality: 80,
                lossless_webp: lossless,
                skip_if_larger: false,
                ..Default::default()
            };
            let out = compress_image(&p3_alpha_png, "png", &opts).expect("alpha WebP succeeds");
            let chunks = parse_webp_chunks(&out.bytes);
            assert_eq!(&chunks[0].0, b"VP8X");
            assert_ne!(chunks[0].1[0] & icc::VP8X_FLAG_ICC, 0, "ICC flag set");
            assert_ne!(chunks[0].1[0] & icc::VP8X_FLAG_ALPHA, 0, "Alpha flag set");
            assert_eq!(&chunks[1].0, b"ICCP");
            assert_eq!(chunks[1].1, expected_icc);

            if !lossless {
                assert_eq!(&chunks[2].0, b"ALPH");
                assert_eq!(&chunks[3].0, b"VP8 ");
            } else {
                assert_eq!(&chunks[2].0, b"VP8L");
            }

            let mut decoder = WebPDecoder::new(Cursor::new(&out.bytes)).expect("valid alpha WebP");
            assert_eq!(decoder.dimensions(), (64, 48));
            assert_eq!(
                decoder.icc_profile().expect("read icc").as_deref(),
                Some(expected_icc.as_slice())
            );
        }
    }

    #[test]
    fn preserves_jpeg_multichunk_icc_profile_in_webp() {
        let base_png = sample_png(80, 60);
        let jpg_out = compress_image(
            &base_png,
            "png",
            &CompressOptions {
                target_format: TargetFormat::Jpeg,
                quality: 85,
                skip_if_larger: false,
                ..Default::default()
            },
        )
        .unwrap();

        let expected_icc = sample_display_p3_icc();
        let p3_jpeg = inject_jpeg_icc_multichunk(&jpg_out.bytes, &expected_icc, 3);
        assert_eq!(
            extract_icc_profile(&p3_jpeg).as_deref(),
            Some(expected_icc.as_slice())
        );

        let webp_out = compress_image(
            &p3_jpeg,
            "jpg",
            &CompressOptions {
                target_format: TargetFormat::Webp,
                quality: 80,
                skip_if_larger: false,
                ..Default::default()
            },
        )
        .expect("JPEG->WebP with ICC succeeds");

        let chunks = parse_webp_chunks(&webp_out.bytes);
        assert_eq!(&chunks[0].0, b"VP8X");
        assert_ne!(chunks[0].1[0] & icc::VP8X_FLAG_ICC, 0);
        assert_eq!(&chunks[1].0, b"ICCP");
        assert_eq!(chunks[1].1, expected_icc);
    }

    fn noisy_png(w: u32, h: u32) -> Vec<u8> {
        let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
        let img = ImageBuffer::from_fn(w, h, |x, y| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add((x as u64) ^ ((y as u64) << 16) ^ 1);
            let r = ((seed >> 16) & 0xFF) as u8;
            let g = ((seed >> 24) & 0xFF) as u8;
            let b = ((seed >> 32) & 0xFF) as u8;
            Rgba([r, g, b, 255])
        });
        let mut buf = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
            .unwrap();
        buf
    }

    #[test]
    fn hdr_avif_chroma_yuv420_and_yuv444_with_odd_dimensions() {
        let odd_hdr = build_sample_hdr_png(127, 95);

        let opts_420 = CompressOptions {
            target_format: TargetFormat::Avif,
            quality: 80,
            avif_speed: 8,
            hdr_mode: HdrMode::Preserve,
            hdr_chroma: HdrChroma::Yuv420,
            ..Default::default()
        };
        let out_420 = compress_image(&odd_hdr, "png", &opts_420).expect("HDR Yuv420 odd dims");
        assert_eq!((out_420.width, out_420.height), (127, 95));
        assert_eq!(out_420.extension, "avif");
        assert!(out_420.hdr_preserved);
        let hdr_420 = detect_hdr_info(&out_420.bytes);
        assert!(hdr_420.is_hdr);
        assert_eq!(hdr_420.cicp.unwrap().transfer, 16);

        let opts_444 = CompressOptions {
            hdr_chroma: HdrChroma::Yuv444,
            ..opts_420
        };
        let out_444 = compress_image(&odd_hdr, "png", &opts_444).expect("HDR Yuv444 odd dims");
        assert_eq!((out_444.width, out_444.height), (127, 95));
        assert_eq!(out_444.extension, "avif");
        assert!(out_444.hdr_preserved);
        let hdr_444 = detect_hdr_info(&out_444.bytes);
        assert!(hdr_444.is_hdr);
        assert_eq!(hdr_444.cicp.unwrap().transfer, 16);

        // Verify both 4:2:0 and 4:4:4 compress cleanly while preserving HDR, and within the
        // same pure-Rust rav1e encoder 4:2:0 is strictly smaller than 4:4:4.
        let large_hdr = build_sample_hdr_png(255, 171);
        let out_large_420 = compress_image(
            &large_hdr,
            "png",
            &CompressOptions {
                target_format: TargetFormat::Avif,
                quality: 82,
                avif_speed: 8,
                hdr_mode: HdrMode::Preserve,
                hdr_chroma: HdrChroma::Yuv420,
                ..Default::default()
            },
        )
        .unwrap();
        let out_large_444 = compress_image(
            &large_hdr,
            "png",
            &CompressOptions {
                target_format: TargetFormat::Avif,
                quality: 82,
                avif_speed: 8,
                hdr_mode: HdrMode::Preserve,
                hdr_chroma: HdrChroma::Yuv444,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(out_large_420.hdr_preserved && out_large_444.hdr_preserved);
        assert!(out_large_420.compressed_size < large_hdr.len() / 5);
        assert!(out_large_444.compressed_size < large_hdr.len() / 5);

        let large_hdr_info = detect_hdr_info(&large_hdr);
        let large_img = image::load_from_memory(&large_hdr).unwrap();
        let rav1e_420 = hdr::encode_hdr_avif_10bit_rav1e(
            &large_img,
            &large_hdr_info,
            82,
            8,
            HdrChroma::Yuv420,
        )
        .unwrap();
        let rav1e_444 = hdr::encode_hdr_avif_10bit_rav1e(
            &large_img,
            &large_hdr_info,
            82,
            8,
            HdrChroma::Yuv444,
        )
        .unwrap();
        assert!(
            rav1e_420.len() < rav1e_444.len(),
            "Expected rav1e Yuv420 ({}) to be smaller than rav1e Yuv444 ({})",
            rav1e_420.len(),
            rav1e_444.len()
        );
    }

    #[test]
    fn max_file_size_kb_binary_search_and_downscale() {
        // 1) Binary search on quality without downscaling (dimensions <= 640)
        let noisy = noisy_png(400, 300);
        let base_webp = compress_image(
            &noisy,
            "png",
            &CompressOptions {
                target_format: TargetFormat::Webp,
                quality: 92,
                skip_if_larger: false,
                ..Default::default()
            },
        )
        .unwrap();
        // Pick a budget strictly smaller than q=92 WebP output so binary search must lower quality
        let target_kb = ((base_webp.compressed_size / 2).max(12 * 1024) / 1024) as u32;
        assert!(base_webp.compressed_size > (target_kb as usize) * 1024);

        let bounded = compress_image(
            &noisy,
            "png",
            &CompressOptions {
                target_format: TargetFormat::Webp,
                quality: 92,
                max_file_size_kb: Some(target_kb),
                skip_if_larger: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            bounded.compressed_size <= (target_kb as usize) * 1024,
            "Expected {} <= {} bytes",
            bounded.compressed_size,
            (target_kb as usize) * 1024
        );
        assert_eq!((bounded.width, bounded.height), (400, 300));
        assert!(!bounded.was_skipped);

        // 2) Large photo (> 640px) with tight KB budget triggers progressive 0.75x downscale
        let large_noisy = noisy_png(960, 720);
        let tight_jpg = compress_image(
            &large_noisy,
            "png",
            &CompressOptions {
                target_format: TargetFormat::Jpeg,
                quality: 90,
                max_file_size_kb: Some(90),
                skip_if_larger: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            tight_jpg.compressed_size <= 90 * 1024,
            "Expected downscaled JPEG {} <= {} bytes",
            tight_jpg.compressed_size,
            90 * 1024
        );
        assert!(
            tight_jpg.width < 960 && tight_jpg.height < 720,
            "Expected progressive downscale on large noisy image, got {}x{}",
            tight_jpg.width,
            tight_jpg.height
        );
    }

    #[test]
    fn watermark_modifies_pixels_during_compression() {
        let png = sample_png(240, 160);
        let plain = compress_image(
            &png,
            "png",
            &CompressOptions {
                target_format: TargetFormat::Png,
                skip_if_larger: false,
                ..Default::default()
            },
        )
        .unwrap();

        let watermarked = compress_image(
            &png,
            "png",
            &CompressOptions {
                target_format: TargetFormat::Original,
                skip_if_larger: true, // must NOT discard watermark
                watermark: WatermarkOptions {
                    enabled: true,
                    text: "Rpic © 2026".to_owned(),
                    position: WatermarkPosition::BottomRight,
                    opacity: 0.75,
                    font_size: 24,
                    color: "#FFFFFF".to_owned(),
                },
                ..Default::default()
            },
        )
        .unwrap();

        assert!(!watermarked.was_skipped);
        let img_a = image::load_from_memory(&plain.bytes).unwrap().to_rgba8();
        let img_b = image::load_from_memory(&watermarked.bytes).unwrap().to_rgba8();
        let diff_pixels = img_a
            .pixels()
            .zip(img_b.pixels())
            .filter(|(a, b)| a != b)
            .count();
        assert!(
            diff_pixels > 25,
            "Expected watermark to alter pixels, only {} pixels differed",
            diff_pixels
        );
    }

    #[test]
    fn sniffs_heic_and_rejects_corrupt_heic_with_clear_chinese_error() {
        let mut fake_heic = Vec::new();
        fake_heic.extend_from_slice(&24u32.to_be_bytes());
        fake_heic.extend_from_slice(b"ftyp");
        fake_heic.extend_from_slice(b"heic");
        fake_heic.extend_from_slice(&0u32.to_be_bytes());
        fake_heic.extend_from_slice(b"mif1");
        fake_heic.extend_from_slice(b"heic");

        assert_eq!(sniff_format(&fake_heic, ""), ("heic", "HEIC", "image/heic"));
        assert_eq!(sniff_format(b"unknown", ".heif"), ("heic", "HEIC", "image/heic"));

        let mut avif_with_mif1 = Vec::new();
        avif_with_mif1.extend_from_slice(&24u32.to_be_bytes());
        avif_with_mif1.extend_from_slice(b"ftyp");
        avif_with_mif1.extend_from_slice(b"avif");
        avif_with_mif1.extend_from_slice(&0u32.to_be_bytes());
        avif_with_mif1.extend_from_slice(b"mif1");
        avif_with_mif1.extend_from_slice(b"miaf");
        assert_eq!(
            sniff_format(&avif_with_mif1, ""),
            ("avif", "AVIF", "image/avif")
        );

        let err = compress_image(&fake_heic, "heic", &CompressOptions::default())
            .expect_err("corrupt HEIC should fail decode");
        let msg = err.to_string();
        assert!(
            msg.contains("HEIC") || msg.contains("HEIF"),
            "Expected clear HEIC/HEIF decode message, got: {msg}"
        );
    }

    #[test]
    fn sniffs_and_passes_through_video_containers() {
        let mut mp4 = Vec::new();
        mp4.extend_from_slice(&24u32.to_be_bytes());
        mp4.extend_from_slice(b"ftyp");
        mp4.extend_from_slice(b"isom");
        mp4.extend_from_slice(&0u32.to_be_bytes());
        mp4.extend_from_slice(b"isommp42");
        mp4.extend_from_slice(b"mdat-payload");

        let mp4_out = compress_image(&mp4, "mp4", &CompressOptions::default()).unwrap();
        assert_eq!(mp4_out.extension, "mp4");
        assert_eq!(mp4_out.format_label, "MP4");
        assert_eq!(mp4_out.mime_type, "video/mp4");
        assert!(mp4_out.was_skipped);
        assert_eq!(mp4_out.bytes, mp4);

        let mut mov = Vec::new();
        mov.extend_from_slice(&20u32.to_be_bytes());
        mov.extend_from_slice(b"ftyp");
        mov.extend_from_slice(b"qt  ");
        mov.extend_from_slice(&0u32.to_be_bytes());
        mov.extend_from_slice(b"qt  ");
        let mov_out = compress_image(&mov, "", &CompressOptions::default()).unwrap();
        assert_eq!(mov_out.extension, "mov");
        assert_eq!(mov_out.mime_type, "video/quicktime");
        assert!(mov_out.was_skipped);

        let mut m4v = Vec::new();
        m4v.extend_from_slice(&20u32.to_be_bytes());
        m4v.extend_from_slice(b"ftyp");
        m4v.extend_from_slice(b"M4V ");
        m4v.extend_from_slice(&0u32.to_be_bytes());
        m4v.extend_from_slice(b"M4V ");
        let m4v_out = compress_image(&m4v, "", &CompressOptions::default()).unwrap();
        assert_eq!(m4v_out.extension, "m4v");
        assert_eq!(m4v_out.mime_type, "video/x-m4v");

        let mut webm = vec![0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x82, 0x84];
        webm.extend_from_slice(b"webm");
        let webm_out = compress_image(&webm, "", &CompressOptions::default()).unwrap();
        assert_eq!(webm_out.extension, "webm");
        assert_eq!(webm_out.format_label, "WebM");
        assert_eq!(webm_out.mime_type, "video/webm");
        assert!(webm_out.was_skipped);
    }

    #[test]
    fn legacy_json_deserializes_compress_options_with_defaults() {
        let legacy_json = r#"{
            "enabled": true,
            "targetFormat": "webp",
            "quality": 85,
            "losslessWebp": false,
            "avifSpeed": 6,
            "maxWidth": 1920,
            "maxHeight": null,
            "stripExif": true,
            "skipIfLarger": true,
            "passthroughAnimatedGif": true,
            "passthroughSvg": true
        }"#;

        let parsed: CompressOptions =
            serde_json::from_str(legacy_json).expect("legacy JSON must deserialize cleanly");
        assert_eq!(parsed.quality, 85);
        assert_eq!(parsed.max_width, Some(1920));
        assert_eq!(parsed.hdr_mode, HdrMode::Preserve);
        assert_eq!(parsed.hdr_chroma, HdrChroma::Yuv420);
        assert_eq!(parsed.max_file_size_kb, None);
        assert!(!parsed.watermark.enabled);
        assert_eq!(parsed.watermark.text, "");
        assert_eq!(parsed.watermark.position, WatermarkPosition::BottomRight);
        assert!((parsed.watermark.opacity - 0.45).abs() < 1e-5);
        assert_eq!(parsed.watermark.font_size, 24);
        assert_eq!(parsed.watermark.color, "#FFFFFF");

        // Also test round-trip with new fields populated
        let full_json = r##"{
            "hdrChroma": "yuv444",
            "maxFileSizeKb": 250,
            "watermark": {
                "enabled": true,
                "text": "My Brand",
                "position": "tile",
                "opacity": 0.35,
                "fontSize": 32,
                "color": "#FFD700"
            }
        }"##;
        let parsed_full: CompressOptions = serde_json::from_str(full_json).unwrap();
        assert_eq!(parsed_full.hdr_chroma, HdrChroma::Yuv444);
        assert_eq!(parsed_full.max_file_size_kb, Some(250));
        assert!(parsed_full.watermark.enabled);
        assert_eq!(parsed_full.watermark.text, "My Brand");
        assert_eq!(parsed_full.watermark.position, WatermarkPosition::Tile);
        assert_eq!(parsed_full.watermark.font_size, 32);
        assert_eq!(parsed_full.watermark.color, "#FFD700");
    }

    #[test]
    fn zero_copy_resizes_rgb8_rgba8_rgb16_and_reuses_resizer() {
        let mut resizer = Resizer::new();

        // 1) Rgb8 -> Rgb8 without alpha expansion
        let rgb8 = DynamicImage::ImageRgb8(ImageBuffer::from_fn(64, 48, |x, y| {
            Rgb([(x * 3) as u8, (y * 4) as u8, 200u8])
        }));
        let out_rgb8 =
            resize_exact_with_filter(&mut resizer, &rgb8, 32, 24, FilterType::Lanczos3).unwrap();
        assert!(
            matches!(out_rgb8, DynamicImage::ImageRgb8(_)),
            "Rgb8 input must stay Rgb8"
        );
        assert_eq!(out_rgb8.dimensions(), (32, 24));
        assert_eq!(out_rgb8.to_rgb8().get_pixel(16, 12)[2], 200);

        // 2) Rgba8 -> Rgba8 preserving alpha
        let rgba8 = DynamicImage::ImageRgba8(ImageBuffer::from_fn(64, 48, |x, y| {
            Rgba([(x * 3) as u8, (y * 4) as u8, 120u8, 128u8])
        }));
        let out_rgba8 =
            resize_exact_with_filter(&mut resizer, &rgba8, 32, 24, FilterType::CatmullRom).unwrap();
        assert!(
            matches!(out_rgba8, DynamicImage::ImageRgba8(_)),
            "Rgba8 input must stay Rgba8"
        );
        assert_eq!(out_rgba8.dimensions(), (32, 24));
        assert_eq!(out_rgba8.to_rgba8().get_pixel(16, 12)[3], 128);

        // 3) Opaque Rgb16 -> Rgb16 (must NOT convert to Rgba16!)
        let rgb16 = DynamicImage::ImageRgb16(ImageBuffer::from_fn(64, 48, |x, y| {
            Rgb([
                (x * 900) as u16,
                (y * 1200) as u16,
                40_000u16,
            ])
        }));
        let out_rgb16 = resize_exact_preserve_depth(&mut resizer, &rgb16, 32, 24).unwrap();
        match &out_rgb16 {
            DynamicImage::ImageRgb16(buf) => {
                assert_eq!(buf.dimensions(), (32, 24));
                assert!(
                    (buf.get_pixel(16, 12)[2] as i32 - 40_000).abs() <= 10,
                    "Expected 16-bit precision preserved around 40000, got {}",
                    buf.get_pixel(16, 12)[2]
                );
            }
            other => panic!("Expected ImageRgb16, got {:?}", other.color()),
        }

        // 4) Rgba16 -> Rgba16 preserving 16-bit alpha
        let rgba16 = DynamicImage::ImageRgba16(ImageBuffer::from_fn(64, 48, |_, _| {
            Rgba([10_000u16, 20_000u16, 30_000u16, 32_768u16])
        }));
        let out_rgba16 = resize_exact_preserve_depth(&mut resizer, &rgba16, 32, 24).unwrap();
        match &out_rgba16 {
            DynamicImage::ImageRgba16(buf) => {
                assert_eq!(buf.dimensions(), (32, 24));
                assert!((buf.get_pixel(10, 10)[3] as i32 - 32_768).abs() <= 10);
            }
            other => panic!("Expected ImageRgba16, got {:?}", other.color()),
        }

        // 5) Full pipeline resize + thumbnail generation reusing Resizer cleanly
        let png = sample_png(400, 200);
        let (out, thumb) = compress_image_with_thumbnail(
            &png,
            "png",
            &CompressOptions {
                target_format: TargetFormat::Webp,
                max_width: Some(200),
                skip_if_larger: false,
                ..Default::default()
            },
            80,
        )
        .unwrap();
        assert_eq!((out.width, out.height), (200, 100));
        let thumb_img = image::load_from_memory(&thumb.expect("thumbnail")).unwrap();
        assert_eq!(thumb_img.dimensions(), (80, 40));
    }

    #[test]
    fn encode_png_fast_raw_image_all_8bit_types_and_16bit_fallback() {
        let opt_strip = build_oxipng_options(true);
        assert!(opt_strip.optimize_alpha);
        assert_eq!(opt_strip.timeout, Some(Duration::from_secs(15)));
        assert_eq!(opt_strip.strip, oxipng::StripChunks::Safe);

        let opt_keep = build_oxipng_options(false);
        assert!(opt_keep.optimize_alpha);
        assert_eq!(opt_keep.timeout, Some(Duration::from_secs(15)));
        assert_eq!(opt_keep.strip, oxipng::StripChunks::None);

        // Standard 8-bit variants via oxipng::RawImage fast path
        let rgb8 = DynamicImage::ImageRgb8(ImageBuffer::from_fn(32, 24, |x, y| {
            Rgb([(x * 7) as u8, (y * 9) as u8, ((x + y) * 3) as u8])
        }));
        let rgba8 = DynamicImage::ImageRgba8(ImageBuffer::from_fn(32, 24, |x, y| {
            Rgba([
                (x * 7) as u8,
                (y * 9) as u8,
                180u8,
                if x < 16 { 128 } else { 255 },
            ])
        }));
        let luma8 = DynamicImage::ImageLuma8(ImageBuffer::from_fn(32, 24, |x, y| {
            Luma([((x * 5 + y * 3) % 256) as u8])
        }));
        let lumaa8 = DynamicImage::ImageLumaA8(ImageBuffer::from_fn(32, 24, |x, y| {
            LumaA([((x * 5 + y * 3) % 256) as u8, if y < 12 { 100 } else { 255 }])
        }));

        for (label, img) in [
            ("Rgb8", rgb8),
            ("Rgba8", rgba8),
            ("Luma8", luma8),
            ("LumaA8", lumaa8),
        ] {
            let bytes = encode_png(&img, true).unwrap_or_else(|e| panic!("{label} failed: {e}"));
            assert!(bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]));
            let decoded = image::load_from_memory(&bytes).unwrap();
            assert_eq!(decoded.dimensions(), (32, 24), "{label} dims mismatch");
            assert_eq!(
                decoded.to_rgba8().as_raw(),
                img.to_rgba8().as_raw(),
                "{label} pixels must round-trip losslessly"
            );
        }

        // 16-bit fallback via PngEncoder::new_with_quality(Fast, NoFilter) + oxipng
        let rgb16 = DynamicImage::ImageRgb16(ImageBuffer::from_fn(24, 16, |x, y| {
            Rgb([(x * 2000 + 13) as u16, (y * 3000 + 29) as u16, 45_123u16])
        }));
        let bytes16 = encode_png(&rgb16, true).expect("16-bit PNG fallback succeeds");
        let decoded16 = image::load_from_memory(&bytes16).unwrap();
        assert_eq!(decoded16.dimensions(), (24, 16));
        assert_eq!(
            decoded16.to_rgb16().as_raw(),
            rgb16.to_rgb16().as_raw(),
            "16-bit PNG fallback must round-trip losslessly"
        );
    }

    #[test]
    fn oxipng_optimize_alpha_reduces_transparent_png_size_losslessly() {
        let mut seed: u64 = 0xD1B5_4A32_D192_ED03;
        let rgba = ImageBuffer::from_fn(128, 128, |x, y| {
            if x < 64 {
                Rgba([(x * 3) as u8, (y * 2) as u8, 220u8, 255u8])
            } else {
                // Fully transparent pixels carrying incompressible RGB noise
                seed = seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add((x as u64) ^ ((y as u64) << 16) ^ 7);
                Rgba([
                    ((seed >> 16) & 0xFF) as u8,
                    ((seed >> 24) & 0xFF) as u8,
                    ((seed >> 32) & 0xFF) as u8,
                    0u8,
                ])
            }
        });
        let img = DynamicImage::ImageRgba8(rgba.clone());

        let optimized = encode_png(&img, true).expect("encode_png succeeds");

        // Compare against identical oxipng options WITHOUT optimize_alpha
        let mut no_alpha_opt = build_oxipng_options(true);
        no_alpha_opt.optimize_alpha = false;
        let raw = oxipng::RawImage::new(
            128,
            128,
            oxipng::ColorType::RGBA,
            oxipng::BitDepth::Eight,
            rgba.as_raw().to_vec(),
        )
        .unwrap();
        let unoptimized_alpha = raw.create_optimized_png(&no_alpha_opt).unwrap();

        assert!(
            optimized.len() < unoptimized_alpha.len(),
            "Expected optimize_alpha PNG ({}) to be strictly smaller than non-alpha-optimized ({})",
            optimized.len(),
            unoptimized_alpha.len()
        );

        let decoded = image::load_from_memory(&optimized).unwrap().to_rgba8();
        for y in 0..128 {
            for x in 0..128 {
                let expected = rgba.get_pixel(x, y);
                let actual = decoded.get_pixel(x, y);
                if x < 64 {
                    assert_eq!(actual, expected, "Opaque pixel ({x},{y}) must match exactly");
                } else {
                    assert_eq!(actual[3], 0, "Transparent pixel ({x},{y}) must stay alpha=0");
                }
            }
        }
    }

    #[test]
    fn png_decompressed_size_guard_rejects_oversized_ihdr() {
        // Craft a minimal 33-byte PNG signature + IHDR claiming 20000x20000 RGBA8 (~1.6 GB > 256 MiB)
        let mut bomb = Vec::with_capacity(33);
        bomb.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        bomb.extend_from_slice(&13u32.to_be_bytes());
        bomb.extend_from_slice(b"IHDR");
        bomb.extend_from_slice(&20_000u32.to_be_bytes()); // width
        bomb.extend_from_slice(&20_000u32.to_be_bytes()); // height
        bomb.push(8); // bit depth
        bomb.push(6); // RGBA
        bomb.extend_from_slice(&[0, 0, 0]); // compression, filter, interlace
        let crc = crc32_ieee(&bomb[12..29]);
        bomb.extend_from_slice(&crc.to_be_bytes());

        let err = hdr::optimize_hdr_png(&bomb, true)
            .expect_err("Oversized PNG IHDR must be rejected by 256 MiB guard");
        match err {
            CompressError::Encode { format, message } => {
                assert_eq!(format, "HDR PNG");
                assert!(
                    message.contains("256 MiB"),
                    "Expected 256 MiB limit message, got: {message}"
                );
            }
            other => panic!("Expected CompressError::Encode, got: {other:?}"),
        }

        // Normal PNG passes the guard
        let small = sample_png(32, 32);
        assert!(check_png_decompressed_size_limit(&small, MAX_PNG_DECOMPRESSED_SIZE, "PNG").is_ok());
    }

    #[test]
    fn jpeg_dimension_guard_rejects_over_65535() {
        let too_wide = DynamicImage::ImageRgb8(ImageBuffer::new(65_536, 1));
        let err_w = encode_jpeg(&too_wide, 80).expect_err("width > 65535 must fail");
        match err_w {
            CompressError::Encode { format, message } => {
                assert_eq!(format, "JPEG");
                assert!(
                    message.contains("65535"),
                    "Expected clear 65535 error message, got: {message}"
                );
            }
            other => panic!("Expected CompressError::Encode, got: {other:?}"),
        }

        let too_tall = DynamicImage::ImageRgb8(ImageBuffer::new(1, 65_536));
        let err_h = encode_jpeg(&too_tall, 80).expect_err("height > 65535 must fail");
        match err_h {
            CompressError::Encode { format, message } => {
                assert_eq!(format, "JPEG");
                assert!(
                    message.contains("65535"),
                    "Expected clear 65535 error message, got: {message}"
                );
            }
            other => panic!("Expected CompressError::Encode, got: {other:?}"),
        }

        let valid = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(16, 16, Rgb([100, 150, 200])));
        let ok = encode_jpeg(&valid, 80).expect("valid dimensions must encode");
        assert!(ok.starts_with(&[0xFF, 0xD8, 0xFF]));
    }

    fn quadrant_png_with_exif_orientation(orientation: u16) -> Vec<u8> {
        // 40x20 image with distinct corner quadrants:
        // TL = Red, TR = Green, BL = Blue, BR = Yellow
        let img = ImageBuffer::from_fn(40, 20, |x, y| match (x < 20, y < 10) {
            (true, true) => Rgb([255u8, 0, 0]),
            (false, true) => Rgb([0u8, 255, 0]),
            (true, false) => Rgb([0u8, 0, 255]),
            (false, false) => Rgb([255u8, 255, 0]),
        });
        let mut raw_png = Vec::new();
        DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut raw_png), ImageFormat::Png)
            .unwrap();

        // Build minimal Big-Endian TIFF EXIF payload containing Tag 0x0112 (Orientation)
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"MM"); // Big-endian
        tiff.extend_from_slice(&42u16.to_be_bytes());
        tiff.extend_from_slice(&8u32.to_be_bytes()); // IFD0 offset
        tiff.extend_from_slice(&1u16.to_be_bytes()); // 1 entry
        tiff.extend_from_slice(&0x0112u16.to_be_bytes()); // Orientation tag
        tiff.extend_from_slice(&3u16.to_be_bytes()); // SHORT
        tiff.extend_from_slice(&1u32.to_be_bytes()); // count = 1
        tiff.extend_from_slice(&orientation.to_be_bytes());
        tiff.extend_from_slice(&0u16.to_be_bytes()); // padding
        tiff.extend_from_slice(&0u32.to_be_bytes()); // next IFD offset = 0

        // Insert `eXIf` chunk right after IHDR (offset 33: 8 sig + 25 IHDR chunk)
        let mut exif_chunk = Vec::with_capacity(12 + tiff.len());
        exif_chunk.extend_from_slice(&(tiff.len() as u32).to_be_bytes());
        exif_chunk.extend_from_slice(b"eXIf");
        exif_chunk.extend_from_slice(&tiff);
        let crc = crc32_ieee(&exif_chunk[4..]);
        exif_chunk.extend_from_slice(&crc.to_be_bytes());

        let mut out = Vec::with_capacity(raw_png.len() + exif_chunk.len());
        out.extend_from_slice(&raw_png[..33]);
        out.extend_from_slice(&exif_chunk);
        out.extend_from_slice(&raw_png[33..]);
        out
    }

    fn classify_corner(rgb: Rgb<u8>) -> char {
        let [r, g, b] = rgb.0;
        if r > 180 && g < 80 && b < 80 {
            'R'
        } else if r < 80 && g > 180 && b < 80 {
            'G'
        } else if r < 80 && g < 80 && b > 180 {
            'B'
        } else if r > 180 && g > 180 && b < 80 {
            'Y'
        } else {
            '?'
        }
    }

    fn corner_signature(img: &DynamicImage) -> (u32, u32, [char; 4]) {
        let rgb = img.to_rgb8();
        let (w, h) = rgb.dimensions();
        (
            w,
            h,
            [
                classify_corner(*rgb.get_pixel(4, 4)),
                classify_corner(*rgb.get_pixel(w - 5, 4)),
                classify_corner(*rgb.get_pixel(4, h - 5)),
                classify_corner(*rgb.get_pixel(w - 5, h - 5)),
            ],
        )
    }

    #[test]
    fn png_exif_orientation_rotates_all_eight_orientations() {
        let expected: [(u16, u32, u32, [char; 4]); 8] = [
            (1, 40, 20, ['R', 'G', 'B', 'Y']),
            (2, 40, 20, ['G', 'R', 'Y', 'B']),
            (3, 40, 20, ['Y', 'B', 'G', 'R']),
            (4, 40, 20, ['B', 'Y', 'R', 'G']),
            (5, 20, 40, ['R', 'B', 'G', 'Y']),
            (6, 20, 40, ['B', 'R', 'Y', 'G']),
            (7, 20, 40, ['Y', 'G', 'B', 'R']),
            (8, 20, 40, ['G', 'Y', 'R', 'B']),
        ];
        for (orient, ew, eh, ecorners) in expected {
            let png = quadrant_png_with_exif_orientation(orient);
            assert_eq!(
                read_exif_orientation(&png),
                orient as u32,
                "kamadak-exif must read PNG eXIf Orientation={orient}"
            );
            let decoded = decode_with_exif_orient(&png).unwrap();
            assert_eq!(
                corner_signature(&decoded),
                (ew, eh, ecorners),
                "wrong orientation transform for EXIF Orientation={orient}"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_heic_compression_preserves_exif_orientation() {
        use std::process::Command;

        let cases: [(u16, u32, u32, [char; 4]); 4] = [
            (1, 40, 20, ['R', 'G', 'B', 'Y']),
            (3, 40, 20, ['Y', 'B', 'G', 'R']),
            (6, 20, 40, ['B', 'R', 'Y', 'G']),
            (8, 20, 40, ['G', 'Y', 'R', 'B']),
        ];

        for (orient, ew, eh, ecorners) in cases {
            let png = quadrant_png_with_exif_orientation(orient);
            let tmp_dir = std::env::temp_dir();
            let pid = std::process::id();
            let src_png = tmp_dir.join(format!("rpic_test_heic_src_{pid}_{orient}.png"));
            let dst_heic = tmp_dir.join(format!("rpic_test_heic_{pid}_{orient}.heic"));
            std::fs::write(&src_png, &png).unwrap();

            let status = Command::new("sips")
                .args(["-s", "format", "heic"])
                .arg(&src_png)
                .arg("--out")
                .arg(&dst_heic)
                .output()
                .expect("sips must be available on macOS");
            assert!(
                status.status.success(),
                "sips PNG->HEIC failed: {}",
                String::from_utf8_lossy(&status.stderr)
            );
            let heic_bytes = std::fs::read(&dst_heic).unwrap();
            let _ = std::fs::remove_file(&src_png);
            let _ = std::fs::remove_file(&dst_heic);

            assert!(heic::is_heic_bytes(&heic_bytes));

            let opts = CompressOptions {
                target_format: TargetFormat::Webp,
                quality: 90,
                skip_if_larger: false,
                ..Default::default()
            };
            let (out, thumb) = compress_image_with_thumbnail(&heic_bytes, "heic", &opts, 20)
                .expect("HEIC compression should succeed");
            assert_eq!(
                (out.width, out.height),
                (ew, eh),
                "HEIC orient={orient} compressed dimensions wrong"
            );
            let decoded_out = image::load_from_memory(&out.bytes).unwrap();
            assert_eq!(
                corner_signature(&decoded_out),
                (ew, eh, ecorners),
                "HEIC orient={orient} compressed pixels rotated wrongly"
            );

            // Also verify thumbnail has the same upright orientation aspect ratio
            let thumb_bytes = thumb.expect("thumbnail should be produced for HEIC");
            let decoded_thumb = image::load_from_memory(&thumb_bytes).unwrap();
            assert_eq!(
                (decoded_thumb.width() > decoded_thumb.height()),
                (ew > eh),
                "HEIC orient={orient} thumbnail aspect ratio wrong"
            );
        }
    }

    #[test]
    fn rav1e_hdr_avif_420_sets_main_profile_and_subsampling_in_av1c() {
        let hdr_png = build_sample_hdr_png(64, 48);
        let hdr_info = detect_hdr_info(&hdr_png);
        let img = image::load_from_memory(&hdr_png).unwrap();

        let avif_420 =
            hdr::encode_hdr_avif_10bit_rav1e(&img, &hdr_info, 80, 10, HdrChroma::Yuv420).unwrap();
        let idx = avif_420
            .windows(4)
            .position(|w| w == b"av1C")
            .expect("4:2:0 HDR AVIF must contain av1C box");
        let seq_profile = (avif_420[idx + 5] >> 5) & 0x07;
        let subsampling_x = (avif_420[idx + 6] >> 3) & 0x01;
        let subsampling_y = (avif_420[idx + 6] >> 2) & 0x01;
        assert_eq!(seq_profile, 0, "4:2:0 10-bit AVIF must use Main profile (0)");
        assert_eq!(
            (subsampling_x, subsampling_y),
            (1, 1),
            "4:2:0 AVIF av1C must signal chroma_subsampling_x=1, y=1"
        );

        let avif_444 =
            hdr::encode_hdr_avif_10bit_rav1e(&img, &hdr_info, 80, 10, HdrChroma::Yuv444).unwrap();
        let idx444 = avif_444
            .windows(4)
            .position(|w| w == b"av1C")
            .expect("4:4:4 HDR AVIF must contain av1C box");
        let seq_profile_444 = (avif_444[idx444 + 5] >> 5) & 0x07;
        let sub_x_444 = (avif_444[idx444 + 6] >> 3) & 0x01;
        let sub_y_444 = (avif_444[idx444 + 6] >> 2) & 0x01;
        assert_eq!(seq_profile_444, 1, "4:4:4 10-bit AVIF must use High profile (1)");
        assert_eq!((sub_x_444, sub_y_444), (0, 0));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_imageio_encodes_sdr_rgba_and_10bit_hdr_avif() {
        assert!(
            macos_imageio::supports_avif_encode(),
            "macOS 14+ ImageIO should support public.avif encoding"
        );

        // 1) Transparent RGBA8 SDR AVIF
        let rgba = DynamicImage::ImageRgba8(ImageBuffer::from_fn(64, 48, |x, y| {
            let a = if x < 32 { 255u8 } else { 128u8 };
            Rgba([(x * 4) as u8, (y * 5) as u8, 180u8, a])
        }));
        let sdr_avif = macos_imageio::encode_avif_sdr(&rgba, 80, None).unwrap();
        assert!(heic::is_avif_bytes(&sdr_avif));
        assert!(sdr_avif.len() > 64);

        // 2) 10-bit BT.2020 PQ HDR AVIF
        let hdr_png = build_sample_hdr_png(96, 64);
        let hdr_info = detect_hdr_info(&hdr_png);
        let hdr_img = image::load_from_memory(&hdr_png).unwrap();
        let hdr_avif = macos_imageio::encode_avif_hdr_10bit(&hdr_img, &hdr_info, 80).unwrap();
        assert!(heic::is_avif_bytes(&hdr_avif));
        let out_hdr = detect_hdr_info(&hdr_avif);
        assert!(
            out_hdr.is_hdr,
            "macOS ImageIO 10-bit HDR AVIF must preserve nclx HDR signaling"
        );
    }
}
