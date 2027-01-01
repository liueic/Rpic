//! macOS native screen capture backend using `ScreenCaptureKit` + `CoreGraphics`.

use std::ffi::c_void;
use std::path::Path;
use std::ptr;
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use block2::RcBlock;
use dispatch2::DispatchQueue;
use image::RgbaImage;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSDragOperation, NSDraggingContext, NSDraggingItem, NSDraggingSession,
    NSDraggingSource, NSImage, NSPasteboardWriting,
};
use objc2_core_foundation::{
    CFArray, CFData, CFDictionary, CFNumber, CFRetained, CFString, CGPoint, CGRect, CGSize,
};
use objc2_core_graphics::{
    CGBitmapContextCreate, CGColorSpace, CGContext, CGDirectDisplayID, CGDisplayBounds,
    CGDisplayCopyDisplayMode, CGDisplayIsOnline, CGDisplayMode, CGEvent, CGGetDisplaysWithPoint,
    CGImage, CGImageAlphaInfo, CGMainDisplayID, CGPreflightScreenCaptureAccess,
    CGRequestScreenCaptureAccess, CGWindowListCopyWindowInfo, CGWindowListOption, kCGNullWindowID,
};
use objc2_foundation::{
    NSArray, NSBundle, NSError, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
    NSURL,
};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCScreenshotManager, SCShareableContent, SCStreamConfiguration,
    SCWindow,
};

use crate::{CaptureError, RawDisplayCapture, ScreenPermissionStatus, WindowRect, clip_window_to_display};

const MACOS_SCREEN_CAPTURE_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    static kCGWindowNumber: *const c_void;
    static kCGWindowLayer: *const c_void;
    static kCGWindowOwnerPID: *const c_void;
    static kCGWindowOwnerName: *const c_void;
    static kCGWindowName: *const c_void;
    static kCGWindowAlpha: *const c_void;
    static kCGWindowBounds: *const c_void;

    fn CGRectMakeWithDictionaryRepresentation(dict: *const c_void, rect: *mut CGRect) -> bool;
}

pub fn check_screen_permission() -> ScreenPermissionStatus {
    let granted = CGPreflightScreenCaptureAccess();
    ScreenPermissionStatus {
        granted,
        can_request: !granted,
        settings_url: MACOS_SCREEN_CAPTURE_SETTINGS_URL.to_owned(),
        platform: "macos".to_owned(),
    }
}

pub fn request_screen_permission() -> bool {
    if CGPreflightScreenCaptureAccess() {
        return true;
    }
    CGRequestScreenCaptureAccess()
}

/// Clears stale macOS TCC ScreenCapture records for the app bundle via Apple's
/// `/usr/bin/tccutil reset ScreenCapture <bundle_id>` so users upgrading an ad-hoc
/// signed build can cleanly re-grant permission in System Settings.
pub fn reset_screen_permission_cache() -> Result<(), CaptureError> {
    let bundle_id = NSBundle::mainBundle()
        .bundleIdentifier()
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "dev.rpic.app".to_owned());
    let status = std::process::Command::new("/usr/bin/tccutil")
        .args(["reset", "ScreenCapture", &bundle_id])
        .status()
        .map_err(|e| CaptureError::Backend(format!("执行 tccutil 失败: {e}")))?;
    if status.success() {
        Ok(())
    } else {
        Err(CaptureError::Backend(format!(
            "重置旧版录屏权限缓存失败 (exit {:?})",
            status.code()
        )))
    }
}

/// Captures the display under the pointer (or primary), or a specific online display when
/// `preferred_display_id` is non-zero and still connected.
pub fn capture_display(preferred_display_id: u32) -> Result<RawDisplayCapture, CaptureError> {
    if !CGPreflightScreenCaptureAccess() {
        return Err(CaptureError::PermissionDenied);
    }

    let (display_id, bounds, pixel_w, pixel_h, scale_factor) =
        if preferred_display_id != 0 && CGDisplayIsOnline(preferred_display_id) {
            resolve_display(preferred_display_id)
        } else {
            resolve_active_display()
        };
    let windows = enumerate_visible_windows(display_id, bounds);
    let (image, icc_profile) = capture_display_with_sck(display_id, pixel_w, pixel_h)?;

    Ok(RawDisplayCapture {
        display_id,
        x: bounds.origin.x,
        y: bounds.origin.y,
        width: bounds.size.width,
        height: bounds.size.height,
        scale_factor,
        image,
        icc_profile,
        windows,
    })
}

