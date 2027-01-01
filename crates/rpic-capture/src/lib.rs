//! Native cross-platform screen capture engine for Rpic.
//!
//! - **macOS**: Native `ScreenCaptureKit` (`SCScreenshotManager`) + `CoreGraphics`
//!   (`CGPreflightScreenCaptureAccess`, `CGWindowListCopyWindowInfo`, Display P3 ICC preservation).
//! - **Windows / Linux**: Cross-platform fallback via `xcap`.
//!
//! Captured displays are held in an in-memory session store with a fast temporary PNG
//! preview file so the UI overlay can render the frozen Retina screenshot instantaneously
//! without shuffling megabytes of Base64 across IPC.

pub mod annotate;
pub mod pii;
pub mod ruler;
pub mod vision;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(not(target_os = "macos"))]
mod fallback;

pub use annotate::AnnotationOp;
pub use pii::{SensitiveCategory, SmartRedactOptions};
pub use ruler::{RulerMeasurement, DEFAULT_RULER_THRESHOLD};
pub use vision::{OcrBarcode, OcrTextLine, SensitiveRegion, SmartRedactReport, VisionOcrResult};

use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use image::codecs::png::{CompressionType, FilterType, PngDecoder, PngEncoder};
use image::{ColorType, ImageDecoder, ImageEncoder, RgbaImage};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

const SESSION_TTL: Duration = Duration::from_secs(900);
const MAX_ACTIVE_SESSIONS: usize = 6;
const MAX_LOUPE_RADIUS: u32 = 12;

#[derive(Debug, Error)]
pub enum CaptureError {
    #[error("未获得屏幕录制权限，请在系统设置中授权 Rpic 后重试")]
    PermissionDenied,
    #[error("未找到可用的显示器")]
    NoDisplayFound,
    #[error("截图会话已过期或不存在: {0}")]
    SessionNotFound(String),
    #[error("选区尺寸过小，请重新框选")]
    InvalidSelection,
    #[error("截屏失败: {0}")]
    Backend(String),
    #[error("图像编码失败: {0}")]
    Encode(String),
    #[error("剪贴板写入失败: {0}")]
    Clipboard(String),
    #[error("文件读写失败: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenPermissionStatus {
    pub granted: bool,
    pub can_request: bool,
    pub settings_url: String,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowRect {
    pub id: u32,
    pub title: String,
    pub app_name: String,
    /// Coordinates in logical points relative to the captured display's top-left corner.
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedDisplay {
    pub session_id: String,
    pub display_id: u32,
    /// Display origin in global desktop logical points (primary display top-left = 0,0; y down).
    pub x: f64,
    pub y: f64,
    /// Display logical size in points.
    pub width: f64,
    pub height: f64,
    pub scale_factor: f64,
    pub pixel_width: u32,
    pub pixel_height: u32,
    /// `file://` URI pointing to the fast-encoded preview PNG on disk.
    pub preview_uri: String,
    /// Visible on-screen windows intersecting this display (sorted front-to-back,
    /// clipped to display-local logical coordinates).
    pub windows: Vec<WindowRect>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoupeSample {
    pub pixel_x: u32,
    pub pixel_y: u32,
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub hex: String,
    pub grid_size: u32,
    /// Flat RGB array of length `grid_size * grid_size * 3`.
    pub rgb: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CroppedFileResult {
    pub path: String,
    pub file_uri: String,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub logical_width: f64,
    pub logical_height: f64,
    pub byte_size: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectCaptureFileResult {
    pub file: CroppedFileResult,
    pub display_id: u32,
    pub display_x: f64,
    pub display_y: f64,
    pub display_width: f64,
    pub display_height: f64,
    pub scale_factor: f64,
}

pub(crate) struct RawDisplayCapture {
    pub display_id: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scale_factor: f64,
    pub image: RgbaImage,
    pub icc_profile: Option<Vec<u8>>,
    pub windows: Vec<WindowRect>,
}

struct StoredSession {
    image: RgbaImage,
    icc_profile: Option<Vec<u8>>,
    scale_factor: f64,
    logical_width: f64,
    logical_height: f64,
    preview_path: PathBuf,
    created_at: Instant,
}

impl StoredSession {
    fn cleanup_file(&self) {
        let _ = fs::remove_file(&self.preview_path);
    }
}

static SESSIONS: OnceLock<Mutex<HashMap<String, StoredSession>>> = OnceLock::new();

fn sessions_map() -> &'static Mutex<HashMap<String, StoredSession>> {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn capture_temp_dir() -> Result<PathBuf, CaptureError> {
    let dir = std::env::temp_dir().join("rpic-capture");
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

pub fn path_to_file_uri(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 16);
    if raw.starts_with('/') {
        encoded.push_str("file://");
    } else {
        encoded.push_str("file:///");
    }
    for b in raw.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'/'
            | b'-'
            | b'_'
            | b'.'
            | b'~'
            | b':' => encoded.push(b as char),
            _ => encoded.push_str(&format!("%{:02X}", b)),
        }
    }
    encoded
}

/// Checks OS screen recording permission status without triggering a system modal.
pub fn check_screen_permission() -> ScreenPermissionStatus {
    #[cfg(target_os = "macos")]
    {
        macos::check_screen_permission()
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback::check_screen_permission()
    }
}

/// Requests OS screen recording permission (may show macOS system prompt once).
pub fn request_screen_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::request_screen_permission()
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback::request_screen_permission()
    }
}

