//! Rpic CLI — Typora Custom Command uploader & local HDR/SDR compression benchmark tool.
//!
//! Usage in Typora (Preferences -> Image -> Custom Command):
//!   `"C:\path\to\rpic-cli.exe" upload`
//!   (or simply `"C:\path\to\rpic-cli.exe"` — bare file arguments default to upload!)
//!
//! Typora appends local image paths and reads stdout:
//!   Upload Success:
//!   https://cdn.example.com/.../image1.webp
//!   https://cdn.example.com/.../image2.avif

use std::env;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use image::{DynamicImage, ImageBuffer, ImageFormat, Rgba};
use rpic_compress::{
    build_sample_hdr_png, compress_image, detect_hdr_info, CompressOptions, HdrChroma, HdrMode,
    TargetFormat,
};
use rpic_core::RpicCore;

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || matches!(args[0].as_str(), "-h" | "--help" | "help") {
        print_usage();
        return ExitCode::SUCCESS;
    }

    match args[0].as_str() {
        "upload" | "u" => run_upload(&args[1..]).await,
        "compress" => run_compress(&args[1..]),
        "gen-samples" => run_gen_samples(&args[1..]),
        // Direct Typora shorthand: `rpic-cli.exe <file1> <file2> ...`
        _ => run_upload(&args).await,
    }
}

fn print_usage() {
    eprintln!(
        "Rpic CLI v{}\n\
         \n\
         Typora 自定义命令上传（与 Rpic GUI 共享 S3 配置、系统密钥库、HDR 压缩与相册）：\n\
           rpic-cli upload <file1> [file2 ...]\n\
           rpic-cli <file1> [file2 ...]\n\
         \n\
         本地压缩与 HDR 保留测试：\n\
           rpic-cli compress <file> [--format webp|avif|jpeg|png|original] [--quality 80] [--hdr preserve|passthrough|sdr] [--hdr-chroma 420|444] [--max-kb <KB>] [--watermark <TEXT>] [--out <dir>]\n\
         \n\
         生成本地 SDR / HDR 测试样图：\n\
           rpic-cli gen-samples [output_dir]\n",
        env!("CARGO_PKG_VERSION")
    );
}

async fn run_upload(files: &[String]) -> ExitCode {
    if files.is_empty() {
        eprintln!("错误：请提供至少一个待上传的图片路径");
        return ExitCode::FAILURE;
    }

    let core = match RpicCore::open_default() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("初始化 Rpic 核心失败: {e}");
            return ExitCode::FAILURE;
        }
    };

    let mut urls = Vec::with_capacity(files.len());
    for file in files {
        match core.upload_file(file, None, Some("url")).await {
            Ok(outcome) => urls.push(outcome.item.public_url),
            Err(e) => {
                eprintln!("上传失败 ({file}): {e}");
                return ExitCode::FAILURE;
            }
        }
    }

    // Typora / PicGo-Core compatible stdout protocol
    println!("Upload Success:");
    for url in urls {
        println!("{url}");
    }
    ExitCode::SUCCESS
}

