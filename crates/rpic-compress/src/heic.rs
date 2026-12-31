//! Pure-Rust ISOBMFF HEIC/HEIF container detection and zero-C-dependency OS-native
//! decoding fallback (Windows WIC via PowerShell, macOS `sips`, Linux `heif-convert` / `ffmpeg`).

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::CompressError;

const HEIC_BRANDS: &[[u8; 4]] = &[
    *b"heic",
    *b"heix",
    *b"hevc",
    *b"hevx",
    *b"mif1",
    *b"msf1",
];

const AVIF_BRANDS: &[[u8; 4]] = &[*b"avif", *b"avis"];

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Inspects the ISOBMFF `ftyp` box and returns `(major_brand, compatible_brands_slice)`.
fn parse_ftyp_brands(data: &[u8]) -> Option<([u8; 4], &[u8])> {
    if data.len() < 12 || &data[4..8] != b"ftyp" {
        return None;
    }
    let major: [u8; 4] = data[8..12].try_into().ok()?;
    if data.len() < 16 {
        return Some((major, &[]));
    }
    let box_size = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let box_end = if box_size == 0 {
        data.len().min(64)
    } else if box_size >= 16 {
        box_size.min(data.len())
    } else {
        return Some((major, &[]));
    };
    Some((major, &data[16..box_end]))
}

fn brand_matches(major: [u8; 4], compat: &[u8], targets: &[[u8; 4]]) -> bool {
    if targets.contains(&major) {
        return true;
    }
    compat
        .chunks_exact(4)
        .any(|c| targets.iter().any(|t| t == c))
}

/// Returns `true` when `data` is an ISOBMFF AVIF image (`avif` / `avis`).
pub fn is_avif_bytes(data: &[u8]) -> bool {
    let Some((major, compat)) = parse_ftyp_brands(data) else {
        return false;
    };
    brand_matches(major, compat, AVIF_BRANDS)
}

/// Returns `true` when `data` is an ISOBMFF HEIC/HEIF container
/// (`heic`, `heix`, `hevc`, `hevx`, `mif1`, `msf1`) and NOT AVIF (`avif`, `avis`).
pub fn is_heic_bytes(data: &[u8]) -> bool {
    let Some((major, compat)) = parse_ftyp_brands(data) else {
        return false;
    };
    if brand_matches(major, compat, AVIF_BRANDS) {
        return false;
    }
    brand_matches(major, compat, HEIC_BRANDS)
}

struct TempFileGuard {
    path: PathBuf,
}