fn resolve_active_display() -> (CGDirectDisplayID, CGRect, u32, u32, f64) {
    let mut display_id = CGMainDisplayID();

    if let Some(event) = CGEvent::new(None) {
        let loc: CGPoint = CGEvent::location(Some(&event));
        let mut found: CGDirectDisplayID = 0;
        let mut count: u32 = 0;
        let err = unsafe { CGGetDisplaysWithPoint(loc, 1, &mut found, &mut count) };
        if err.0 == 0 && count > 0 && found != 0 {
            display_id = found;
        }
    }

    resolve_display(display_id)
}

fn resolve_display(display_id: CGDirectDisplayID) -> (CGDirectDisplayID, CGRect, u32, u32, f64) {
    let bounds = CGDisplayBounds(display_id);
    let (pixel_w, pixel_h) = if let Some(mode) = CGDisplayCopyDisplayMode(display_id) {
        let pw = CGDisplayMode::pixel_width(Some(&mode)) as u32;
        let ph = CGDisplayMode::pixel_height(Some(&mode)) as u32;
        if pw > 0 && ph > 0 {
            (pw, ph)
        } else {
            (bounds.size.width.round().max(1.0) as u32, bounds.size.height.round().max(1.0) as u32)
        }
    } else {
        (bounds.size.width.round().max(1.0) as u32, bounds.size.height.round().max(1.0) as u32)
    };

    let scale_factor = if bounds.size.width > 0.0 {
        (pixel_w as f64 / bounds.size.width).clamp(1.0, 4.0)
    } else {
        1.0
    };

    (display_id, bounds, pixel_w, pixel_h, scale_factor)
}

fn capture_display_with_sck(
    target_display_id: CGDirectDisplayID,
    pixel_w: u32,
    pixel_h: u32,
) -> Result<(RgbaImage, Option<Vec<u8>>), CaptureError> {
    // Step 1: Fetch shareable displays via ScreenCaptureKit
    let (tx_content, rx_content) = mpsc::channel::<Result<Retained<SCShareableContent>, String>>();
    let tx_content = Mutex::new(Some(tx_content));
    let content_block = RcBlock::new(
        move |content: *mut SCShareableContent, err: *mut NSError| {
            let res = if !content.is_null() {
                unsafe { Retained::retain(content) }
                    .ok_or_else(|| "SCShareableContent retain 失败".to_owned())
            } else if !err.is_null() {
                let ns_err = unsafe { &*err };
                Err(ns_err.localizedDescription().to_string())
            } else {
                Err("获取可共享屏幕内容失败".to_owned())
            };
            if let Ok(mut guard) = tx_content.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(res);
                }
            }
        },
    );

    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            false,
            true,
            &content_block,
        );
    }

    let shareable = rx_content
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| CaptureError::Backend("获取屏幕列表超时".to_owned()))?
        .map_err(CaptureError::Backend)?;

    let displays = unsafe { shareable.displays() };
    let mut chosen: Option<Retained<SCDisplay>> = None;
    for i in 0..displays.count() {
        let d = displays.objectAtIndex(i);
        if unsafe { d.displayID() } == target_display_id {
            chosen = Some(d);
            break;
        }
    }
    let display = chosen
        .or_else(|| {
            if displays.count() > 0 {
                Some(displays.objectAtIndex(0))
            } else {
                None
            }
        })
        .ok_or(CaptureError::NoDisplayFound)?;

    // Step 2: Create filter & full-Retina stream configuration
    let empty_windows: Retained<NSArray<SCWindow>> = NSArray::new();
    let filter = unsafe {
        SCContentFilter::initWithDisplay_excludingWindows(
            SCContentFilter::alloc(),
            &display,
            &empty_windows,
        )
    };

    let config = unsafe { SCStreamConfiguration::new() };
    unsafe {
        config.setWidth(pixel_w as usize);
        config.setHeight(pixel_h as usize);
        config.setShowsCursor(false);
    }

    // Step 3: Capture single native high-res CGImage via SCScreenshotManager (macOS 14+)
    let (tx_img, rx_img) = mpsc::channel::<Result<CFRetained<CGImage>, String>>();
    let tx_img = Mutex::new(Some(tx_img));
    let img_block = RcBlock::new(move |img: *mut CGImage, err: *mut NSError| {
        let res = if !img.is_null() {
            unsafe { CFRetained::retain(ptr::NonNull::new_unchecked(img)) }
                .pipe_ok()
        } else if !err.is_null() {
            let ns_err = unsafe { &*err };
            Err(ns_err.localizedDescription().to_string())
        } else {
            Err("SCScreenshotManager 未返回图像".to_owned())
        };
        if let Ok(mut guard) = tx_img.lock() {
            if let Some(sender) = guard.take() {
                let _ = sender.send(res);
            }
        }
    });

    unsafe {
        SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
            &filter,
            &config,
            Some(&img_block),
        );
    }

    let cg_img = rx_img
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| CaptureError::Backend("屏幕捕获超时".to_owned()))?
        .map_err(|msg| {
            if msg.to_lowercase().contains("declined") || msg.to_lowercase().contains("permission") {
                CaptureError::PermissionDenied
            } else {
                CaptureError::Backend(msg)
            }
        })?;

    cg_image_to_rgba_and_icc(&cg_img)
}