fn run_compress(args: &[String]) -> ExitCode {
    if args.is_empty() {
        eprintln!("用法: rpic-cli compress <file> [--format webp|avif|jpeg|png|original] [--quality 80] [--hdr preserve|passthrough|sdr] [--hdr-chroma 420|444] [--max-kb <KB>] [--watermark <TEXT>] [--out <dir>]");
        return ExitCode::FAILURE;
    }

    let mut input_path: Option<PathBuf> = None;
    let mut out_dir: Option<PathBuf> = None;
    let mut opts = CompressOptions::default();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--format" | "-f" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    opts.target_format = match v.to_ascii_lowercase().as_str() {
                        "webp" => TargetFormat::Webp,
                        "avif" => TargetFormat::Avif,
                        "jpeg" | "jpg" => TargetFormat::Jpeg,
                        "png" => TargetFormat::Png,
                        "original" => TargetFormat::Original,
                        other => {
                            eprintln!("未知目标格式: {other}");
                            return ExitCode::FAILURE;
                        }
                    };
                }
            }
            "--quality" | "-q" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<u8>().ok()) {
                    opts.quality = v;
                }
            }
            "--speed" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<u8>().ok()) {
                    opts.avif_speed = v;
                }
            }
            "--hdr" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    opts.hdr_mode = match v.to_ascii_lowercase().as_str() {
                        "preserve" => HdrMode::Preserve,
                        "passthrough" => HdrMode::Passthrough,
                        "sdr" => HdrMode::Sdr,
                        other => {
                            eprintln!("未知 HDR 模式: {other}");
                            return ExitCode::FAILURE;
                        }
                    };
                }
            }
            "--hdr-chroma" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    opts.hdr_chroma = match v.to_ascii_lowercase().as_str() {
                        "420" | "yuv420" => HdrChroma::Yuv420,
                        "444" | "yuv444" => HdrChroma::Yuv444,
                        other => {
                            eprintln!("未知 HDR 色度子采样: {other}（支持 420 或 444）");
                            return ExitCode::FAILURE;
                        }
                    };
                }
            }
            "--max-kb" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    match v.parse::<u32>() {
                        Ok(0) => opts.max_file_size_kb = None,
                        Ok(kb) => opts.max_file_size_kb = Some(kb),
                        Err(_) => {
                            eprintln!("无效的 --max-kb 数值: {v}");
                            return ExitCode::FAILURE;
                        }
                    }
                }
            }
            "--watermark" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    opts.watermark.enabled = !v.trim().is_empty();
                    opts.watermark.text = v.clone();
                }
            }
            "--out" | "-o" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    out_dir = Some(PathBuf::from(v));
                }
            }
            other if !other.starts_with('-') && input_path.is_none() => {
                input_path = Some(PathBuf::from(other));
            }
            _ => {}
        }
        i += 1;
    }

    let Some(path) = input_path else {
        eprintln!("请指定输入图片文件");
        return ExitCode::FAILURE;
    };
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("读取失败 ({}): {e}", path.display());
            return ExitCode::FAILURE;
        }
    };
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    let in_hdr = detect_hdr_info(&bytes);

    let started = std::time::Instant::now();
    let out = match compress_image(&bytes, ext, &opts) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("压缩失败: {e}");
            return ExitCode::FAILURE;
        }
    };
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    let out_hdr = detect_hdr_info(&out.bytes);
    let saved = if out.original_size > 0 {
        ((out.original_size as f64 - out.compressed_size as f64) / out.original_size as f64) * 100.0
    } else {
        0.0
    };

    println!(
        "{}: {} ({} bytes, HDR={}) -> {} ({} bytes, {:.1}% saved, {:.1} ms, HDR preserved={}, out HDR={:?})",
        path.file_name().and_then(|s| s.to_str()).unwrap_or(""),
        ext,
        out.original_size,
        in_hdr.label.as_deref().unwrap_or("SDR"),
        out.format_label,
        out.compressed_size,
        saved,
        elapsed_ms,
        out.hdr_preserved,
        out_hdr.label,
    );

    if let Some(dir) = out_dir {
        let _ = fs::create_dir_all(&dir);
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("out");
        let dest = dir.join(format!("{stem}_compressed.{}", out.extension));
        if let Err(e) = fs::write(&dest, &out.bytes) {
            eprintln!("写入输出文件失败: {e}");
            return ExitCode::FAILURE;
        }
        println!("  -> saved to {}", dest.display());
    }

    ExitCode::SUCCESS
}

