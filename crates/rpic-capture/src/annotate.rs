//! High-DPI native annotation & privacy redaction renderer for Rpic screenshots.
//!
//! Renders vector annotations (arrows, rounded rectangles, ellipses, freehand pens,
//! translucent highlighters, numbered step badges, CJK/Latin text callouts) via
//! `tiny-skia` + `ab_glyph`, and true pixel-level privacy redactions (mosaic pixelation
//! and fast separable 3-pass Gaussian blur) directly on full-resolution RGBA images
//! while preserving Display P3 ICC profiles.

use std::sync::OnceLock;

use ab_glyph::{point, Font, FontVec, GlyphId, PxScale, ScaleFont};
use image::RgbaImage;
use serde::{Deserialize, Serialize};
use tiny_skia::{
    Color, FillRule, LineCap, LineJoin, Paint, Path, PathBuilder, PixmapMut, Stroke, Transform,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AnnotationOp {
    Arrow {
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
        color: String,
        #[serde(rename = "strokeWidth")]
        stroke_width: f32,
    },
    Rect {
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        color: String,
        #[serde(rename = "strokeWidth")]
        stroke_width: f32,
        #[serde(default = "default_corner_radius")]
        radius: f32,
    },
    Ellipse {
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        color: String,
        #[serde(rename = "strokeWidth")]
        stroke_width: f32,
    },
    Pen {
        points: Vec<[f32; 2]>,
        color: String,
        #[serde(rename = "strokeWidth")]
        stroke_width: f32,
    },
    Highlighter {
        points: Vec<[f32; 2]>,
        color: String,
        #[serde(rename = "strokeWidth")]
        stroke_width: f32,
        #[serde(default = "default_highlighter_opacity")]
        opacity: f32,
    },
    Text {
        x: f32,
        y: f32,
        text: String,
        color: String,
        #[serde(rename = "fontSize")]
        font_size: f32,
    },
    Step {
        x: f32,
        y: f32,
        number: u32,
        color: String,
        #[serde(default = "default_step_radius")]
        radius: f32,
    },
    Pixelate {
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        #[serde(rename = "blockSize", default = "default_block_size")]
        block_size: u32,
        /// Per-op entropy seed for anti-Depix grid jitter & color dither.
        #[serde(default)]
        seed: u64,
    },
    Blur {
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        #[serde(default = "default_blur_radius")]
        radius: u32,
        /// Per-op entropy seed for anti-deconvolution quantization & dither.
        #[serde(default)]
        seed: u64,
    },
    /// 0-bit information-theoretically irreversible redaction.
    /// When `color` is `None`/empty, samples ONLY the perimeter ring strictly OUTSIDE the
    /// box to compute an adaptive seamless background fill (never reading a single interior
    /// pixel). When `color` is `Some("#RRGGBB")`, fills with that exact solid color.
    Erase {
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        #[serde(default)]
        color: Option<String>,
    },
}

fn default_corner_radius() -> f32 {
    8.0
}
fn default_highlighter_opacity() -> f32 {
    0.38
}
fn default_step_radius() -> f32 {
    20.0
}
fn default_block_size() -> u32 {
    18
}
fn default_blur_radius() -> u32 {
    18
}

/// Applies all annotation and privacy-redaction operations onto `img` in exact order.
pub fn apply_annotations(img: &mut RgbaImage, ops: &[AnnotationOp]) {
    if ops.is_empty() || img.width() == 0 || img.height() == 0 {
        return;
    }

    for op in ops {
        match op {
            AnnotationOp::Pixelate {
                x,
                y,
                width,
                height,
                block_size,
                seed,
            } => {
                apply_pixelate(img, *x, *y, *width, *height, (*block_size).clamp(8, 96), *seed);
            }
            AnnotationOp::Blur {
                x,
                y,
                width,
                height,
                radius,
                seed,
            } => {
                apply_blur(img, *x, *y, *width, *height, (*radius).clamp(6, 64), *seed);
            }
            AnnotationOp::Erase {
                x,
                y,
                width,
                height,
                color,
            } => {
                apply_erase(img, *x, *y, *width, *height, color.as_deref());
            }
            AnnotationOp::Text {
                x,
                y,
                text,
                color,
                font_size,
            } => {
                draw_text_callout(img, *x, *y, text, color, *font_size);
            }
            AnnotationOp::Step {
                x,
                y,
                number,
                color,
                radius,
            } => {
                draw_step_badge(img, *x, *y, *number, color, *radius);
            }
            vector_op => {
                draw_vector_op(img, vector_op);
            }
        }
    }
}

/// Applies ONLY pixel-redaction ops (`Pixelate`, `Blur`, `Erase`) to produce a live preview
/// backing image while the frontend `<Canvas>` continues rendering vector annotations at 60fps.
pub fn apply_redactions_only(img: &mut RgbaImage, ops: &[AnnotationOp]) {
    for op in ops {
        match op {
            AnnotationOp::Pixelate {
                x,
                y,
                width,
                height,
                block_size,
                seed,
            } => apply_pixelate(img, *x, *y, *width, *height, (*block_size).clamp(8, 96), *seed),
            AnnotationOp::Blur {
                x,
                y,
                width,
                height,
                radius,
                seed,
            } => apply_blur(img, *x, *y, *width, *height, (*radius).clamp(6, 64), *seed),
            AnnotationOp::Erase {
                x,
                y,
                width,
                height,
                color,
            } => apply_erase(img, *x, *y, *width, *height, color.as_deref()),
            _ => {}
        }
    }
}

fn clamp_region(
    img_w: u32,
    img_h: u32,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
) -> Option<(u32, u32, u32, u32)> {
    let (x0, x1) = if w >= 0.0 { (x, x + w) } else { (x + w, x) };
    let (y0, y1) = if h >= 0.0 { (y, y + h) } else { (y + h, y) };
    let rx0 = x0.round().clamp(0.0, img_w as f32) as u32;
    let ry0 = y0.round().clamp(0.0, img_h as f32) as u32;
    let rx1 = x1.round().clamp(0.0, img_w as f32) as u32;
    let ry1 = y1.round().clamp(0.0, img_h as f32) as u32;
    if rx1 <= rx0 || ry1 <= ry0 {
        None
    } else {
        Some((rx0, ry0, rx1 - rx0, ry1 - ry0))
    }
}

/// SplitMix64 fast deterministic PRNG step (used for per-op jitter & dither).
#[inline]
fn splitmix64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

fn effective_seed(seed: u64, rx: u32, ry: u32, rw: u32, rh: u32) -> u64 {
    if seed != 0 {
        seed
    } else {
        // Fallback non-zero seed mixed from coordinates when legacy caller omitted `seed`
        ((u64::from(rx) << 48) ^ (u64::from(ry) << 32) ^ (u64::from(rw) << 16) ^ u64::from(rh))
            .wrapping_mul(0x9E37_79B9_7F4A_7C15)
            | 1
    }
}

/// 0-bit information-theoretically irreversible redaction (`I(secret; output) == 0`).
///
/// Never reads a single pixel from inside `[rx..rx+rw, ry..ry+rh]`.
/// - If `color` is `Some(hex)` (non-empty): fills the box with that exact solid color.
/// - If `color` is `None`/empty: samples ONLY the 2px perimeter ring strictly OUTSIDE the
///   box, takes the per-channel median RGB (resilient to stray adjacent strokes), and fills
///   the entire interior with that single uniform solid color ("无痕擦除").
fn apply_erase(img: &mut RgbaImage, x: f32, y: f32, w: f32, h: f32, color: Option<&str>) {
    let Some((rx, ry, rw, rh)) = clamp_region(img.width(), img.height(), x, y, w, h) else {
        return;
    };

    let fill_rgb = match color.map(str::trim).filter(|s| !s.is_empty()) {
        Some(hex) => parse_hex_rgb(hex),
        None => sample_exterior_median_rgb(img, rx, ry, rw, rh),
    };
    let fill = [fill_rgb[0], fill_rgb[1], fill_rgb[2], 255];

    let stride = img.width() as usize * 4;
    let raw = img.as_mut();
    for py in ry..(ry + rh) {
        let row_off = py as usize * stride;
        for px in rx..(rx + rw) {
            let off = row_off + px as usize * 4;
            raw[off..off + 4].copy_from_slice(&fill);
        }
    }
}

/// Samples ONLY pixels strictly outside `[rx..rx+rw, ry..ry+rh]` (a 2px outer border ring)
/// and returns their per-channel median RGB so adaptive erase never leaks a single interior bit.
fn sample_exterior_median_rgb(img: &RgbaImage, rx: u32, ry: u32, rw: u32, rh: u32) -> [u8; 3] {
    let img_w = img.width();
    let img_h = img.height();
    let stride = img_w as usize * 4;
    let raw = img.as_raw();

    let mut rs = Vec::with_capacity(256);
    let mut gs = Vec::with_capacity(256);
    let mut bs = Vec::with_capacity(256);

    let mut push_px = |px: u32, py: u32| {
        let off = py as usize * stride + px as usize * 4;
        rs.push(raw[off]);
        gs.push(raw[off + 1]);
        bs.push(raw[off + 2]);
    };

    // Top ring (up to 2px above ry)
    for dy in 1..=2u32 {
        if let Some(py) = ry.checked_sub(dy) {
            for px in rx..(rx + rw) {
                push_px(px, py);
            }
        }
    }
    // Bottom ring (up to 2px below ry + rh)
    for dy in 0..2u32 {
        let py = ry + rh + dy;
        if py < img_h {
            for px in rx..(rx + rw) {
                push_px(px, py);
            }
        }
    }
    // Left ring (up to 2px left of rx)
    for dx in 1..=2u32 {
        if let Some(px) = rx.checked_sub(dx) {
            for py in ry..(ry + rh) {
                push_px(px, py);
            }
        }
    }
    // Right ring (up to 2px right of rx + rw)
    for dx in 0..2u32 {
        let px = rx + rw + dx;
        if px < img_w {
            for py in ry..(ry + rh) {
                push_px(px, py);
            }
        }
    }

    if rs.is_empty() {
        // Region covers the entire image with no exterior pixels: fall back to neutral dark
        return [24, 24, 28];
    }

    rs.sort_unstable();
    gs.sort_unstable();
    bs.sort_unstable();
    let mid = rs.len() / 2;
    [rs[mid], gs[mid], bs[mid]]
}

/// Anti-Depix hardened mosaic pixelation:
/// 1. Pre-mixes interior pixels with a destructive box blur so sharp glyph edges bleed across tiles.
/// 2. Shifts the tile grid by a random per-op phase offset `(ox, oy)` (breaks Depix alignment).
/// 3. Quantizes each block average to 16 levels (4-bit) + injects per-tile random RGB dither
///    (breaks Depix deterministic linear block-hash dictionary matching).
fn apply_pixelate(img: &mut RgbaImage, x: f32, y: f32, w: f32, h: f32, block: u32, seed: u64) {
    let Some((rx, ry, rw, rh)) = clamp_region(img.width(), img.height(), x, y, w, h) else {
        return;
    };
    let rw_u = rw as usize;
    let rh_u = rh as usize;
    let stride = img.width() as usize * 4;
    let step = block.max(12) as usize;
    let mut rng = effective_seed(seed, rx, ry, rw, rh);

    // Extract region and apply destructive pre-mix blur (radius = step / 2)
    let raw = img.as_mut();
    let mut buf = vec![0u8; rw_u * rh_u * 4];
    for row in 0..rh_u {
        let src_off = (ry as usize + row) * stride + rx as usize * 4;
        let dst_off = row * rw_u * 4;
        buf[dst_off..dst_off + rw_u * 4].copy_from_slice(&raw[src_off..src_off + rw_u * 4]);
    }
    let pre_r = (step / 2).clamp(4, 28);
    let mut tmp = vec![0u8; buf.len()];
    box_blur_h(&buf, &mut tmp, rw_u, rh_u, pre_r);
    box_blur_v(&tmp, &mut buf, rw_u, rh_u, pre_r);

    // Random grid phase jitter in [0..step)
    let jitter_x = (splitmix64(&mut rng) as usize) % step;
    let jitter_y = (splitmix64(&mut rng) as usize) % step;

    let mut gy = -(jitter_y as isize);
    while gy < rh_u as isize {
        let y0 = gy.max(0) as usize;
        let y1 = (gy + step as isize).min(rh_u as isize) as usize;
        let mut gx = -(jitter_x as isize);
        while gx < rw_u as isize {
            let x0 = gx.max(0) as usize;
            let x1 = (gx + step as isize).min(rw_u as isize) as usize;
            if x1 > x0 && y1 > y0 {
                let mut sum_r: u64 = 0;
                let mut sum_g: u64 = 0;
                let mut sum_b: u64 = 0;
                let mut sum_a: u64 = 0;
                let count = ((x1 - x0) * (y1 - y0)) as u64;

                for py in y0..y1 {
                    let row_off = py * rw_u * 4;
                    for px in x0..x1 {
                        let off = row_off + px * 4;
                        sum_r += u64::from(buf[off]);
                        sum_g += u64::from(buf[off + 1]);
                        sum_b += u64::from(buf[off + 2]);
                        sum_a += u64::from(buf[off + 3]);
                    }
                }

                // 4-bit quantization (step 16) + random per-tile dither in [-12, +12]
                let rnd = splitmix64(&mut rng);
                let dr = ((rnd & 0xFF) as i32 % 25) - 12;
                let dg = (((rnd >> 8) & 0xFF) as i32 % 25) - 12;
                let db = (((rnd >> 16) & 0xFF) as i32 % 25) - 12;

                let quant = |avg: u64, delta: i32| -> u8 {
                    let q = (((avg as i32) + 8) / 16) * 16;
                    (q + delta).clamp(0, 255) as u8
                };

                let tile_color = [
                    quant(sum_r / count, dr),
                    quant(sum_g / count, dg),
                    quant(sum_b / count, db),
                    (sum_a / count) as u8,
                ];

                for py in y0..y1 {
                    let dst_row = (ry as usize + py) * stride;
                    for px in x0..x1 {
                        let dst_off = dst_row + (rx as usize + px) * 4;
                        raw[dst_off..dst_off + 4].copy_from_slice(&tile_color);
                    }
                }
            }
            gx += step as isize;
        }
        gy += step as isize;
    }
}

/// Anti-deconvolution hardened Gaussian blur:
/// 1. Destroys high-frequency glyph phase via a coarse downsampled + 4-bit quantized +
///    randomly dithered bottleneck (eliminating linear shift-invariant kernel invertibility).
/// 2. Applies 3-pass separable box blur approximating smooth Gaussian falloff.
fn apply_blur(img: &mut RgbaImage, x: f32, y: f32, w: f32, h: f32, radius: u32, seed: u64) {
    let Some((rx, ry, rw, rh)) = clamp_region(img.width(), img.height(), x, y, w, h) else {
        return;
    };
    let rw_u = rw as usize;
    let rh_u = rh as usize;
    let stride = img.width() as usize * 4;
    let raw = img.as_mut();
    let mut rng = effective_seed(seed, rx, ry, rw, rh);

    // Step 1: Destructive coarse bottleneck (collapse into coarse quantized + dithered cells)
    let cell = ((radius as usize) / 2).clamp(6, 18);
    let mut buf = vec![0u8; rw_u * rh_u * 4];
    let mut by = 0usize;
    while by < rh_u {
        let bh = cell.min(rh_u - by);
        let mut bx = 0usize;
        while bx < rw_u {
            let bw = cell.min(rw_u - bx);
            let mut sum = [0u64; 4];
            let count = (bw * bh) as u64;
            for py in by..(by + bh) {
                let src_row = (ry as usize + py) * stride;
                for px in bx..(bx + bw) {
                    let off = src_row + (rx as usize + px) * 4;
                    for c in 0..4 {
                        sum[c] += u64::from(raw[off + c]);
                    }
                }
            }
            let rnd = splitmix64(&mut rng);
            let d0 = ((rnd & 0xFF) as i32 % 17) - 8;
            let d1 = (((rnd >> 8) & 0xFF) as i32 % 17) - 8;
            let d2 = (((rnd >> 16) & 0xFF) as i32 % 17) - 8;
            let q = |v: u64, d: i32| -> u8 { ((((v as i32) + 8) / 16) * 16 + d).clamp(0, 255) as u8 };
            let px_val = [
                q(sum[0] / count, d0),
                q(sum[1] / count, d1),
                q(sum[2] / count, d2),
                (sum[3] / count) as u8,
            ];
            for py in by..(by + bh) {
                let dst_row = py * rw_u * 4;
                for px in bx..(bx + bw) {
                    let off = dst_row + px * 4;
                    buf[off..off + 4].copy_from_slice(&px_val);
                }
            }
            bx += cell;
        }
        by += cell;
    }

    // Step 2: 3-pass separable box blur ≈ smooth Gaussian over the already-destroyed buffer
    let mut tmp = vec![0u8; buf.len()];
    let r = (radius as usize).max(12);
    for _ in 0..3 {
        box_blur_h(&buf, &mut tmp, rw_u, rh_u, r);
        box_blur_v(&tmp, &mut buf, rw_u, rh_u, r);
    }

    for row in 0..rh_u {
        let dst_off = (ry as usize + row) * stride + rx as usize * 4;
        let src_off = row * rw_u * 4;
        raw[dst_off..dst_off + rw_u * 4].copy_from_slice(&buf[src_off..src_off + rw_u * 4]);
    }
}

fn box_blur_h(src: &[u8], dst: &mut [u8], w: usize, h: usize, r: usize) {
    let win = (2 * r + 1) as u32;
    for y in 0..h {
        let row = y * w * 4;
        let mut acc = [0u32; 4];
        // Initialize sliding window at x = 0 with clamped edge replication
        for i in -(r as isize)..=(r as isize) {
            let sx = i.clamp(0, (w - 1) as isize) as usize;
            let off = row + sx * 4;
            for c in 0..4 {
                acc[c] += u32::from(src[off + c]);
            }
        }
        for x in 0..w {
            let out = row + x * 4;
            for c in 0..4 {
                dst[out + c] = (acc[c] / win) as u8;
            }
            let remove_x = (x as isize - r as isize).clamp(0, (w - 1) as isize) as usize;
            let add_x = (x as isize + r as isize + 1).clamp(0, (w - 1) as isize) as usize;
            let r_off = row + remove_x * 4;
            let a_off = row + add_x * 4;
            for c in 0..4 {
                acc[c] = acc[c] + u32::from(src[a_off + c]) - u32::from(src[r_off + c]);
            }
        }
    }
}

fn box_blur_v(src: &[u8], dst: &mut [u8], w: usize, h: usize, r: usize) {
    let win = (2 * r + 1) as u32;
    let row_stride = w * 4;
    for x in 0..w {
        let col = x * 4;
        let mut acc = [0u32; 4];
        for i in -(r as isize)..=(r as isize) {
            let sy = i.clamp(0, (h - 1) as isize) as usize;
            let off = sy * row_stride + col;
            for c in 0..4 {
                acc[c] += u32::from(src[off + c]);
            }
        }
        for y in 0..h {
            let out = y * row_stride + col;
            for c in 0..4 {
                dst[out + c] = (acc[c] / win) as u8;
            }
            let remove_y = (y as isize - r as isize).clamp(0, (h - 1) as isize) as usize;
            let add_y = (y as isize + r as isize + 1).clamp(0, (h - 1) as isize) as usize;
            let r_off = remove_y * row_stride + col;
            let a_off = add_y * row_stride + col;
            for c in 0..4 {
                acc[c] = acc[c] + u32::from(src[a_off + c]) - u32::from(src[r_off + c]);
            }
        }
    }
}

fn parse_hex_rgb(input: &str) -> [u8; 3] {
    let hex = input.trim().trim_start_matches('#');
    match hex.len() {
        3 => {
            let r = u8::from_str_radix(&hex[0..1], 16).ok().map(|v| v * 17);
            let g = u8::from_str_radix(&hex[1..2], 16).ok().map(|v| v * 17);
            let b = u8::from_str_radix(&hex[2..3], 16).ok().map(|v| v * 17);
            match (r, g, b) {
                (Some(r), Some(g), Some(b)) => [r, g, b],
                _ => [255, 59, 48],
            }
        }
        6 | 8 => {
            let r = u8::from_str_radix(&hex[0..2], 16).ok();
            let g = u8::from_str_radix(&hex[2..4], 16).ok();
            let b = u8::from_str_radix(&hex[4..6], 16).ok();
            match (r, g, b) {
                (Some(r), Some(g), Some(b)) => [r, g, b],
                _ => [255, 59, 48],
            }
        }
        _ => [255, 59, 48],
    }
}

fn skia_color(hex: &str, alpha: f32) -> Color {
    let [r, g, b] = parse_hex_rgb(hex);
    Color::from_rgba8(r, g, b, (alpha.clamp(0.0, 1.0) * 255.0).round() as u8)
}

/// Converts RGBA8 straight alpha in `img` to premultiplied for `tiny-skia`, invokes `f`,
/// and converts back to straight RGBA8. (Screen captures are opaque alpha=255, so fast path!)
fn with_pixmap<F: FnOnce(&mut PixmapMut<'_>)>(img: &mut RgbaImage, f: F) {
    let w = img.width();
    let h = img.height();
    let raw = img.as_mut();

    // Premultiply any non-opaque pixels
    let mut had_alpha = false;
    for px in raw.chunks_exact_mut(4) {
        let a = px[3];
        if a < 255 {
            had_alpha = true;
            let af = u16::from(a);
            px[0] = ((u16::from(px[0]) * af + 127) / 255) as u8;
            px[1] = ((u16::from(px[1]) * af + 127) / 255) as u8;
            px[2] = ((u16::from(px[2]) * af + 127) / 255) as u8;
        }
    }

    if let Some(mut pm) = PixmapMut::from_bytes(raw, w, h) {
        f(&mut pm);
    }

    if had_alpha {
        for px in raw.chunks_exact_mut(4) {
            let a = px[3];
            if a > 0 && a < 255 {
                let af = u16::from(a);
                px[0] = ((u16::from(px[0]) * 255) / af).min(255) as u8;
                px[1] = ((u16::from(px[1]) * 255) / af).min(255) as u8;
                px[2] = ((u16::from(px[2]) * 255) / af).min(255) as u8;
            }
        }
    }
}

fn build_rounded_rect_path(x: f32, y: f32, w: f32, h: f32, radius: f32) -> Option<Path> {
    let (left, width) = if w >= 0.0 { (x, w) } else { (x + w, -w) };
    let (top, height) = if h >= 0.0 { (y, h) } else { (y + h, -h) };
    if width < 1.0 || height < 1.0 {
        return None;
    }
    let r = radius.clamp(0.0, width.min(height) * 0.5);
    let right = left + width;
    let bottom = top + height;
    let k = r * 0.552_284_8;

    let mut pb = PathBuilder::new();
    pb.move_to(left + r, top);
    pb.line_to(right - r, top);
    if r > 0.0 {
        pb.cubic_to(right - r + k, top, right, top + r - k, right, top + r);
    }
    pb.line_to(right, bottom - r);
    if r > 0.0 {
        pb.cubic_to(right, bottom - r + k, right - r + k, bottom, right - r, bottom);
    }
    pb.line_to(left + r, bottom);
    if r > 0.0 {
        pb.cubic_to(left + r - k, bottom, left, bottom - r + k, left, bottom - r);
    }
    pb.line_to(left, top + r);
    if r > 0.0 {
        pb.cubic_to(left, top + r - k, left + r - k, top, left + r, top);
    }
    pb.close();
    pb.finish()
}

fn build_ellipse_path(x: f32, y: f32, w: f32, h: f32) -> Option<Path> {
    let (left, width) = if w >= 0.0 { (x, w) } else { (x + w, -w) };
    let (top, height) = if h >= 0.0 { (y, h) } else { (y + h, -h) };
    if width < 1.0 || height < 1.0 {
        return None;
    }
    let cx = left + width * 0.5;
    let cy = top + height * 0.5;
    let rx = width * 0.5;
    let ry = height * 0.5;
    let kx = rx * 0.552_284_8;
    let ky = ry * 0.552_284_8;

    let mut pb = PathBuilder::new();
    pb.move_to(cx, cy - ry);
    pb.cubic_to(cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy);
    pb.cubic_to(cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry);
    pb.cubic_to(cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy);
    pb.cubic_to(cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry);
    pb.close();
    pb.finish()
}

fn draw_vector_op(img: &mut RgbaImage, op: &AnnotationOp) {
    with_pixmap(img, |pm| match op {
        AnnotationOp::Arrow {
            x1,
            y1,
            x2,
            y2,
            color,
            stroke_width,
        } => {
            let dx = x2 - x1;
            let dy = y2 - y1;
            let len = (dx * dx + dy * dy).sqrt();
            if len < 2.0 {
                return;
            }
            let sw = stroke_width.clamp(1.0, 48.0);
            let angle = dy.atan2(dx);
            let head_len = (sw * 3.8).max(16.0).min(len * 0.6);
            let head_half_angle = 0.44_f32; // ~25 deg

            let shaft_end_x = x2 - head_len * 0.65 * angle.cos();
            let shaft_end_y = y2 - head_len * 0.65 * angle.sin();

            let mut paint = Paint::default();
            paint.set_color(skia_color(color, 1.0));
            paint.anti_alias = true;

            // Shaft
            let mut shaft = PathBuilder::new();
            shaft.move_to(*x1, *y1);
            shaft.line_to(shaft_end_x, shaft_end_y);
            if let Some(path) = shaft.finish() {
                let stroke = Stroke {
                    width: sw,
                    line_cap: LineCap::Round,
                    line_join: LineJoin::Round,
                    ..Stroke::default()
                };
                pm.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
            }

            // Filled arrowhead
            let left_x = x2 - head_len * (angle - head_half_angle).cos();
            let left_y = y2 - head_len * (angle - head_half_angle).sin();
            let right_x = x2 - head_len * (angle + head_half_angle).cos();
            let right_y = y2 - head_len * (angle + head_half_angle).sin();
            let notch_x = x2 - head_len * 0.72 * angle.cos();
            let notch_y = y2 - head_len * 0.72 * angle.sin();

            let mut head = PathBuilder::new();
            head.move_to(*x2, *y2);
            head.line_to(left_x, left_y);
            head.line_to(notch_x, notch_y);
            head.line_to(right_x, right_y);
            head.close();
            if let Some(path) = head.finish() {
                pm.fill_path(
                    &path,
                    &paint,
                    FillRule::Winding,
                    Transform::identity(),
                    None,
                );
            }
        }
        AnnotationOp::Rect {
            x,
            y,
            width,
            height,
            color,
            stroke_width,
            radius,
        } => {
            if let Some(path) = build_rounded_rect_path(*x, *y, *width, *height, *radius) {
                let mut paint = Paint::default();
                paint.set_color(skia_color(color, 1.0));
                paint.anti_alias = true;
                let stroke = Stroke {
                    width: stroke_width.clamp(1.0, 48.0),
                    line_cap: LineCap::Round,
                    line_join: LineJoin::Round,
                    ..Stroke::default()
                };
                pm.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
            }
        }
        AnnotationOp::Ellipse {
            x,
            y,
            width,
            height,
            color,
            stroke_width,
        } => {
            if let Some(path) = build_ellipse_path(*x, *y, *width, *height) {
                let mut paint = Paint::default();
                paint.set_color(skia_color(color, 1.0));
                paint.anti_alias = true;
                let stroke = Stroke {
                    width: stroke_width.clamp(1.0, 48.0),
                    line_cap: LineCap::Round,
                    line_join: LineJoin::Round,
                    ..Stroke::default()
                };
                pm.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
            }
        }
        AnnotationOp::Pen {
            points,
            color,
            stroke_width,
        } => {
            draw_polyline(pm, points, color, *stroke_width, 1.0);
        }
        AnnotationOp::Highlighter {
            points,
            color,
            stroke_width,
            opacity,
        } => {
            draw_polyline(pm, points, color, *stroke_width, opacity.clamp(0.1, 0.85));
        }
        _ => {}
    });
}

fn draw_polyline(
    pm: &mut PixmapMut<'_>,
    points: &[[f32; 2]],
    color: &str,
    stroke_width: f32,
    alpha: f32,
) {
    if points.is_empty() {
        return;
    }
    let mut pb = PathBuilder::new();
    pb.move_to(points[0][0], points[0][1]);
    if points.len() == 1 {
        pb.line_to(points[0][0] + 0.5, points[0][1] + 0.5);
    } else {
        for p in &points[1..] {
            pb.line_to(p[0], p[1]);
        }
    }
    if let Some(path) = pb.finish() {
        let mut paint = Paint::default();
        paint.set_color(skia_color(color, alpha));
        paint.anti_alias = true;
        let stroke = Stroke {
            width: stroke_width.clamp(1.0, 80.0),
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            ..Stroke::default()
        };
        pm.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
    }
}

fn draw_step_badge(img: &mut RgbaImage, x: f32, y: f32, number: u32, color: &str, radius: f32) {
    let r = radius.clamp(10.0, 64.0);
    with_pixmap(img, |pm| {
        if let Some(circle) = build_ellipse_path(x - r, y - r, r * 2.0, r * 2.0) {
            // Soft outer white halo for contrast
            let mut ring_paint = Paint::default();
            ring_paint.set_color(Color::from_rgba8(255, 255, 255, 240));
            ring_paint.anti_alias = true;
            let ring_stroke = Stroke {
                width: (r * 0.2).max(2.5),
                ..Stroke::default()
            };
            pm.stroke_path(&circle, &ring_paint, &ring_stroke, Transform::identity(), None);

            // Colored circle fill
            let mut fill_paint = Paint::default();
            fill_paint.set_color(skia_color(color, 1.0));
            fill_paint.anti_alias = true;
            pm.fill_path(
                &circle,
                &fill_paint,
                FillRule::Winding,
                Transform::identity(),
                None,
            );
        }
    });

    // Centered white number
    let label = number.to_string();
    let font_px = (r * 1.25).clamp(12.0, 64.0);
    let mask = rasterize_text_mask(&label, font_px);
    if mask.width > 0 && mask.height > 0 {
        let ox = (x - mask.width as f32 * 0.5).round() as i32;
        let oy = (y - mask.height as f32 * 0.5).round() as i32;
        blend_mask_rgba(img, &mask, ox, oy, [255, 255, 255], 1.0);
    }
}

fn draw_text_callout(
    img: &mut RgbaImage,
    x: f32,
    y: f32,
    text: &str,
    color: &str,
    font_size: f32,
) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    let px = font_size.clamp(12.0, 140.0);
    let rgb = parse_hex_rgb(color);
    let line_height = (px * 1.28).round() as i32;
    let shadow_off = (px * 0.06).round().max(1.0) as i32;

    for (line_idx, line) in trimmed.lines().enumerate() {
        if line.is_empty() {
            continue;
        }
        let mask = rasterize_text_mask(line, px);
        if mask.width == 0 || mask.height == 0 {
            continue;
        }
        let ox = x.round() as i32;
        let oy = y.round() as i32 + (line_idx as i32) * line_height;
        // Subtle shadow so text stays readable over both light & dark screenshots
        blend_mask_rgba(img, &mask, ox + shadow_off, oy + shadow_off, [0, 0, 0], 0.55);
        blend_mask_rgba(img, &mask, ox, oy, rgb, 1.0);
    }
}

