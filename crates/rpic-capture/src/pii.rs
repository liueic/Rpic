//! Zero-bloat pure-Rust PII & developer secret span detector.
//!
//! Identifies sensitive tokens (API keys, JWTs, `.env` secrets, URL credentials/tokens,
//! emails, phone numbers, checksum-validated China 18-digit ID cards, Luhn-validated
//! bank/credit cards, and IPv4 addresses) and computes exact UTF-16 `NSRange` spans
//! so Apple Vision's `boundingBoxForRange:` can redact ONLY the secret value itself.

use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SensitiveCategory {
    Secret,
    Email,
    Phone,
    IdCard,
    BankCard,
    IpAddress,
    Face,
    Barcode,
}

impl SensitiveCategory {
    pub fn zh_label(self) -> &'static str {
        match self {
            Self::Secret => "密钥/Token",
            Self::Email => "邮箱",
            Self::Phone => "手机号",
            Self::IdCard => "身份证号",
            Self::BankCard => "银行卡号",
            Self::IpAddress => "IP 地址",
            Self::Face => "人脸/头像",
            Self::Barcode => "二维码",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SensitiveSpan {
    pub category: SensitiveCategory,
    /// UTF-8 byte offsets in the source line.
    pub byte_start: usize,
    pub byte_end: usize,
    /// UTF-16 code unit offsets for Apple `NSRange` (`VNRecognizedText::boundingBoxForRange`).
    pub utf16_start: usize,
    pub utf16_len: usize,
    /// Masked snippet safe for UI summary (e.g. `sk-p***89ab`).
    pub masked_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartRedactOptions {
    #[serde(default = "default_true")]
    pub secrets: bool,
    #[serde(default = "default_true")]
    pub contacts: bool,
    #[serde(default = "default_true")]
    pub network: bool,
    #[serde(default = "default_true")]
    pub faces: bool,
    #[serde(default = "default_true")]
    pub barcodes: bool,
}

fn default_true() -> bool {
    true
}

impl Default for SmartRedactOptions {
    fn default() -> Self {
        Self {
            secrets: true,
            contacts: true,
            network: true,
            faces: true,
            barcodes: true,
        }
    }
}

struct Patterns {
    known_secret: Regex,
    jwt: Regex,
    bearer: Regex,
    kv_secret: Regex,
    url_creds: Regex,
    url_query_secret: Regex,
    hex_secret: Regex,
    email: Regex,
    cn_phone: Regex,
    intl_phone: Regex,
    cn_id: Regex,
    card_candidate: Regex,
    ipv4: Regex,
}

static PATTERNS: OnceLock<Patterns> = OnceLock::new();

fn patterns() -> &'static Patterns {
    PATTERNS.get_or_init(|| Patterns {
        // OpenAI, Anthropic, GitHub, AWS, Slack, Google, GitLab, npm, Stripe, etc.
        known_secret: Regex::new(
            r"(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{14,}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{24,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|pk_(?:live|test)_[A-Za-z0-9]{16,})"
        ).unwrap(),
        jwt: Regex::new(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b").unwrap(),
        bearer: Regex::new(r"(?i)\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{12,})").unwrap(),
        kv_secret: Regex::new(
            r#"(?i)\b(?:[A-Z0-9_]*(?:API[_-]?KEY|SECRET(?:[_-]?KEY)?|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|TOKEN|PASSWORD|PASSWD|PWD|PRIVATE[_-]?KEY|CLIENT[_-]?SECRET|ACCESS[_-]?KEY[_-]?ID|SECRET[_-]?ACCESS[_-]?KEY|COOKIE|SESSION[_-]?ID))\s*[:=]\s*["']?([^\s"',;}{&#]{6,})["']?"#
        ).unwrap(),
        url_creds: Regex::new(r"https?://([^\s/@:]+:[^\s/@]+)@").unwrap(),
        url_query_secret: Regex::new(
            r"(?i)[?&](?:token|api_key|apikey|key|secret|sig|signature|auth|access_token|password|pwd)=([^&#\s]{6,})"
        ).unwrap(),
        // Standalone 32..64 hex secrets (e.g. Cloudflare R2 / S3 / API hex tokens)
        hex_secret: Regex::new(r"\b[0-9a-fA-F]{32,64}\b").unwrap(),
        email: Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b").unwrap(),
        // Mainland China mobile number (with optional +86 / 86 and separators)
        cn_phone: Regex::new(r"(?:^|[^\d])((?:\+?86[-\s]?)?1[3-9]\d[-\s]?\d{4}[-\s]?\d{4})(?:$|[^\d])").unwrap(),
        // International phone with country code
        intl_phone: Regex::new(r"(?:^|[^\d])(\+\d{1,3}[-\s]\d{2,4}[-\s]\d{3,4}(?:[-\s]\d{3,4})?)(?:$|[^\d])").unwrap(),
        // China 18-digit Resident ID
        cn_id: Regex::new(r"(?:^|[^\d])(\d{17}[\dXx])(?:$|[^\dA-Za-z])").unwrap(),
        // Candidate 13..19 digit card numbers with optional spaces or dashes
        card_candidate: Regex::new(r"(?:^|[^\d])(\d(?:[\d -]{11,22}\d))(?:$|[^\d])").unwrap(),
        // IPv4
        ipv4: Regex::new(r"(?:^|[^\dA-Za-z.])((?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})(?:$|[^\d.])").unwrap(),
    })
}

/// Detects all sensitive spans in `line` according to `opts`, returning non-overlapping spans
/// sorted left-to-right with exact UTF-16 `NSRange` positions.
pub fn detect_sensitive_spans(line: &str, opts: &SmartRedactOptions) -> Vec<SensitiveSpan> {
    if line.trim().is_empty() {
        return Vec::new();
    }

    let p = patterns();
    let mut raw: Vec<(SensitiveCategory, usize, usize)> = Vec::new();

    if opts.secrets {
        for m in p.known_secret.find_iter(line) {
            raw.push((SensitiveCategory::Secret, m.start(), m.end()));
        }
        for m in p.jwt.find_iter(line) {
            raw.push((SensitiveCategory::Secret, m.start(), m.end()));
        }
        for cap in p.bearer.captures_iter(line) {
            if let Some(m) = cap.get(1) {
                raw.push((SensitiveCategory::Secret, m.start(), m.end()));
            }
        }
        for cap in p.kv_secret.captures_iter(line) {
            if let Some(m) = cap.get(1) {
                if !is_placeholder_value(m.as_str()) {
                    raw.push((SensitiveCategory::Secret, m.start(), m.end()));
                }
            }
        }
        for cap in p.url_creds.captures_iter(line) {
            if let Some(m) = cap.get(1) {
                raw.push((SensitiveCategory::Secret, m.start(), m.end()));
            }
        }
        for cap in p.url_query_secret.captures_iter(line) {
            if let Some(m) = cap.get(1) {
                if !is_placeholder_value(m.as_str()) {
                    raw.push((SensitiveCategory::Secret, m.start(), m.end()));
                }
            }
        }
        for m in p.hex_secret.find_iter(line) {
            let s = m.as_str();
            let has_digit = s.bytes().any(|b| b.is_ascii_digit());
            let has_alpha = s.bytes().any(|b| b.is_ascii_alphabetic());
            if has_digit && has_alpha {
                raw.push((SensitiveCategory::Secret, m.start(), m.end()));
            }
        }
    }

    if opts.contacts {
        for m in p.email.find_iter(line) {
            // Skip `password@host` inside URL userinfo (`scheme://user:pass@host`)
            let prefix = &line[..m.start()];
            if prefix.ends_with(':') && prefix.contains("://") {
                continue;
            }
            raw.push((SensitiveCategory::Email, m.start(), m.end()));
        }
        for cap in p.cn_phone.captures_iter(line) {
            if let Some(m) = cap.get(1) {
                raw.push((SensitiveCategory::Phone, m.start(), m.end()));
            }
        }
        for cap in p.intl_phone.captures_iter(line) {
            if let Some(m) = cap.get(1) {
                let digits = m.as_str().bytes().filter(|b| b.is_ascii_digit()).count();
                if (9..=15).contains(&digits) {
                    raw.push((SensitiveCategory::Phone, m.start(), m.end()));
                }
            }
        }
        for cap in p.cn_id.captures_iter(line) {
            if let Some(m) = cap.get(1) {
                if is_valid_china_id(m.as_str()) {
                    raw.push((SensitiveCategory::IdCard, m.start(), m.end()));
                }
            }
        }
        for cap in p.card_candidate.captures_iter(line) {
            if let Some(m) = cap.get(1) {
                if is_valid_bank_card(m.as_str()) {
                    raw.push((SensitiveCategory::BankCard, m.start(), m.end()));
                }
            }
        }
    }

    if opts.network {
        for cap in p.ipv4.captures_iter(line) {
            if let Some(m) = cap.get(1) {
                // Skip version numbers like "v1.2.3.4"
                let prev_char = line[..m.start()].chars().next_back();
                if matches!(prev_char, Some('v' | 'V')) {
                    continue;
                }
                if m.as_str() != "0.0.0.0" {
                    raw.push((SensitiveCategory::IpAddress, m.start(), m.end()));
                }
            }
        }
    }

    if raw.is_empty() {
        return Vec::new();
    }

    // Sort by start offset ascending, then longer spans first so higher-specificity spans win
    raw.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| b.2.cmp(&a.2)));

    let mut merged: Vec<(SensitiveCategory, usize, usize)> = Vec::new();
    for (cat, start, end) in raw {
        if let Some(last) = merged.last_mut() {
            if start < last.2 {
                if end > last.2 {
                    last.2 = end;
                }
                continue;
            }
        }
        merged.push((cat, start, end));
    }

    merged
        .into_iter()
        .map(|(category, byte_start, byte_end)| {
            let utf16_start = line[..byte_start].encode_utf16().count();
            let utf16_len = line[byte_start..byte_end].encode_utf16().count();
            let masked_preview = mask_snippet(&line[byte_start..byte_end]);
            SensitiveSpan {
                category,
                byte_start,
                byte_end,
                utf16_start,
                utf16_len,
                masked_preview,
            }
        })
        .collect()
}

fn is_placeholder_value(val: &str) -> bool {
    let lower = val.to_ascii_lowercase();
    if lower.starts_with("your_")
        || lower.starts_with("example")
        || lower.starts_with("placeholder")
        || lower.starts_with("<")
        || lower.starts_with("${")
        || matches!(lower.as_str(), "true" | "false" | "null" | "none" | "undefined")
    {
        return true;
    }
    // Already masked with asterisks or bullets
    val.chars().all(|c| matches!(c, '*' | '•' | '·' | 'x' | 'X'))
}

fn is_valid_china_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() != 18 {
        return false;
    }
    let year: u32 = match id[6..10].parse() {
        Ok(y) => y,
        Err(_) => return false,
    };
    let month: u32 = match id[10..12].parse() {
        Ok(m) => m,
        Err(_) => return false,
    };
    let day: u32 = match id[12..14].parse() {
        Ok(d) => d,
        Err(_) => return false,
    };
    if !(1900..=2099).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return false;
    }

    const WEIGHTS: [u32; 17] = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const CHECK_CODES: [u8; 11] = [b'1', b'0', b'X', b'9', b'8', b'7', b'6', b'5', b'4', b'3', b'2'];
    let mut sum = 0u32;
    for i in 0..17 {
        let d = bytes[i];
        if !d.is_ascii_digit() {
            return false;
        }
        sum += u32::from(d - b'0') * WEIGHTS[i];
    }
    let expected = CHECK_CODES[(sum % 11) as usize];
    bytes[17].to_ascii_uppercase() == expected
}

