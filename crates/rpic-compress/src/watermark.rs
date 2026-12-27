//! Pure-Rust text watermark renderer with system TrueType/TTC font support (`ab_glyph`),
//! built-in scalable bitmap ASCII fallback for headless/minimal environments,
//! subtle dark drop-shadow compositing, and 8-bit / 16-bit HDR pixel preservation.

use std::sync::OnceLock;

use ab_glyph::{point, Font, FontVec, GlyphId, PxScale, ScaleFont};
use image::{DynamicImage, GenericImageView, ImageBuffer, Rgba};
use serde::{Deserialize, Serialize};

/// Placement anchor for text watermarks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WatermarkPosition {
    #[default]
    #[serde(alias = "bottom-right", alias = "bottom_right")]
    BottomRight,
    #[serde(alias = "bottom-left", alias = "bottom_left")]
    BottomLeft,
    #[serde(alias = "top-right", alias = "top_right")]
    TopRight,
    #[serde(alias = "top-left", alias = "top_left")]
    TopLeft,
    Center,
    Tile,
}

/// Configuration for pure-Rust text watermark overlay.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkOptions {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub position: WatermarkPosition,
    #[serde(default = "default_opacity")]
    pub opacity: f32,
    #[serde(default = "default_font_size")]
    pub font_size: u32,
    #[serde(default = "default_color")]
    pub color: String,
}

fn default_opacity() -> f32 {
    0.45
}

fn default_font_size() -> u32 {
    24
}

fn default_color() -> String {
    "#FFFFFF".to_owned()
}

impl Default for WatermarkOptions {
    fn default() -> Self {
        Self {
            enabled: false,
            text: String::new(),
            position: WatermarkPosition::BottomRight,
            opacity: default_opacity(),
            font_size: default_font_size(),
            color: default_color(),
        }
    }
}

impl WatermarkOptions {
    /// Returns `true` when watermarking is enabled and has non-whitespace text.
    pub fn is_active(&self) -> bool {
        self.enabled && !self.text.trim().is_empty()
    }
}

struct AlphaMask {
    width: usize,
    height: usize,
    /// Per-pixel coverage in `0.0..=1.0`, row-major (`height * width`).
    alpha: Vec<f32>,
}

static SYSTEM_FONT: OnceLock<Option<FontVec>> = OnceLock::new();

fn system_font() -> Option<&'static FontVec> {
    SYSTEM_FONT.get_or_init(load_system_font).as_ref()
}