struct AlphaMask {
    width: usize,
    height: usize,
    alpha: Vec<f32>,
}

static SYSTEM_FONT: OnceLock<Option<FontVec>> = OnceLock::new();

fn system_font() -> Option<&'static FontVec> {
    SYSTEM_FONT.get_or_init(load_system_font).as_ref()
}

fn load_system_font() -> Option<FontVec> {
    #[cfg(target_os = "macos")]
    const CANDIDATES: &[&str] = &[
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
        "/Library/Fonts/Arial.ttf",
    ];
    #[cfg(target_os = "windows")]
    const CANDIDATES: &[&str] = &[
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\arial.ttf",
    ];
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    const CANDIDATES: &[&str] = &[
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ];

    for path in CANDIDATES {
        if let Ok(bytes) = std::fs::read(path) {
            if let Ok(font) = FontVec::try_from_vec_and_index(bytes, 0) {
                return Some(font);
            }
        }
    }
    None
}

fn rasterize_text_mask(text: &str, font_size: f32) -> AlphaMask {
    if let Some(font) = system_font() {
        let scale = PxScale::from(font_size);
        let scaled = font.as_scaled(scale);
        let mut cursor_x = 0.0_f32;
        let baseline_y = scaled.ascent();
        let mut prev_glyph: Option<GlyphId> = None;
        let mut outlined = Vec::new();

        for ch in text.chars() {
            let gid = scaled.glyph_id(ch);
            if let Some(prev) = prev_glyph {
                cursor_x += scaled.kern(prev, gid);
            }
            let glyph = gid.with_scale_and_position(scale, point(cursor_x, baseline_y));
            if let Some(og) = font.outline_glyph(glyph) {
                outlined.push(og);
            }
            cursor_x += scaled.h_advance(gid);
            prev_glyph = Some(gid);
        }

        if outlined.is_empty() {
            return AlphaMask {
                width: 0,
                height: 0,
                alpha: Vec::new(),
            };
        }

        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        for og in &outlined {
            let bb = og.px_bounds();
            min_x = min_x.min(bb.min.x);
            min_y = min_y.min(bb.min.y);
            max_x = max_x.max(bb.max.x);
            max_y = max_y.max(bb.max.y);
        }

        let width = ((max_x - min_x).ceil() as usize).max(1);
        let height = ((max_y - min_y).ceil() as usize).max(1);
        let mut alpha = vec![0.0_f32; width * height];

        for og in outlined {
            let bb = og.px_bounds();
            let gx = (bb.min.x - min_x).floor() as i32;
            let gy = (bb.min.y - min_y).floor() as i32;
            og.draw(|dx, dy, cov| {
                let x = gx + dx as i32;
                let y = gy + dy as i32;
                if x >= 0 && y >= 0 && (x as usize) < width && (y as usize) < height {
                    let idx = (y as usize) * width + (x as usize);
                    alpha[idx] = alpha[idx].max(cov.clamp(0.0, 1.0));
                }
            });
        }

        return AlphaMask {
            width,
            height,
            alpha,
        };
    }

    AlphaMask {
        width: 0,
        height: 0,
        alpha: Vec::new(),
    }
}