fn run_gen_samples(args: &[String]) -> ExitCode {
    let dir = args
        .first()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("test-assets"));

    if let Err(e) = fs::create_dir_all(&dir) {
        eprintln!("无法创建目录 {}: {e}", dir.display());
        return ExitCode::FAILURE;
    }

    // 1. Rich SDR landscape-like PNG (1280x800)
    let sdr_photo = build_sdr_photo_png(1280, 800);
    write_sample(&dir, "01-photo-sdr.png", &sdr_photo);

    // 2. Crisp UI screenshot PNG with transparency (1280x720)
    let ui_shot = build_ui_screenshot_png(1280, 720);
    write_sample(&dir, "02-ui-screenshot.png", &ui_shot);

    // 3. Real 16-bit BT.2020 PQ HDR PNG (cICP + cLLi 1000 nits) (960x600)
    let hdr_png = build_sample_hdr_png(960, 600);
    write_sample(&dir, "03-hdr-bt2020-pq-16bit.png", &hdr_png);

    // 4. Ultra HDR JPEG (Gain Map XMP `hdrgm` + Display P3 photo) (960x600)
    let ultra_hdr_jpg = build_sample_ultrahdr_jpeg(960, 600);
    write_sample(&dir, "04-ultrahdr-gainmap.jpg", &ultra_hdr_jpg);

    // 5. Vector SVG
    let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0067c0"/>
      <stop offset="100%" stop-color="#60cdff"/>
    </linearGradient>
  </defs>
  <rect width="320" height="180" rx="16" fill="url(#g)"/>
  <text x="160" y="102" font-family="Segoe UI, sans-serif" font-size="42" font-weight="700" fill="#ffffff" text-anchor="middle">Rpic SVG</text>
</svg>"##;
    write_sample(&dir, "05-vector-logo.svg", svg);

    println!("已生成 5 张测试样图到 {}", dir.display());
    ExitCode::SUCCESS
}

fn write_sample(dir: &Path, name: &str, bytes: &[u8]) {
    let p = dir.join(name);
    fs::write(&p, bytes).expect("write sample image");
    let hdr = detect_hdr_info(bytes);
    println!(
        "  ✓ {} ({:.1} KB, {})",
        p.display(),
        bytes.len() as f64 / 1024.0,
        hdr.label.as_deref().unwrap_or("SDR")
    );
}

fn build_sdr_photo_png(w: u32, h: u32) -> Vec<u8> {
    let img = ImageBuffer::from_fn(w, h, |x, y| {
        let fx = x as f64 / w as f64;
        let fy = y as f64 / h as f64;
        // Sunset sky + mountain silhouette + lake reflection + subtle film grain
        let ridge = 0.56 + 0.08 * (fx * 9.0).sin() + 0.04 * (fx * 23.0).cos();
        let grain = (((x.wrapping_mul(374761393) ^ y.wrapping_mul(668265263)) >> 24) & 7) as i32 - 3;

        let (r, g, b) = if fy < ridge {
            // Sky gradient with warm sun glow
            let dx = fx - 0.68;
            let dy = fy - 0.34;
            let sun = (1.0 - (dx * dx + dy * dy).sqrt() * 4.0).max(0.0).powf(2.0);
            (
                (35.0 + 205.0 * fy + 120.0 * sun).min(255.0),
                (55.0 + 115.0 * fy + 100.0 * sun).min(255.0),
                (120.0 + 75.0 * (1.0 - fy) + 40.0 * sun).min(255.0),
            )
        } else if fy < ridge + 0.14 {
            // Distant mountain range
            let shade = 0.7 + 0.3 * ((fx * 35.0 + fy * 12.0).sin() * 0.5 + 0.5);
            (32.0 * shade, 38.0 * shade, 64.0 * shade)
        } else {
            // Rippling water reflection
            let ripple = ((fy * 120.0 + (fx * 18.0).sin() * 2.0).sin() * 0.5 + 0.5) * 28.0;
            (
                (48.0 + 110.0 * (1.0 - fy) + ripple).min(255.0),
                (62.0 + 70.0 * (1.0 - fy) + ripple).min(255.0),
                (95.0 + 60.0 * (1.0 - fy) + ripple).min(255.0),
            )
        };

        Rgba([
            (r as i32 + grain).clamp(0, 255) as u8,
            (g as i32 + grain).clamp(0, 255) as u8,
            (b as i32 + grain).clamp(0, 255) as u8,
            255,
        ])
    });

    let mut buf = Vec::new();
    DynamicImage::ImageRgba8(img)
        .write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
        .expect("encode sdr png");
    buf
}

