//! Multi-format image compression, HDR detection & 10-bit HDR AVIF / HDR PNG preservation,
//! EXIF orientation correction, SIMD resizing, and local thumbnail generation for Rpic.

pub mod hdr;
pub mod icc;

use std::io::Cursor;

use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::gif::GifDecoder;
use image::{AnimationDecoder, DynamicImage, GenericImageView, ImageFormat, RgbaImage};
use ravif::{Encoder as AvifEncoder, Img};
use rgb::RGBA8;
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use hdr::{build_sample_hdr_png, detect_hdr_info, Cicp, HdrInfo, HdrMode};
pub use icc::{extract_icc_profile, mux_webp_with_icc};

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
}

fn default_true() -> bool {
    true
}
fn default_quality() -> u8 {
    80
}
fn default_avif_speed() -> u8 {
    6
}

impl Default for CompressOptions {
    fn default() -> Self {
        Self {
            enabled: true,
            target_format: TargetFormat::Webp,
            quality: 80,
            lossless_webp: false,
            avif_speed: 6,
            max_width: None,
            max_height: None,
            strip_exif: true,
            skip_if_larger: true,
            passthrough_animated_gif: true,
            passthrough_svg: true,
            hdr_mode: HdrMode::Preserve,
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
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return ("gif", "GIF", "image/gif");
    }
    if data.starts_with(b"BM") {
        return ("bmp", "BMP", "image/bmp");
    }
    if data.len() >= 12 && &data[4..8] == b"ftyp" {
        let brand = &data[8..12];
        if brand == b"avif" || brand == b"avis" {
            return ("avif", "AVIF", "image/avif");
        }
    }
    if is_svg_bytes(data, &ext_lower) {
        return ("svg", "SVG", "image/svg+xml");
    }
    match ext_lower.as_str() {
        "png" => ("png", "PNG", "image/png"),
        "jpg" | "jpeg" => ("jpg", "JPEG", "image/jpeg"),
        "webp" => ("webp", "WebP", "image/webp"),
        "avif" => ("avif", "AVIF", "image/avif"),
        "gif" => ("gif", "GIF", "image/gif"),
        "bmp" => ("bmp", "BMP", "image/bmp"),
        _ => ("bin", "Unknown", "application/octet-stream"),
    }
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
    if input.is_empty() {
        return Err(CompressError::EmptyInput);
    }

    let original_size = input.len();
    let (orig_ext, orig_label, orig_mime) = sniff_format(input, ext_hint);
    let hdr_info = detect_hdr_info(input);

    // SVG passthrough
    if orig_ext == "svg" && opts.passthrough_svg {
        return Ok(CompressedOutput {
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
        });
    }

    // Animated GIF passthrough
    if orig_ext == "gif" && opts.passthrough_animated_gif && is_animated_gif(input) {
        let (w, h) = image_dims::from_bytes(input).unwrap_or((0, 0));
        return Ok(CompressedOutput {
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
        });
    }

    // Compression disabled -> pass through while still reporting dimensions & HDR info
    if !opts.enabled {
        let (w, h) = image_dims::from_bytes(input).unwrap_or((0, 0));
        return Ok(CompressedOutput {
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
        });
    }

    // ---- Smart HDR Path ----
    if hdr_info.is_hdr && opts.hdr_mode != HdrMode::Sdr {
        // Explicit HDR passthrough mode: keep bit-for-bit original
        if opts.hdr_mode == HdrMode::Passthrough {
            let (w, h) = image_dims::from_bytes(input).unwrap_or((0, 0));
            return Ok(CompressedOutput {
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
            });
        }

        // Ultra HDR JPEG (Gain Map) or already-HDR AVIF: preserve Gain Map / 10-bit PQ container intact
        if hdr_info.has_gain_map || orig_ext == "avif" {
            let (w, h) = image_dims::from_bytes(input).unwrap_or((0, 0));
            return Ok(CompressedOutput {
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
            });
        }

        // HDR PNG (e.g. 16-bit BT.2020 PQ/HLG screenshot or Lightroom HDR PNG):
        if orig_ext == "png" {
            let want_png = matches!(opts.target_format, TargetFormat::Png | TargetFormat::Original);
            if want_png && opts.max_width.is_none() && opts.max_height.is_none() {
                let opt_bytes = hdr::optimize_hdr_png(input, opts.strip_exif)?;
                let (w, h) = image_dims::from_bytes(&opt_bytes).unwrap_or((0, 0));
                let use_orig = opts.skip_if_larger && opt_bytes.len() >= original_size;
                let final_bytes = if use_orig { input.to_vec() } else { opt_bytes };
                let final_len = final_bytes.len();
                return Ok(CompressedOutput {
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
                });
            }

            // Encode true 10-bit HDR AVIF (auto-upgrades WebP/JPEG targets so HDR is never crushed to SDR!)
            let mut img = decode_with_exif_orient(input)?;
            if let Some(resized) = maybe_resize_preserve_depth(&img, opts.max_width, opts.max_height)? {
                img = resized;
            }
            let (out_w, out_h) = img.dimensions();
            let avif_bytes = hdr::encode_hdr_avif_10bit(
                &img,
                &hdr_info,
                opts.quality.clamp(1, 100),
                opts.avif_speed.clamp(1, 10),
            )?;
            let out_len = avif_bytes.len();
            return Ok(CompressedOutput {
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
            });
        }
    }

    // ---- Standard SDR Compression Path ----
    let mut img = decode_with_exif_orient(input)?;
    let (orig_w, orig_h) = img.dimensions();

    let resized = maybe_resize(&img, opts.max_width, opts.max_height)?;
    let was_resized = resized.is_some();
    if let Some(new_img) = resized {
        img = new_img;
    }
    let (out_w, out_h) = img.dimensions();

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
    let icc_profile = if resolved_target == TargetFormat::Webp {
        extract_icc_profile(input)
    } else {
        None
    };
    let (encoded, out_ext, out_label, out_mime) = match resolved_target {
        TargetFormat::Webp => (
            encode_webp(&img, quality, opts.lossless_webp, icc_profile.as_deref())?,
            "webp",
            "WebP",
            "image/webp",
        ),
        TargetFormat::Avif => (
            encode_avif(&img, quality, opts.avif_speed.clamp(1, 10))?,
            "avif",
            "AVIF",
            "image/avif",
        ),
        TargetFormat::Jpeg => (
            encode_jpeg(&img, quality)?,
            "jpg",
            "JPEG",
            "image/jpeg",
        ),
        TargetFormat::Png => (
            encode_png(&img, opts.strip_exif)?,
            "png",
            "PNG",
            "image/png",
        ),
        TargetFormat::Original => unreachable!(),
    };

    let same_format = out_ext == orig_ext;
    let should_fallback = opts.skip_if_larger
        && !was_resized
        && encoded.len() >= original_size
        && (same_format || opts.target_format == TargetFormat::Original);

    if should_fallback {
        return Ok(CompressedOutput {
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
        });
    }

    let compressed_size = encoded.len();
    Ok(CompressedOutput {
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
    })
}

/// Generates a compact WebP thumbnail (max edge e.g. 320px) for fast offline Gallery previews.
pub fn generate_thumbnail(input: &[u8], max_edge: u32) -> Result<Vec<u8>, CompressError> {
    if input.is_empty() {
        return Err(CompressError::EmptyInput);
    }
    let icc = extract_icc_profile(input).filter(|p| p.len() <= 16 * 1024);
    let img = decode_with_exif_orient(input)?;
    let thumb = maybe_resize(&img, Some(max_edge), Some(max_edge))?.unwrap_or(img);
    encode_webp(&thumb, 76, false, icc.as_deref())
}

fn decode_with_exif_orient(input: &[u8]) -> Result<DynamicImage, CompressError> {
    let orientation = read_exif_orientation(input);
    let img = image::load_from_memory(input).map_err(|e| CompressError::Decode(e.to_string()))?;
    Ok(apply_exif_orientation(img, orientation))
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

fn maybe_resize(
    img: &DynamicImage,
    max_width: Option<u32>,
    max_height: Option<u32>,
) -> Result<Option<DynamicImage>, CompressError> {
    let (w, h) = img.dimensions();
    let Some((dst_w, dst_h)) = compute_target_dims(w, h, max_width, max_height) else {
        return Ok(None);
    };

    let src_rgba = img.to_rgba8();
    let src_img = DynamicImage::ImageRgba8(src_rgba);
    let mut dst_img = DynamicImage::ImageRgba8(RgbaImage::new(dst_w, dst_h));

    let mut resizer = Resizer::new();
    let resize_opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
    resizer
        .resize(&src_img, &mut dst_img, &resize_opts)
        .map_err(|e| CompressError::Resize(e.to_string()))?;

    Ok(Some(dst_img))
}

/// Resizes while preserving full 16-bit channel precision for HDR images.
fn maybe_resize_preserve_depth(
    img: &DynamicImage,
    max_width: Option<u32>,
    max_height: Option<u32>,
) -> Result<Option<DynamicImage>, CompressError> {
    let (w, h) = img.dimensions();
    let Some((dst_w, dst_h)) = compute_target_dims(w, h, max_width, max_height) else {
        return Ok(None);
    };
    let src_16 = DynamicImage::ImageRgba16(img.to_rgba16());
    let mut dst_16 = DynamicImage::ImageRgba16(image::ImageBuffer::new(dst_w, dst_h));

    let mut resizer = Resizer::new();
    let resize_opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
    resizer
        .resize(&src_16, &mut dst_16, &resize_opts)
        .map_err(|e| CompressError::Resize(e.to_string()))?;

    Ok(Some(dst_16))
}

fn encode_webp(
    img: &DynamicImage,
    quality: u8,
    lossless: bool,
    icc_profile: Option<&[u8]>,
) -> Result<Vec<u8>, CompressError> {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let encoder = webp::Encoder::from_rgba(&rgba, w, h);
    let mem = if lossless {
        encoder.encode_lossless()
    } else {
        encoder.encode(quality as f32)
    };
    let raw_webp = mem.to_vec();
    if let Some(icc) = icc_profile.filter(|p| !p.is_empty()) {
        mux_webp_with_icc(&raw_webp, icc, w, h)
    } else {
        Ok(raw_webp)
    }
}

fn encode_avif(img: &DynamicImage, quality: u8, speed: u8) -> Result<Vec<u8>, CompressError> {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let pixels: Vec<RGBA8> = rgba
        .chunks_exact(4)
        .map(|c| RGBA8::new(c[0], c[1], c[2], c[3]))
        .collect();
    let buf = Img::new(pixels.as_slice(), w as usize, h as usize);
    let encoded = AvifEncoder::new()
        .with_quality(quality as f32)
        .with_speed(speed)
        .encode_rgba(buf)
        .map_err(|e| CompressError::Encode {
            format: "AVIF",
            message: e.to_string(),
        })?;
    Ok(encoded.avif_file)
}

fn encode_jpeg(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, CompressError> {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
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
    let mut out = Vec::new();
    let mut encoder = jpeg_encoder::Encoder::new(&mut out, quality);
    encoder.set_progressive(true);
    encoder
        .encode(&rgb, w as u16, h as u16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| CompressError::Encode {
            format: "JPEG",
            message: e.to_string(),
        })?;
    Ok(out)
}

fn encode_png(img: &DynamicImage, strip_exif: bool) -> Result<Vec<u8>, CompressError> {
    let mut raw_png = Vec::new();
    img.write_to(&mut Cursor::new(&mut raw_png), ImageFormat::Png)
        .map_err(|e| CompressError::Encode {
            format: "PNG",
            message: e.to_string(),
        })?;

    let mut opt = oxipng::Options::from_preset(2);
    opt.strip = if strip_exif {
        oxipng::StripChunks::Safe
    } else {
        oxipng::StripChunks::None
    };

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
    use image::{ImageBuffer, Rgba};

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
}