fn is_valid_bank_card(raw: &str) -> bool {
    let digits: Vec<u32> = raw
        .bytes()
        .filter(|b| b.is_ascii_digit())
        .map(|b| u32::from(b - b'0'))
        .collect();
    if !(13..=19).contains(&digits.len()) {
        return false;
    }
    // Reject trivial repeated digits (e.g. 0000000000000000)
    if digits.iter().all(|&d| d == digits[0]) {
        return false;
    }
    // Standard major card prefixes (Visa 4, Mastercard 5/2, UnionPay 62, Amex 34/37, JCB 35, Discover 60/65)
    let first = digits[0];
    if !matches!(first, 2 | 3 | 4 | 5 | 6) {
        return false;
    }
    // Luhn checksum
    let mut sum = 0u32;
    let mut double = false;
    for &d in digits.iter().rev() {
        let mut v = d;
        if double {
            v *= 2;
            if v > 9 {
                v -= 9;
            }
        }
        sum += v;
        double = !double;
    }
    sum % 10 == 0
}

pub fn mask_snippet(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    if n <= 4 {
        return "****".to_owned();
    }
    if n <= 8 {
        let head: String = chars[..2].iter().collect();
        let tail: String = chars[n - 2..].iter().collect();
        return format!("{head}***{tail}");
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[n - 3..].iter().collect();
    format!("{head}***{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_api_keys_env_secrets_and_url_tokens_with_exact_value_spans() {
        let opts = SmartRedactOptions::default();

        let line = "OPENAI_API_KEY=sk-proj-abc123XYZ4567890abcdef";
        let spans = detect_sensitive_spans(line, &opts);
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].category, SensitiveCategory::Secret);
        assert_eq!(
            &line[spans[0].byte_start..spans[0].byte_end],
            "sk-proj-abc123XYZ4567890abcdef"
        );

        let url = "https://api.example.com/v1?token=mySuperSecretToken99&page=2";
        let url_spans = detect_sensitive_spans(url, &opts);
        assert_eq!(url_spans.len(), 1);
        assert_eq!(
            &url[url_spans[0].byte_start..url_spans[0].byte_end],
            "mySuperSecretToken99"
        );

        let creds = "https://admin:s3cr3tPass99@db.internal:5432";
        let cred_spans = detect_sensitive_spans(creds, &opts);
        assert_eq!(cred_spans.len(), 1);
        assert_eq!(&creds[cred_spans[0].byte_start..cred_spans[0].byte_end], "admin:s3cr3tPass99");
    }

    #[test]
    fn detects_email_phone_china_id_ip_and_computes_utf16_range_with_cjk() {
        let opts = SmartRedactOptions::default();
        let line = "联系邮箱：alice.wang@example.com，手机 13812345678，内网 192.168.1.42";
        let spans = detect_sensitive_spans(line, &opts);
        assert_eq!(spans.len(), 3);
        assert_eq!(spans[0].category, SensitiveCategory::Email);
        assert_eq!(spans[1].category, SensitiveCategory::Phone);
        assert_eq!(spans[2].category, SensitiveCategory::IpAddress);

        // "联系邮箱：" is 5 UTF-16 code units (15 UTF-8 bytes)
        assert_eq!(spans[0].utf16_start, 5);
        assert_eq!(spans[0].utf16_len, "alice.wang@example.com".len());

        // Valid China ID (11010519491231002X passes GB 11643-1999 checksum)
        let id_line = "身份证 11010519491231002X";
        let id_spans = detect_sensitive_spans(id_line, &opts);
        assert_eq!(id_spans.len(), 1);
        assert_eq!(id_spans[0].category, SensitiveCategory::IdCard);

        // Invalid checksum China ID is rejected
        let bad_id = "编号 110105194912310021";
        assert!(detect_sensitive_spans(bad_id, &opts).is_empty());
    }

    #[test]
    fn skips_version_numbers_and_placeholders() {
        let opts = SmartRedactOptions::default();
        assert!(detect_sensitive_spans("Release v1.2.3.4 deployed", &opts).is_empty());
        assert!(detect_sensitive_spans("API_KEY=your_api_key_here", &opts).is_empty());
        assert!(detect_sensitive_spans("PASSWORD=********", &opts).is_empty());
    }
}