fn build_ui_screenshot_png(w: u32, h: u32) -> Vec<u8> {
    let img = ImageBuffer::from_fn(w, h, |x, y| {
        // Transparent outer margin + crisp Fluent 2 window card mockup
        if x < 24 || x >= w - 24 || y < 24 || y >= h - 24 {
            return Rgba([0, 0, 0, 0]);
        }
        if y < 68 {
            return Rgba([243, 243, 243, 255]);
        }
        if x < 230 {
            // Sidebar with blue active pill
            if (100..136).contains(&y) && (36..218).contains(&x) {
                if (36..40).contains(&x) {
                    return Rgba([0, 103, 192, 255]);
                }
                return Rgba([230, 230, 230, 255]);
            }
            return Rgba([246, 246, 246, 255]);
        }
        // Main content cards
        if (96..260).contains(&y) && (260..w - 60).contains(&x) {
            return Rgba([255, 255, 255, 255]);
        }
        Rgba([249, 249, 249, 255])
    });

    let mut buf = Vec::new();
    DynamicImage::ImageRgba8(img)
        .write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
        .expect("encode ui png");
    buf
}

/// Builds a JPEG with standard Google/Adobe Ultra HDR `hdrgm` XMP APP1 metadata marker
/// for verifying Ultra HDR Gain Map detection and preservation.
fn build_sample_ultrahdr_jpeg(w: u32, h: u32) -> Vec<u8> {
    let img = ImageBuffer::from_fn(w, h, |x, y| {
        let fx = x as f64 / w as f64;
        let fy = y as f64 / h as f64;
        let glow = (1.0 - ((fx - 0.5).powi(2) + (fy - 0.5).powi(2)).sqrt() * 2.4)
            .max(0.0)
            .powf(1.8);
        Rgba([
            (30.0 + 140.0 * fx + 130.0 * glow).min(255.0) as u8,
            (25.0 + 110.0 * fy + 140.0 * glow).min(255.0) as u8,
            (55.0 + 135.0 * (1.0 - fx) + 90.0 * glow).min(255.0) as u8,
            255,
        ])
    });

    let mut base_jpg = Vec::new();
    DynamicImage::ImageRgba8(img)
        .into_rgb8()
        .write_to(&mut Cursor::new(&mut base_jpg), ImageFormat::Jpeg)
        .expect("encode base jpeg");

    // Inject APP1 XMP segment carrying `hdrgm:Version="1.0"` right after SOI (`FF D8`)
    let xmp_xml = concat!(
        "http://ns.adobe.com/xap/1.0/\0",
        "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">",
        "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">",
        "<rdf:Description xmlns:hdrgm=\"http://ns.adobe.com/hdr-gain-map/1.0/\" ",
        "hdrgm:Version=\"1.0\" hdrgm:GainMapMax=\"2.5\" hdrgm:HDRCapacityMax=\"2.5\"/>",
        "</rdf:RDF></x:xmpmeta>"
    );
    let payload = xmp_xml.as_bytes();
    let seg_len = (payload.len() + 2) as u16;

    let mut out = Vec::with_capacity(base_jpg.len() + payload.len() + 4);
    out.extend_from_slice(&base_jpg[..2]); // FF D8
    out.extend_from_slice(&[0xFF, 0xE1]);  // APP1
    out.extend_from_slice(&seg_len.to_be_bytes());
    out.extend_from_slice(payload);
    out.extend_from_slice(&base_jpg[2..]);
    out
}