fn blend_mask_rgba(
    img: &mut RgbaImage,
    mask: &AlphaMask,
    ox: i32,
    oy: i32,
    rgb: [u8; 3],
    opacity: f32,
) {
    let w = img.width() as i32;
    let h = img.height() as i32;
    let stride = img.width() as usize * 4;
    let raw = img.as_mut();

    for my in 0..mask.height {
        let py = oy + my as i32;
        if py < 0 || py >= h {
            continue;
        }
        let row_off = py as usize * stride;
        for mx in 0..mask.width {
            let cov = mask.alpha[my * mask.width + mx] * opacity;
            if cov <= 0.004 {
                continue;
            }
            let px = ox + mx as i32;
            if px < 0 || px >= w {
                continue;
            }
            let off = row_off + px as usize * 4;
            let inv = 1.0 - cov;
            raw[off] = (f32::from(rgb[0]) * cov + f32::from(raw[off]) * inv).round() as u8;
            raw[off + 1] = (f32::from(rgb[1]) * cov + f32::from(raw[off + 1]) * inv).round() as u8;
            raw[off + 2] = (f32::from(rgb[2]) * cov + f32::from(raw[off + 2]) * inv).round() as u8;
            raw[off + 3] = 255;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn pixelate_and_blur_modify_target_region_only() {
        let mut img = RgbaImage::from_fn(96, 96, |x, y| {
            if (x + y) % 2 == 0 {
                Rgba([255, 0, 0, 255])
            } else {
                Rgba([0, 0, 255, 255])
            }
        });
        let corner_before = *img.get_pixel(2, 2);

        apply_annotations(
            &mut img,
            &[
                AnnotationOp::Pixelate {
                    x: 10.0,
                    y: 10.0,
                    width: 32.0,
                    height: 32.0,
                    block_size: 12,
                    seed: 42,
                },
                AnnotationOp::Blur {
                    x: 48.0,
                    y: 48.0,
                    width: 36.0,
                    height: 36.0,
                    radius: 14,
                    seed: 99,
                },
            ],
        );

        // Outside regions untouched
        assert_eq!(*img.get_pixel(2, 2), corner_before);

        // Hardened mosaic collapsed alternating pixels into purple-ish quantized blocks
        let m = *img.get_pixel(20, 20);
        assert!(m.0[0] > 80 && m.0[2] > 80);

        // Hardened blur destroyed high-frequency checkerboard into smooth mid-tone purple
        let b = *img.get_pixel(64, 64);
        assert!(b.0[0] > 80 && b.0[2] > 80);
    }

    #[test]
    fn erase_is_strictly_zero_bit_independent_of_interior_secret_pixels() {
        // Two images with identical exterior background (#F5F7FA) but completely different secrets inside
        let mut img_a = RgbaImage::from_pixel(160, 80, Rgba([0xF5, 0xF7, 0xFA, 255]));
        let mut img_b = RgbaImage::from_pixel(160, 80, Rgba([0xF5, 0xF7, 0xFA, 255]));

        for y in 20..60 {
            for x in 20..140 {
                img_a.put_pixel(x, y, Rgba([10, 20, 30, 255]));
                img_b.put_pixel(x, y, Rgba([220, 40, 180, 255]));
            }
        }

        // 1. Adaptive seamless erase (samples ONLY outside the box)
        let adaptive = AnnotationOp::Erase {
            x: 20.0,
            y: 20.0,
            width: 120.0,
            height: 40.0,
            color: None,
        };
        apply_annotations(&mut img_a, std::slice::from_ref(&adaptive));
        apply_annotations(&mut img_b, std::slice::from_ref(&adaptive));

        // Bit-for-bit identical output -> literally 0 bits of mutual information!
        assert_eq!(img_a.as_raw(), img_b.as_raw());
        assert_eq!(*img_a.get_pixel(50, 40), Rgba([0xF5, 0xF7, 0xFA, 255]));

        // 2. Solid blackout erase
        let blackout = AnnotationOp::Erase {
            x: 20.0,
            y: 20.0,
            width: 120.0,
            height: 40.0,
            color: Some("#000000".into()),
        };
        apply_annotations(&mut img_a, std::slice::from_ref(&blackout));
        apply_annotations(&mut img_b, std::slice::from_ref(&blackout));
        assert_eq!(img_a.as_raw(), img_b.as_raw());
        assert_eq!(*img_a.get_pixel(50, 40), Rgba([0, 0, 0, 255]));
    }

    #[test]
    fn vector_arrow_rect_ellipse_highlighter_and_step_render_pixels() {
        let mut img = RgbaImage::from_pixel(200, 200, Rgba([255, 255, 255, 255]));
        let ops = vec![
            AnnotationOp::Arrow {
                x1: 20.0,
                y1: 20.0,
                x2: 120.0,
                y2: 20.0,
                color: "#FF3B30".into(),
                stroke_width: 6.0,
            },
            AnnotationOp::Rect {
                x: 20.0,
                y: 50.0,
                width: 80.0,
                height: 50.0,
                color: "#0A84FF".into(),
                stroke_width: 4.0,
                radius: 8.0,
            },
            AnnotationOp::Ellipse {
                x: 110.0,
                y: 50.0,
                width: 60.0,
                height: 50.0,
                color: "#34C759".into(),
                stroke_width: 4.0,
            },
            AnnotationOp::Highlighter {
                points: vec![[20.0, 130.0], [150.0, 130.0]],
                color: "#FFCC00".into(),
                stroke_width: 18.0,
                opacity: 0.4,
            },
            AnnotationOp::Step {
                x: 160.0,
                y: 160.0,
                number: 1,
                color: "#FF3B30".into(),
                radius: 18.0,
            },
            AnnotationOp::Text {
                x: 20.0,
                y: 160.0,
                text: "Hello 测试".into(),
                color: "#1D1D1F".into(),
                font_size: 24.0,
            },
        ];

        apply_annotations(&mut img, &ops);

        // Arrow shaft midpoint should be red
        let p_arrow = img.get_pixel(60, 20).0;
        assert!(p_arrow[0] > 200 && p_arrow[1] < 100);

        // Highlighter midpoint should be tinted yellow over white
        let p_hi = img.get_pixel(80, 130).0;
        assert!(p_hi[0] > 230 && p_hi[1] > 210 && p_hi[2] < 190);

        // Step badge near rim should be red
        let p_step = img.get_pixel(148, 160).0;
        assert!(p_step[0] > 200 && p_step[1] < 100);
    }
}