fn load_system_font() -> Option<FontVec> {
    #[cfg(target_os = "windows")]
    const CANDIDATES: &[&str] = &[
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
        r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\arial.ttf",
    ];

    #[cfg(target_os = "macos")]
    const CANDIDATES: &[&str] = &[
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
        "/Library/Fonts/Arial.ttf",
    ];

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    const CANDIDATES: &[&str] = &[
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/TTF/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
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

/// Parses hex colors (`#RGB`, `#RRGGBB`, `#RRGGBBAA`, with or without `#`), defaulting to white.
pub fn parse_hex_color(input: &str) -> [u8; 3] {
    let hex = input.trim().trim_start_matches('#');
    match hex.len() {
        3 => {
            let r = u8::from_str_radix(&hex[0..1], 16).ok().map(|v| v * 17);
            let g = u8::from_str_radix(&hex[1..2], 16).ok().map(|v| v * 17);
            let b = u8::from_str_radix(&hex[2..3], 16).ok().map(|v| v * 17);
            match (r, g, b) {
                (Some(r), Some(g), Some(b)) => [r, g, b],
                _ => [255, 255, 255],
            }
        }
        6 | 8 => {
            let r = u8::from_str_radix(&hex[0..2], 16).ok();
            let g = u8::from_str_radix(&hex[2..4], 16).ok();
            let b = u8::from_str_radix(&hex[4..6], 16).ok();
            match (r, g, b) {
                (Some(r), Some(g), Some(b)) => [r, g, b],
                _ => [255, 255, 255],
            }
        }
        _ => [255, 255, 255],
    }
}

/// Applies the configured text watermark onto `img` in-place (preserving 16-bit depth for HDR images).
/// Returns `true` if watermark pixels were actually rendered.
pub fn apply_watermark(img: &mut DynamicImage, opts: &WatermarkOptions) -> bool {
    if !opts.is_active() {
        return false;
    }
    let (img_w, img_h) = img.dimensions();
    if img_w == 0 || img_h == 0 {
        return false;
    }

    let text = opts.text.trim();
    let font_size = opts.font_size.clamp(10, 120);
    let opacity = if opts.opacity.is_finite() {
        opts.opacity.clamp(0.05, 1.0)
    } else {
        default_opacity()
    };
    let fg_rgb = parse_hex_color(&opts.color);

    let mask = rasterize_text(text, font_size);
    if mask.width == 0 || mask.height == 0 {
        return false;
    }

    let positions = compute_positions(
        img_w as i32,
        img_h as i32,
        mask.width as i32,
        mask.height as i32,
        font_size,
        opts.position,
    );

    let shadow_offset = ((font_size as f32 * 0.06).round() as i32).max(1);
    let shadow_opacity = (opacity * 0.55).clamp(0.0, 1.0);
    let shadow_rgb = [0u8, 0u8, 0u8];

    let is_16bit = matches!(
        img,
        DynamicImage::ImageRgb16(_)
            | DynamicImage::ImageRgba16(_)
            | DynamicImage::ImageLuma16(_)
            | DynamicImage::ImageLumaA16(_)
    );

    if is_16bit {
        let mut rgba16 = img.to_rgba16();
        for (bx, by) in positions {
            composite_mask_16(
                &mut rgba16,
                &mask,
                bx + shadow_offset,
                by + shadow_offset,
                shadow_rgb,
                shadow_opacity,
            );
            composite_mask_16(&mut rgba16, &mask, bx, by, fg_rgb, opacity);
        }
        *img = DynamicImage::ImageRgba16(rgba16);
    } else {
        let mut rgba8 = img.to_rgba8();
        for (bx, by) in positions {
            composite_mask_8(
                &mut rgba8,
                &mask,
                bx + shadow_offset,
                by + shadow_offset,
                shadow_rgb,
                shadow_opacity,
            );
            composite_mask_8(&mut rgba8, &mask, bx, by, fg_rgb, opacity);
        }
        *img = DynamicImage::ImageRgba8(rgba8);
    }

    true
}

fn compute_positions(
    img_w: i32,
    img_h: i32,
    mask_w: i32,
    mask_h: i32,
    font_size: u32,
    position: WatermarkPosition,
) -> Vec<(i32, i32)> {
    let margin = ((font_size as f32 * 0.75).round() as i32).max(8);
    match position {
        WatermarkPosition::BottomRight => {
            vec![((img_w - mask_w - margin).max(0), (img_h - mask_h - margin).max(0))]
        }
        WatermarkPosition::BottomLeft => {
            vec![(margin.min((img_w - mask_w).max(0)), (img_h - mask_h - margin).max(0))]
        }
        WatermarkPosition::TopRight => {
            vec![((img_w - mask_w - margin).max(0), margin.min((img_h - mask_h).max(0)))]
        }
        WatermarkPosition::TopLeft => {
            vec![(
                margin.min((img_w - mask_w).max(0)),
                margin.min((img_h - mask_h).max(0)),
            )]
        }
        WatermarkPosition::Center => {
            vec![((img_w - mask_w) / 2, (img_h - mask_h) / 2)]
        }
        WatermarkPosition::Tile => {
            let gap_x = (mask_w / 2).max((font_size as i32) * 3).max(24);
            let gap_y = (mask_h * 2).max((font_size as i32) * 3).max(24);
            let step_x = (mask_w + gap_x).max(1);
            let step_y = (mask_h + gap_y).max(1);

            let mut out = Vec::new();
            let mut row = 0i32;
            let mut y = margin / 2;
            while y < img_h {
                let stagger = if row % 2 == 1 { step_x / 2 } else { 0 };
                let mut x = margin / 2 - stagger;
                while x < img_w {
                    if x + mask_w > 0 && y + mask_h > 0 {
                        out.push((x, y));
                    }
                    x += step_x;
                }
                y += step_y;
                row += 1;
            }
            if out.is_empty() {
                out.push(((img_w - mask_w) / 2, (img_h - mask_h) / 2));
            }
            out
        }
    }
}

fn composite_mask_8(
    canvas: &mut ImageBuffer<Rgba<u8>, Vec<u8>>,
    mask: &AlphaMask,
    origin_x: i32,
    origin_y: i32,
    src_rgb: [u8; 3],
    opacity: f32,
) {
    let cw = canvas.width() as i32;
    let ch = canvas.height() as i32;

    for my in 0..mask.height {
        let dy = origin_y + my as i32;
        if dy < 0 || dy >= ch {
            continue;
        }
        let row_offset = my * mask.width;
        for mx in 0..mask.width {
            let cov = mask.alpha[row_offset + mx];
            if cov <= 0.001 {
                continue;
            }
            let dx = origin_x + mx as i32;
            if dx < 0 || dx >= cw {
                continue;
            }
            let sa = (cov * opacity).clamp(0.0, 1.0);
            let dst = canvas.get_pixel_mut(dx as u32, dy as u32);
            let da = dst[3] as f32 / 255.0;
            let out_a = sa + da * (1.0 - sa);
            if out_a > 0.0 {
                let inv_sa = 1.0 - sa;
                for c in 0..3 {
                    let sc = src_rgb[c] as f32;
                    let dc = dst[c] as f32;
                    let out_c = (sc * sa + dc * da * inv_sa) / out_a;
                    dst[c] = out_c.round().clamp(0.0, 255.0) as u8;
                }
                dst[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
}

fn composite_mask_16(
    canvas: &mut ImageBuffer<Rgba<u16>, Vec<u16>>,
    mask: &AlphaMask,
    origin_x: i32,
    origin_y: i32,
    src_rgb8: [u8; 3],
    opacity: f32,
) {
    let cw = canvas.width() as i32;
    let ch = canvas.height() as i32;
    let src_rgb16 = [
        (src_rgb8[0] as f32 / 255.0) * 65535.0,
        (src_rgb8[1] as f32 / 255.0) * 65535.0,
        (src_rgb8[2] as f32 / 255.0) * 65535.0,
    ];

    for my in 0..mask.height {
        let dy = origin_y + my as i32;
        if dy < 0 || dy >= ch {
            continue;
        }
        let row_offset = my * mask.width;
        for mx in 0..mask.width {
            let cov = mask.alpha[row_offset + mx];
            if cov <= 0.001 {
                continue;
            }
            let dx = origin_x + mx as i32;
            if dx < 0 || dx >= cw {
                continue;
            }
            let sa = (cov * opacity).clamp(0.0, 1.0);
            let dst = canvas.get_pixel_mut(dx as u32, dy as u32);
            let da = dst[3] as f32 / 65535.0;
            let out_a = sa + da * (1.0 - sa);
            if out_a > 0.0 {
                let inv_sa = 1.0 - sa;
                for c in 0..3 {
                    let sc = src_rgb16[c];
                    let dc = dst[c] as f32;
                    let out_c = (sc * sa + dc * da * inv_sa) / out_a;
                    dst[c] = out_c.round().clamp(0.0, 65535.0) as u16;
                }
                dst[3] = (out_a * 65535.0).round().clamp(0.0, 65535.0) as u16;
            }
        }
    }
}

fn rasterize_text(text: &str, font_size: u32) -> AlphaMask {
    if let Some(font) = system_font() {
        if let Some(mask) = rasterize_with_ab_glyph(font, text, font_size) {
            if mask.width > 0 && mask.height > 0 {
                return mask;
            }
        }
    }
    rasterize_bitmap_fallback(text, font_size)
}

fn rasterize_with_ab_glyph(font: &FontVec, text: &str, font_size: u32) -> Option<AlphaMask> {
    let scale = PxScale::from(font_size as f32);
    let scaled = font.as_scaled(scale);
    let line_height = (scaled.height() + scaled.line_gap()).max(font_size as f32);

    let mut outlined = Vec::new();
    let mut has_real_glyph = false;

    for (line_idx, line) in text.lines().enumerate() {
        let mut caret_x = 0.0_f32;
        let baseline_y = scaled.ascent() + line_idx as f32 * line_height;
        let mut prev_gid: Option<GlyphId> = None;

        for ch in line.chars() {
            let gid = font.glyph_id(ch);
            if !ch.is_whitespace() && gid != GlyphId(0) {
                has_real_glyph = true;
            }
            if let Some(prev) = prev_gid {
                caret_x += scaled.kern(prev, gid);
            }
            let glyph = gid.with_scale_and_position(scale, point(caret_x, baseline_y));
            caret_x += scaled.h_advance(gid);
            prev_gid = Some(gid);

            if let Some(og) = font.outline_glyph(glyph) {
                outlined.push(og);
            }
        }
    }

    if !has_real_glyph || outlined.is_empty() {
        return None;
    }

    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;

    for og in &outlined {
        let b = og.px_bounds();
        min_x = min_x.min(b.min.x);
        min_y = min_y.min(b.min.y);
        max_x = max_x.max(b.max.x);
        max_y = max_y.max(b.max.y);
    }

    let min_xi = min_x.floor() as i32;
    let min_yi = min_y.floor() as i32;
    let width = (max_x.ceil() as i32 - min_xi).max(0) as usize;
    let height = (max_y.ceil() as i32 - min_yi).max(0) as usize;
    if width == 0 || height == 0 {
        return None;
    }

    let mut alpha = vec![0.0_f32; width * height];
    for og in outlined {
        let b = og.px_bounds();
        let ox = b.min.x.floor() as i32 - min_xi;
        let oy = b.min.y.floor() as i32 - min_yi;
        og.draw(|gx, gy, cov| {
            let x = ox + gx as i32;
            let y = oy + gy as i32;
            if x >= 0 && y >= 0 && (x as usize) < width && (y as usize) < height {
                let idx = (y as usize) * width + (x as usize);
                alpha[idx] = (alpha[idx] + cov).clamp(0.0, 1.0);
            }
        });
    }

    Some(AlphaMask {
        width,
        height,
        alpha,
    })
}

/// Built-in pure-Rust scalable 5x7 bitmap ASCII renderer (fallback when no system font is installed).
fn rasterize_bitmap_fallback(text: &str, font_size: u32) -> AlphaMask {
    let scale = ((font_size as f32) / 7.0).round().max(1.0) as usize;
    let char_w = 5 * scale;
    let char_h = 7 * scale;
    let char_gap = scale;
    let line_gap = (scale * 2).max(2);

    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        return AlphaMask {
            width: 0,
            height: 0,
            alpha: Vec::new(),
        };
    }

    let max_chars = lines.iter().map(|l| l.chars().count()).max().unwrap_or(0);
    if max_chars == 0 {
        return AlphaMask {
            width: 0,
            height: 0,
            alpha: Vec::new(),
        };
    }

    let width = max_chars * char_w + (max_chars.saturating_sub(1)) * char_gap;
    let height = lines.len() * char_h + (lines.len().saturating_sub(1)) * line_gap;
    let mut alpha = vec![0.0_f32; width * height];

    for (line_idx, line) in lines.iter().enumerate() {
        let base_y = line_idx * (char_h + line_gap);
        for (char_idx, ch) in line.chars().enumerate() {
            let base_x = char_idx * (char_w + char_gap);
            let glyph = bitmap_5x7(ch);
            for (row_idx, &bits) in glyph.iter().enumerate() {
                for col_idx in 0..5 {
                    if (bits & (1 << (4 - col_idx))) != 0 {
                        for sy in 0..scale {
                            let y = base_y + row_idx * scale + sy;
                            for sx in 0..scale {
                                let x = base_x + col_idx * scale + sx;
                                if x < width && y < height {
                                    alpha[y * width + x] = 1.0;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    AlphaMask {
        width,
        height,
        alpha,
    }
}

/// 5x7 monochrome bitmap font for printable ASCII (`0x20..=0x7E`) plus a compact fallback box.
fn bitmap_5x7(ch: char) -> [u8; 7] {
    match ch {
        ' ' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        '!' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
        '"' => [0x0A, 0x0A, 0x0A, 0x00, 0x00, 0x00, 0x00],
        '#' => [0x0A, 0x0A, 0x1F, 0x0A, 0x1F, 0x0A, 0x0A],
        '$' => [0x04, 0x0F, 0x14, 0x0E, 0x05, 0x1E, 0x04],
        '%' => [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
        '&' => [0x0C, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0D],
        '\'' => [0x04, 0x04, 0x08, 0x00, 0x00, 0x00, 0x00],
        '(' => [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
        ')' => [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
        '*' => [0x00, 0x04, 0x15, 0x0E, 0x15, 0x04, 0x00],
        '+' => [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00],
        ',' => [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
        '-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        '/' => [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
        '3' => [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        ':' => [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x0C, 0x00],
        ';' => [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x04, 0x08],
        '<' => [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
        '=' => [0x00, 0x00, 0x1F, 0x00, 0x1F, 0x00, 0x00],
        '>' => [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
        '?' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
        '@' => [0x0E, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0E],
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'J' => [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C],
        'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        '[' => [0x0E, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0E],
        '\\' => [0x10, 0x10, 0x08, 0x04, 0x02, 0x01, 0x01],
        ']' => [0x0E, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0E],
        '^' => [0x04, 0x0A, 0x11, 0x00, 0x00, 0x00, 0x00],
        '_' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F],
        '`' => [0x08, 0x04, 0x02, 0x00, 0x00, 0x00, 0x00],
        'a' => [0x00, 0x00, 0x0E, 0x01, 0x0F, 0x11, 0x0F],
        'b' => [0x10, 0x10, 0x1E, 0x11, 0x11, 0x11, 0x1E],
        'c' => [0x00, 0x00, 0x0E, 0x10, 0x10, 0x11, 0x0E],
        'd' => [0x01, 0x01, 0x0F, 0x11, 0x11, 0x11, 0x0F],
        'e' => [0x00, 0x00, 0x0E, 0x11, 0x1F, 0x10, 0x0E],
        'f' => [0x06, 0x09, 0x08, 0x1C, 0x08, 0x08, 0x08],
        'g' => [0x00, 0x00, 0x0F, 0x11, 0x0F, 0x01, 0x0E],
        'h' => [0x10, 0x10, 0x16, 0x19, 0x11, 0x11, 0x11],
        'i' => [0x04, 0x00, 0x0C, 0x04, 0x04, 0x04, 0x0E],
        'j' => [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0C],
        'k' => [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
        'l' => [0x0C, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'm' => [0x00, 0x00, 0x1A, 0x15, 0x15, 0x11, 0x11],
        'n' => [0x00, 0x00, 0x16, 0x19, 0x11, 0x11, 0x11],
        'o' => [0x00, 0x00, 0x0E, 0x11, 0x11, 0x11, 0x0E],
        'p' => [0x00, 0x00, 0x1E, 0x11, 0x1E, 0x10, 0x10],
        'q' => [0x00, 0x00, 0x0F, 0x11, 0x0F, 0x01, 0x01],
        'r' => [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
        's' => [0x00, 0x00, 0x0F, 0x10, 0x0E, 0x01, 0x1E],
        't' => [0x08, 0x08, 0x1C, 0x08, 0x08, 0x09, 0x06],
        'u' => [0x00, 0x00, 0x11, 0x11, 0x11, 0x13, 0x0D],
        'v' => [0x00, 0x00, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'w' => [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0A],
        'x' => [0x00, 0x00, 0x11, 0x0A, 0x04, 0x0A, 0x11],
        'y' => [0x00, 0x00, 0x11, 0x11, 0x0F, 0x01, 0x0E],
        'z' => [0x00, 0x00, 0x1F, 0x02, 0x04, 0x08, 0x1F],
        '{' => [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
        '|' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        '}' => [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
        '~' => [0x00, 0x00, 0x08, 0x15, 0x02, 0x00, 0x00],
        '©' => [0x0E, 0x11, 0x16, 0x14, 0x16, 0x11, 0x0E],
        _ => [0x1F, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1F],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex_colors_safely() {
        assert_eq!(parse_hex_color("#FF8800"), [255, 136, 0]);
        assert_eq!(parse_hex_color("0f8"), [0, 255, 136]);
        assert_eq!(parse_hex_color("#112233AA"), [17, 34, 51]);
        assert_eq!(parse_hex_color("invalid"), [255, 255, 255]);
    }

    #[test]
    fn bitmap_fallback_renders_nonzero_mask() {
        let mask = rasterize_bitmap_fallback("Rpic © 2026", 24);
        assert!(mask.width > 0 && mask.height > 0);
        assert!(mask.alpha.iter().any(|&v| v > 0.5));
    }

    #[test]
    fn applies_watermark_to_8bit_and_16bit_images() {
        let base8 = ImageBuffer::from_pixel(240, 140, Rgba([40u8, 60, 80, 255]));
        let mut img8 = DynamicImage::ImageRgba8(base8.clone());
        let opts = WatermarkOptions {
            enabled: true,
            text: "Rpic 水印测试".to_owned(),
            position: WatermarkPosition::BottomRight,
            opacity: 0.7,
            font_size: 24,
            color: "#FFFFFF".to_owned(),
        };
        assert!(apply_watermark(&mut img8, &opts));
        let changed_8 = img8
            .to_rgba8()
            .pixels()
            .zip(base8.pixels())
            .filter(|(a, b)| a != b)
            .count();
        assert!(changed_8 > 20, "expected watermark pixels to modify 8-bit image");

        // 16-bit HDR image retains 16-bit storage and modifies watermark region
        let base16 = ImageBuffer::from_pixel(240, 140, Rgba([8000u16, 12000, 16000, 65535]));
        let mut img16 = DynamicImage::ImageRgba16(base16.clone());
        assert!(apply_watermark(&mut img16, &opts));
        assert!(matches!(img16, DynamicImage::ImageRgba16(_)));
        let changed_16 = img16
            .to_rgba16()
            .pixels()
            .zip(base16.pixels())
            .filter(|(a, b)| a != b)
            .count();
        assert!(changed_16 > 20, "expected watermark pixels to modify 16-bit image");
    }

    #[test]
    fn tile_and_all_positions_do_not_panic_on_small_images() {
        for pos in [
            WatermarkPosition::BottomRight,
            WatermarkPosition::BottomLeft,
            WatermarkPosition::TopRight,
            WatermarkPosition::TopLeft,
            WatermarkPosition::Center,
            WatermarkPosition::Tile,
        ] {
            let mut tiny = DynamicImage::ImageRgba8(ImageBuffer::from_pixel(
                24,
                16,
                Rgba([100u8, 100, 100, 255]),
            ));
            let opts = WatermarkOptions {
                enabled: true,
                text: "RPIC".to_owned(),
                position: pos,
                opacity: 0.5,
                font_size: 18,
                color: "#FFFFFF".to_owned(),
            };
            assert!(apply_watermark(&mut tiny, &opts));
        }
    }
}