trait PipeOk: Sized {
    fn pipe_ok<E>(self) -> Result<Self, E> {
        Ok(self)
    }
}
impl<T> PipeOk for T {}

fn cg_image_to_rgba_and_icc(
    cg_img: &CGImage,
) -> Result<(RgbaImage, Option<Vec<u8>>), CaptureError> {
    let width = CGImage::width(Some(cg_img));
    let height = CGImage::height(Some(cg_img));
    if width == 0 || height == 0 {
        return Err(CaptureError::Backend("捕获到空图像".to_owned()));
    }

    // Preserve the display's native ICC profile (typically Display P3 on modern Macs)
    let img_cs = CGImage::color_space(Some(cg_img));
    let icc_profile = img_cs.as_deref().and_then(|cs| {
        CGColorSpace::icc_data(Some(cs)).map(|data: CFRetained<CFData>| data.to_vec())
    });

    // Draw into a CGBitmapContext using the image's own color space so Display P3
    // pixels transfer 1:1 without gamut clipping, falling back to sRGB if needed.
    let target_cs = img_cs
        .or_else(CGColorSpace::new_device_rgb)
        .ok_or_else(|| CaptureError::Encode("无法创建色彩空间".to_owned()))?;

    let bytes_per_row = width * 4;
    let mut pixels = vec![0u8; bytes_per_row * height];
    // kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big (4 << 12)
    let bitmap_info = CGImageAlphaInfo::PremultipliedLast.0 | (4u32 << 12);

    let ctx = unsafe {
        CGBitmapContextCreate(
            pixels.as_mut_ptr().cast::<c_void>(),
            width,
            height,
            8,
            bytes_per_row,
            Some(&target_cs),
            bitmap_info,
        )
    }
    .or_else(|| {
        let fallback_cs = CGColorSpace::new_device_rgb()?;
        unsafe {
            CGBitmapContextCreate(
                pixels.as_mut_ptr().cast::<c_void>(),
                width,
                height,
                8,
                bytes_per_row,
                Some(&fallback_cs),
                bitmap_info,
            )
        }
    })
    .ok_or_else(|| CaptureError::Encode("无法创建 CoreGraphics 位图上下文".to_owned()))?;

    let rect = CGRect {
        origin: CGPoint { x: 0.0, y: 0.0 },
        size: CGSize {
            width: width as f64,
            height: height as f64,
        },
    };
    CGContext::draw_image(Some(&ctx), rect, Some(cg_img));

    let rgba = RgbaImage::from_raw(width as u32, height as u32, pixels)
        .ok_or_else(|| CaptureError::Encode("RGBA 缓冲区尺寸不匹配".to_owned()))?;

    Ok((rgba, icc_profile))
}