impl TempFileGuard {
    fn new(ext: &str) -> Self {
        let pid = std::process::id();
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!("rpic_heic_{pid}_{ts}_{seq}.{ext}"));
        Self { path }
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Decodes HEIC/HEIF bytes into standard PNG bytes using OS-native codecs (no C build deps).
pub fn decode_heic_to_png_bytes(input: &[u8]) -> Result<Vec<u8>, CompressError> {
    let in_guard = TempFileGuard::new("heic");
    let out_guard = TempFileGuard::new("png");

    std::fs::write(&in_guard.path, input)
        .map_err(|e| CompressError::Decode(format!("写入 HEIC 临时文件失败: {e}")))?;

    #[cfg(target_os = "windows")]
    {
        decode_windows_wic(&in_guard.path, &out_guard.path)?;
    }

    #[cfg(target_os = "macos")]
    {
        decode_macos_sips(&in_guard.path, &out_guard.path)?;
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        decode_linux_cli(&in_guard.path, &out_guard.path)?;
    }

    let png_bytes = std::fs::read(&out_guard.path).map_err(|e| {
        CompressError::Decode(format!(
            "读取 HEIC 解码输出失败（系统可能缺少 HEIF 解码器）: {e}"
        ))
    })?;

    if png_bytes.is_empty() {
        return Err(CompressError::Decode(
            "HEIC 解码返回空图像数据，请确认文件未损坏且已安装系统 HEIF 解码支持".to_owned(),
        ));
    }

    Ok(png_bytes)
}

#[cfg(target_os = "windows")]
fn decode_windows_wic(in_path: &std::path::Path, out_path: &std::path::Path) -> Result<(), CompressError> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let script = concat!(
        "$ErrorActionPreference = 'Stop'; ",
        "Add-Type -AssemblyName PresentationCore; ",
        "$inStream = [System.IO.File]::OpenRead($env:RPIC_HEIC_IN); ",
        "try { ",
        "  $decoder = [System.Windows.Media.Imaging.BitmapDecoder]::Create(",
        "    $inStream, ",
        "    [System.Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat, ",
        "    [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad",
        "  ); ",
        "  $frame = $decoder.Frames[0]; ",
        "  $orient = 1; ",
        "  try { ",
        "    $meta = $frame.Metadata; ",
        "    if ($meta -is [System.Windows.Media.Imaging.BitmapMetadata]) { ",
        "      $val = $meta.GetQuery('System.Photo.Orientation'); ",
        "      if ($null -ne $val) { $orient = [int]$val } ",
        "    } ",
        "  } catch {} ",
        "  $source = [System.Windows.Media.Imaging.BitmapSource]$frame; ",
        "  if ($orient -ge 2 -and $orient -le 8) { ",
        "    $tg = New-Object System.Windows.Media.TransformGroup; ",
        "    switch ($orient) { ",
        "      2 { $tg.Children.Add((New-Object System.Windows.Media.ScaleTransform(-1, 1))) } ",
        "      3 { $tg.Children.Add((New-Object System.Windows.Media.RotateTransform(180))) } ",
        "      4 { $tg.Children.Add((New-Object System.Windows.Media.ScaleTransform(1, -1))) } ",
        "      5 { $tg.Children.Add((New-Object System.Windows.Media.RotateTransform(90))); $tg.Children.Add((New-Object System.Windows.Media.ScaleTransform(-1, 1))) } ",
        "      6 { $tg.Children.Add((New-Object System.Windows.Media.RotateTransform(90))) } ",
        "      7 { $tg.Children.Add((New-Object System.Windows.Media.RotateTransform(270))); $tg.Children.Add((New-Object System.Windows.Media.ScaleTransform(-1, 1))) } ",
        "      8 { $tg.Children.Add((New-Object System.Windows.Media.RotateTransform(270))) } ",
        "    } ",
        "    $source = New-Object System.Windows.Media.Imaging.TransformedBitmap($frame, $tg); ",
        "  } ",
        "  $encoder = New-Object System.Windows.Media.Imaging.PngBitmapEncoder; ",
        "  $encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($source)); ",
        "  $outStream = [System.IO.File]::Create($env:RPIC_HEIC_OUT); ",
        "  try { $encoder.Save($outStream) } finally { $outStream.Dispose() } ",
        "} finally { $inStream.Dispose() }"
    );

    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("RPIC_HEIC_IN", in_path)
        .env("RPIC_HEIC_OUT", out_path)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| {
            CompressError::Decode(format!(
                "无法调用 Windows WIC 解码 HEIC 图片: {e}。请在 Microsoft Store 安装「HEIF 图像扩展」后重试"
            ))
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let detail = if stderr.is_empty() {
            format!("exit code {:?}", output.status.code())
        } else {
            stderr
        };
        return Err(CompressError::Decode(format!(
            "无法解码 HEIC/HEIF 图片：请在 Microsoft Store 安装「HEIF 图像扩展」(HEIF Image Extensions) 并确认文件未损坏。({detail})"
        )));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn decode_macos_sips(in_path: &std::path::Path, out_path: &std::path::Path) -> Result<(), CompressError> {
    let output = Command::new("sips")
        .arg("-s")
        .arg("format")
        .arg("png")
        .arg(in_path)
        .arg("--out")
        .arg(out_path)
        .output()
        .map_err(|e| {
            CompressError::Decode(format!("无法调用 macOS sips 解码 HEIC 图片: {e}"))
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(CompressError::Decode(format!(
            "macOS sips 解码 HEIC/HEIF 图片失败，请确认文件格式有效 ({stderr})"
        )));
    }
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn decode_linux_cli(in_path: &std::path::Path, out_path: &std::path::Path) -> Result<(), CompressError> {
    if let Ok(output) = Command::new("heif-convert")
        .arg(in_path)
        .arg(out_path)
        .output()
    {
        if output.status.success() && out_path.exists() {
            return Ok(());
        }
    }

    if let Ok(output) = Command::new("ffmpeg")
        .args(["-y", "-loglevel", "error", "-i"])
        .arg(in_path)
        .args(["-frames:v", "1"])
        .arg(out_path)
        .output()
    {
        if output.status.success() && out_path.exists() {
            return Ok(());
        }
    }

    Err(CompressError::Decode(
        "无法解码 HEIC/HEIF 图片：系统未找到 `heif-convert` 或 `ffmpeg`。请安装 `libheif-examples` 或 `ffmpeg` 后重试。"
            .to_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_ftyp(major: &[u8; 4], compat: &[&[u8; 4]]) -> Vec<u8> {
        let size = (16 + compat.len() * 4) as u32;
        let mut buf = Vec::with_capacity(size as usize);
        buf.extend_from_slice(&size.to_be_bytes());
        buf.extend_from_slice(b"ftyp");
        buf.extend_from_slice(major);
        buf.extend_from_slice(&0u32.to_be_bytes());
        for c in compat {
            buf.extend_from_slice(*c);
        }
        buf
    }

    #[test]
    fn detects_heic_brands_and_excludes_avif() {
        assert!(is_heic_bytes(&make_ftyp(b"heic", &[b"mif1", b"heic"])));
        assert!(is_heic_bytes(&make_ftyp(b"heix", &[])));
        assert!(is_heic_bytes(&make_ftyp(b"hevc", &[])));
        assert!(is_heic_bytes(&make_ftyp(b"hevx", &[])));
        assert!(is_heic_bytes(&make_ftyp(b"mif1", &[b"heic"])));
        assert!(is_heic_bytes(&make_ftyp(b"msf1", &[b"hevc"])));
        assert!(is_heic_bytes(&make_ftyp(b"mif1", &[b"miaf"])));

        // AVIF must NEVER be detected as HEIC, even when compatible with `mif1`
        let avif_with_mif1 = make_ftyp(b"avif", &[b"avif", b"mif1", b"miaf"]);
        assert!(!is_heic_bytes(&avif_with_mif1));
        assert!(is_avif_bytes(&avif_with_mif1));

        let mif1_with_avif = make_ftyp(b"mif1", &[b"avif", b"miaf"]);
        assert!(!is_heic_bytes(&mif1_with_avif));
        assert!(is_avif_bytes(&mif1_with_avif));

        let avis = make_ftyp(b"avis", &[b"msf1"]);
        assert!(!is_heic_bytes(&avis));
        assert!(is_avif_bytes(&avis));

        // Non-ISOBMFF files
        assert!(!is_heic_bytes(b"\x89PNG\r\n\x1a\n"));
        assert!(!is_heic_bytes(b"short"));
    }
}
