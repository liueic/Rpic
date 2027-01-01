//! Ultra-fast 4-way edge-gradient pixel ruler for UI spacing & element measurement.
//!
//! Casts four orthogonal rays (`left`, `right`, `up`, `down`) from the cursor position
//! across an already-captured `RgbaImage` in ~0.02 ms, snapping to both sharp 1px UI
//! borders (step gradient) and soft shadows/cards (cumulative color drift from origin).

use image::RgbaImage;
use serde::{Deserialize, Serialize};

/// Default perceptual RGB delta threshold (catches subtle 1px hairline borders like
/// `#E5E5EA` on `#FFFFFF` while ignoring minor subpixel/compression noise).
pub const DEFAULT_RULER_THRESHOLD: u8 = 16;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RulerMeasurement {
    pub cursor_x: f64,
    pub cursor_y: f64,
    pub left: f64,
    pub right: f64,
    pub top: f64,
    pub bottom: f64,
    pub width: f64,
    pub height: f64,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub dist_left: f64,
    pub dist_right: f64,
    pub dist_top: f64,
    pub dist_bottom: f64,
    pub pixel_dist_left: u32,
    pub pixel_dist_right: u32,
    pub pixel_dist_top: u32,
    pub pixel_dist_bottom: u32,
    pub hit_left: bool,
    pub hit_right: bool,
    pub hit_top: bool,
    pub hit_bottom: bool,
    pub scale_factor: f64,
}

#[inline]
fn color_distance(a: [u8; 4], b: [u8; 4]) -> f32 {
    let dr = (a[0] as i32 - b[0] as i32).abs() as f32;
    let dg = (a[1] as i32 - b[1] as i32).abs() as f32;
    let db = (a[2] as i32 - b[2] as i32).abs() as f32;
    // Combine max-channel sensitivity (sharp single-channel tinted borders) with
    // perceptual luminance-weighted norm so subtle grays and colored edges both snap cleanly.
    let max_ch = dr.max(dg).max(db);
    let luma_norm = (0.299 * dr * dr + 0.587 * dg * dg + 0.114 * db * db).sqrt();
    max_ch.max(luma_norm)
}

#[inline]
fn scan_ray(
    img: &RgbaImage,
    cx: u32,
    cy: u32,
    dx: i32,
    dy: i32,
    step_thresh: f32,
    drift_thresh: f32,
) -> (u32, bool) {
    let w = img.width() as i32;
    let h = img.height() as i32;
    let origin_px = img.get_pixel(cx, cy).0;
    let mut prev_px = origin_px;

    let mut x = cx as i32 + dx;
    let mut y = cy as i32 + dy;
    let mut last_same = if dx != 0 { cx } else { cy };

    while x >= 0 && x < w && y >= 0 && y < h {
        let cur_px = img.get_pixel(x as u32, y as u32).0;
        let step_d = color_distance(cur_px, prev_px);
        let drift_d = color_distance(cur_px, origin_px);
        if step_d >= step_thresh || drift_d >= drift_thresh {
            return (last_same, true);
        }
        last_same = if dx != 0 { x as u32 } else { y as u32 };
        prev_px = cur_px;
        x += dx;
        y += dy;
    }

    (last_same, false)
}