fn enumerate_visible_windows(
    _display_id: CGDirectDisplayID,
    disp_bounds: CGRect,
) -> Vec<WindowRect> {
    let options = CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements;
    let Some(list_raw) = CGWindowListCopyWindowInfo(options, kCGNullWindowID) else {
        return Vec::new();
    };

    let my_pid = std::process::id() as i64;
    let mut results = Vec::new();
    let count = list_raw.count();

    for i in 0..count {
        let entry_ptr = unsafe { CFArray::value_at_index(&list_raw, i) };
        if entry_ptr.is_null() {
            continue;
        }
        let dict = unsafe { &*(entry_ptr.cast::<CFDictionary>()) };

        let layer = dict_get_i64(dict, unsafe { kCGWindowLayer }).unwrap_or(-1);
        if layer != 0 {
            continue;
        }

        let pid = dict_get_i64(dict, unsafe { kCGWindowOwnerPID }).unwrap_or(0);
        if pid == my_pid {
            continue;
        }

        let alpha = dict_get_f64(dict, unsafe { kCGWindowAlpha }).unwrap_or(1.0);
        if alpha <= 0.01 {
            continue;
        }

        let Some(bounds) = dict_get_rect(dict, unsafe { kCGWindowBounds }) else {
            continue;
        };

        let Some((lx, ly, lw, lh)) = clip_window_to_display(
            bounds.origin.x,
            bounds.origin.y,
            bounds.size.width,
            bounds.size.height,
            disp_bounds.origin.x,
            disp_bounds.origin.y,
            disp_bounds.size.width,
            disp_bounds.size.height,
        ) else {
            continue;
        };

        let id = dict_get_i64(dict, unsafe { kCGWindowNumber }).unwrap_or(0) as u32;
        let app_name = dict_get_string(dict, unsafe { kCGWindowOwnerName }).unwrap_or_default();
        let title = dict_get_string(dict, unsafe { kCGWindowName }).unwrap_or_default();

        results.push(WindowRect {
            id,
            title,
            app_name,
            x: lx,
            y: ly,
            width: lw,
            height: lh,
        });
    }

    results
}

fn dict_get_raw(dict: &CFDictionary, key: *const c_void) -> *const c_void {
    unsafe { CFDictionary::value(dict, key) }
}

fn dict_get_i64(dict: &CFDictionary, key: *const c_void) -> Option<i64> {
    let val = dict_get_raw(dict, key);
    if val.is_null() {
        return None;
    }
    let num = unsafe { &*(val.cast::<CFNumber>()) };
    num.as_i64()
}

fn dict_get_f64(dict: &CFDictionary, key: *const c_void) -> Option<f64> {
    let val = dict_get_raw(dict, key);
    if val.is_null() {
        return None;
    }
    let num = unsafe { &*(val.cast::<CFNumber>()) };
    num.as_f64()
}

fn dict_get_string(dict: &CFDictionary, key: *const c_void) -> Option<String> {
    let val = dict_get_raw(dict, key);
    if val.is_null() {
        return None;
    }
    let cf_str = unsafe { &*(val.cast::<CFString>()) };
    Some(cf_str.to_string())
}

fn dict_get_rect(dict: &CFDictionary, key: *const c_void) -> Option<CGRect> {
    let val = dict_get_raw(dict, key);
    if val.is_null() {
        return None;
    }
    let mut rect = CGRect {
        origin: CGPoint { x: 0.0, y: 0.0 },
        size: CGSize {
            width: 0.0,
            height: 0.0,
        },
    };
    let ok = unsafe { CGRectMakeWithDictionaryRepresentation(val, &mut rect) };
    if ok { Some(rect) } else { None }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "RpicFileDragSource"]
    struct RpicFileDragSource;

    unsafe impl NSObjectProtocol for RpicFileDragSource {}

    unsafe impl NSDraggingSource for RpicFileDragSource {
        #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
        fn dragging_session_source_operation_mask(
            &self,
            _session: &NSDraggingSession,
            _context: NSDraggingContext,
        ) -> NSDragOperation {
            NSDragOperation::Copy
        }
    }
);