/// Resets stale OS screen recording TCC records so ad-hoc signed updates can re-authorize cleanly.
pub fn reset_screen_permission_cache() -> Result<(), CaptureError> {
    #[cfg(target_os = "macos")]
    {
        macos::reset_screen_permission_cache()
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback::reset_screen_permission_cache()
    }
}

/// Captures the display currently containing the mouse pointer (or primary display),
/// stores the full-resolution Retina frame in memory, writes a fast preview PNG,
/// and returns display metadata + visible windows in front-to-back z-order.
pub fn start_capture_session() -> Result<CapturedDisplay, CaptureError> {
    #[cfg(target_os = "macos")]
    let raw = macos::capture_display(0)?;
    #[cfg(not(target_os = "macos"))]
    let raw = fallback::capture_display(0)?;

    register_raw_capture(raw)
}

fn register_raw_capture(raw: RawDisplayCapture) -> Result<CapturedDisplay, CaptureError> {
    let pixel_width = raw.image.width();
    let pixel_height = raw.image.height();
    let session_id = Uuid::new_v4().to_string();

    let dir = capture_temp_dir()?;
    let preview_path = dir.join(format!("session-{session_id}.png"));
    let preview_bytes = encode_rgba_png(&raw.image, raw.icc_profile.as_deref(), true)?;
    fs::write(&preview_path, preview_bytes)?;
    let preview_uri = path_to_file_uri(&preview_path);

    let result = CapturedDisplay {
        session_id: session_id.clone(),
        display_id: raw.display_id,
        x: raw.x,
        y: raw.y,
        width: raw.width,
        height: raw.height,
        scale_factor: raw.scale_factor,
        pixel_width,
        pixel_height,
        preview_uri,
        windows: raw.windows,
    };

    let mut guard = sessions_map().lock().unwrap_or_else(|e| e.into_inner());
    sweep_sessions_locked(&mut guard, Instant::now());
    guard.insert(
        session_id,
        StoredSession {
            image: raw.image,
            icc_profile: raw.icc_profile,
            scale_factor: raw.scale_factor,
            logical_width: raw.width,
            logical_height: raw.height,
            preview_path,
            created_at: Instant::now(),
        },
    );

    Ok(result)
}

fn sweep_sessions_locked(map: &mut HashMap<String, StoredSession>, now: Instant) {
    let expired: Vec<String> = map
        .iter()
        .filter_map(|(id, sess)| {
            if now.saturating_duration_since(sess.created_at) >= SESSION_TTL {
                Some(id.clone())
            } else {
                None
            }
        })
        .collect();
    for id in expired {
        if let Some(sess) = map.remove(&id) {
            sess.cleanup_file();
        }
    }

    while map.len() >= MAX_ACTIVE_SESSIONS {
        let oldest = map
            .iter()
            .min_by_key(|(_, sess)| sess.created_at)
            .map(|(id, _)| id.clone());
        if let Some(oldest_id) = oldest {
            if let Some(sess) = map.remove(&oldest_id) {
                sess.cleanup_file();
            }
        } else {
            break;
        }
    }
}

/// Discards a capture session and removes its temporary preview file.
pub fn discard_capture_session(session_id: &str) -> bool {
    let mut guard = sessions_map().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(sess) = guard.remove(session_id) {
        sess.cleanup_file();
        true
    } else {
        false
    }
}

/// Samples the center pixel and a `(2*radius + 1)^2` RGB patch around `(logical_x, logical_y)`.
pub fn sample_loupe(
    session_id: &str,
    logical_x: f64,
    logical_y: f64,
    radius: u32,
) -> Result<LoupeSample, CaptureError> {
    let guard = sessions_map().lock().unwrap_or_else(|e| e.into_inner());
    let sess = guard
        .get(session_id)
        .ok_or_else(|| CaptureError::SessionNotFound(session_id.to_owned()))?;
    let clamped_radius = radius.min(MAX_LOUPE_RADIUS);
    Ok(sample_loupe_from_image(
        &sess.image,
        logical_x,
        logical_y,
        sess.scale_factor,
        clamped_radius,
    ))
}

