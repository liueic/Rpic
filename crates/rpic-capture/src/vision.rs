//! Native Apple Vision engine (+0 KB model bloat, hardware Apple Neural Engine)
//! powering BOTH:
//! 1. One-click Smart Privacy Redaction (`detect_sensitive_regions`): token-level PII/secret
//!    bounding boxes (`VNRecognizeTextRequest` + `boundingBoxForRange:`) + face/avatar
//!    detection (`VNDetectFaceRectanglesRequest`) + QR/barcode detection (`VNDetectBarcodesRequest`).
//! 2. Shottr-style offline OCR & QR extraction (`recognize_text_and_barcodes`).
//!
//! On non-macOS platforms, returns `supported: false` cleanly with zero extra dependencies.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::pii::{SensitiveCategory, SmartRedactOptions};
use crate::CaptureError;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrTextLine {
    pub text: String,
    pub confidence: f32,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrBarcode {
    pub payload: String,
    pub symbology: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionOcrResult {
    pub supported: bool,
    pub text: String,
    pub lines: Vec<OcrTextLine>,
    pub barcodes: Vec<OcrBarcode>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SensitiveRegion {
    pub category: SensitiveCategory,
    pub label: String,
    pub preview: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartRedactReport {
    pub supported: bool,
    pub regions: Vec<SensitiveRegion>,
    pub duration_ms: u64,
}

pub fn recognize_text_and_barcodes(path: &Path) -> Result<VisionOcrResult, CaptureError> {
    #[cfg(target_os = "macos")]
    {
        macos_imp::recognize_text_and_barcodes(path)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Ok(VisionOcrResult {
            supported: false,
            text: String::new(),
            lines: Vec::new(),
            barcodes: Vec::new(),
            duration_ms: 0,
        })
    }
}

pub fn detect_sensitive_regions(
    path: &Path,
    opts: &SmartRedactOptions,
) -> Result<SmartRedactReport, CaptureError> {
    #[cfg(target_os = "macos")]
    {
        macos_imp::detect_sensitive_regions(path, opts)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, opts);
        Ok(SmartRedactReport {
            supported: false,
            regions: Vec::new(),
            duration_ms: 0,
        })
    }
}

#[cfg(target_os = "macos")]
mod macos_imp {
    use std::ffi::c_void;
    use std::path::Path;
    use std::time::Instant;

    use objc2::rc::Retained;
    use objc2::AnyThread;
    use objc2_core_foundation::{CFRetained, CGRect};
    use objc2_core_graphics::{
        CGBitmapContextCreate, CGBitmapContextCreateImage, CGColorSpace, CGContext, CGImage,
        CGImageAlphaInfo,
    };
    use objc2_foundation::{NSArray, NSDictionary, NSRange, NSString};
    use objc2_vision::{
        VNDetectBarcodesRequest, VNDetectFaceRectanglesRequest, VNImageOption,
        VNImageRequestHandler, VNRecognizeTextRequest, VNRequest, VNRequestTextRecognitionLevel,
    };

    use super::{OcrBarcode, OcrTextLine, SensitiveRegion, SmartRedactReport, VisionOcrResult};
    use crate::pii::{detect_sensitive_spans, mask_snippet, SensitiveCategory, SmartRedactOptions};
    use crate::CaptureError;

    const MAX_VISION_EDGE: usize = 1600;

    fn load_cg_image(path: &Path) -> Result<(CFRetained<CGImage>, f64, f64), CaptureError> {
        let img = image::open(path)
            .map_err(|e| CaptureError::Encode(format!("读取图片失败: {e}")))?
            .to_rgba8();
        let orig_w = img.width() as usize;
        let orig_h = img.height() as usize;
        if orig_w == 0 || orig_h == 0 {
            return Err(CaptureError::Encode("图片尺寸为空".to_owned()));
        }

        // Convert RGBA straight -> premultiplied into a CGBitmapContext and snapshot as CGImage
        let mut pixels = img.into_raw();
        for px in pixels.chunks_exact_mut(4) {
            let a = px[3];
            if a < 255 {
                let af = u16::from(a);
                px[0] = ((u16::from(px[0]) * af + 127) / 255) as u8;
                px[1] = ((u16::from(px[1]) * af + 127) / 255) as u8;
                px[2] = ((u16::from(px[2]) * af + 127) / 255) as u8;
            }
        }

        let cs = CGColorSpace::new_device_rgb()
            .ok_or_else(|| CaptureError::Encode("无法创建 RGB 色彩空间".to_owned()))?;
        let bitmap_info = CGImageAlphaInfo::PremultipliedLast.0 | (4u32 << 12);
        let ctx = unsafe {
            CGBitmapContextCreate(
                pixels.as_mut_ptr().cast::<c_void>(),
                orig_w,
                orig_h,
                8,
                orig_w * 4,
                Some(&cs),
                bitmap_info,
            )
        }
        .ok_or_else(|| CaptureError::Encode("无法创建 CoreGraphics 位图上下文".to_owned()))?;

        let full_cg = CGBitmapContextCreateImage(Some(&ctx))
            .ok_or_else(|| CaptureError::Encode("生成 CGImage 失败".to_owned()))?;

        // Downscale oversized Retina images to <= 1600px on the long edge before Vision
        // inference (~3-5x faster). Normalized Vision coordinates still map cleanly back to
        // original `(orig_w, orig_h)` pixels.
        let max_edge = orig_w.max(orig_h);
        if max_edge > MAX_VISION_EDGE {
            let scale = MAX_VISION_EDGE as f64 / max_edge as f64;
            let dw = ((orig_w as f64 * scale).round() as usize).max(1);
            let dh = ((orig_h as f64 * scale).round() as usize).max(1);
            if let Some(scaled_ctx) = unsafe {
                CGBitmapContextCreate(
                    std::ptr::null_mut(),
                    dw,
                    dh,
                    8,
                    dw * 4,
                    Some(&cs),
                    bitmap_info,
                )
            } {
                let rect = CGRect {
                    origin: objc2_core_foundation::CGPoint { x: 0.0, y: 0.0 },
                    size: objc2_core_foundation::CGSize {
                        width: dw as f64,
                        height: dh as f64,
                    },
                };
                CGContext::draw_image(Some(&scaled_ctx), rect, Some(&full_cg));
                if let Some(scaled_cg) = CGBitmapContextCreateImage(Some(&scaled_ctx)) {
                    return Ok((scaled_cg, orig_w as f64, orig_h as f64));
                }
            }
        }

        Ok((full_cg, orig_w as f64, orig_h as f64))
    }

    /// Converts Apple Vision normalized bottom-left CGRect (0..1) into top-left image pixels.
    fn vision_rect_to_pixels(rect: CGRect, img_w: f64, img_h: f64, pad_ratio: f64) -> (f32, f32, f32, f32) {
        let raw_x = rect.origin.x * img_w;
        let raw_y = (1.0 - rect.origin.y - rect.size.height) * img_h;
        let raw_w = rect.size.width * img_w;
        let raw_h = rect.size.height * img_h;

        let pad_x = (raw_h * pad_ratio).clamp(2.0, 12.0);
        let pad_y = (raw_h * pad_ratio).clamp(2.0, 10.0);

        let x0 = (raw_x - pad_x).clamp(0.0, img_w);
        let y0 = (raw_y - pad_y).clamp(0.0, img_h);
        let x1 = (raw_x + raw_w + pad_x).clamp(0.0, img_w);
        let y1 = (raw_y + raw_h + pad_y).clamp(0.0, img_h);

        (x0 as f32, y0 as f32, (x1 - x0).max(1.0) as f32, (y1 - y0).max(1.0) as f32)
    }

    fn build_text_request() -> Retained<VNRecognizeTextRequest> {
        let req = VNRecognizeTextRequest::new();
        req.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
        // Language correction adds ~25s stall on macOS 27 and corrupts API keys/code tokens.
        req.setUsesLanguageCorrection(false);
        let zh_hans = NSString::from_str("zh-Hans");
        let en_us = NSString::from_str("en-US");
        let langs = NSArray::from_retained_slice(&[zh_hans, en_us]);
        req.setRecognitionLanguages(&langs);
        req
    }

    pub fn recognize_text_and_barcodes(path: &Path) -> Result<VisionOcrResult, CaptureError> {
        let started = Instant::now();
        let (cg_img, img_w, img_h) = load_cg_image(path)?;

        let text_req = build_text_request();
        let barcode_req = unsafe { VNDetectBarcodesRequest::new() };

        let empty_opts: Retained<NSDictionary<VNImageOption, objc2::runtime::AnyObject>> =
            NSDictionary::new();
        let handler = unsafe {
            VNImageRequestHandler::initWithCGImage_options(
                VNImageRequestHandler::alloc(),
                &cg_img,
                &empty_opts,
            )
        };

        let req_refs: [&VNRequest; 2] = [text_req.as_ref(), barcode_req.as_ref()];
        let requests = NSArray::from_slice(&req_refs);
        handler
            .performRequests_error(&requests)
            .map_err(|e| CaptureError::Backend(format!("Vision 识别失败: {}", e.localizedDescription())))?;

        let mut lines = Vec::new();
        if let Some(results) = text_req.results() {
            for i in 0..results.count() {
                let obs = results.objectAtIndex(i);
                let candidates = obs.topCandidates(1);
                if candidates.count() == 0 {
                    continue;
                }
                let top = candidates.objectAtIndex(0);
                let text = top.string().to_string();
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let conf = top.confidence();
                let bbox = unsafe { obs.boundingBox() };
                let (x, y, width, height) = vision_rect_to_pixels(bbox, img_w, img_h, 0.0);
                lines.push(OcrTextLine {
                    text: trimmed.to_owned(),
                    confidence: conf,
                    x,
                    y,
                    width,
                    height,
                });
            }
        }

        // Sort visual reading order (top-to-bottom, then left-to-right within same row)
        lines.sort_by(|a, b| {
            let same_row = (a.y - b.y).abs() < (a.height.min(b.height) * 0.5).max(8.0);
            if same_row {
                a.x.total_cmp(&b.x)
            } else {
                a.y.total_cmp(&b.y)
            }
        });

        let mut barcodes = Vec::new();
        if let Some(results) = unsafe { barcode_req.results() } {
            for i in 0..results.count() {
                let obs = results.objectAtIndex(i);
                let payload = unsafe { obs.payloadStringValue() }
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                let symbology = unsafe { obs.symbology() }.to_string();
                let bbox = unsafe { obs.boundingBox() };
                let (x, y, width, height) = vision_rect_to_pixels(bbox, img_w, img_h, 0.04);
                barcodes.push(OcrBarcode {
                    payload,
                    symbology,
                    x,
                    y,
                    width,
                    height,
                });
            }
        }

        let joined_text = lines
            .iter()
            .map(|l| l.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");

        Ok(VisionOcrResult {
            supported: true,
            text: joined_text,
            lines,
            barcodes,
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }

    pub fn detect_sensitive_regions(
        path: &Path,
        opts: &SmartRedactOptions,
    ) -> Result<SmartRedactReport, CaptureError> {
        let started = Instant::now();
        let (cg_img, img_w, img_h) = load_cg_image(path)?;

        let need_text = opts.secrets || opts.contacts || opts.network;
        let text_req = if need_text { Some(build_text_request()) } else { None };
        let face_req = if opts.faces {
            Some(unsafe { VNDetectFaceRectanglesRequest::new() })
        } else {
            None
        };
        let barcode_req = if opts.barcodes {
            Some(unsafe { VNDetectBarcodesRequest::new() })
        } else {
            None
        };

        let mut req_vec: Vec<&VNRequest> = Vec::new();
        if let Some(ref r) = text_req {
            req_vec.push(r.as_ref());
        }
        if let Some(ref r) = face_req {
            req_vec.push(r.as_ref());
        }
        if let Some(ref r) = barcode_req {
            req_vec.push(r.as_ref());
        }

        if req_vec.is_empty() {
            return Ok(SmartRedactReport {
                supported: true,
                regions: Vec::new(),
                duration_ms: 0,
            });
        }

        let empty_opts: Retained<NSDictionary<VNImageOption, objc2::runtime::AnyObject>> =
            NSDictionary::new();
        let handler = unsafe {
            VNImageRequestHandler::initWithCGImage_options(
                VNImageRequestHandler::alloc(),
                &cg_img,
                &empty_opts,
            )
        };
        let requests = NSArray::from_slice(&req_vec);
        handler
            .performRequests_error(&requests)
            .map_err(|e| CaptureError::Backend(format!("Vision 隐私识别失败: {}", e.localizedDescription())))?;

        let mut regions = Vec::new();

        // 1. Token-level text PII & Secret redaction via VNRecognizedText::boundingBoxForRange
        if let Some(ref req) = text_req {
            if let Some(results) = req.results() {
                for i in 0..results.count() {
                    let obs = results.objectAtIndex(i);
                    let candidates = obs.topCandidates(1);
                    if candidates.count() == 0 {
                        continue;
                    }
                    let top = candidates.objectAtIndex(0);
                    let line_str = top.string().to_string();
                    let spans = detect_sensitive_spans(&line_str, opts);
                    if spans.is_empty() {
                        continue;
                    }
                    let line_bbox = unsafe { obs.boundingBox() };
                    let total_utf16 = line_str.encode_utf16().count().max(1);

                    for span in spans {
                        let ns_range = NSRange::new(span.utf16_start, span.utf16_len);
                        let sub_bbox = unsafe { top.boundingBoxForRange_error(ns_range) }
                            .ok()
                            .map(|rect_obs| unsafe { rect_obs.boundingBox() })
                            .unwrap_or_else(|| {
                                // Fallback: proportional horizontal slice of line_bbox
                                let frac_start = span.utf16_start as f64 / total_utf16 as f64;
                                let frac_len = span.utf16_len as f64 / total_utf16 as f64;
                                CGRect {
                                    origin: objc2_core_foundation::CGPoint {
                                        x: line_bbox.origin.x + line_bbox.size.width * frac_start,
                                        y: line_bbox.origin.y,
                                    },
                                    size: objc2_core_foundation::CGSize {
                                        width: line_bbox.size.width * frac_len,
                                        height: line_bbox.size.height,
                                    },
                                }
                            });

                        let (x, y, width, height) = vision_rect_to_pixels(sub_bbox, img_w, img_h, 0.16);
                        regions.push(SensitiveRegion {
                            category: span.category,
                            label: span.category.zh_label().to_owned(),
                            preview: span.masked_preview,
                            x,
                            y,
                            width,
                            height,
                        });
                    }
                }
            }
        }

        // 2. Human faces / avatars
        if let Some(ref req) = face_req {
            if let Some(results) = unsafe { req.results() } {
                for i in 0..results.count() {
                    let obs = results.objectAtIndex(i);
                    let bbox = unsafe { obs.boundingBox() };
                    let (x, y, width, height) = vision_rect_to_pixels(bbox, img_w, img_h, 0.14);
                    regions.push(SensitiveRegion {
                        category: SensitiveCategory::Face,
                        label: SensitiveCategory::Face.zh_label().to_owned(),
                        preview: "人脸区域".to_owned(),
                        x,
                        y,
                        width,
                        height,
                    });
                }
            }
        }

        // 3. QR codes / Barcodes
        if let Some(ref req) = barcode_req {
            if let Some(results) = unsafe { req.results() } {
                for i in 0..results.count() {
                    let obs = results.objectAtIndex(i);
                    let bbox = unsafe { obs.boundingBox() };
                    let (x, y, width, height) = vision_rect_to_pixels(bbox, img_w, img_h, 0.08);
                    let payload = unsafe { obs.payloadStringValue() }
                        .map(|s| mask_snippet(&s.to_string()))
                        .unwrap_or_else(|| "二维码".to_owned());
                    regions.push(SensitiveRegion {
                        category: SensitiveCategory::Barcode,
                        label: SensitiveCategory::Barcode.zh_label().to_owned(),
                        preview: payload,
                        x,
                        y,
                        width,
                        height,
                    });
                }
            }
        }

        Ok(SmartRedactReport {
            supported: true,
            regions,
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }
}

#[cfg(all(test, target_os = "macos"))]
mod macos_tests {
    use super::*;
    use crate::annotate::{apply_annotations, AnnotationOp};
    use image::{Rgba, RgbaImage};

    #[test]
    fn apple_vision_recognizes_text_and_detects_token_level_pii() {
        let mut img = RgbaImage::from_pixel(900, 220, Rgba([255, 255, 255, 255]));
        apply_annotations(
            &mut img,
            &[
                AnnotationOp::Text {
                    x: 40.0,
                    y: 40.0,
                    text: "API_KEY=sk-proj-abcdef1234567890xyz".into(),
                    color: "#111111".into(),
                    font_size: 36.0,
                },
                AnnotationOp::Text {
                    x: 40.0,
                    y: 120.0,
                    text: "Email: alice@example.com".into(),
                    color: "#111111".into(),
                    font_size: 36.0,
                },
            ],
        );

        let path = std::env::temp_dir().join(format!("rpic-vision-test-{}.png", uuid::Uuid::new_v4()));
        img.save(&path).expect("save synthetic test image");

        let ocr = recognize_text_and_barcodes(&path).expect("vision OCR");
        assert!(ocr.supported);
        assert!(ocr.text.contains("alice@example.com"), "OCR output was: {}", ocr.text);

        let report =
            detect_sensitive_regions(&path, &SmartRedactOptions::default()).expect("vision redact");
        let _ = std::fs::remove_file(&path);

        assert!(report.supported);
        assert!(
            report.regions.iter().any(|r| r.category == SensitiveCategory::Secret),
            "Expected Secret region, got: {:?}",
            report.regions
        );
        assert!(
            report.regions.iter().any(|r| r.category == SensitiveCategory::Email),
            "Expected Email region, got: {:?}",
            report.regions
        );
    }
}
