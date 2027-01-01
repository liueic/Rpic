//! Cross-platform screen capture fallback (Windows / Linux) powered by `xcap`.

use std::path::Path;

use xcap::{Monitor, Window};

use crate::{CaptureError, RawDisplayCapture, ScreenPermissionStatus, WindowRect, clip_window_to_display};

pub fn start_native_file_drag(_path: &Path) -> Result<bool, CaptureError> {
    Ok(false)
}

pub fn check_screen_permission() -> ScreenPermissionStatus {
    ScreenPermissionStatus {
        granted: true,
        can_request: false,
        settings_url: String::new(),
        platform: std::env::consts::OS.to_owned(),
    }
}

pub fn request_screen_permission() -> bool {
    true
}

pub fn reset_screen_permission_cache() -> Result<(), CaptureError> {
    Ok(())
}

pub fn capture_display(preferred_display_id: u32) -> Result<RawDisplayCapture, CaptureError> {
    let monitors = Monitor::all().map_err(|e| CaptureError::Backend(e.to_string()))?;
    if monitors.is_empty() {
        return Err(CaptureError::NoDisplayFound);
    }

    let preferred = if preferred_display_id != 0 {
        monitors
            .iter()
            .find(|m| m.id().ok() == Some(preferred_display_id))
    } else {
        None
    };
    let monitor = preferred
        .or_else(|| monitors.iter().find(|m| m.is_primary().unwrap_or(false)))
        .unwrap_or(&monitors[0]);

    let display_id = monitor.id().unwrap_or(0);
    let scale = f64::from(monitor.scale_factor().unwrap_or(1.0)).clamp(1.0, 4.0);
    let phys_x = f64::from(monitor.x().unwrap_or(0));
    let phys_y = f64::from(monitor.y().unwrap_or(0));
    let image = monitor
        .capture_image()
        .map_err(|e| CaptureError::Backend(e.to_string()))?;

    let logical_w = (image.width() as f64 / scale).max(1.0);
    let logical_h = (image.height() as f64 / scale).max(1.0);
    let disp_x = phys_x / scale;
    let disp_y = phys_y / scale;

    let my_pid = std::process::id();
    let mut windows = Vec::new();
    if let Ok(all_windows) = Window::all() {
        for win in all_windows {
            if win.is_minimized().unwrap_or(false) {
                continue;
            }
            if win.pid().unwrap_or(0) == my_pid {
                continue;
            }
            let wx = f64::from(win.x().unwrap_or(0)) / scale;
            let wy = f64::from(win.y().unwrap_or(0)) / scale;
            let ww = f64::from(win.width().unwrap_or(0)) / scale;
            let wh = f64::from(win.height().unwrap_or(0)) / scale;

            if let Some((lx, ly, lw, lh)) =
                clip_window_to_display(wx, wy, ww, wh, disp_x, disp_y, logical_w, logical_h)
            {
                windows.push(WindowRect {
                    id: win.id().unwrap_or(0),
                    title: win.title().unwrap_or_default(),
                    app_name: win.app_name().unwrap_or_default(),
                    x: lx,
                    y: ly,
                    width: lw,
                    height: lh,
                });
            }
        }
    }

    Ok(RawDisplayCapture {
        display_id,
        x: disp_x,
        y: disp_y,
        width: logical_w,
        height: logical_h,
        scale_factor: scale,
        image,
        icc_profile: None,
        windows,
    })
}