/// Runs a 4-way edge-gradient raycast from display-local logical `(logical_x, logical_y)`
/// on the frozen capture session image, snapping to surrounding UI borders/elements.
pub fn measure_ruler(
    session_id: &str,
    logical_x: f64,
    logical_y: f64,
    threshold: u8,
) -> Result<RulerMeasurement, CaptureError> {
    let guard = sessions_map().lock().unwrap_or_else(|e| e.into_inner());
    let sess = guard
        .get(session_id)
        .ok_or_else(|| CaptureError::SessionNotFound(session_id.to_owned()))?;
    let effective_thresh = if threshold == 0 {
        DEFAULT_RULER_THRESHOLD
    } else {
        threshold
    };
    Ok(ruler::measure_ruler_from_image(
        &sess.image,
        logical_x,
        logical_y,
        sess.scale_factor,
        effective_thresh,
    ))
}

/// Crops the session's captured image using display-local logical coordinates and returns
/// PNG-encoded bytes (preserving the display's ICC profile, e.g. Display P3).
pub fn crop_session_to_png_bytes(
    session_id: &str,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(Vec<u8>, u32, u32, f64, f64), CaptureError> {
    let (cropped, icc, scale) = crop_session_rgba(session_id, x, y, width, height)?;
    let pw = cropped.width();
    let ph = cropped.height();
    let lw = (pw as f64 / scale).max(1.0);
    let lh = (ph as f64 / scale).max(1.0);
    let png = encode_rgba_png(&cropped, icc.as_deref(), false)?;
    Ok((png, pw, ph, lw, lh))
}

/// Crops the session's captured image and saves it to `dest_path` (or a managed temp pin file
/// when `dest_path` is empty).
pub fn crop_session_to_file(
    session_id: &str,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    dest_path: Option<&Path>,
) -> Result<CroppedFileResult, CaptureError> {
    let (png, pixel_width, pixel_height, logical_width, logical_height) =
        crop_session_to_png_bytes(session_id, x, y, width, height)?;

    let out_path = match dest_path {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => {
            let dir = capture_temp_dir()?;
            dir.join(format!("pin-{}.png", Uuid::new_v4()))
        }
    };

    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let byte_size = png.len();
    fs::write(&out_path, png)?;

    Ok(CroppedFileResult {
        file_uri: path_to_file_uri(&out_path),
        path: out_path.to_string_lossy().into_owned(),
        pixel_width,
        pixel_height,
        logical_width,
        logical_height,
        byte_size,
    })
}

/// Crops the session's captured image and copies the cropped RGBA bitmap directly to the
/// system clipboard.
pub fn crop_session_to_clipboard(
    session_id: &str,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(u32, u32), CaptureError> {
    let (cropped, _icc, _scale) = crop_session_rgba(session_id, x, y, width, height)?;
    let w = cropped.width();
    let h = cropped.height();
    copy_rgba_to_clipboard(&cropped)?;
    Ok((w, h))
}

/// Copies a PNG file from disk (e.g., a pinned screenshot) back to the system clipboard.
pub fn copy_image_file_to_clipboard(path: &Path) -> Result<(), CaptureError> {
    let img = image::open(path)
        .map_err(|e| CaptureError::Encode(format!("读取图片失败: {e}")))?
        .to_rgba8();
    copy_rgba_to_clipboard(&img)
}

/// Directly captures the active display (full screen) to a managed PNG file without creating
/// an intermediate frozen-overlay preview file.
pub fn capture_fullscreen_to_file() -> Result<DirectCaptureFileResult, CaptureError> {
    #[cfg(target_os = "macos")]
    let raw = macos::capture_display(0)?;
    #[cfg(not(target_os = "macos"))]
    let raw = fallback::capture_display(0)?;

    let pw = raw.image.width();
    let ph = raw.image.height();
    let png = encode_rgba_png(&raw.image, raw.icc_profile.as_deref(), false)?;
    let dir = capture_temp_dir()?;
    let out_path = dir.join(format!("full-{}.png", Uuid::new_v4()));
    let byte_size = png.len();
    fs::write(&out_path, png)?;

    Ok(DirectCaptureFileResult {
        file: CroppedFileResult {
            file_uri: path_to_file_uri(&out_path),
            path: out_path.to_string_lossy().into_owned(),
            pixel_width: pw,
            pixel_height: ph,
            logical_width: raw.width,
            logical_height: raw.height,
            byte_size,
        },
        display_id: raw.display_id,
        display_x: raw.x,
        display_y: raw.y,
        display_width: raw.width,
        display_height: raw.height,
        scale_factor: raw.scale_factor,
    })
}

/// Directly captures the active display and crops display-local logical `(x, y, w, h)` to a
/// managed PNG file (powers Shottr-style "Repeat last area screenshot").
pub fn capture_region_to_file(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<DirectCaptureFileResult, CaptureError> {
    capture_region_on_display_to_file(0, x, y, width, height)
}

/// Captures a specific display (falling back to the active display if it is gone or the id is
/// 0) and crops display-local logical `(x, y, w, h)`. Keeping the originating display id lets
/// "Repeat last area" stay on the same monitor even when the pointer moved to another screen.
pub fn capture_region_on_display_to_file(
    display_id: u32,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<DirectCaptureFileResult, CaptureError> {
    #[cfg(target_os = "macos")]
    let raw = macos::capture_display(display_id)?;
    #[cfg(not(target_os = "macos"))]
    let raw = fallback::capture_display(display_id)?;

    let scale = if raw.scale_factor.is_finite() && raw.scale_factor > 0.0 {
        raw.scale_factor
    } else {
        1.0
    };
    let (px, py, pw, ph) =
        logical_rect_to_physical_crop(x, y, width, height, scale, raw.image.width(), raw.image.height())
            .ok_or(CaptureError::InvalidSelection)?;
    let cropped = image::imageops::crop_imm(&raw.image, px, py, pw, ph).to_image();
    let png = encode_rgba_png(&cropped, raw.icc_profile.as_deref(), false)?;
    let dir = capture_temp_dir()?;
    let out_path = dir.join(format!("repeat-{}.png", Uuid::new_v4()));
    let byte_size = png.len();
    fs::write(&out_path, png)?;

    Ok(DirectCaptureFileResult {
        file: CroppedFileResult {
            file_uri: path_to_file_uri(&out_path),
            path: out_path.to_string_lossy().into_owned(),
            pixel_width: pw,
            pixel_height: ph,
            logical_width: (pw as f64 / scale).max(1.0),
            logical_height: (ph as f64 / scale).max(1.0),
            byte_size,
        },
        display_id: raw.display_id,
        display_x: raw.x,
        display_y: raw.y,
        display_width: raw.width,
        display_height: raw.height,
        scale_factor: scale,
    })
}

/// Reads an image from the OS clipboard and saves it as a managed PNG file ready for the
/// annotation & smart-redaction editor.
pub fn save_clipboard_image_to_temp_file() -> Result<CroppedFileResult, CaptureError> {
    let mut cb =
        arboard::Clipboard::new().map_err(|e| CaptureError::Clipboard(e.to_string()))?;
    let img_data = cb
        .get_image()
        .map_err(|_| CaptureError::Clipboard("剪贴板中没有检测到图片".to_owned()))?;
    let pw = img_data.width as u32;
    let ph = img_data.height as u32;
    if pw == 0 || ph == 0 {
        return Err(CaptureError::Clipboard("剪贴板图片为空".to_owned()));
    }
    let rgba = RgbaImage::from_raw(pw, ph, img_data.bytes.into_owned())
        .ok_or_else(|| CaptureError::Encode("剪贴板图像缓冲区尺寸不匹配".to_owned()))?;
    let png = encode_rgba_png(&rgba, None, false)?;
    let dir = capture_temp_dir()?;
    let out_path = dir.join(format!("clip-{}.png", Uuid::new_v4()));
    let byte_size = png.len();
    fs::write(&out_path, png)?;

    Ok(CroppedFileResult {
        file_uri: path_to_file_uri(&out_path),
        path: out_path.to_string_lossy().into_owned(),
        pixel_width: pw,
        pixel_height: ph,
        logical_width: (pw as f64 / 2.0).max(200.0).min(pw as f64),
        logical_height: (ph as f64 / 2.0).max(140.0).min(ph as f64),
        byte_size,
    })
}

/// Copies a temporary pin PNG file to a user-chosen destination path.
pub fn save_pin_file_as(src_path: &Path, dest_path: &Path) -> Result<u64, CaptureError> {
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    Ok(fs::copy(src_path, dest_path)?)
}

fn load_rgba_and_icc(src_path: &Path) -> Result<(RgbaImage, Option<Vec<u8>>), CaptureError> {
    let bytes = fs::read(src_path)?;
    let icc = PngDecoder::new(Cursor::new(&bytes))
        .ok()
        .and_then(|mut dec| dec.icc_profile().ok().flatten());
    let img = image::load_from_memory(&bytes)
        .map_err(|e| CaptureError::Encode(format!("解码截图失败: {e}")))?
        .to_rgba8();
    Ok((img, icc))
}

/// Renders annotations onto `src_path` and returns Display-P3-preserving PNG bytes + pixel size.
pub fn render_annotated_png_bytes(
    src_path: &Path,
    ops: &[AnnotationOp],
    redactions_only: bool,
) -> Result<(Vec<u8>, u32, u32), CaptureError> {
    let (mut rgba, icc) = load_rgba_and_icc(src_path)?;
    if redactions_only {
        annotate::apply_redactions_only(&mut rgba, ops);
    } else {
        annotate::apply_annotations(&mut rgba, ops);
    }
    let w = rgba.width();
    let h = rgba.height();
    let png = encode_rgba_png(&rgba, icc.as_deref(), redactions_only)?;
    Ok((png, w, h))
}

/// Renders annotations onto `src_path` and writes the output PNG to `dest_path`
/// (or a managed temp file in `rpic-capture` when `dest_path` is `None`).
pub fn render_annotated_to_file(
    src_path: &Path,
    ops: &[AnnotationOp],
    dest_path: Option<&Path>,
    redactions_only: bool,
) -> Result<CroppedFileResult, CaptureError> {
    let (png, pixel_width, pixel_height) =
        render_annotated_png_bytes(src_path, ops, redactions_only)?;

    let out_path = match dest_path {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => {
            let dir = capture_temp_dir()?;
            let prefix = if redactions_only { "redact-preview" } else { "annotated" };
            dir.join(format!("{prefix}-{}.png", Uuid::new_v4()))
        }
    };

    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let byte_size = png.len();
    fs::write(&out_path, png)?;

    Ok(CroppedFileResult {
        file_uri: path_to_file_uri(&out_path),
        path: out_path.to_string_lossy().into_owned(),
        pixel_width,
        pixel_height,
        logical_width: pixel_width as f64,
        logical_height: pixel_height as f64,
        byte_size,
    })
}

/// Renders annotations onto `src_path` and copies the annotated RGBA bitmap to the system clipboard.
pub fn render_annotated_to_clipboard(
    src_path: &Path,
    ops: &[AnnotationOp],
) -> Result<(u32, u32), CaptureError> {
    let (mut rgba, _icc) = load_rgba_and_icc(src_path)?;
    annotate::apply_annotations(&mut rgba, ops);
    let w = rgba.width();
    let h = rgba.height();
    copy_rgba_to_clipboard(&rgba)?;
    Ok((w, h))
}

/// Safely removes a temporary pin PNG file only if it resides inside Rpic's temp capture dir.
pub fn remove_temp_pin_file(path: &Path) -> bool {
    let Ok(dir) = capture_temp_dir() else {
        return false;
    };
    let Ok(canon_dir) = fs::canonicalize(&dir) else {
        return false;
    };
    let Ok(canon_path) = fs::canonicalize(path) else {
        return false;
    };
    if canon_path.starts_with(&canon_dir) {
        fs::remove_file(canon_path).is_ok()
    } else {
        false
    }
}

const MANAGED_TEMP_PREFIXES: &[&str] = &[
    "session-",
    "pin-",
    "full-",
    "repeat-",
    "clip-",
    "redact-preview-",
    "annotated-",
    "crop-",
];

/// Removes stale Rpic-managed capture temp files in `$TMPDIR/rpic-capture/` older than
/// `max_age_secs` (typically 24 hours on app startup) so orphaned PNGs after crashes never pile up.
pub fn cleanup_stale_temp_files(max_age_secs: u64) -> usize {
    let dir = std::env::temp_dir().join("rpic-capture");
    cleanup_stale_temp_files_in_dir(&dir, Duration::from_secs(max_age_secs))
}

fn cleanup_stale_temp_files_in_dir(dir: &Path, max_age: Duration) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let now = SystemTime::now();
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !MANAGED_TEMP_PREFIXES.iter().any(|p| name_str.starts_with(p)) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let elapsed = now.duration_since(modified).unwrap_or(Duration::ZERO);
        if elapsed >= max_age && fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Crops an image file on disk using pixel coordinates `(x, y, width, height)` and writes a
/// new Display-P3-preserving PNG to `$TMPDIR/rpic-capture/crop-<uuid>.png` (powers in-editor
/// secondary crop with non-destructive `⌘Z` undo).
pub fn crop_image_file(
    src_path: &Path,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<CroppedFileResult, CaptureError> {
    let (rgba, icc) = load_rgba_and_icc(src_path)?;
    let (px, py, pw, ph) =
        logical_rect_to_physical_crop(x, y, width, height, 1.0, rgba.width(), rgba.height())
            .ok_or(CaptureError::InvalidSelection)?;
    if pw < 4 || ph < 4 {
        return Err(CaptureError::InvalidSelection);
    }
    let cropped = image::imageops::crop_imm(&rgba, px, py, pw, ph).to_image();
    let png = encode_rgba_png(&cropped, icc.as_deref(), false)?;
    let dir = capture_temp_dir()?;
    let out_path = dir.join(format!("crop-{}.png", Uuid::new_v4()));
    let byte_size = png.len();
    fs::write(&out_path, png)?;

    Ok(CroppedFileResult {
        file_uri: path_to_file_uri(&out_path),
        path: out_path.to_string_lossy().into_owned(),
        pixel_width: pw,
        pixel_height: ph,
        logical_width: pw as f64,
        logical_height: ph as f64,
        byte_size,
    })
}

/// Initiates an OS-native file drag-out session (macOS `NSDraggingSession` with `file://` URL)
/// so users can drag floating preview screenshots directly into WeChat, Feishu, Slack, or Finder.
pub fn start_native_file_drag(path: &Path) -> Result<bool, CaptureError> {
    #[cfg(target_os = "macos")]
    {
        macos::start_native_file_drag(path)
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback::start_native_file_drag(path)
    }
}

fn crop_session_rgba(
    session_id: &str,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(RgbaImage, Option<Vec<u8>>, f64), CaptureError> {
    let guard = sessions_map().lock().unwrap_or_else(|e| e.into_inner());
    let sess = guard
        .get(session_id)
        .ok_or_else(|| CaptureError::SessionNotFound(session_id.to_owned()))?;

    let scale = if sess.scale_factor.is_finite() && sess.scale_factor > 0.0 {
        sess.scale_factor
    } else if sess.logical_width > 0.0 {
        sess.image.width() as f64 / sess.logical_width
    } else {
        1.0
    };
    let _ = sess.logical_height;

    let (px, py, pw, ph) =
        logical_rect_to_physical_crop(x, y, width, height, scale, sess.image.width(), sess.image.height())
            .ok_or(CaptureError::InvalidSelection)?;

    let cropped = image::imageops::crop_imm(&sess.image, px, py, pw, ph).to_image();
    Ok((cropped, sess.icc_profile.clone(), scale))
}

pub fn copy_rgba_to_clipboard(img: &RgbaImage) -> Result<(), CaptureError> {
    let mut cb =
        arboard::Clipboard::new().map_err(|e| CaptureError::Clipboard(e.to_string()))?;
    let data = arboard::ImageData {
        width: img.width() as usize,
        height: img.height() as usize,
        bytes: std::borrow::Cow::Borrowed(img.as_raw()),
    };
    cb.set_image(data)
        .map_err(|e| CaptureError::Clipboard(e.to_string()))
}

pub fn encode_rgba_png(
    img: &RgbaImage,
    icc_profile: Option<&[u8]>,
    fast: bool,
) -> Result<Vec<u8>, CaptureError> {
    let mut buf = Vec::with_capacity((img.width() * img.height()) as usize);
    let compression = if fast {
        CompressionType::Fast
    } else {
        CompressionType::Default
    };
    let filter = if fast {
        FilterType::NoFilter
    } else {
        FilterType::Adaptive
    };
    let mut encoder = PngEncoder::new_with_quality(&mut buf, compression, filter);
    if let Some(icc) = icc_profile {
        if !icc.is_empty() {
            let _ = encoder.set_icc_profile(icc.to_vec());
        }
    }
    encoder
        .write_image(img.as_raw(), img.width(), img.height(), ColorType::Rgba8.into())
        .map_err(|e| CaptureError::Encode(e.to_string()))?;
    Ok(buf)
}

/// Converts display-local logical rect `(x, y, w, h)` to clamped physical pixel crop `(px, py, pw, ph)`.
pub fn logical_rect_to_physical_crop(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    scale_factor: f64,
    img_width: u32,
    img_height: u32,
) -> Option<(u32, u32, u32, u32)> {
    if img_width == 0 || img_height == 0 || !scale_factor.is_finite() || scale_factor <= 0.0 {
        return None;
    }
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return None;
    }

    let (x0, x1) = if width >= 0.0 {
        (x, x + width)
    } else {
        (x + width, x)
    };
    let (y0, y1) = if height >= 0.0 {
        (y, y + height)
    } else {
        (y + height, y)
    };

    let px0 = (x0 * scale_factor).round().clamp(0.0, img_width as f64) as u32;
    let py0 = (y0 * scale_factor).round().clamp(0.0, img_height as f64) as u32;
    let px1 = (x1 * scale_factor).round().clamp(0.0, img_width as f64) as u32;
    let py1 = (y1 * scale_factor).round().clamp(0.0, img_height as f64) as u32;

    if px1 <= px0 || py1 <= py0 {
        return None;
    }
    Some((px0, py0, px1 - px0, py1 - py0))
}

/// Samples a center pixel and square RGB grid from `img` at display-local logical coordinates.
pub fn sample_loupe_from_image(
    img: &RgbaImage,
    logical_x: f64,
    logical_y: f64,
    scale_factor: f64,
    radius: u32,
) -> LoupeSample {
    let w = img.width().max(1);
    let h = img.height().max(1);
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };

    let cx = (logical_x * scale).round().clamp(0.0, (w - 1) as f64) as i64;
    let cy = (logical_y * scale).round().clamp(0.0, (h - 1) as f64) as i64;

    let center = img.get_pixel(cx as u32, cy as u32).0;
    let hex = format!("#{:02X}{:02X}{:02X}", center[0], center[1], center[2]);

    let r = radius.min(MAX_LOUPE_RADIUS) as i64;
    let grid_size = (2 * r + 1) as u32;
    let mut rgb = Vec::with_capacity((grid_size * grid_size * 3) as usize);

    for dy in -r..=r {
        for dx in -r..=r {
            let sx = cx + dx;
            let sy = cy + dy;
            if sx >= 0 && sx < w as i64 && sy >= 0 && sy < h as i64 {
                let p = img.get_pixel(sx as u32, sy as u32).0;
                rgb.push(p[0]);
                rgb.push(p[1]);
                rgb.push(p[2]);
            } else {
                // Dark neutral outside screen edge
                rgb.push(18);
                rgb.push(18);
                rgb.push(20);
            }
        }
    }

    LoupeSample {
        pixel_x: cx as u32,
        pixel_y: cy as u32,
        r: center[0],
        g: center[1],
        b: center[2],
        hex,
        grid_size,
        rgb,
    }
}

/// Clips a global window rect to the given display bounds and returns a display-local rect
/// if the intersection is large enough (`>= 24x24` points).
pub fn clip_window_to_display(
    wx: f64,
    wy: f64,
    ww: f64,
    wh: f64,
    disp_x: f64,
    disp_y: f64,
    disp_w: f64,
    disp_h: f64,
) -> Option<(f64, f64, f64, f64)> {
    let x0 = wx.max(disp_x);
    let y0 = wy.max(disp_y);
    let x1 = (wx + ww).min(disp_x + disp_w);
    let y1 = (wy + wh).min(disp_y + disp_h);
    let cw = x1 - x0;
    let ch = y1 - y0;
    if cw < 24.0 || ch < 24.0 {
        return None;
    }
    Some((x0 - disp_x, y0 - disp_y, cw, ch))
}

/// Finds the topmost window containing display-local logical point `(lx, ly)`.
pub fn hit_test_window(windows: &[WindowRect], lx: f64, ly: f64) -> Option<&WindowRect> {
    windows.iter().find(|w| {
        lx >= w.x && lx <= w.x + w.width && ly >= w.y && ly <= w.y + w.height
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn logical_crop_scales_and_normalizes_inverted_rects() {
        let crop = logical_rect_to_physical_crop(100.0, 50.0, -40.0, 25.0, 2.0, 1000, 800);
        assert_eq!(crop, Some((120, 100, 80, 50)));

        let clamped = logical_rect_to_physical_crop(-10.0, -5.0, 600.0, 500.0, 2.0, 1000, 800);
        assert_eq!(clamped, Some((0, 0, 1000, 800)));

        assert_eq!(
            logical_rect_to_physical_crop(10.0, 10.0, 0.0, 20.0, 2.0, 1000, 800),
            None
        );
    }

    #[test]
    fn loupe_samples_exact_pixel_and_grid_size() {
        let mut img = RgbaImage::from_pixel(20, 20, Rgba([10, 20, 30, 255]));
        img.put_pixel(10, 8, Rgba([0xFF, 0x7A, 0x00, 255]));

        let sample = sample_loupe_from_image(&img, 5.0, 4.0, 2.0, 3);
        assert_eq!(sample.pixel_x, 10);
        assert_eq!(sample.pixel_y, 8);
        assert_eq!(sample.hex, "#FF7A00");
        assert_eq!(sample.grid_size, 7);
        assert_eq!(sample.rgb.len(), 7 * 7 * 3);

        // Center cell of 7x7 grid is index 24 (row 3, col 3)
        let center_offset = (3 * 7 + 3) * 3;
        assert_eq!(&sample.rgb[center_offset..center_offset + 3], &[0xFF, 0x7A, 0x00]);
    }

    #[test]
    fn window_clip_and_z_order_hit_test() {
        let clipped = clip_window_to_display(1900.0, -20.0, 400.0, 300.0, 1920.0, 0.0, 1920.0, 1080.0);
        assert_eq!(clipped, Some((0.0, 0.0, 380.0, 280.0)));

        let tiny = clip_window_to_display(1900.0, 0.0, 30.0, 30.0, 1920.0, 0.0, 1920.0, 1080.0);
        assert_eq!(tiny, None);

        let windows = vec![
            WindowRect {
                id: 1,
                title: "Front".into(),
                app_name: "Finder".into(),
                x: 100.0,
                y: 100.0,
                width: 200.0,
                height: 200.0,
            },
            WindowRect {
                id: 2,
                title: "Back".into(),
                app_name: "Browser".into(),
                x: 50.0,
                y: 50.0,
                width: 500.0,
                height: 500.0,
            },
        ];

        assert_eq!(hit_test_window(&windows, 150.0, 150.0).map(|w| w.id), Some(1));
        assert_eq!(hit_test_window(&windows, 70.0, 70.0).map(|w| w.id), Some(2));
        assert_eq!(hit_test_window(&windows, 10.0, 10.0), None);
    }

    #[test]
    fn session_store_register_crop_loupe_and_discard() {
        let mut img = RgbaImage::from_pixel(200, 100, Rgba([42, 99, 200, 255]));
        img.put_pixel(40, 20, Rgba([1, 2, 3, 255]));
        let raw = RawDisplayCapture {
            display_id: 1,
            x: 0.0,
            y: 0.0,
            width: 100.0,
            height: 50.0,
            scale_factor: 2.0,
            image: img,
            icc_profile: None,
            windows: vec![],
        };

        let captured = register_raw_capture(raw).expect("register_raw_capture");
        assert_eq!(captured.pixel_width, 200);
        assert_eq!(captured.pixel_height, 100);
        assert!(captured.preview_uri.starts_with("file://"));

        let sample = sample_loupe(&captured.session_id, 20.0, 10.0, 2).expect("sample_loupe");
        assert_eq!(sample.hex, "#010203");

        let (png, pw, ph, lw, lh) =
            crop_session_to_png_bytes(&captured.session_id, 10.0, 10.0, 50.0, 25.0)
                .expect("crop_session_to_png_bytes");
        assert_eq!((pw, ph), (100, 50));
        assert!((lw - 50.0).abs() < 0.01);
        assert!((lh - 25.0).abs() < 0.01);
        assert!(png.starts_with(b"\x89PNG"));

        assert!(discard_capture_session(&captured.session_id));
        assert!(!discard_capture_session(&captured.session_id));
    }

    #[test]
    fn direct_capture_result_carries_display_id_for_repeat_on_original_monitor() {
        let result = DirectCaptureFileResult {
            file: CroppedFileResult {
                path: "/tmp/x.png".into(),
                file_uri: "file:///tmp/x.png".into(),
                pixel_width: 10,
                pixel_height: 10,
                logical_width: 5.0,
                logical_height: 5.0,
                byte_size: 1,
            },
            display_id: u32::MAX,
            display_x: -100.0,
            display_y: 0.0,
            display_width: 400.0,
            display_height: 300.0,
            scale_factor: 2.0,
        };
        // Large CGDirectDisplayID values must fit and survive as u32 without truncation.
        assert_eq!(result.display_id, u32::MAX);
        assert_eq!(result.display_x, -100.0);
        assert_eq!(result.scale_factor, 2.0);
    }

    #[test]
    fn crop_image_file_crops_exact_pixels_and_preserves_icc() {
        let mut img = RgbaImage::from_pixel(120, 80, Rgba([10, 20, 30, 255]));
        for y in 20..50 {
            for x in 30..70 {
                img.put_pixel(x, y, Rgba([220, 40, 80, 255]));
            }
        }
        let dir = std::env::temp_dir().join(format!("rpic-crop-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.png");
        let fake_icc = vec![0u8, 0, 0, 32, b't', b'e', b's', b't'];
        let png = encode_rgba_png(&img, Some(&fake_icc), false).unwrap();
        fs::write(&src, png).unwrap();

        let cropped = crop_image_file(&src, 30.0, 20.0, 40.0, 30.0).expect("crop_image_file");
        assert_eq!((cropped.pixel_width, cropped.pixel_height), (40, 30));
        let (out_rgba, out_icc) = load_rgba_and_icc(Path::new(&cropped.path)).unwrap();
        assert_eq!(out_rgba.get_pixel(0, 0).0, [220, 40, 80, 255]);
        assert_eq!(out_icc.as_deref(), Some(fake_icc.as_slice()));

        // Tiny invalid crop is rejected
        assert!(crop_image_file(&src, 10.0, 10.0, 2.0, 2.0).is_err());

        let _ = remove_temp_pin_file(Path::new(&cropped.path));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_stale_temp_files_only_removes_expired_managed_prefixes() {
        let dir = std::env::temp_dir().join(format!("rpic-sweep-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let managed = dir.join("pin-old.png");
        let crop_file = dir.join("crop-old.png");
        let foreign = dir.join("user-note.txt");
        fs::write(&managed, b"x").unwrap();
        fs::write(&crop_file, b"y").unwrap();
        fs::write(&foreign, b"keep").unwrap();

        // With 1-hour threshold, freshly created files are untouched
        assert_eq!(cleanup_stale_temp_files_in_dir(&dir, Duration::from_secs(3600)), 0);
        assert!(managed.exists() && crop_file.exists() && foreign.exists());

        // With 0-sec threshold, only managed prefixes are removed; foreign files survive
        assert_eq!(cleanup_stale_temp_files_in_dir(&dir, Duration::ZERO), 2);
        assert!(!managed.exists());
        assert!(!crop_file.exists());
        assert!(foreign.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