impl RpicFileDragSource {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        unsafe { msg_send![mtm.alloc::<Self>(), init] }
    }
}

thread_local! {
    static ACTIVE_DRAG_SOURCE: std::cell::RefCell<Option<Retained<RpicFileDragSource>>> =
        const { std::cell::RefCell::new(None) };
}

/// Initiates a native macOS `NSDraggingSession` carrying `file://` URL of `path` so the user
/// can drag the screenshot directly into WeChat, Feishu, Slack, Finder, Chrome, or Typora.
pub fn start_native_file_drag(path: &Path) -> Result<bool, CaptureError> {
    if !path.is_file() {
        return Err(CaptureError::Backend(format!(
            "待拖拽的文件不存在: {}",
            path.display()
        )));
    }

    let owned = path.to_path_buf();
    if let Some(mtm) = MainThreadMarker::new() {
        Ok(start_native_file_drag_on_main(mtm, &owned))
    } else {
        let mut started = false;
        DispatchQueue::main().exec_sync(|| {
            if let Some(mtm) = MainThreadMarker::new() {
                started = start_native_file_drag_on_main(mtm, &owned);
            }
        });
        Ok(started)
    }
}

fn start_native_file_drag_on_main(mtm: MainThreadMarker, path: &Path) -> bool {
    let app = NSApplication::sharedApplication(mtm);
    let Some(event) = app.currentEvent() else {
        return false;
    };
    let Some(window) = event.window(mtm).or_else(|| app.keyWindow()) else {
        return false;
    };
    let Some(content_view) = window.contentView() else {
        return false;
    };

    let path_str = path.to_string_lossy();
    let ns_path = NSString::from_str(&path_str);
    let file_url = NSURL::fileURLWithPath(&ns_path);
    let writer: &ProtocolObject<dyn NSPasteboardWriting> = ProtocolObject::from_ref(&*file_url);
    let drag_item = NSDraggingItem::initWithPasteboardWriter(NSDraggingItem::alloc(), writer);

    // Load a crisp drag preview image sized to a pleasant macOS drag badge (max 156pt).
    let preview_img = NSImage::initWithContentsOfFile(NSImage::alloc(), &ns_path);
    let (draw_w, draw_h) = if let Some(ref img) = preview_img {
        let sz = img.size();
        if sz.width > 0.0 && sz.height > 0.0 {
            let max_side = 156.0_f64;
            let scale = (max_side / sz.width.max(sz.height)).min(1.0);
            ((sz.width * scale).max(48.0), (sz.height * scale).max(48.0))
        } else {
            (120.0, 90.0)
        }
    } else {
        (120.0, 90.0)
    };

    let win_pt = event.locationInWindow();
    let view_pt = content_view.convertPoint_fromView(win_pt, None);
    let drag_frame = NSRect {
        origin: NSPoint {
            x: view_pt.x - draw_w * 0.5,
            y: view_pt.y - draw_h * 0.5,
        },
        size: NSSize {
            width: draw_w,
            height: draw_h,
        },
    };
    let contents: Option<&AnyObject> = preview_img.as_deref().map(|i| i as &AnyObject);
    unsafe {
        drag_item.setDraggingFrame_contents(drag_frame, contents);
    }

    let items = NSArray::from_retained_slice(&[drag_item]);
    let source = RpicFileDragSource::new(mtm);
    let source_proto: &ProtocolObject<dyn NSDraggingSource> = ProtocolObject::from_ref(&*source);

    let _session = content_view.beginDraggingSessionWithItems_event_source(
        &items,
        &event,
        source_proto,
    );
    ACTIVE_DRAG_SOURCE.with(|slot| {
        *slot.borrow_mut() = Some(source);
    });
    true
}
