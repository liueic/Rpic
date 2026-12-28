//! Renders native Apple SF Symbols to crisp monochrome template PNG data URIs on macOS.
//!
//! Uses AppKit's `NSImage(systemSymbolName:accessibilityDescription:)` via the Objective-C
//! runtime with zero additional crate dependencies, returning a `data:image/png;base64,...`
//! template image whose opaque alpha mask can be recolored with NSH's `tintColor`.
//!
//! On non-macOS platforms (or if a symbol name is unavailable), returns an empty string so
//! the TSX `NativeIcon` component falls back seamlessly to its crisp monochrome SVG icons.

#[cfg(target_os = "macos")]
mod macos {
    use std::collections::HashMap;
    use std::ffi::{c_char, c_void, CString};
    use std::sync::{Mutex, OnceLock};

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct NSPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct NSSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct NSRect {
        origin: NSPoint,
        size: NSSize,
    }

    #[link(name = "objc")]
    unsafe extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
        fn objc_msgSend();
    }

    #[link(name = "Foundation", kind = "framework")]
    unsafe extern "C" {}

    #[link(name = "AppKit", kind = "framework")]
    unsafe extern "C" {}

    const NS_IMAGE_SYMBOL_SCALE_MEDIUM: isize = 2;
    const NS_COMPOSITING_OPERATION_SOURCE_OVER: usize = 2;
    const NS_BITMAP_IMAGE_FILE_TYPE_PNG: usize = 4;

    fn cache() -> &'static Mutex<HashMap<String, String>> {
        static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
        CACHE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn cls(name: &std::ffi::CStr) -> *mut c_void {
        unsafe { objc_getClass(name.as_ptr()) }
    }

    fn sel(name: &std::ffi::CStr) -> *mut c_void {
        unsafe { sel_registerName(name.as_ptr()) }
    }

    fn weight_value(weight: &str) -> f64 {
        match weight {
            "ultralight" => -0.8,
            "thin" => -0.6,
            "light" => -0.4,
            "medium" => 0.23,
            "semibold" => 0.30,
            "bold" => 0.40,
            "heavy" => 0.56,
            "black" => 0.62,
            _ => 0.0, // regular
        }
    }

    fn base64_encode(input: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
        let mut i = 0;
        while i < input.len() {
            let b0 = input[i] as u32;
            let b1 = if i + 1 < input.len() { input[i + 1] as u32 } else { 0 };
            let b2 = if i + 2 < input.len() { input[i + 2] as u32 } else { 0 };
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            if i + 1 < input.len() {
                out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
            if i + 2 < input.len() {
                out.push(TABLE[(n & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
            i += 3;
        }
        out
    }

    unsafe fn ns_string(s: &str) -> *mut c_void {
        let Ok(cstr) = CString::new(s) else {
            return std::ptr::null_mut();
        };
        let ns_str_cls = cls(c"NSString");
        let s_with_utf8 = sel(c"stringWithUTF8String:");
        let f: unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_char) -> *mut c_void =
            unsafe { std::mem::transmute(objc_msgSend as *const ()) };
        unsafe { f(ns_str_cls, s_with_utf8, cstr.as_ptr()) }
    }

    fn render_symbol_png(name: &str, point_size: u32, weight: &str) -> Option<Vec<u8>> {
        let clamped_pt = point_size.clamp(10, 64);
        // Render at 3x into a fixed square em-box so every symbol keeps its native
        // pointSize aspect ratio and optical baseline alignment (no per-symbol stretching).
        let canvas_px = ((clamped_pt as f64) * 3.0 * 1.25).ceil() as isize;

        unsafe {
            let pool = objc_autoreleasePoolPush();
            let result = (|| -> Option<Vec<u8>> {
                let sym_name = ns_string(name);
                if sym_name.is_null() {
                    return None;
                }

                let ns_image_cls = cls(c"NSImage");
                if ns_image_cls.is_null() {
                    return None;
                }

                let image_with_sym: unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    *mut c_void,
                    *mut c_void,
                ) -> *mut c_void = std::mem::transmute(objc_msgSend as *const ());
                let base_img = image_with_sym(
                    ns_image_cls,
                    sel(c"imageWithSystemSymbolName:accessibilityDescription:"),
                    sym_name,
                    std::ptr::null_mut(),
                );
                if base_img.is_null() {
                    return None;
                }

                let cfg_cls = cls(c"NSImageSymbolConfiguration");
                let mut img = base_img;
                if !cfg_cls.is_null() {
                    let cfg_fn: unsafe extern "C" fn(
                        *mut c_void,
                        *mut c_void,
                        f64,
                        f64,
                        isize,
                    ) -> *mut c_void = std::mem::transmute(objc_msgSend as *const ());
                    let cfg = cfg_fn(
                        cfg_cls,
                        sel(c"configurationWithPointSize:weight:scale:"),
                        (clamped_pt as f64) * 3.0,
                        weight_value(weight),
                        NS_IMAGE_SYMBOL_SCALE_MEDIUM,
                    );
                    if !cfg.is_null() {
                        let apply_cfg: unsafe extern "C" fn(
                            *mut c_void,
                            *mut c_void,
                            *mut c_void,
                        ) -> *mut c_void = std::mem::transmute(objc_msgSend as *const ());
                        let configured =
                            apply_cfg(base_img, sel(c"imageWithSymbolConfiguration:"), cfg);
                        if !configured.is_null() {
                            img = configured;
                        }
                    }
                }

                let size_fn: unsafe extern "C" fn(*mut c_void, *mut c_void) -> NSSize =
                    std::mem::transmute(objc_msgSend as *const ());
                let img_size = size_fn(img, sel(c"size"));
                if img_size.width <= 0.0 || img_size.height <= 0.0 || !img_size.width.is_finite() {
                    return None;
                }

                let draw_w = img_size.width;
                let draw_h = img_size.height;
                let draw_rect = NSRect {
                    origin: NSPoint {
                        x: ((canvas_px as f64) - draw_w) * 0.5,
                        y: ((canvas_px as f64) - draw_h) * 0.5,
                    },
                    size: NSSize {
                        width: draw_w,
                        height: draw_h,
                    },
                };
                let zero_rect = NSRect {
                    origin: NSPoint { x: 0.0, y: 0.0 },
                    size: NSSize {
                        width: 0.0,
                        height: 0.0,
                    },
                };

                let rep_cls = cls(c"NSBitmapImageRep");
                let color_space = ns_string("NSDeviceRGBColorSpace");
                if rep_cls.is_null() || color_space.is_null() {
                    return None;
                }

                let alloc_fn: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
                    std::mem::transmute(objc_msgSend as *const ());
                let rep_alloc = alloc_fn(rep_cls, sel(c"alloc"));
                if rep_alloc.is_null() {
                    return None;
                }

                #[allow(clippy::too_many_arguments)]
                let init_rep: unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    *mut *mut u8,
                    isize,
                    isize,
                    isize,
                    isize,
                    i8,
                    i8,
                    *mut c_void,
                    isize,
                    isize,
                ) -> *mut c_void = std::mem::transmute(objc_msgSend as *const ());
                let rep = init_rep(
                    rep_alloc,
                    sel(c"initWithBitmapDataPlanes:pixelsWide:pixelsHigh:bitsPerSample:samplesPerPixel:hasAlpha:isPlanar:colorSpaceName:bytesPerRow:bitsPerPixel:"),
                    std::ptr::null_mut(),
                    canvas_px,
                    canvas_px,
                    8,
                    4,
                    1,
                    0,
                    color_space,
                    canvas_px * 4,
                    32,
                );
                if rep.is_null() {
                    return None;
                }

                let ctx_cls = cls(c"NSGraphicsContext");
                let prev_ctx_fn: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
                    std::mem::transmute(objc_msgSend as *const ());
                let prev_ctx = prev_ctx_fn(ctx_cls, sel(c"currentContext"));

                let ctx_for_rep: unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    *mut c_void,
                ) -> *mut c_void = std::mem::transmute(objc_msgSend as *const ());
                let ctx = ctx_for_rep(ctx_cls, sel(c"graphicsContextWithBitmapImageRep:"), rep);

                let set_ctx: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) =
                    std::mem::transmute(objc_msgSend as *const ());
                let save_restore: unsafe extern "C" fn(*mut c_void, *mut c_void) =
                    std::mem::transmute(objc_msgSend as *const ());

                let png_bytes = if !ctx.is_null() {
                    save_restore(ctx_cls, sel(c"saveGraphicsState"));
                    set_ctx(ctx_cls, sel(c"setCurrentContext:"), ctx);

                    let draw_fn: unsafe extern "C" fn(
                        *mut c_void,
                        *mut c_void,
                        NSRect,
                        NSRect,
                        usize,
                        f64,
                    ) = std::mem::transmute(objc_msgSend as *const ());
                    draw_fn(
                        img,
                        sel(c"drawInRect:fromRect:operation:fraction:"),
                        draw_rect,
                        zero_rect,
                        NS_COMPOSITING_OPERATION_SOURCE_OVER,
                        1.0,
                    );

                    set_ctx(ctx_cls, sel(c"setCurrentContext:"), prev_ctx);
                    save_restore(ctx_cls, sel(c"restoreGraphicsState"));

                    // Normalize RGB channels to pure black while keeping exact anti-aliased alpha,
                    // ensuring reliable tinting via NSH's `tintColor` in both Light and Dark mode.
                    let bitmap_data_fn: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut u8 =
                        std::mem::transmute(objc_msgSend as *const ());
                    let ptr = bitmap_data_fn(rep, sel(c"bitmapData"));
                    if !ptr.is_null() {
                        let len = (canvas_px * canvas_px * 4) as usize;
                        let pixels = std::slice::from_raw_parts_mut(ptr, len);
                        for px in pixels.chunks_exact_mut(4) {
                            px[0] = 0;
                            px[1] = 0;
                            px[2] = 0;
                        }
                    }

                    let repr_fn: unsafe extern "C" fn(
                        *mut c_void,
                        *mut c_void,
                        usize,
                        *mut c_void,
                    ) -> *mut c_void = std::mem::transmute(objc_msgSend as *const ());
                    let data = repr_fn(
                        rep,
                        sel(c"representationUsingType:properties:"),
                        NS_BITMAP_IMAGE_FILE_TYPE_PNG,
                        std::ptr::null_mut(),
                    );
                    if data.is_null() {
                        None
                    } else {
                        let bytes_fn: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *const u8 =
                            std::mem::transmute(objc_msgSend as *const ());
                        let len_fn: unsafe extern "C" fn(*mut c_void, *mut c_void) -> usize =
                            std::mem::transmute(objc_msgSend as *const ());
                        let bytes_ptr = bytes_fn(data, sel(c"bytes"));
                        let data_len = len_fn(data, sel(c"length"));
                        if bytes_ptr.is_null() || data_len == 0 {
                            None
                        } else {
                            Some(std::slice::from_raw_parts(bytes_ptr, data_len).to_vec())
                        }
                    }
                } else {
                    None
                };

                let release_fn: unsafe extern "C" fn(*mut c_void, *mut c_void) =
                    std::mem::transmute(objc_msgSend as *const ());
                release_fn(rep, sel(c"release"));

                png_bytes
            })();
            objc_autoreleasePoolPop(pool);
            result
        }
    }

    pub fn sf_symbol_uri(name: &str, point_size: u32, weight: &str) -> String {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return String::new();
        }
        let norm_pt = point_size.clamp(10, 64);
        let norm_w = if weight.is_empty() { "regular" } else { weight };
        let key = format!("{trimmed}|{norm_pt}|{norm_w}");

        if let Ok(guard) = cache().lock() {
            if let Some(hit) = guard.get(&key) {
                return hit.clone();
            }
        }

        let uri = render_symbol_png(trimmed, norm_pt, norm_w)
            .map(|png| format!("data:image/png;base64,{}", base64_encode(&png)))
            .unwrap_or_default();

        if let Ok(mut guard) = cache().lock() {
            guard.insert(key, uri.clone());
        }
        uri
    }
}

pub fn sf_symbol_uri(name: &str, point_size: u32, weight: &str) -> String {
    #[cfg(target_os = "macos")]
    {
        macos::sf_symbol_uri(name, point_size, weight)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (name, point_size, weight);
        String::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_or_gracefully_returns_empty() {
        let uri = sf_symbol_uri("cloud", 16, "regular");
        if cfg!(target_os = "macos") {
            assert!(
                uri.starts_with("data:image/png;base64,"),
                "expected PNG data URI for macOS SF Symbol 'cloud', got len={}",
                uri.len()
            );
        } else {
            assert!(uri.is_empty());
        }
    }

    #[test]
    fn unknown_symbol_returns_empty() {
        let uri = sf_symbol_uri("rpic.nonexistent.symbol.xyz", 16, "regular");
        assert!(uri.is_empty());
    }
}