/// Measures the 4-way enclosed UI span around display-local logical `(logical_x, logical_y)`.
pub fn measure_ruler_from_image(
    img: &RgbaImage,
    logical_x: f64,
    logical_y: f64,
    scale_factor: f64,
    threshold: u8,
) -> RulerMeasurement {
    let w = img.width().max(1);
    let h = img.height().max(1);
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };

    let cx = (logical_x * scale).round().clamp(0.0, (w - 1) as f64) as u32;
    let cy = (logical_y * scale).round().clamp(0.0, (h - 1) as f64) as u32;

    let clamped_thresh = threshold.clamp(4, 120) as f32;
    // Cumulative drift threshold is slightly looser than step edge threshold so gentle
    // background gradients do not false-trigger while soft drop shadows still snap.
    let drift_thresh = (clamped_thresh * 1.45).min(150.0);

    let (left_px, hit_left) = scan_ray(img, cx, cy, -1, 0, clamped_thresh, drift_thresh);
    let (right_px, hit_right) = scan_ray(img, cx, cy, 1, 0, clamped_thresh, drift_thresh);
    let (top_px, hit_top) = scan_ray(img, cx, cy, 0, -1, clamped_thresh, drift_thresh);
    let (bottom_px, hit_bottom) = scan_ray(img, cx, cy, 0, 1, clamped_thresh, drift_thresh);

    // Inclusive pixel span: [left_px ..= right_px] has pixel count (right_px - left_px + 1).
    let right_edge_px = right_px + 1;
    let bottom_edge_px = bottom_px + 1;
    let pixel_width = right_edge_px.saturating_sub(left_px).max(1);
    let pixel_height = bottom_edge_px.saturating_sub(top_px).max(1);

    let pixel_dist_left = cx.saturating_sub(left_px);
    let pixel_dist_right = right_edge_px.saturating_sub(cx);
    let pixel_dist_top = cy.saturating_sub(top_px);
    let pixel_dist_bottom = bottom_edge_px.saturating_sub(cy);

    let left = left_px as f64 / scale;
    let right = right_edge_px as f64 / scale;
    let top = top_px as f64 / scale;
    let bottom = bottom_edge_px as f64 / scale;

    RulerMeasurement {
        cursor_x: cx as f64 / scale,
        cursor_y: cy as f64 / scale,
        left,
        right,
        top,
        bottom,
        width: (pixel_width as f64) / scale,
        height: (pixel_height as f64) / scale,
        pixel_width,
        pixel_height,
        dist_left: (pixel_dist_left as f64) / scale,
        dist_right: (pixel_dist_right as f64) / scale,
        dist_top: (pixel_dist_top as f64) / scale,
        dist_bottom: (pixel_dist_bottom as f64) / scale,
        pixel_dist_left,
        pixel_dist_right,
        pixel_dist_top,
        pixel_dist_bottom,
        hit_left,
        hit_right,
        hit_top,
        hit_bottom,
        scale_factor: scale,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn measures_exact_inner_box_and_outer_gutter_on_retina_ui() {
        // 400x300 physical image (200x150 logical @ 2x)
        // White canvas with a blue button at physical [80..240, 60..140] (width 160px = 80pt, height 80px = 40pt)
        let mut img = RgbaImage::from_pixel(400, 300, Rgba([255, 255, 255, 255]));
        for y in 60..140 {
            for x in 80..240 {
                img.put_pixel(x, y, Rgba([10, 132, 255, 255]));
            }
        }

        // Measure inside the button at logical (80, 50) -> physical (160, 100)
        let inside = measure_ruler_from_image(&img, 80.0, 50.0, 2.0, DEFAULT_RULER_THRESHOLD);
        assert_eq!((inside.pixel_width, inside.pixel_height), (160, 80));
        assert!((inside.width - 80.0).abs() < 1e-6);
        assert!((inside.height - 40.0).abs() < 1e-6);
        assert!(inside.hit_left && inside.hit_right && inside.hit_top && inside.hit_bottom);

        // Measure the left margin between display edge (x=0) and button (x=80) at logical (20, 50) -> physical (40, 100)
        let left_gap = measure_ruler_from_image(&img, 20.0, 50.0, 2.0, DEFAULT_RULER_THRESHOLD);
        assert_eq!(left_gap.pixel_width, 80);
        assert!((left_gap.width - 40.0).abs() < 1e-6);
        assert!(!left_gap.hit_left);
        assert!(left_gap.hit_right);
    }

    #[test]
    fn detects_subtle_1px_hairline_border_and_soft_gradient_drift() {
        let mut img = RgbaImage::from_pixel(200, 100, Rgba([255, 255, 255, 255]));
        // Subtle Apple hairline border (#E5E5EA = delta 26) at x=50 and x=150
        for y in 0..100 {
            img.put_pixel(50, y, Rgba([229, 229, 234, 255]));
            img.put_pixel(150, y, Rgba([229, 229, 234, 255]));
        }

        let m = measure_ruler_from_image(&img, 100.0, 50.0, 1.0, DEFAULT_RULER_THRESHOLD);
        // Interior pixels are [51..=149] => width 99
        assert_eq!(m.pixel_width, 99);
        assert!(m.hit_left && m.hit_right);

        // Soft shadow ramp: decreases by 4 per pixel starting at x=120 -> drift reaches >= 24 at x=125
        let mut shadow = RgbaImage::from_pixel(200, 50, Rgba([250, 250, 250, 255]));
        for x in 120..150 {
            let v = 250u8.saturating_sub(((x - 119) * 4) as u8);
            for y in 0..50 {
                shadow.put_pixel(x, y, Rgba([v, v, v, 255]));
            }
        }
        let s = measure_ruler_from_image(&shadow, 80.0, 25.0, 1.0, DEFAULT_RULER_THRESHOLD);
        assert!(s.hit_right);
        assert!(s.right >= 120.0 && s.right <= 128.0);
    }
}
