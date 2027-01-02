//! `hushkey-window hello <status|create|create-verify|sign|delete> <name> [challenge-hex] [--reason <text>] [--parent-pid <pid>] [--theme <light|dark|auto>] [--lang <zh|en>] [--step <cur/total>]`
//!
//! Signs a fixed challenge with a Windows Hello key and prints one line of JSON. The signature
//! of an RSA Hello key over the same challenge is always the same bytes, so hushkey derives the
//! key that wraps its vault master key from it: no Hello gesture, no master key.
//!
//! Companion HUD uses a pure-Rust premultiplied-BGRA analytical SDF renderer + ClearType offscreen
//! gamma blender + `UpdateLayeredWindow` (`WS_EX_LAYERED | WS_EX_TRANSPARENT`) with 3-state smart
//! docking and damped tracking so it never jumps, clips, blurs, or blocks Windows Hello inputs.

use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use windows::core::{Array, Result, HSTRING};
use windows::Security::Credentials::{KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialStatus};
use windows::Security::Cryptography::CryptographicBuffer;

const MAX_REASON_CHARS: usize = 96;
const BANNER_CLASS_NAME: &str = "HushkeyHelloBannerWnd";

const CAPSULE_MIN_LOGICAL_W: f32 = 380.0;
const CAPSULE_MAX_LOGICAL_W: f32 = 600.0;
const CAPSULE_SINGLE_LOGICAL_H: f32 = 72.0;
const CAPSULE_WRAPPED_LOGICAL_H: f32 = 98.0;
const CAPSULE_RADIUS_LOGICAL: f32 = 20.0;
const SHADOW_MARGIN_LOGICAL: f32 = 24.0;

const ICON_LOGICAL_SZ: f32 = 36.0;
const PAD_LEFT_LOGICAL: f32 = 18.0;
const PAD_RIGHT_LOGICAL: f32 = 18.0;
const ICON_GAP_LOGICAL: f32 = 14.0;
const TEXT_LEFT_LOGICAL: f32 = PAD_LEFT_LOGICAL + ICON_LOGICAL_SZ + ICON_GAP_LOGICAL; // 68.0
const CHROME_X_LOGICAL: f32 = TEXT_LEFT_LOGICAL + PAD_RIGHT_LOGICAL; // 86.0

const DYNAMIC_ISLAND_TOP_LOGICAL: f32 = 28.0;
const DOCK_ABOVE_GAP_LOGICAL: f32 = 12.0;
const DOCK_ABOVE_CLEARANCE_LOGICAL: f32 = 16.0;
const DOCK_BELOW_GAP_LOGICAL: f32 = 10.0;
const WORK_EDGE_PAD_LOGICAL: f32 = 12.0;

const PRE_SHOW_DETECT_TIMEOUT: Duration = Duration::from_millis(350);
const FLOAT_IN_DURATION: Duration = Duration::from_millis(140);
const FADE_OUT_DURATION: Duration = Duration::from_millis(80);
const BANNER_CLOSE_TIMEOUT: Duration = Duration::from_millis(320);

const TIMER_ID_ANIM: usize = 1;
const TIMER_FAST_MS: u32 = 16;
const TIMER_TRACK_MS: u32 = 32;
const WM_APP_BEGIN_FADEOUT: u32 = 0x8000 + 10;
const WM_APP_UPDATE_CONTENT: u32 = 0x8000 + 11;

static ACTIVE_BANNER_HWND: AtomicIsize = AtomicIsize::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Rgb(u8, u8, u8);

impl Rgb {
    const fn to_colorref(self) -> u32 {
        (self.0 as u32) | ((self.1 as u32) << 8) | ((self.2 as u32) << 16)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Rgba(u8, u8, u8, f32);

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

fn is_chinese_ui_locale() -> bool {
    use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;
    (unsafe { GetUserDefaultUILanguage() } & 0x00FF) == 0x0004
}

fn reply(status: &str, field: Option<(&str, &str)>) -> String {
    match field {
        Some((key, value)) => format!(r#"{{"status":"{status}","{key}":"{value}"}}"#),
        None => format!(r#"{{"status":"{status}"}}"#),
    }
}

fn sanitize_detail(text: &str) -> String {
    text.chars().filter(|c| c.is_alphanumeric() || " .,:()-_".contains(*c)).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ThemePreference {
    Auto,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LangPreference {
    Zh,
    En,
}

#[derive(Debug, PartialEq, Eq)]
struct ParsedHelloArgs<'a> {
    positionals: Vec<&'a str>,
    reason: Option<String>,
    parent_pid: Option<u32>,
    theme: ThemePreference,
    lang: Option<LangPreference>,
    step: Option<(u8, u8)>,
}

fn parse_theme_preference(raw: &str) -> Option<ThemePreference> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "dark" => Some(ThemePreference::Dark),
        "light" => Some(ThemePreference::Light),
        "auto" => Some(ThemePreference::Auto),
        _ => None,
    }
}

fn parse_lang_preference(raw: &str) -> Option<LangPreference> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower == "zh" || lower.starts_with("zh-") || lower.starts_with("zh_") {
        Some(LangPreference::Zh)
    } else if lower == "en" || lower.starts_with("en-") || lower.starts_with("en_") {
        Some(LangPreference::En)
    } else {
        None
    }
}

fn parse_step_badge(raw: &str) -> Option<(u8, u8)> {
    let (cur_raw, total_raw) = raw.trim().split_once('/')?;
    let cur: u8 = cur_raw.trim().parse().ok()?;
    let total: u8 = total_raw.trim().parse().ok()?;
    if cur == 0 || total == 0 || cur > total || total > 99 {
        return None;
    }
    Some((cur, total))
}

fn parse_hello_args(args: &[String]) -> ParsedHelloArgs<'_> {
    let mut positionals = Vec::new();
    let mut reason: Option<String> = None;
    let mut parent_pid: Option<u32> = None;
    let mut theme = ThemePreference::Auto;
    let mut lang: Option<LangPreference> = None;
    let mut step: Option<(u8, u8)> = None;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--reason" {
            if let Some(value) = args.get(i + 1) {
                let trimmed = value.trim();
                if !trimmed.is_empty() {
                    reason = Some(trimmed.to_string());
                }
                i += 1;
            }
        } else if let Some(value) = arg.strip_prefix("--reason=") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                reason = Some(trimmed.to_string());
            }
        } else if arg == "--parent-pid" {
            if let Some(raw) = args.get(i + 1) {
                if let Ok(pid) = raw.trim().parse::<u32>() {
                    if pid > 0 {
                        parent_pid = Some(pid);
                    }
                }
                i += 1;
            }
        } else if let Some(raw) = arg.strip_prefix("--parent-pid=") {
            if let Ok(pid) = raw.trim().parse::<u32>() {
                if pid > 0 {
                    parent_pid = Some(pid);
                }
            }
        } else if arg == "--theme" {
            if let Some(raw) = args.get(i + 1) {
                if let Some(parsed_theme) = parse_theme_preference(raw) {
                    theme = parsed_theme;
                }
                i += 1;
            }
        } else if let Some(raw) = arg.strip_prefix("--theme=") {
            if let Some(parsed_theme) = parse_theme_preference(raw) {
                theme = parsed_theme;
            }
        } else if arg == "--lang" {
            if let Some(raw) = args.get(i + 1) {
                if let Some(parsed_lang) = parse_lang_preference(raw) {
                    lang = Some(parsed_lang);
                }
                i += 1;
            }
        } else if let Some(raw) = arg.strip_prefix("--lang=") {
            if let Some(parsed_lang) = parse_lang_preference(raw) {
                lang = Some(parsed_lang);
            }
        } else if arg == "--step" {
            if let Some(raw) = args.get(i + 1) {
                if let Some(parsed_step) = parse_step_badge(raw) {
                    step = Some(parsed_step);
                }
                i += 1;
            }
        } else if let Some(raw) = arg.strip_prefix("--step=") {
            if let Some(parsed_step) = parse_step_badge(raw) {
                step = Some(parsed_step);
            }
        } else {
            positionals.push(arg);
        }
        i += 1;
    }
    ParsedHelloArgs {
        positionals,
        reason,
        parent_pid,
        theme,
        lang,
        step,
    }
}

#[cfg(test)]
fn parse_reason(extra_args: &[String]) -> Option<String> {
    parse_hello_args(extra_args).reason
}

fn hushkey_data_dir() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("HUSHKEY_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(home));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(local).join("hushkey"));
    }
    std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .map(|p| PathBuf::from(p).join("AppData").join("Local").join("hushkey"))
}

fn extract_simple_json_str<'a>(raw: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("\"{key}\"");
    let idx = raw.find(&needle)?;
    let after_key = raw[idx + needle.len()..].trim_start();
    let after_colon = after_key.strip_prefix(':')?.trim_start();
    let after_quote = after_colon.strip_prefix('"')?;
    let end_quote = after_quote.find('"')?;
    Some(&after_quote[..end_quote])
}

fn resolve_is_zh(explicit: Option<LangPreference>) -> bool {
    if let Some(pref) = explicit {
        return pref == LangPreference::Zh;
    }
    if let Ok(env_lang) = std::env::var("HUSHKEY_LANG") {
        if let Some(pref) = parse_lang_preference(&env_lang) {
            return pref == LangPreference::Zh;
        }
    }
    if let Some(dir) = hushkey_data_dir() {
        if let Ok(raw) = std::fs::read_to_string(dir.join("ui-prefs.json")) {
            if let Some(lang_val) = extract_simple_json_str(&raw, "lang") {
                if let Some(pref) = parse_lang_preference(lang_val) {
                    return pref == LangPreference::Zh;
                }
            }
        }
    }
    is_chinese_ui_locale()
}

/// Atelier Gallery ("ERA × Champagne Bronze × Velvet Obsidian") HUD palette.
/// Zero blue/indigo/purple/cyan, zero harsh `#000`/`#FFF`.
#[derive(Debug, Clone, Copy, PartialEq)]
struct BannerPalette {
    is_dark: bool,
    grad_top: Rgb,
    grad_bottom: Rgb,
    capsule_opacity: f32,
    outer_border: Rgba,
    top_bevel: Rgba,
    title: Rgb,
    eyebrow: Rgb,
    badge_fill: Rgb,
    badge_border: Rgb,
    badge_text: Rgb,
    dot_bronze: Rgb,
    dot_step: Rgb,
    aura_rgb: Rgb,
    aura_peak: f32,
    shadow_rgb: Rgb,
    ambient_shadow_peak: f32,
    contact_shadow_peak: f32,
}

const fn banner_palette(is_dark: bool) -> BannerPalette {
    if is_dark {
        BannerPalette {
            is_dark: true,
            grad_top: Rgb(0x1C, 0x1E, 0x25),              // #1C1E25
            grad_bottom: Rgb(0x12, 0x14, 0x19),           // #121419
            capsule_opacity: 0.97,                        // 97% opacity
            outer_border: Rgba(0x38, 0x3B, 0x46, 1.0),    // #383B46
            top_bevel: Rgba(244, 238, 226, 0.11),         // rgba(244, 238, 226, 0.11)
            title: Rgb(0xF0, 0xEC, 0xE4),                 // #F0ECE4 (warm pearl ivory)
            eyebrow: Rgb(0x9E, 0xA3, 0xAE),               // #9EA3AE
            badge_fill: Rgb(0x22, 0x25, 0x2D),            // #22252D
            badge_border: Rgb(0x3A, 0x3E, 0x4A),          // #3A3E4A
            badge_text: Rgb(0xF0, 0xEC, 0xE4),            // #F0ECE4
            dot_bronze: Rgb(0xCF, 0xA8, 0x6E),            // #CFA86E (Champagne Bronze)
            dot_step: Rgb(0xE0, 0x52, 0x4C),              // #E0524C (Oxblood Carmine)
            aura_rgb: Rgb(0xCF, 0xA8, 0x6E),
            aura_peak: 0.13,
            shadow_rgb: Rgb(0x0B, 0x0C, 0x0F),
            ambient_shadow_peak: 0.46,
            contact_shadow_peak: 0.26,
        }
    } else {
        BannerPalette {
            is_dark: false,
            grad_top: Rgb(0xFC, 0xFB, 0xF8),              // #FCFBF8
            grad_bottom: Rgb(0xF4, 0xF1, 0xEA),           // #F4F1EA
            capsule_opacity: 0.98,                        // 98% opacity
            outer_border: Rgba(21, 27, 38, 0.13),         // rgba(21, 27, 38, 0.13)
            top_bevel: Rgba(255, 255, 255, 0.95),         // rgba(255, 255, 255, 0.95)
            title: Rgb(0x15, 0x1B, 0x26),                 // #151B26 (deep midnight slate-ink)
            eyebrow: Rgb(0x55, 0x5B, 0x66),               // #555B66
            badge_fill: Rgb(0xEB, 0xE8, 0xDF),            // #EBE8DF
            badge_border: Rgb(0xD2, 0xCE, 0xC3),          // #D2CEC3
            badge_text: Rgb(0x15, 0x1B, 0x26),            // #151B26
            dot_bronze: Rgb(0x9B, 0x74, 0x39),            // #9B7439 (Brushed Bronze)
            dot_step: Rgb(0xE0, 0x52, 0x4C),              // #E0524C (Oxblood Carmine)
            aura_rgb: Rgb(0x9B, 0x74, 0x39),
            aura_peak: 0.08,
            shadow_rgb: Rgb(0x15, 0x17, 0x1C),
            ambient_shadow_peak: 0.15,
            contact_shadow_peak: 0.08,
        }
    }
}

fn resolve_is_dark(theme: ThemePreference) -> bool {
    match theme {
        ThemePreference::Dark => true,
        ThemePreference::Light => false,
        ThemePreference::Auto => is_windows_dark_theme(),
    }
}

fn is_windows_dark_theme() -> bool {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, REG_DWORD,
    };

    let subkey = wide("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
    let value_name = wide("AppsUseLightTheme");
    let mut hkey: HKEY = std::ptr::null_mut();
    let open_status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) };
    if open_status != ERROR_SUCCESS || hkey.is_null() {
        // Windows default theme is Light when Personalize registry key is absent.
        return false;
    }
    let mut reg_type: u32 = 0;
    let mut value: u32 = 1;
    let mut byte_len: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegQueryValueExW(
            hkey,
            value_name.as_ptr(),
            std::ptr::null(),
            &mut reg_type,
            &mut value as *mut u32 as *mut u8,
            &mut byte_len,
        )
    };
    unsafe {
        RegCloseKey(hkey);
    }
    if status != ERROR_SUCCESS || reg_type != REG_DWORD {
        return false;
    }
    value == 0
}

fn collapse_whitespace(text: &str) -> String {
    let mut collapsed = String::with_capacity(text.len().min(256));
    let mut pending_space = false;
    for ch in text.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !collapsed.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            collapsed.push(' ');
            pending_space = false;
        }
        collapsed.push(ch);
    }
    collapsed
}

fn sanitize_reason(text: &str) -> String {
    let collapsed = collapse_whitespace(text);
    let count = collapsed.chars().count();
    if count <= MAX_REASON_CHARS {
        return collapsed;
    }
    let mut truncated: String = collapsed.chars().take(MAX_REASON_CHARS - 1).collect();
    while truncated.ends_with(' ') {
        truncated.pop();
    }
    truncated.push('…');
    truncated
}

fn default_reason(is_zh: bool) -> &'static str {
    if is_zh {
        "验证身份以解锁密钥库"
    } else {
        "Verify identity to unlock vault"
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemanticReason {
    caller: String,
    action: String,
    badges: Vec<String>,
    is_lock_op: bool,
}

fn is_secret_identifier(token: &str) -> bool {
    let bytes = token.as_bytes();
    if bytes.len() < 3 || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_uppercase() {
        return false;
    }
    let all_valid = bytes
        .iter()
        .all(|&b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
    if !all_valid {
        return false;
    }
    token.contains('_') || bytes.len() >= 5
}

fn split_paren_badges(inside: &str) -> Vec<String> {
    let trimmed = inside.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    // Rename expression like `OLD_KEY → NEW_KEY` or `OLD_KEY -> NEW_KEY` stays together in one pill.
    if trimmed.contains('→') || trimmed.contains("->") {
        return vec![trimmed.replace("->", "→")];
    }
    let mut out = Vec::new();
    for part in trimmed.split(',') {
        let item = part.trim();
        if item.is_empty() {
            continue;
        }
        // Check `<KEY_NAME> +2` or `<KEY_NAME> 等 4 把`
        if let Some((first_tok, rest)) = item.split_once(' ') {
            let rest_trimmed = rest.trim();
            if is_secret_identifier(first_tok)
                && (rest_trimmed.starts_with('+') || rest_trimmed.starts_with("等"))
            {
                out.push(first_tok.to_string());
                out.push(rest_trimmed.to_string());
                continue;
            }
        }
        if let Some(stripped) = item.strip_suffix("...") {
            let base = stripped.trim();
            if !base.is_empty() {
                out.push(base.to_string());
                out.push("…".to_string());
                continue;
            }
        }
        out.push(item.to_string());
    }
    out
}

fn detect_lock_operation(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("unlock") || text.contains("解锁") {
        return false;
    }
    lower.contains("lock") || text.contains("锁定") || text.contains("设锁")
}

/// Parses `--reason` into structured Caller Eyebrow (Line 1), Primary Action (Line 2),
/// and recessed `Cascadia Mono` key-name pill badge(s), stripping redundant `"Hushkey · "`.
fn parse_semantic_reason(raw_reason: Option<&str>, is_zh: bool) -> SemanticReason {
    let cleaned = raw_reason
        .map(collapse_whitespace)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_reason(is_zh).to_string());

    let default_caller = if is_zh { "Hushkey 密钥库" } else { "Hushkey Vault" };
    let (caller, body_raw) = if let Some((prefix, rest)) = cleaned.split_once(" · ") {
        let p = prefix.trim();
        let r = rest.trim();
        if r.is_empty() {
            (default_caller.to_string(), p)
        } else if p.eq_ignore_ascii_case("hushkey") {
            (default_caller.to_string(), r)
        } else {
            (format!("Hushkey · {p}"), r)
        }
    } else {
        (default_caller.to_string(), cleaned.as_str())
    };

    let is_lock_op = detect_lock_operation(body_raw);

    // 1. Check trailing parenthesized key list / count: `Action (KEY_A, KEY_B)`
    if let Some(without_close) = body_raw.strip_suffix(')') {
        if let Some(open_idx) = without_close.rfind('(') {
            let before = without_close[..open_idx].trim();
            let inside = without_close[open_idx + 1..].trim();
            if !before.is_empty() && !inside.is_empty() {
                let badges = split_paren_badges(inside);
                return SemanticReason {
                    caller,
                    action: sanitize_reason(before),
                    badges,
                    is_lock_op,
                };
            }
        }
    }

    // 2. Check trailing inline `UPPER_SNAKE_CASE` key token, e.g. `解锁以保存 OPENAI_API_KEY` or `Read GH_TOKEN`
    if let Some((before, last_tok)) = body_raw.rsplit_once(' ') {
        let before_trimmed = before.trim();
        let tok_trimmed = last_tok.trim();
        if !before_trimmed.is_empty() && is_secret_identifier(tok_trimmed) {
            return SemanticReason {
                caller,
                action: sanitize_reason(before_trimmed),
                badges: vec![tok_trimmed.to_string()],
                is_lock_op,
            };
        }
    }

    SemanticReason {
        caller,
        action: sanitize_reason(body_raw),
        badges: Vec::new(),
        is_lock_op,
    }
}

fn format_step_pill(step: Option<(u8, u8)>, is_zh: bool) -> String {
    match step {
        Some((cur, total)) => {
            if is_zh {
                format!("步骤 {cur}/{total}")
            } else {
                format!("STEP {cur}/{total}")
            }
        }
        None => "WINDOWS HELLO".to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DockState {
    AboveModal,
    DynamicIslandTop,
    BelowCompactCard,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DockPlacement {
    state: DockState,
    capsule_x: i32,
    capsule_y: i32,
}

/// Pure 3-state docking geometry calculator over `DWMWA_EXTENDED_FRAME_BOUNDS`:
/// - State B (`DynamicIslandTop`): fullscreen / near-full-height XAML container (`>= 80%` work width or height)
///   or fallback when prompt bounds are not yet available -> `work.top + 28*s` centered.
/// - State A (`AboveModal`): normal centered modal with `prompt.top - work.top >= capsule_h + 16*s`
///   -> `12*s` above `prompt.top`.
/// - State C (`BelowCompactCard`): compact top camera/face card where `above_y` doesn't fit
///   -> `10*s` below `prompt.bottom`.
fn compute_dock_placement(
    work: windows_sys::Win32::Foundation::RECT,
    prompt: Option<windows_sys::Win32::Foundation::RECT>,
    capsule_w: i32,
    capsule_h: i32,
    scale: f32,
) -> DockPlacement {
    let s = scale.clamp(1.0, 4.0);
    let work_w = (work.right - work.left).max(capsule_w);
    let work_h = (work.bottom - work.top).max(capsule_h);
    let edge_pad = (WORK_EDGE_PAD_LOGICAL * s).round() as i32;
    let island_y = work.top + (DYNAMIC_ISLAND_TOP_LOGICAL * s).round() as i32;
    let centered_work_x = work.left + (work_w - capsule_w) / 2;

    let Some(pr) = prompt else {
        return DockPlacement {
            state: DockState::DynamicIslandTop,
            capsule_x: centered_work_x,
            capsule_y: island_y,
        };
    };

    let pr_w = pr.right - pr.left;
    let pr_h = pr.bottom - pr.top;
    if pr_w <= 0
        || pr_h <= 0
        || (pr_h as f32) >= (work_h as f32) * 0.80
        || (pr_w as f32) >= (work_w as f32) * 0.80
    {
        return DockPlacement {
            state: DockState::DynamicIslandTop,
            capsule_x: centered_work_x,
            capsule_y: island_y,
        };
    }

    let min_x = work.left + edge_pad;
    let max_x = (work.right - capsule_w - edge_pad).max(min_x);
    let capsule_x = (pr.left + (pr_w - capsule_w) / 2).clamp(min_x, max_x);

    let clearance_needed = capsule_h + (DOCK_ABOVE_CLEARANCE_LOGICAL * s).round() as i32;
    if pr.top - work.top >= clearance_needed {
        let gap_above = (DOCK_ABOVE_GAP_LOGICAL * s).round() as i32;
        return DockPlacement {
            state: DockState::AboveModal,
            capsule_x,
            capsule_y: (pr.top - capsule_h - gap_above).max(work.top + edge_pad),
        };
    }

    let gap_below = (DOCK_BELOW_GAP_LOGICAL * s).round() as i32;
    let below_y = pr.bottom + gap_below;
    let max_y = (work.bottom - capsule_h - edge_pad).max(work.top + edge_pad);
    if below_y <= max_y {
        DockPlacement {
            state: DockState::BelowCompactCard,
            capsule_x,
            capsule_y: below_y,
        }
    } else {
        DockPlacement {
            state: DockState::DynamicIslandTop,
            capsule_x: centered_work_x,
            capsule_y: island_y,
        }
    }
}

fn cubic_ease_out(t: f32) -> f32 {
    let clamped = t.clamp(0.0, 1.0);
    let inv = 1.0 - clamped;
    1.0 - inv * inv * inv
}

fn damped_step(current: f32, target: f32, factor: f32) -> f32 {
    let next = current + (target - current) * factor;
    if (target - next).abs() < 0.45 {
        target
    } else {
        next
    }
}

/// Analytical signed distance to a rounded rectangle centered at `(cx, cy)` with half-extents `(hx, hy)` and radius `r`.
#[inline]
fn sd_round_rect(px: f32, py: f32, cx: f32, cy: f32, hx: f32, hy: f32, r: f32) -> f32 {
    let rr = r.min(hx).min(hy).max(0.0);
    let qx = (px - cx).abs() - (hx - rr);
    let qy = (py - cy).abs() - (hy - rr);
    let ox = qx.max(0.0);
    let oy = qy.max(0.0);
    let outside = (ox * ox + oy * oy).sqrt();
    let inside = qx.max(qy).min(0.0);
    outside + inside - rr
}

/// Resamples straight-RGBA `src` (`src_w × src_h`) into premultiplied-BGRA (`dst_w × dst_h`)
/// using 2×2 supersampled bilinear interpolation in premultiplied space so icon edges never fringe or blur.
fn resample_rgba_to_premul_bgra(src: &[u8], src_w: usize, src_h: usize, dst_w: usize, dst_h: usize) -> Vec<u8> {
    let mut out = vec![0u8; dst_w * dst_h * 4];
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 || src.len() < src_w * src_h * 4 {
        return out;
    }
    let sample_bilinear = |u: f32, v: f32| -> [f32; 4] {
        let sx = (u * src_w as f32 - 0.5).clamp(0.0, (src_w - 1) as f32);
        let sy = (v * src_h as f32 - 0.5).clamp(0.0, (src_h - 1) as f32);
        let x0 = sx.floor() as usize;
        let y0 = sy.floor() as usize;
        let x1 = (x0 + 1).min(src_w - 1);
        let y1 = (y0 + 1).min(src_h - 1);
        let fx = sx - x0 as f32;
        let fy = sy - y0 as f32;

        let fetch = |x: usize, y: usize| -> [f32; 4] {
            let idx = (y * src_w + x) * 4;
            let a = src[idx + 3] as f32 / 255.0;
            [
                (src[idx + 2] as f32 / 255.0) * a, // B * a
                (src[idx + 1] as f32 / 255.0) * a, // G * a
                (src[idx] as f32 / 255.0) * a,     // R * a
                a,
            ]
        };
        let p00 = fetch(x0, y0);
        let p10 = fetch(x1, y0);
        let p01 = fetch(x0, y1);
        let p11 = fetch(x1, y1);
        let mut res = [0.0f32; 4];
        for c in 0..4 {
            let top = p00[c] + (p10[c] - p00[c]) * fx;
            let bot = p01[c] + (p11[c] - p01[c]) * fx;
            res[c] = top + (bot - top) * fy;
        }
        res
    };

    const OFFSETS: [f32; 2] = [0.25, 0.75];
    for dy in 0..dst_h {
        for dx in 0..dst_w {
            let mut acc = [0.0f32; 4];
            for &oy in &OFFSETS {
                let v = (dy as f32 + oy) / dst_h as f32;
                for &ox in &OFFSETS {
                    let u = (dx as f32 + ox) / dst_w as f32;
                    let s = sample_bilinear(u, v);
                    for c in 0..4 {
                        acc[c] += s[c] * 0.25;
                    }
                }
            }
            let out_idx = (dy * dst_w + dx) * 4;
            out[out_idx] = (acc[0].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            out[out_idx + 1] = (acc[1].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            out[out_idx + 2] = (acc[2].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            out[out_idx + 3] = (acc[3].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        }
    }
    out
}

struct GammaLut {
    to_lin: [f32; 256],
    to_srgb: [u8; 4097],
}

fn gamma_lut() -> &'static GammaLut {
    static LUT: OnceLock<GammaLut> = OnceLock::new();
    LUT.get_or_init(|| {
        let mut to_lin = [0.0f32; 256];
        for (i, slot) in to_lin.iter_mut().enumerate() {
            *slot = (i as f32 / 255.0).powf(1.85);
        }
        let mut to_srgb = [0u8; 4097];
        for (i, slot) in to_srgb.iter_mut().enumerate() {
            let v = (i as f32 / 4096.0).clamp(0.0, 1.0).powf(1.0 / 1.85);
            *slot = (v * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        }
        GammaLut { to_lin, to_srgb }
    })
}

#[inline]
fn blend_premul_over(dst: &mut [u8], src_b: f32, src_g: f32, src_r: f32, src_a: f32) {
    if src_a <= 0.0005 {
        return;
    }
    let inv = 1.0 - src_a;
    let db = dst[0] as f32 / 255.0;
    let dg = dst[1] as f32 / 255.0;
    let dr = dst[2] as f32 / 255.0;
    let da = dst[3] as f32 / 255.0;
    dst[0] = ((src_b + db * inv).clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
    dst[1] = ((src_g + dg * inv).clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
    dst[2] = ((src_r + dr * inv).clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
    dst[3] = ((src_a + da * inv).clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
}

/// Paints an anti-aliased SDF rounded pill (`fill` + 1px `border`) onto a premultiplied BGRA surface.
#[allow(clippy::too_many_arguments)]
fn paint_sdf_pill(
    buf: &mut [u8],
    buf_w: i32,
    buf_h: i32,
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
    radius: f32,
    border_w: f32,
    fill: Rgba,
    border: Rgba,
) {
    let min_x = (x0.floor() as i32 - 2).max(0);
    let max_x = (x1.ceil() as i32 + 2).min(buf_w);
    let min_y = (y0.floor() as i32 - 2).max(0);
    let max_y = (y1.ceil() as i32 + 2).min(buf_h);
    let cx = (x0 + x1) * 0.5;
    let cy = (y0 + y1) * 0.5;
    let hx = (x1 - x0) * 0.5;
    let hy = (y1 - y0) * 0.5;

    for py in min_y..max_y {
        let fy = py as f32 + 0.5;
        for px in min_x..max_x {
            let fx = px as f32 + 0.5;
            let d = sd_round_rect(fx, fy, cx, cy, hx, hy, radius);
            let outer_cov = (0.5 - d).clamp(0.0, 1.0);
            if outer_cov <= 0.0 {
                continue;
            }
            let inner_cov = (0.5 - (d + border_w)).clamp(0.0, 1.0);
            let ring_cov = (outer_cov - inner_cov).max(0.0);

            let fa = fill.3 * inner_cov;
            let ba = border.3 * ring_cov;
            let tot_a = (fa + ba).clamp(0.0, 1.0);
            let pm_r = (fill.0 as f32 / 255.0) * fa + (border.0 as f32 / 255.0) * ba;
            let pm_g = (fill.1 as f32 / 255.0) * fa + (border.1 as f32 / 255.0) * ba;
            let pm_b = (fill.2 as f32 / 255.0) * fa + (border.2 as f32 / 255.0) * ba;

            let idx = ((py * buf_w + px) as usize) * 4;
            blend_premul_over(&mut buf[idx..idx + 4], pm_b, pm_g, pm_r, tot_a);
        }
    }
}

struct SurfaceMut<'a> {
    buf: &'a mut [u8],
    width: i32,
    height: i32,
}

/// Paints the crisp anti-aliased SDF jewel dot + soft breathing radial halo inside its small ROI.
fn paint_jewel_dot(
    surface: &mut SurfaceMut<'_>,
    dot_center: (f32, f32),
    scale: f32,
    dot_rgb: Rgb,
    is_dark: bool,
    pulse: f32, // 0.0 .. 1.0
) {
    let (dot_cx, dot_cy) = dot_center;
    let buf_w = surface.width;
    let buf_h = surface.height;
    let buf = &mut *surface.buf;
    let core_r = 3.1 * scale;
    let halo_r = (7.0 + 2.4 * pulse) * scale;
    let halo_peak = if is_dark {
        0.22 + 0.16 * pulse
    } else {
        0.13 + 0.11 * pulse
    };
    let min_x = ((dot_cx - halo_r).floor() as i32 - 2).max(0);
    let max_x = ((dot_cx + halo_r).ceil() as i32 + 2).min(buf_w);
    let min_y = ((dot_cy - halo_r).floor() as i32 - 2).max(0);
    let max_y = ((dot_cy + halo_r).ceil() as i32 + 2).min(buf_h);

    let dr = dot_rgb.0 as f32 / 255.0;
    let dg = dot_rgb.1 as f32 / 255.0;
    let db = dot_rgb.2 as f32 / 255.0;

    for py in min_y..max_y {
        let fy = py as f32 + 0.5 - dot_cy;
        for px in min_x..max_x {
            let fx = px as f32 + 0.5 - dot_cx;
            let dist = (fx * fx + fy * fy).sqrt();
            if dist > halo_r + 1.0 {
                continue;
            }
            let halo_t = (1.0 - dist / halo_r).clamp(0.0, 1.0);
            let halo_a = halo_peak * halo_t * halo_t;
            let core_cov = (0.5 - (dist - core_r)).clamp(0.0, 1.0);
            let a = core_cov + halo_a * (1.0 - core_cov);
            if a <= 0.001 {
                continue;
            }
            // Subtle warm specular pinpoint near upper-left of the jewel core
            let spec_dx = fx + 0.9 * scale;
            let spec_dy = fy + 0.9 * scale;
            let spec_d = (spec_dx * spec_dx + spec_dy * spec_dy).sqrt();
            let spec = ((1.0 - spec_d / (1.8 * scale)).clamp(0.0, 1.0)) * 0.28 * core_cov;

            let r = (dr + (1.0 - dr) * spec) * a;
            let g = (dg + (1.0 - dg) * spec) * a;
            let b = (db + (1.0 - db) * spec) * a;

            let idx = ((py * buf_w + px) as usize) * 4;
            blend_premul_over(&mut buf[idx..idx + 4], b, g, r, a);
        }
    }
}

/// Renders the analytical SDF shadows + Atelier Gallery capsule fill + radial bronze aura +
/// top specular bevel + 1px hairline border + resampled 36x36 icon in a single fast pure-Rust pass.
fn render_capsule_surface(
    surface: &mut SurfaceMut<'_>,
    margin: i32,
    scale: f32,
    palette: &BannerPalette,
    icon_bgra: &[u8],
    icon_sz: i32,
) {
    let win_w = surface.width;
    let win_h = surface.height;
    let buf = &mut *surface.buf;
    buf.fill(0);
    let cap_w = (win_w - 2 * margin).max(1) as f32;
    let cap_h = (win_h - 2 * margin).max(1) as f32;
    let cx = margin as f32 + cap_w * 0.5;
    let cy = margin as f32 + cap_h * 0.5;
    let hx = cap_w * 0.5;
    let hy = cap_h * 0.5;
    let radius = (CAPSULE_RADIUS_LOGICAL * scale).min(hy);
    let border_w = scale.max(1.0);

    let amb_off_y = 10.0 * scale;
    let amb_inv_2sig2 = -0.5 / ((11.0 * scale) * (11.0 * scale));
    let cnt_off_y = 2.0 * scale;
    let cnt_inv_2sig2 = -0.5 / ((2.5 * scale) * (2.5 * scale));

    let icon_x0 = margin + (PAD_LEFT_LOGICAL * scale).round() as i32;
    let icon_y0 = margin + ((cap_h as i32) - icon_sz) / 2;
    let aura_cx = icon_x0 as f32 + icon_sz as f32 * 0.5;
    let aura_cy = icon_y0 as f32 + icon_sz as f32 * 0.5;
    let aura_r = 34.0 * scale;

    let sh_r = palette.shadow_rgb.0 as f32 / 255.0;
    let sh_g = palette.shadow_rgb.1 as f32 / 255.0;
    let sh_b = palette.shadow_rgb.2 as f32 / 255.0;

    let gt = palette.grad_top;
    let gb = palette.grad_bottom;
    let aura_rgb = palette.aura_rgb;
    let bevel = palette.top_bevel;
    let ob = palette.outer_border;
    let edge_fade_span = (6.0 * scale).max(2.0);
    let win_w_f = win_w as f32;
    let win_h_f = win_h as f32;
    let cap_top_f = margin as f32;

    for py in 0..win_h {
        let fy = py as f32 + 0.5;
        let grad_t = ((fy - cap_top_f) / cap_h).clamp(0.0, 1.0);
        let base_r = (gt.0 as f32 + (gb.0 as f32 - gt.0 as f32) * grad_t) / 255.0;
        let base_g = (gt.1 as f32 + (gb.1 as f32 - gt.1 as f32) * grad_t) / 255.0;
        let base_b = (gt.2 as f32 + (gb.2 as f32 - gt.2 as f32) * grad_t) / 255.0;
        let dist_y_edge = fy.min(win_h_f - fy);

        for px in 0..win_w {
            let fx = px as f32 + 0.5;
            let dist_edge = dist_y_edge.min(fx).min(win_w_f - fx);
            let ef = (dist_edge / edge_fade_span).clamp(0.0, 1.0);
            let edge_smooth = ef * ef * (3.0 - 2.0 * ef);

            let d_amb = sd_round_rect(fx, fy, cx, cy + amb_off_y, hx, hy, radius).max(0.0);
            let a_amb = palette.ambient_shadow_peak * (d_amb * d_amb * amb_inv_2sig2).exp();

            let d_cnt = sd_round_rect(fx, fy, cx, cy + cnt_off_y, hx, hy, radius).max(0.0);
            let a_cnt = palette.contact_shadow_peak * (d_cnt * d_cnt * cnt_inv_2sig2).exp();

            let shadow_a = (1.0 - (1.0 - a_amb) * (1.0 - a_cnt)) * edge_smooth;

            let d = sd_round_rect(fx, fy, cx, cy, hx, hy, radius);
            let cap_cov = (0.5 - d).clamp(0.0, 1.0);

            let idx = ((py * win_w + px) as usize) * 4;
            if cap_cov <= 0.0 {
                if shadow_a > 0.001 {
                    buf[idx] = (sh_b * shadow_a * 255.0 + 0.5) as u8;
                    buf[idx + 1] = (sh_g * shadow_a * 255.0 + 0.5) as u8;
                    buf[idx + 2] = (sh_r * shadow_a * 255.0 + 0.5) as u8;
                    buf[idx + 3] = (shadow_a * 255.0 + 0.5) as u8;
                }
                continue;
            }

            // Warm radial bronze aura behind the 36x36 brand icon
            let adx = fx - aura_cx;
            let ady = fy - aura_cy;
            let adist = (adx * adx + ady * ady).sqrt();
            let at = (1.0 - adist / aura_r).clamp(0.0, 1.0);
            let aw = palette.aura_peak * at * at;

            let mut fill_r = base_r + ((aura_rgb.0 as f32 / 255.0) - base_r) * aw;
            let mut fill_g = base_g + ((aura_rgb.1 as f32 / 255.0) - base_g) * aw;
            let mut fill_b = base_b + ((aura_rgb.2 as f32 / 255.0) - base_b) * aw;

            // Inner top 1px specular crescent bevel
            let inner_cov = (0.5 - (d + border_w)).clamp(0.0, 1.0);
            if inner_cov > 0.0 && fy < cy {
                let d_down = sd_round_rect(fx, fy - border_w, cx, cy, hx, hy, radius);
                let inner_down_cov = (0.5 - (d_down + border_w)).clamp(0.0, 1.0);
                let bevel_mask = (inner_cov - inner_down_cov).clamp(0.0, 1.0) * bevel.3;
                if bevel_mask > 0.0 {
                    fill_r += ((bevel.0 as f32 / 255.0) - fill_r) * bevel_mask;
                    fill_g += ((bevel.1 as f32 / 255.0) - fill_g) * bevel_mask;
                    fill_b += ((bevel.2 as f32 / 255.0) - fill_b) * bevel_mask;
                }
            }

            // Outer 1px hairline border blended over capsule surface
            let border_ring = (cap_cov - inner_cov).max(0.0);
            if border_ring > 0.0 && cap_cov > 0.0 {
                let ring_ratio = (border_ring / cap_cov).clamp(0.0, 1.0) * ob.3;
                fill_r += ((ob.0 as f32 / 255.0) - fill_r) * ring_ratio;
                fill_g += ((ob.1 as f32 / 255.0) - fill_g) * ring_ratio;
                fill_b += ((ob.2 as f32 / 255.0) - fill_b) * ring_ratio;
            }

            let cap_a = palette.capsule_opacity * cap_cov;
            let inv_cap = 1.0 - cap_a;
            let out_a = cap_a + shadow_a * inv_cap;
            let out_r = fill_r * cap_a + sh_r * shadow_a * inv_cap;
            let out_g = fill_g * cap_a + sh_g * shadow_a * inv_cap;
            let out_b = fill_b * cap_a + sh_b * shadow_a * inv_cap;

            buf[idx] = (out_b.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            buf[idx + 1] = (out_g.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            buf[idx + 2] = (out_r.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            buf[idx + 3] = (out_a.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        }
    }

    // Composite premultiplied resampled 36x36 Hushkey icon cleanly onto capsule
    if icon_sz > 0 && icon_bgra.len() == (icon_sz as usize) * (icon_sz as usize) * 4 {
        for iy in 0..icon_sz {
            let dst_y = icon_y0 + iy;
            if dst_y < 0 || dst_y >= win_h {
                continue;
            }
            for ix in 0..icon_sz {
                let dst_x = icon_x0 + ix;
                if dst_x < 0 || dst_x >= win_w {
                    continue;
                }
                let s_idx = ((iy * icon_sz + ix) as usize) * 4;
                let sa = icon_bgra[s_idx + 3] as f32 / 255.0;
                if sa <= 0.001 {
                    continue;
                }
                let sb = icon_bgra[s_idx] as f32 / 255.0;
                let sg = icon_bgra[s_idx + 1] as f32 / 255.0;
                let sr = icon_bgra[s_idx + 2] as f32 / 255.0;
                let d_idx = ((dst_y * win_w + dst_x) as usize) * 4;
                blend_premul_over(&mut buf[d_idx..d_idx + 4], sb, sg, sr, sa);
            }
        }
    }
}

fn outcome(status: KeyCredentialStatus) -> (&'static str, Option<String>) {
    match status {
        KeyCredentialStatus::Success => ("ok", None),
        KeyCredentialStatus::NotFound => ("missing", None),
        KeyCredentialStatus::UserCanceled | KeyCredentialStatus::UserPrefersPassword => ("cancelled", None),
        KeyCredentialStatus::UnknownError => ("failed", Some("UnknownError".into())),
        KeyCredentialStatus::CredentialAlreadyExists => ("failed", Some("CredentialAlreadyExists".into())),
        KeyCredentialStatus::SecurityDeviceLocked => ("failed", Some("SecurityDeviceLocked".into())),
        other => ("failed", Some(sanitize_detail(&format!("{other:?}")))),
    }
}

fn reply_outcome(status: KeyCredentialStatus) -> String {
    let (code, detail) = outcome(status);
    reply(code, detail.as_deref().map(|d| ("detail", d)))
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if text.is_empty() || !text.len().is_multiple_of(2) || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}

fn enable_dpi_awareness() {
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows_sys::Win32::UI::WindowsAndMessaging::SetProcessDPIAware;

    type SetProcessDpiAwarenessContextFn = unsafe extern "system" fn(*mut c_void) -> i32;
    let user32_name = wide("user32.dll");
    let user32 = unsafe { GetModuleHandleW(user32_name.as_ptr()) };
    if !user32.is_null() {
        let proc = unsafe { GetProcAddress(user32, c"SetProcessDpiAwarenessContext".as_ptr() as *const u8) };
        if let Some(raw_fn) = proc {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
            let func: SetProcessDpiAwarenessContextFn = unsafe { std::mem::transmute(raw_fn) };
            if unsafe { func((-4isize) as *mut c_void) } != 0 {
                return;
            }
        }
    }
    unsafe {
        SetProcessDPIAware();
    }
}

fn monitor_work_area_and_dpi(
    monitor: windows_sys::Win32::Graphics::Gdi::HMONITOR,
) -> (windows_sys::Win32::Foundation::RECT, u32) {
    use windows_sys::Win32::Foundation::{FreeLibrary, RECT};
    use windows_sys::Win32::Graphics::Gdi::{
        GetDC, GetDeviceCaps, GetMonitorInfoW, ReleaseDC, HMONITOR, LOGPIXELSX, MONITORINFO,
    };
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW};
    use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETWORKAREA};

    let mut work = RECT {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1080,
    };
    let mut got_work = false;
    if !monitor.is_null() {
        let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if unsafe { GetMonitorInfoW(monitor, &mut info) } != 0 {
            work = info.rcWork;
            got_work = true;
        }
    }
    if !got_work {
        unsafe {
            SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut work as *mut RECT as *mut c_void, 0);
        }
    }

    if !monitor.is_null() {
        type GetDpiForMonitorFn = unsafe extern "system" fn(HMONITOR, i32, *mut u32, *mut u32) -> i32;
        let shcore_name = wide("shcore.dll");
        let existing = unsafe { GetModuleHandleW(shcore_name.as_ptr()) };
        let (shcore, loaded_here) = if existing.is_null() {
            (unsafe { LoadLibraryW(shcore_name.as_ptr()) }, true)
        } else {
            (existing, false)
        };
        if !shcore.is_null() {
            let mut resolved_dpi: Option<u32> = None;
            let proc = unsafe { GetProcAddress(shcore, c"GetDpiForMonitor".as_ptr() as *const u8) };
            if let Some(raw_fn) = proc {
                let func: GetDpiForMonitorFn = unsafe { std::mem::transmute(raw_fn) };
                let mut dpi_x: u32 = 0;
                let mut dpi_y: u32 = 0;
                if unsafe { func(monitor, 0, &mut dpi_x, &mut dpi_y) } == 0 && dpi_x >= 72 {
                    resolved_dpi = Some(dpi_x);
                }
            }
            if loaded_here {
                unsafe {
                    FreeLibrary(shcore);
                }
            }
            if let Some(dpi) = resolved_dpi {
                return (work, dpi);
            }
        }
    }

    let hdc = unsafe { GetDC(std::ptr::null_mut()) };
    let dpi = if !hdc.is_null() {
        let val = unsafe { GetDeviceCaps(hdc, LOGPIXELSX as i32) };
        unsafe { ReleaseDC(std::ptr::null_mut(), hdc) };
        if val >= 72 { val as u32 } else { 96 }
    } else {
        96
    };
    (work, dpi)
}

fn active_cursor_monitor_work_area_and_dpi() -> (windows_sys::Win32::Foundation::RECT, u32) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTOPRIMARY};
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut pt = POINT { x: 0, y: 0 };
    unsafe {
        GetCursorPos(&mut pt);
    }
    let monitor = unsafe { MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY) };
    monitor_work_area_and_dpi(monitor)
}

struct DetectedPrompt {
    bounds: windows_sys::Win32::Foundation::RECT,
    work: windows_sys::Win32::Foundation::RECT,
    dpi: u32,
}

fn find_hello_prompt() -> Option<DetectedPrompt> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows_sys::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTOPRIMARY};
    use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, GetWindowRect, IsWindowVisible};

    let class = wide("Credential Dialog Xaml Host");
    let prompt = unsafe { FindWindowW(class.as_ptr(), std::ptr::null()) };
    if prompt.is_null() || unsafe { IsWindowVisible(prompt) == 0 } {
        return None;
    }
    let monitor = unsafe { MonitorFromWindow(prompt, MONITOR_DEFAULTTOPRIMARY) };
    let (work, dpi) = monitor_work_area_and_dpi(monitor);
    let scale = (dpi as f32 / 96.0).clamp(1.0, 4.0);

    let mut bounds: RECT = unsafe { std::mem::zeroed() };
    let hr = unsafe {
        DwmGetWindowAttribute(
            prompt,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            &mut bounds as *mut RECT as *mut c_void,
            std::mem::size_of::<RECT>() as u32,
        )
    };
    if hr != 0 && unsafe { GetWindowRect(prompt, &mut bounds) } == 0 {
        return None;
    }
    let w = bounds.right - bounds.left;
    let h = bounds.bottom - bounds.top;
    if w < (200.0 * scale).round() as i32 || h < (140.0 * scale).round() as i32 {
        return None;
    }
    Some(DetectedPrompt { bounds, work, dpi })
}

fn rects_stable(a: windows_sys::Win32::Foundation::RECT, b: windows_sys::Win32::Foundation::RECT) -> bool {
    (a.left - b.left).abs() <= 2
        && (a.top - b.top).abs() <= 2
        && (a.right - b.right).abs() <= 2
        && (a.bottom - b.bottom).abs() <= 2
}

/// Waits up to 350ms for `Credential Dialog Xaml Host` to report stable `DWMWA_EXTENDED_FRAME_BOUNDS`
/// so DPI, monitor, and docking coordinates are locked in BEFORE the HUD window ever appears.
fn wait_initial_prompt_or_timeout(closing: &AtomicBool) -> (windows_sys::Win32::Foundation::RECT, u32, Option<windows_sys::Win32::Foundation::RECT>) {
    let deadline = Instant::now() + PRE_SHOW_DETECT_TIMEOUT;
    let mut prev_bounds: Option<windows_sys::Win32::Foundation::RECT> = None;

    loop {
        if closing.load(Ordering::Acquire) {
            let (work, dpi) = active_cursor_monitor_work_area_and_dpi();
            return (work, dpi, None);
        }
        if let Some(det) = find_hello_prompt() {
            if let Some(prev) = prev_bounds {
                if rects_stable(prev, det.bounds) {
                    return (det.work, det.dpi, Some(det.bounds));
                }
            }
            prev_bounds = Some(det.bounds);
        } else {
            prev_bounds = None;
        }
        if Instant::now() >= deadline {
            if let Some(det) = find_hello_prompt() {
                return (det.work, det.dpi, Some(det.bounds));
            }
            let (work, dpi) = active_cursor_monitor_work_area_and_dpi();
            return (work, dpi, None);
        }
        std::thread::sleep(Duration::from_millis(16));
    }
}

fn create_font_checked(
    hdc: windows_sys::Win32::Graphics::Gdi::HDC,
    preferred: &str,
    fallbacks: &[&str],
    px_height: i32,
    weight: i32,
) -> windows_sys::Win32::Graphics::Gdi::HFONT {
    use windows_sys::Win32::Graphics::Gdi::{
        CreateFontW, DeleteObject, GetTextFaceW, SelectObject, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS,
        DEFAULT_CHARSET, DEFAULT_PITCH, FF_DONTCARE, OUT_TT_PRECIS,
    };

    for (idx, &face) in std::iter::once(&preferred).chain(fallbacks.iter()).enumerate() {
        let face_wide = wide(face);
        let hfont = unsafe {
            CreateFontW(
                -px_height.max(8),
                0,
                0,
                0,
                weight,
                0,
                0,
                0,
                u32::from(DEFAULT_CHARSET),
                u32::from(OUT_TT_PRECIS),
                u32::from(CLIP_DEFAULT_PRECIS),
                u32::from(CLEARTYPE_QUALITY),
                u32::from(DEFAULT_PITCH) | u32::from(FF_DONTCARE),
                face_wide.as_ptr(),
            )
        };
        if hfont.is_null() {
            continue;
        }
        let is_last = idx == fallbacks.len();
        if is_last {
            return hfont;
        }
        let old = unsafe { SelectObject(hdc, hfont) };
        let mut actual_buf = [0u16; 64];
        let written = unsafe { GetTextFaceW(hdc, actual_buf.len() as i32, actual_buf.as_mut_ptr()) };
        unsafe {
            SelectObject(hdc, old);
        }
        if written > 0 {
            let end = actual_buf[..written as usize]
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(written as usize);
            let actual = String::from_utf16_lossy(&actual_buf[..end]);
            let prefix = face.split_whitespace().next().unwrap_or(face);
            if actual.to_ascii_lowercase().starts_with(&prefix.to_ascii_lowercase()) {
                return hfont;
            }
        }
        unsafe {
            DeleteObject(hfont);
        }
    }
    std::ptr::null_mut()
}

fn measure_text_px(
    hdc: windows_sys::Win32::Graphics::Gdi::HDC,
    font: windows_sys::Win32::Graphics::Gdi::HFONT,
    text: &str,
) -> (i32, i32) {
    use windows_sys::Win32::Foundation::SIZE;
    use windows_sys::Win32::Graphics::Gdi::{GetTextExtentPoint32W, SelectObject};
    if text.is_empty() {
        return (0, 0);
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let old = unsafe { SelectObject(hdc, font) };
    let mut sz = SIZE { cx: 0, cy: 0 };
    unsafe {
        GetTextExtentPoint32W(hdc, units.as_ptr(), units.len() as i32, &mut sz);
        SelectObject(hdc, old);
    }
    (sz.cx.max(0), sz.cy.max(0))
}

struct DibBuffer {
    hdc: windows_sys::Win32::Graphics::Gdi::HDC,
    hbmp: windows_sys::Win32::Graphics::Gdi::HBITMAP,
    old_obj: windows_sys::Win32::Graphics::Gdi::HGDIOBJ,
    bits: *mut u8,
    width: i32,
    height: i32,
}

impl DibBuffer {
    fn new(width: i32, height: i32) -> Option<Self> {
        use windows_sys::Win32::Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            DIB_RGB_COLORS,
        };
        if width <= 0 || height <= 0 {
            return None;
        }
        let hdc = unsafe { CreateCompatibleDC(std::ptr::null_mut()) };
        if hdc.is_null() {
            return None;
        }
        let mut bmi: BITMAPINFO = unsafe { std::mem::zeroed() };
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height, // top-down DIB
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: 0,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };
        let mut bits_ptr: *mut c_void = std::ptr::null_mut();
        let hbmp = unsafe {
            CreateDIBSection(
                hdc,
                &bmi,
                DIB_RGB_COLORS,
                &mut bits_ptr,
                std::ptr::null_mut(),
                0,
            )
        };
        if hbmp.is_null() || bits_ptr.is_null() {
            unsafe {
                DeleteDC(hdc);
            }
            return None;
        }
        let old_obj = unsafe { SelectObject(hdc, hbmp) };
        Some(Self {
            hdc,
            hbmp,
            old_obj,
            bits: bits_ptr as *mut u8,
            width,
            height,
        })
    }

    fn slice_mut(&mut self) -> &mut [u8] {
        let len = (self.width as usize) * (self.height as usize) * 4;
        unsafe { std::slice::from_raw_parts_mut(self.bits, len) }
    }
}

impl Drop for DibBuffer {
    fn drop(&mut self) {
        use windows_sys::Win32::Graphics::Gdi::{DeleteDC, DeleteObject, SelectObject};
        unsafe {
            if !self.hdc.is_null() {
                if !self.old_obj.is_null() {
                    SelectObject(self.hdc, self.old_obj);
                }
                if !self.hbmp.is_null() {
                    DeleteObject(self.hbmp);
                }
                DeleteDC(self.hdc);
            }
        }
    }
}

struct ClearTypeTextStyle {
    font: windows_sys::Win32::Graphics::Gdi::HFONT,
    ink: Rgb,
    light_text_on_dark: bool,
    flags: u32,
}

/// Draws `text` with `CLEARTYPE_QUALITY` on the scratch 32-bpp DIB (matching foreground/background
/// polarity so Windows ClearType uses accurate stem weights!) and gamma-blends RGB subpixel coverage
/// into `dst_bgra` while preserving the capsule's exact premultiplied alpha channel.
fn draw_cleartype_span(
    scratch: &mut DibBuffer,
    dst_bgra: &mut [u8],
    rect: windows_sys::Win32::Foundation::RECT,
    text: &str,
    style: ClearTypeTextStyle,
) {
    use windows_sys::Win32::Graphics::Gdi::{
        DrawTextW, SelectObject, SetBkColor, SetBkMode, SetTextColor, OPAQUE,
    };
    let ClearTypeTextStyle {
        font,
        ink,
        light_text_on_dark,
        flags,
    } = style;
    if text.is_empty() || font.is_null() {
        return;
    }
    let x0 = rect.left.clamp(0, scratch.width);
    let y0 = rect.top.clamp(0, scratch.height);
    let x1 = rect.right.clamp(0, scratch.width);
    let y1 = rect.bottom.clamp(0, scratch.height);
    if x1 <= x0 || y1 <= y0 {
        return;
    }

    let bg_byte: u8 = if light_text_on_dark { 0x00 } else { 0xFF };
    let stride = (scratch.width as usize) * 4;
    {
        let sbuf = scratch.slice_mut();
        for y in (y0 as usize)..(y1 as usize) {
            let row = &mut sbuf[y * stride + (x0 as usize) * 4..y * stride + (x1 as usize) * 4];
            row.fill(bg_byte);
        }
    }

    let wide_text: Vec<u16> = text.encode_utf16().collect();
    let mut draw_rc = windows_sys::Win32::Foundation::RECT {
        left: x0,
        top: y0,
        right: x1,
        bottom: y1,
    };
    unsafe {
        let old_font = SelectObject(scratch.hdc, font);
        SetBkMode(scratch.hdc, OPAQUE as i32);
        if light_text_on_dark {
            SetBkColor(scratch.hdc, Rgb(0, 0, 0).to_colorref());
            SetTextColor(scratch.hdc, Rgb(255, 255, 255).to_colorref());
        } else {
            SetBkColor(scratch.hdc, Rgb(255, 255, 255).to_colorref());
            SetTextColor(scratch.hdc, Rgb(0, 0, 0).to_colorref());
        }
        DrawTextW(
            scratch.hdc,
            wide_text.as_ptr(),
            wide_text.len() as i32,
            &mut draw_rc,
            flags,
        );
        SelectObject(scratch.hdc, old_font);
    }

    let lut = gamma_lut();
    let lin_ink_r = lut.to_lin[ink.0 as usize];
    let lin_ink_g = lut.to_lin[ink.1 as usize];
    let lin_ink_b = lut.to_lin[ink.2 as usize];
    let sbuf = scratch.slice_mut();

    for y in (y0 as usize)..(y1 as usize) {
        let row_off = y * stride;
        for x in (x0 as usize)..(x1 as usize) {
            let idx = row_off + x * 4;
            let (cov_b, cov_g, cov_r) = if light_text_on_dark {
                (sbuf[idx], sbuf[idx + 1], sbuf[idx + 2])
            } else {
                (255 - sbuf[idx], 255 - sbuf[idx + 1], 255 - sbuf[idx + 2])
            };
            if (cov_r | cov_g | cov_b) == 0 {
                continue;
            }
            let da = dst_bgra[idx + 3];
            if da == 0 {
                continue;
            }
            // Unpremultiply capsule background RGB, gamma-blend per ClearType subpixel channel, and repremultiply
            let (ub, ug, ur) = if da == 255 {
                (dst_bgra[idx], dst_bgra[idx + 1], dst_bgra[idx + 2])
            } else {
                let da_u32 = da as u32;
                (
                    ((dst_bgra[idx] as u32 * 255 + da_u32 / 2) / da_u32).min(255) as u8,
                    ((dst_bgra[idx + 1] as u32 * 255 + da_u32 / 2) / da_u32).min(255) as u8,
                    ((dst_bgra[idx + 2] as u32 * 255 + da_u32 / 2) / da_u32).min(255) as u8,
                )
            };

            let blend_chan = |bg_u8: u8, lin_ink: f32, cov: u8| -> u8 {
                if cov == 0 {
                    return bg_u8;
                }
                let lin_bg = lut.to_lin[bg_u8 as usize];
                let lin_mix = lin_bg + (lin_ink - lin_bg) * (cov as f32 / 255.0);
                let lut_idx = ((lin_mix * 4096.0 + 0.5) as usize).min(4096);
                lut.to_srgb[lut_idx]
            };

            let out_b = blend_chan(ub, lin_ink_b, cov_b);
            let out_g = blend_chan(ug, lin_ink_g, cov_g);
            let out_r = blend_chan(ur, lin_ink_r, cov_r);

            let da_u32 = da as u32;
            dst_bgra[idx] = ((out_b as u32 * da_u32 + 127) / 255) as u8;
            dst_bgra[idx + 1] = ((out_g as u32 * da_u32 + 127) / 255) as u8;
            dst_bgra[idx + 2] = ((out_r as u32 * da_u32 + 127) / 255) as u8;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LayoutDecision {
    capsule_w: i32,
    capsule_h: i32,
    wrap_badges_to_line3: bool,
}

fn decide_capsule_dimensions(
    scale: f32,
    line1_content_w: i32,
    action_w: i32,
    badges_total_w: i32,
    has_badges: bool,
) -> LayoutDecision {
    let s = scale.clamp(1.0, 4.0);
    let min_w = (CAPSULE_MIN_LOGICAL_W * s).round() as i32;
    let max_w = (CAPSULE_MAX_LOGICAL_W * s).round() as i32;
    let chrome_x = (CHROME_X_LOGICAL * s).round() as i32;
    let max_content_w = (max_w - chrome_x).max(120);
    let action_badge_gap = if has_badges { (8.0 * s).round() as i32 } else { 0 };
    let inline_line2_w = action_w + action_badge_gap + badges_total_w;

    if has_badges && inline_line2_w > max_content_w {
        let content_w = line1_content_w.max(action_w).max(badges_total_w);
        LayoutDecision {
            capsule_w: (content_w + chrome_x).clamp(min_w, max_w),
            capsule_h: (CAPSULE_WRAPPED_LOGICAL_H * s).round() as i32,
            wrap_badges_to_line3: true,
        }
    } else {
        let content_w = line1_content_w.max(inline_line2_w);
        LayoutDecision {
            capsule_w: (content_w + chrome_x).clamp(min_w, max_w),
            capsule_h: (CAPSULE_SINGLE_LOGICAL_H * s).round() as i32,
            wrap_badges_to_line3: false,
        }
    }
}

/// Fits pill badges into `available_w`, packing as many full secret pills as possible and appending
/// a compact `+N` pill if needed so individual secret names are never truncated mid-identifier.
fn pack_badges_for_row(badges: &[(String, i32)], available_w: i32, pill_pad_x: i32, pill_gap: i32, plus_unit_w: i32) -> Vec<(String, i32)> {
    if badges.is_empty() || available_w <= 0 {
        return Vec::new();
    }
    let total_w: i32 = badges
        .iter()
        .enumerate()
        .map(|(idx, (_, tw))| tw + pill_pad_x * 2 + if idx > 0 { pill_gap } else { 0 })
        .sum();
    if total_w <= available_w {
        return badges
            .iter()
            .map(|(label, tw)| (label.clone(), (tw + pill_pad_x * 2).min(available_w)))
            .collect();
    }
    let mut out = Vec::new();
    let mut used = 0;
    for (idx, (label, tw)) in badges.iter().enumerate() {
        let pill_w = tw + pill_pad_x * 2;
        let rem_count = badges.len() - idx - 1;
        let reserve_plus = if rem_count > 0 {
            pill_gap + plus_unit_w + pill_pad_x * 2
        } else {
            0
        };
        let sep = if out.is_empty() { 0 } else { pill_gap };
        if used + sep + pill_w + reserve_plus <= available_w {
            used += sep + pill_w;
            out.push((label.clone(), pill_w));
        } else if out.is_empty() {
            // Single extra-long identifier: give it the entire row width
            out.push((label.clone(), pill_w.min(available_w)));
            let left = badges.len() - 1;
            if left > 0 {
                // Leave as single full-width pill if no room
            }
            return out;
        } else {
            let remaining = badges.len() - idx;
            let summary = format!("+{remaining}");
            let sum_w = (plus_unit_w + pill_pad_x * 2).min((available_w - used - pill_gap).max(24));
            if used + pill_gap + sum_w <= available_w {
                out.push((summary, sum_w));
            }
            break;
        }
    }
    out
}

#[derive(Debug, Clone)]
struct DynamicBannerContent {
    reason: Option<String>,
    step: Option<(u8, u8)>,
}

struct BannerControl {
    closing: AtomicBool,
    done: AtomicBool,
    hwnd: AtomicIsize,
    content: Mutex<DynamicBannerContent>,
}

struct DoneGuard(Arc<BannerControl>);

impl Drop for DoneGuard {
    fn drop(&mut self) {
        self.0.done.store(true, Ordering::Release);
    }
}

struct BannerWindowState {
    control: Arc<BannerControl>,
    palette: BannerPalette,
    is_zh: bool,
    dpi: u32,
    scale: f32,
    margin: i32,
    capsule_w: i32,
    capsule_h: i32,
    win_w: i32,
    win_h: i32,
    dot_cx: f32,
    dot_cy: f32,
    dot_rgb: Rgb,
    dot_roi: windows_sys::Win32::Foundation::RECT,
    base_bgra: Vec<u8>,
    frame_dib: DibBuffer,
    cur_cap_x: f32,
    cur_cap_y: f32,
    target_cap_x: f32,
    target_cap_y: f32,
    shown_at: Instant,
    fade_out_started: Option<Instant>,
    fade_start_alpha: u8,
    current_timer_ms: u32,
}

struct BuiltBannerSurface {
    margin: i32,
    capsule_w: i32,
    capsule_h: i32,
    dot_cx: f32,
    dot_cy: f32,
    dot_rgb: Rgb,
    dot_roi: windows_sys::Win32::Foundation::RECT,
    base_bgra: Vec<u8>,
    frame_dib: DibBuffer,
}

impl BannerWindowState {
    fn build_surface(
        palette: &BannerPalette,
        is_zh: bool,
        dpi: u32,
        reason: Option<&str>,
        step: Option<(u8, u8)>,
    ) -> Option<BuiltBannerSurface> {
        use windows_sys::Win32::Foundation::RECT;
        use windows_sys::Win32::Graphics::Gdi::{
            CreateCompatibleDC, DeleteDC, DeleteObject, DT_CENTER, DT_END_ELLIPSIS, DT_LEFT, DT_NOPREFIX,
            DT_SINGLELINE, DT_VCENTER, FW_MEDIUM, FW_NORMAL, FW_SEMIBOLD,
        };

        let scale = (dpi as f32 / 96.0).clamp(1.0, 4.0);
        let margin = (SHADOW_MARGIN_LOGICAL * scale).round() as i32;
        let semantic = parse_semantic_reason(reason, is_zh);
        let step_label = format_step_pill(step, is_zh);
        let is_step_or_lock = step.is_some() || semantic.is_lock_op;
        let dot_rgb = if is_step_or_lock {
            palette.dot_step
        } else {
            palette.dot_bronze
        };

        let measure_hdc = unsafe { CreateCompatibleDC(std::ptr::null_mut()) };
        if measure_hdc.is_null() {
            return None;
        }
        let ui_fallbacks: &[&str] = if is_zh {
            &["Microsoft YaHei UI", "Segoe UI"]
        } else {
            &["Segoe UI", "Microsoft YaHei UI"]
        };
        let font_eyebrow = create_font_checked(
            measure_hdc,
            "Segoe UI Variable Text",
            ui_fallbacks,
            (11.0 * scale).round() as i32,
            FW_NORMAL as i32,
        );
        let font_step = create_font_checked(
            measure_hdc,
            "Segoe UI Variable Text",
            ui_fallbacks,
            (10.0 * scale).round() as i32,
            FW_SEMIBOLD as i32,
        );
        let font_action = create_font_checked(
            measure_hdc,
            "Segoe UI Variable Text",
            ui_fallbacks,
            (14.0 * scale).round() as i32,
            FW_SEMIBOLD as i32,
        );
        let font_mono = create_font_checked(
            measure_hdc,
            "Cascadia Mono",
            &["Consolas", "Segoe UI"],
            (12.0 * scale).round() as i32,
            FW_MEDIUM as i32,
        );

        let (eyebrow_w, _) = measure_text_px(measure_hdc, font_eyebrow, &semantic.caller);
        let (step_text_w, _) = measure_text_px(measure_hdc, font_step, &step_label);
        let (action_w, _) = measure_text_px(measure_hdc, font_action, &semantic.action);
        let (plus_w, _) = measure_text_px(measure_hdc, font_mono, "+9");

        let step_pill_pad_x = (7.0 * scale).round() as i32;
        let step_pill_w = step_text_w + step_pill_pad_x * 2;
        let dot_advance = (14.0 * scale).round() as i32;
        let line1_gap = (14.0 * scale).round() as i32;
        let line1_w = dot_advance + eyebrow_w + line1_gap + step_pill_w;

        let pill_pad_x = (8.0 * scale).round() as i32;
        let pill_gap = (6.0 * scale).round() as i32;
        let measured_badges: Vec<(String, i32)> = semantic
            .badges
            .iter()
            .map(|b| {
                let (tw, _) = measure_text_px(measure_hdc, font_mono, b);
                (b.clone(), tw)
            })
            .collect();
        let badges_total_w: i32 = measured_badges
            .iter()
            .enumerate()
            .map(|(i, (_, tw))| tw + pill_pad_x * 2 + if i > 0 { pill_gap } else { 0 })
            .sum();

        let layout = decide_capsule_dimensions(
            scale,
            line1_w,
            action_w,
            badges_total_w,
            !measured_badges.is_empty(),
        );
        let win_w = layout.capsule_w + 2 * margin;
        let win_h = layout.capsule_h + 2 * margin;

        let Some(frame_dib) = DibBuffer::new(win_w, win_h) else {
            unsafe {
                DeleteObject(font_eyebrow);
                DeleteObject(font_step);
                DeleteObject(font_action);
                DeleteObject(font_mono);
                DeleteDC(measure_hdc);
            }
            return None;
        };
        let Some(mut scratch_dib) = DibBuffer::new(win_w, win_h) else {
            unsafe {
                DeleteObject(font_eyebrow);
                DeleteObject(font_step);
                DeleteObject(font_action);
                DeleteObject(font_mono);
                DeleteDC(measure_hdc);
            }
            return None;
        };

        let icon_sz = (ICON_LOGICAL_SZ * scale).round() as i32;
        let icon_bgra = resample_rgba_to_premul_bgra(
            crate::ICON_RGBA_64,
            64,
            64,
            icon_sz as usize,
            icon_sz as usize,
        );
        let mut base_bgra = vec![0u8; (win_w as usize) * (win_h as usize) * 4];
        render_capsule_surface(
            &mut SurfaceMut {
                buf: &mut base_bgra,
                width: win_w,
                height: win_h,
            },
            margin,
            scale,
            palette,
            &icon_bgra,
            icon_sz,
        );

        let text_left = margin + (TEXT_LEFT_LOGICAL * scale).round() as i32;
        let text_right = margin + layout.capsule_w - (PAD_RIGHT_LOGICAL * scale).round() as i32;
        let content_w = (text_right - text_left).max(60);

        // Line 1: [Jewel Dot] + Caller Eyebrow (left) + Step / WINDOWS HELLO pill (right)
        let line1_top = margin + (12.0 * scale).round() as i32;
        let line1_bottom = margin + (30.0 * scale).round() as i32;
        let dot_cx = text_left as f32 + 4.0 * scale;
        let dot_cy = (line1_top + line1_bottom) as f32 * 0.5;

        let step_pill_x1 = text_right as f32;
        let step_pill_x0 = (step_pill_x1 - step_pill_w as f32).max(text_left as f32 + 40.0 * scale);
        let step_pill_y0 = line1_top as f32 + 0.5 * scale;
        let step_pill_y1 = line1_bottom as f32 - 0.5 * scale;
        let (step_fill, step_border, step_ink) = if step.is_some() {
            if palette.is_dark {
                (
                    Rgba(0x2A, 0x1E, 0x20, 0.92),
                    Rgba(0x6E, 0x38, 0x37, 0.95),
                    palette.title,
                )
            } else {
                (
                    Rgba(0xF6, 0xEA, 0xE7, 0.95),
                    Rgba(0xD9, 0xA8, 0xA3, 0.95),
                    palette.title,
                )
            }
        } else {
            (
                Rgba(
                    palette.badge_fill.0,
                    palette.badge_fill.1,
                    palette.badge_fill.2,
                    0.82,
                ),
                Rgba(
                    palette.badge_border.0,
                    palette.badge_border.1,
                    palette.badge_border.2,
                    0.85,
                ),
                palette.eyebrow,
            )
        };
        paint_sdf_pill(
            &mut base_bgra,
            win_w,
            win_h,
            step_pill_x0,
            step_pill_y0,
            step_pill_x1,
            step_pill_y1,
            5.5 * scale,
            scale.max(1.0),
            step_fill,
            step_border,
        );
        draw_cleartype_span(
            &mut scratch_dib,
            &mut base_bgra,
            RECT {
                left: step_pill_x0.round() as i32,
                top: line1_top,
                right: step_pill_x1.round() as i32,
                bottom: line1_bottom,
            },
            &step_label,
            ClearTypeTextStyle {
                font: font_step,
                ink: step_ink,
                light_text_on_dark: palette.is_dark,
                flags: DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            },
        );

        let eyebrow_left = text_left + dot_advance;
        let eyebrow_right = (step_pill_x0.round() as i32 - (8.0 * scale).round() as i32).max(eyebrow_left + 20);
        draw_cleartype_span(
            &mut scratch_dib,
            &mut base_bgra,
            RECT {
                left: eyebrow_left,
                top: line1_top,
                right: eyebrow_right,
                bottom: line1_bottom,
            },
            &semantic.caller,
            ClearTypeTextStyle {
                font: font_eyebrow,
                ink: palette.eyebrow,
                light_text_on_dark: palette.is_dark,
                flags: DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
            },
        );

        // Line 2: Primary Action (14px Semibold primary ink #F0ECE4 / #151B26) + inline or wrapped key pills
        let line2_top = margin + (34.0 * scale).round() as i32;
        let line2_bottom = margin + (58.0 * scale).round() as i32;
        let pill_fill = Rgba(
            palette.badge_fill.0,
            palette.badge_fill.1,
            palette.badge_fill.2,
            1.0,
        );
        let pill_border = Rgba(
            palette.badge_border.0,
            palette.badge_border.1,
            palette.badge_border.2,
            1.0,
        );

        if !layout.wrap_badges_to_line3 {
            let action_right = if measured_badges.is_empty() {
                text_right
            } else {
                (text_left + action_w + (2.0 * scale).round() as i32).min(text_right)
            };
            draw_cleartype_span(
                &mut scratch_dib,
                &mut base_bgra,
                RECT {
                    left: text_left,
                    top: line2_top,
                    right: action_right,
                    bottom: line2_bottom,
                },
                &semantic.action,
                ClearTypeTextStyle {
                    font: font_action,
                    ink: palette.title,
                    light_text_on_dark: palette.is_dark,
                    flags: DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
                },
            );

            if !measured_badges.is_empty() {
                let mut bx = action_right + (8.0 * scale).round() as i32;
                let avail = (text_right - bx).max(0);
                let packed = pack_badges_for_row(&measured_badges, avail, pill_pad_x, pill_gap, plus_w);
                let py0 = line2_top as f32 + 1.5 * scale;
                let py1 = line2_bottom as f32 - 1.5 * scale;
                for (label, pw) in packed {
                    paint_sdf_pill(
                        &mut base_bgra,
                        win_w,
                        win_h,
                        bx as f32,
                        py0,
                        (bx + pw) as f32,
                        py1,
                        6.0 * scale,
                        scale.max(1.0),
                        pill_fill,
                        pill_border,
                    );
                    draw_cleartype_span(
                        &mut scratch_dib,
                        &mut base_bgra,
                        RECT {
                            left: bx + pill_pad_x / 2,
                            top: line2_top,
                            right: bx + pw - pill_pad_x / 2,
                            bottom: line2_bottom,
                        },
                        &label,
                        ClearTypeTextStyle {
                            font: font_mono,
                            ink: palette.badge_text,
                            light_text_on_dark: palette.is_dark,
                            flags: DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
                        },
                    );
                    bx += pw + pill_gap;
                }
            }
        } else {
            draw_cleartype_span(
                &mut scratch_dib,
                &mut base_bgra,
                RECT {
                    left: text_left,
                    top: line2_top,
                    right: text_right,
                    bottom: line2_bottom,
                },
                &semantic.action,
                ClearTypeTextStyle {
                    font: font_action,
                    ink: palette.title,
                    light_text_on_dark: palette.is_dark,
                    flags: DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
                },
            );

            // Line 3: Wrapped recessed Cascadia Mono key-name pill badge(s)
            let line3_top = margin + (61.0 * scale).round() as i32;
            let line3_bottom = margin + (84.0 * scale).round() as i32;
            let py0 = line3_top as f32 + 1.0 * scale;
            let py1 = line3_bottom as f32 - 1.0 * scale;
            let packed = pack_badges_for_row(&measured_badges, content_w, pill_pad_x, pill_gap, plus_w);
            let mut bx = text_left;
            for (label, pw) in packed {
                paint_sdf_pill(
                    &mut base_bgra,
                    win_w,
                    win_h,
                    bx as f32,
                    py0,
                    (bx + pw) as f32,
                    py1,
                    6.0 * scale,
                    scale.max(1.0),
                    pill_fill,
                    pill_border,
                );
                draw_cleartype_span(
                    &mut scratch_dib,
                    &mut base_bgra,
                    RECT {
                        left: bx + pill_pad_x / 2,
                        top: line3_top,
                        right: bx + pw - pill_pad_x / 2,
                        bottom: line3_bottom,
                    },
                    &label,
                    ClearTypeTextStyle {
                        font: font_mono,
                        ink: palette.badge_text,
                        light_text_on_dark: palette.is_dark,
                        flags: DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
                    },
                );
                bx += pw + pill_gap;
            }
        }

        unsafe {
            DeleteObject(font_eyebrow);
            DeleteObject(font_step);
            DeleteObject(font_action);
            DeleteObject(font_mono);
            DeleteDC(measure_hdc);
        }

        let roi_pad = (13.0 * scale).ceil() as i32;
        let dot_roi = RECT {
            left: (dot_cx.floor() as i32 - roi_pad).clamp(0, win_w),
            top: (dot_cy.floor() as i32 - roi_pad).clamp(0, win_h),
            right: (dot_cx.ceil() as i32 + roi_pad).clamp(0, win_w),
            bottom: (dot_cy.ceil() as i32 + roi_pad).clamp(0, win_h),
        };

        Some(BuiltBannerSurface {
            margin,
            capsule_w: layout.capsule_w,
            capsule_h: layout.capsule_h,
            dot_cx,
            dot_cy,
            dot_rgb,
            dot_roi,
            base_bgra,
            frame_dib,
        })
    }

    fn rebuild_content(&mut self, dpi: u32, reason: Option<&str>, step: Option<(u8, u8)>) {
        let old_center_x = self.cur_cap_x + self.capsule_w as f32 * 0.5;
        if let Some(mut built) = Self::build_surface(&self.palette, self.is_zh, dpi, reason, step) {
            built.frame_dib.slice_mut().copy_from_slice(&built.base_bgra);
            std::mem::swap(&mut self.base_bgra, &mut built.base_bgra);
            self.frame_dib = built.frame_dib;
            self.dpi = dpi;
            self.scale = (dpi as f32 / 96.0).clamp(1.0, 4.0);
            self.margin = built.margin;
            self.capsule_w = built.capsule_w;
            self.capsule_h = built.capsule_h;
            self.win_w = built.capsule_w + 2 * built.margin;
            self.win_h = built.capsule_h + 2 * built.margin;
            self.dot_cx = built.dot_cx;
            self.dot_cy = built.dot_cy;
            self.dot_rgb = built.dot_rgb;
            self.dot_roi = built.dot_roi;
            self.cur_cap_x = old_center_x - built.capsule_w as f32 * 0.5;
            self.target_cap_x = self.cur_cap_x;
        }
    }

    fn present(&mut self, hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
        use windows_sys::Win32::Foundation::{POINT, SIZE};
        use windows_sys::Win32::Graphics::Gdi::{AC_SRC_ALPHA, AC_SRC_OVER, BLENDFUNCTION};
        use windows_sys::Win32::UI::WindowsAndMessaging::{UpdateLayeredWindow, ULW_ALPHA};

        let now = Instant::now();
        let elapsed = now.saturating_duration_since(self.shown_at);

        let (master_alpha, anim_y_offset, animating_alpha) = if let Some(fade_start) = self.fade_out_started {
            let ft = (now.saturating_duration_since(fade_start).as_secs_f32() / FADE_OUT_DURATION.as_secs_f32())
                .clamp(0.0, 1.0);
            let alpha = ((1.0 - ft) * self.fade_start_alpha as f32).round() as u8;
            let y_off = -ft * 4.0 * self.scale;
            if ft >= 1.0 {
                return false;
            }
            (alpha, y_off, true)
        } else {
            let it = (elapsed.as_secs_f32() / FLOAT_IN_DURATION.as_secs_f32()).clamp(0.0, 1.0);
            let ease = cubic_ease_out(it);
            let alpha = (ease * 255.0).round() as u8;
            let y_off = (1.0 - ease) * 8.0 * self.scale;
            (alpha, y_off, it < 1.0)
        };

        // Restore jewel-dot ROI from static base surface and paint breathing SDF jewel dot
        let pulse = 0.5 + 0.5 * (elapsed.as_secs_f32() * 2.6).sin();
        let stride = (self.win_w as usize) * 4;
        {
            let fbuf = self.frame_dib.slice_mut();
            let x0 = (self.dot_roi.left as usize) * 4;
            let x1 = (self.dot_roi.right as usize) * 4;
            for y in (self.dot_roi.top as usize)..(self.dot_roi.bottom as usize) {
                let row = y * stride;
                fbuf[row + x0..row + x1].copy_from_slice(&self.base_bgra[row + x0..row + x1]);
            }
            paint_jewel_dot(
                &mut SurfaceMut {
                    buf: fbuf,
                    width: self.win_w,
                    height: self.win_h,
                },
                (self.dot_cx, self.dot_cy),
                self.scale,
                self.dot_rgb,
                self.palette.is_dark,
                pulse,
            );
        }

        let win_x = self.cur_cap_x.round() as i32 - self.margin;
        let win_y = (self.cur_cap_y + anim_y_offset).round() as i32 - self.margin;
        let dst_pt = POINT { x: win_x, y: win_y };
        let src_pt = POINT { x: 0, y: 0 };
        let size = SIZE {
            cx: self.win_w,
            cy: self.win_h,
        };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: master_alpha,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };

        unsafe {
            UpdateLayeredWindow(
                hwnd,
                std::ptr::null_mut(),
                &dst_pt,
                &size,
                self.frame_dib.hdc,
                &src_pt,
                0,
                &blend,
                ULW_ALPHA,
            );
        }

        let desired_ms = if animating_alpha
            || (self.target_cap_y - self.cur_cap_y).abs() > 1.0
            || (self.target_cap_x - self.cur_cap_x).abs() > 1.0
        {
            TIMER_FAST_MS
        } else {
            TIMER_TRACK_MS
        };
        if desired_ms != self.current_timer_ms {
            self.current_timer_ms = desired_ms;
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::SetTimer(hwnd, TIMER_ID_ANIM, desired_ms, None);
            }
        }
        true
    }

    fn tick(&mut self, hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
        if self.fade_out_started.is_none() {
            if self.control.closing.load(Ordering::Acquire) {
                self.begin_fadeout();
            } else if let Some(det) = find_hello_prompt() {
                if det.dpi != self.dpi {
                    let snap = self.control.content.lock().ok().map(|g| g.clone());
                    if let Some(c) = snap {
                        self.rebuild_content(det.dpi, c.reason.as_deref(), c.step);
                    }
                }
                let dock = compute_dock_placement(
                    det.work,
                    Some(det.bounds),
                    self.capsule_w,
                    self.capsule_h,
                    self.scale,
                );
                self.target_cap_x = dock.capsule_x as f32;
                self.target_cap_y = dock.capsule_y as f32;
            }
        }
        self.cur_cap_x = damped_step(self.cur_cap_x, self.target_cap_x, 0.38);
        self.cur_cap_y = damped_step(self.cur_cap_y, self.target_cap_y, 0.38);
        self.present(hwnd)
    }

    fn begin_fadeout(&mut self) {
        if self.fade_out_started.is_some() {
            return;
        }
        let elapsed = Instant::now().saturating_duration_since(self.shown_at);
        let it = (elapsed.as_secs_f32() / FLOAT_IN_DURATION.as_secs_f32()).clamp(0.0, 1.0);
        self.fade_start_alpha = (cubic_ease_out(it) * 255.0).round().max(1.0) as u8;
        self.fade_out_started = Some(Instant::now());
    }
}

unsafe extern "system" fn banner_wnd_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows_sys::Win32::Foundation::WPARAM,
    lparam: windows_sys::Win32::Foundation::LPARAM,
) -> windows_sys::Win32::Foundation::LRESULT {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DefWindowProcW, DestroyWindow, GetWindowLongPtrW, KillTimer, PostQuitMessage, SetTimer, SetWindowLongPtrW,
        GWLP_USERDATA, HTTRANSPARENT, MA_NOACTIVATE, WM_CLOSE, WM_DESTROY, WM_ERASEBKGND, WM_MOUSEACTIVATE,
        WM_NCHITTEST, WM_TIMER,
    };

    match msg {
        WM_NCHITTEST => return HTTRANSPARENT as isize,
        WM_MOUSEACTIVATE => return MA_NOACTIVATE as isize,
        WM_ERASEBKGND => return 1,
        WM_TIMER => {
            if wparam == TIMER_ID_ANIM {
                let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut BannerWindowState;
                if !state_ptr.is_null() {
                    let state = &mut *state_ptr;
                    if !state.tick(hwnd) {
                        KillTimer(hwnd, TIMER_ID_ANIM);
                        DestroyWindow(hwnd);
                    }
                }
            }
            return 0;
        }
        WM_APP_UPDATE_CONTENT => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut BannerWindowState;
            if !state_ptr.is_null() {
                let state = &mut *state_ptr;
                let snap = state.control.content.lock().ok().map(|g| g.clone());
                if let Some(c) = snap {
                    let dpi = state.dpi;
                    state.rebuild_content(dpi, c.reason.as_deref(), c.step);
                    let _ = state.present(hwnd);
                }
            }
            return 0;
        }
        WM_APP_BEGIN_FADEOUT => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut BannerWindowState;
            if !state_ptr.is_null() {
                let state = &mut *state_ptr;
                state.begin_fadeout();
                state.current_timer_ms = TIMER_FAST_MS;
                SetTimer(hwnd, TIMER_ID_ANIM, TIMER_FAST_MS, None);
                if !state.present(hwnd) {
                    KillTimer(hwnd, TIMER_ID_ANIM);
                    DestroyWindow(hwnd);
                }
            } else {
                DestroyWindow(hwnd);
            }
            return 0;
        }
        WM_CLOSE => {
            KillTimer(hwnd, TIMER_ID_ANIM);
            DestroyWindow(hwnd);
            return 0;
        }
        WM_DESTROY => {
            KillTimer(hwnd, TIMER_ID_ANIM);
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const BannerWindowState;
            if !state_ptr.is_null() {
                let state = &*state_ptr;
                state.control.hwnd.store(0, Ordering::Release);
            }
            let _ = ACTIVE_BANNER_HWND.compare_exchange(hwnd as isize, 0, Ordering::AcqRel, Ordering::Acquire);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            PostQuitMessage(0);
            return 0;
        }
        _ => {}
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

/// RAII floating companion HUD capsule paired with Windows Hello prompts.
/// Click-through (`WS_EX_LAYERED | WS_EX_TRANSPARENT`), smart-docked, and smoothly animated.
struct ContextBanner {
    control: Arc<BannerControl>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl ContextBanner {
    fn show(
        reason: Option<&str>,
        theme: ThemePreference,
        lang: Option<LangPreference>,
        step: Option<(u8, u8)>,
    ) -> Self {
        let is_zh = resolve_is_zh(lang);
        let palette = banner_palette(resolve_is_dark(theme));
        let control = Arc::new(BannerControl {
            closing: AtomicBool::new(false),
            done: AtomicBool::new(false),
            hwnd: AtomicIsize::new(0),
            content: Mutex::new(DynamicBannerContent {
                reason: reason.map(String::from),
                step,
            }),
        });
        let thread_control = Arc::clone(&control);

        let handle = std::thread::Builder::new()
            .name("hushkey-hello-banner".into())
            .spawn(move || {
                use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
                use windows_sys::Win32::UI::WindowsAndMessaging::{
                    CreateWindowExW, DestroyWindow, DispatchMessageW, GetMessageW, IsWindow, KillTimer, LoadCursorW,
                    RegisterClassExW, SetTimer, SetWindowLongPtrW, ShowWindow, TranslateMessage, UnregisterClassW,
                    GWLP_USERDATA, IDC_ARROW, MSG, SW_SHOWNOACTIVATE, WNDCLASSEXW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
                    WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
                };

                let _done_guard = DoneGuard(Arc::clone(&thread_control));
                let (work, dpi, initial_prompt) = wait_initial_prompt_or_timeout(&thread_control.closing);
                if thread_control.closing.load(Ordering::Acquire) {
                    return;
                }

                let initial_content = match thread_control.content.lock() {
                    Ok(g) => g.clone(),
                    Err(_) => return,
                };
                let Some(BuiltBannerSurface {
                    margin,
                    capsule_w,
                    capsule_h,
                    dot_cx,
                    dot_cy,
                    dot_rgb,
                    dot_roi,
                    base_bgra,
                    mut frame_dib,
                }) = BannerWindowState::build_surface(
                    &palette,
                    is_zh,
                    dpi,
                    initial_content.reason.as_deref(),
                    initial_content.step,
                )
                else {
                    return;
                };
                frame_dib.slice_mut().copy_from_slice(&base_bgra);

                let scale = (dpi as f32 / 96.0).clamp(1.0, 4.0);
                let dock = compute_dock_placement(work, initial_prompt, capsule_w, capsule_h, scale);
                let win_w = capsule_w + 2 * margin;
                let win_h = capsule_h + 2 * margin;
                let win_x = dock.capsule_x - margin;
                let win_y = dock.capsule_y - margin;

                let hinstance = unsafe { GetModuleHandleW(std::ptr::null()) };
                let class_name = wide(BANNER_CLASS_NAME);
                let wc = WNDCLASSEXW {
                    cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                    style: 0,
                    lpfnWndProc: Some(banner_wnd_proc),
                    cbClsExtra: 0,
                    cbWndExtra: 0,
                    hInstance: hinstance,
                    hIcon: std::ptr::null_mut(),
                    hCursor: unsafe { LoadCursorW(std::ptr::null_mut(), IDC_ARROW) },
                    hbrBackground: std::ptr::null_mut(),
                    lpszMenuName: std::ptr::null(),
                    lpszClassName: class_name.as_ptr(),
                    hIconSm: std::ptr::null_mut(),
                };
                let registered = unsafe { RegisterClassExW(&wc) } != 0;

                let hwnd = unsafe {
                    CreateWindowExW(
                        WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                        class_name.as_ptr(),
                        std::ptr::null(),
                        WS_POPUP,
                        win_x,
                        win_y,
                        win_w,
                        win_h,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        hinstance,
                        std::ptr::null(),
                    )
                };
                if hwnd.is_null() {
                    if registered {
                        unsafe {
                            UnregisterClassW(class_name.as_ptr(), hinstance);
                        }
                    }
                    return;
                }

                let mut state = Box::new(BannerWindowState {
                    control: Arc::clone(&thread_control),
                    palette,
                    is_zh,
                    dpi,
                    scale,
                    margin,
                    capsule_w,
                    capsule_h,
                    win_w,
                    win_h,
                    dot_cx,
                    dot_cy,
                    dot_rgb,
                    dot_roi,
                    base_bgra,
                    frame_dib,
                    cur_cap_x: dock.capsule_x as f32,
                    cur_cap_y: dock.capsule_y as f32,
                    target_cap_x: dock.capsule_x as f32,
                    target_cap_y: dock.capsule_y as f32,
                    shown_at: Instant::now(),
                    fade_out_started: None,
                    fade_start_alpha: 255,
                    current_timer_ms: TIMER_FAST_MS,
                });

                unsafe {
                    SetWindowLongPtrW(hwnd, GWLP_USERDATA, (&mut *state as *mut BannerWindowState) as isize);
                }
                thread_control.hwnd.store(hwnd as isize, Ordering::Release);
                ACTIVE_BANNER_HWND.store(hwnd as isize, Ordering::Release);

                if thread_control.closing.load(Ordering::Acquire) {
                    thread_control.hwnd.store(0, Ordering::Release);
                    let _ = ACTIVE_BANNER_HWND.compare_exchange(
                        hwnd as isize,
                        0,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    );
                    unsafe {
                        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                        DestroyWindow(hwnd);
                        if registered {
                            UnregisterClassW(class_name.as_ptr(), hinstance);
                        }
                    }
                    return;
                }

                // Populate initial layered surface before making the window visible so zero blank pixels ever flash
                let _ = state.present(hwnd);
                unsafe {
                    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    SetTimer(hwnd, TIMER_ID_ANIM, TIMER_FAST_MS, None);
                }

                let mut msg: MSG = unsafe { std::mem::zeroed() };
                while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
                    unsafe {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }

                thread_control.hwnd.store(0, Ordering::Release);
                let _ = ACTIVE_BANNER_HWND.compare_exchange(hwnd as isize, 0, Ordering::AcqRel, Ordering::Acquire);
                if unsafe { IsWindow(hwnd) != 0 } {
                    unsafe {
                        KillTimer(hwnd, TIMER_ID_ANIM);
                        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                        DestroyWindow(hwnd);
                    }
                }
                if registered {
                    unsafe {
                        UnregisterClassW(class_name.as_ptr(), hinstance);
                    }
                }
            })
            .ok();

        Self {
            control,
            thread: handle,
        }
    }

    fn set_step(&self, step: Option<(u8, u8)>) {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::PostMessageW;

        if let Ok(mut guard) = self.control.content.lock() {
            guard.step = step;
        }
        let raw_hwnd = self.control.hwnd.load(Ordering::Acquire);
        if raw_hwnd != 0 {
            unsafe {
                PostMessageW(raw_hwnd as HWND, WM_APP_UPDATE_CONTENT, 0, 0);
            }
        }
    }
}

impl Drop for ContextBanner {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::PostMessageW;

        self.control.closing.store(true, Ordering::Release);
        let mut posted_fade = false;
        let deadline = Instant::now() + BANNER_CLOSE_TIMEOUT;

        loop {
            if !posted_fade {
                let raw_hwnd = self.control.hwnd.load(Ordering::Acquire);
                if raw_hwnd != 0 {
                    unsafe {
                        PostMessageW(raw_hwnd as HWND, WM_APP_BEGIN_FADEOUT, 0, 0);
                    }
                    posted_fade = true;
                }
            }
            if self.control.done.load(Ordering::Acquire) {
                if let Some(handle) = self.thread.take() {
                    let _ = handle.join();
                }
                return;
            }
            if Instant::now() >= deadline {
                return;
            }
            std::thread::sleep(Duration::from_millis(8));
        }
    }
}

struct PromptRaiser {
    stop: Arc<AtomicBool>,
}

impl Drop for PromptRaiser {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

/// Brings `Credential Dialog Xaml Host` forward once it becomes visible, flashing its taskbar button
/// only if Windows blocks foreground activation. Dropping the returned guard cancels the poller.
fn raise_prompt() -> PromptRaiser {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, FindWindowW, FlashWindowEx, GetForegroundWindow, IsWindowVisible, SetForegroundWindow,
        FLASHWINFO, FLASHW_ALL, FLASHW_TIMERNOFG,
    };
    let stop = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&stop);
    std::thread::spawn(move || {
        let class = wide("Credential Dialog Xaml Host");
        for _ in 0..160 {
            if flag.load(Ordering::Relaxed) {
                return;
            }
            std::thread::sleep(Duration::from_millis(35));
            if flag.load(Ordering::Relaxed) {
                return;
            }
            let prompt = unsafe { FindWindowW(class.as_ptr(), std::ptr::null()) };
            if !prompt.is_null() && unsafe { IsWindowVisible(prompt) != 0 } {
                unsafe {
                    if GetForegroundWindow() != prompt {
                        let _ = BringWindowToTop(prompt);
                        if SetForegroundWindow(prompt) == 0 && GetForegroundWindow() != prompt {
                            let info = FLASHWINFO {
                                cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                                hwnd: prompt,
                                dwFlags: FLASHW_ALL | FLASHW_TIMERNOFG,
                                uCount: 0,
                                dwTimeout: 0,
                            };
                            FlashWindowEx(&info);
                        }
                    }
                }
                return;
            }
        }
    });
    PromptRaiser { stop }
}

fn copy_signature_bytes(buf: &windows::Storage::Streams::IBuffer) -> Result<Vec<u8>> {
    let mut bytes = Array::<u8>::new();
    CryptographicBuffer::CopyToByteArray(buf, &mut bytes)?;
    Ok(bytes.iter().copied().collect())
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn sign(
    name: &HSTRING,
    create: bool,
    challenge: &[u8],
    reason: Option<&str>,
    theme: ThemePreference,
    lang: Option<LangPreference>,
    step: Option<(u8, u8)>,
) -> Result<String> {
    let initial_step = if create && step.is_none() {
        Some((1, 2))
    } else {
        step
    };
    let banner = ContextBanner::show(reason, theme, lang, initial_step);

    let opened = if create {
        let _raiser = raise_prompt();
        KeyCredentialManager::RequestCreateAsync(name, KeyCredentialCreationOption::ReplaceExisting)?.join()?
    } else {
        KeyCredentialManager::OpenAsync(name)?.join()?
    };
    if opened.Status()? != KeyCredentialStatus::Success {
        return Ok(reply_outcome(opened.Status()?));
    }

    if create && step.is_none() {
        banner.set_step(Some((2, 2)));
    }
    let challenge_buf = CryptographicBuffer::CreateFromByteArray(challenge)?;
    let signed = {
        let _raiser = raise_prompt();
        opened.Credential()?.RequestSignAsync(&challenge_buf)?.join()?
    };
    drop(banner);
    if signed.Status()? != KeyCredentialStatus::Success {
        return Ok(reply_outcome(signed.Status()?));
    }
    let sig_bytes = copy_signature_bytes(&signed.Result()?)?;
    Ok(reply("ok", Some(("signature", &encode_hex(&sig_bytes)))))
}

fn verify_repeatable_signatures(sig1: &[u8], sig2: &[u8]) -> std::result::Result<String, &'static str> {
    if sig1.is_empty() || sig2.is_empty() {
        return Err("empty signature");
    }
    if sig1 != sig2 {
        return Err("non-repeatable signature");
    }
    Ok(encode_hex(sig1))
}

fn delete_credential_best_effort(name: &HSTRING) {
    if let Ok(op) = KeyCredentialManager::DeleteAsync(name) {
        let _ = op.join();
    }
}

/// Unified single-process `hello create-verify <name> <challenge-hex>`:
/// Runs `RequestCreateAsync` (1/3), initial `RequestSignAsync` (2/3), and deterministic
/// verification `RequestSignAsync` (3/3) under ONE persistent HUD capsule.
fn create_and_verify(
    name: &HSTRING,
    challenge: &[u8],
    reason: Option<&str>,
    theme: ThemePreference,
    lang: Option<LangPreference>,
) -> Result<String> {
    let banner = ContextBanner::show(reason, theme, lang, Some((1, 3)));

    // Step 1/3: Create key credential
    let created = {
        let _raiser = raise_prompt();
        KeyCredentialManager::RequestCreateAsync(name, KeyCredentialCreationOption::ReplaceExisting)?.join()?
    };
    if created.Status()? != KeyCredentialStatus::Success {
        return Ok(reply_outcome(created.Status()?));
    }

    let challenge_buf = match CryptographicBuffer::CreateFromByteArray(challenge) {
        Ok(buf) => buf,
        Err(err) => {
            delete_credential_best_effort(name);
            return Err(err);
        }
    };

    // Step 2/3: Initial signature
    banner.set_step(Some((2, 3)));
    let signed_first = {
        let _raiser = raise_prompt();
        match created.Credential().and_then(|c| c.RequestSignAsync(&challenge_buf))?.join() {
            Ok(res) => res,
            Err(err) => {
                delete_credential_best_effort(name);
                return Err(err);
            }
        }
    };
    let status_first = signed_first.Status()?;
    if status_first != KeyCredentialStatus::Success {
        delete_credential_best_effort(name);
        return Ok(reply_outcome(status_first));
    }
    let sig1 = match signed_first.Result().and_then(|b| copy_signature_bytes(&b)) {
        Ok(bytes) => bytes,
        Err(err) => {
            delete_credential_best_effort(name);
            return Err(err);
        }
    };

    // Step 3/3: Re-open and verify deterministic signature repeatability
    banner.set_step(Some((3, 3)));
    let reopened = match KeyCredentialManager::OpenAsync(name)?.join() {
        Ok(res) => res,
        Err(err) => {
            delete_credential_best_effort(name);
            return Err(err);
        }
    };
    let reopen_status = reopened.Status()?;
    if reopen_status != KeyCredentialStatus::Success {
        delete_credential_best_effort(name);
        return Ok(reply_outcome(reopen_status));
    }
    let signed_second = {
        let _raiser = raise_prompt();
        match reopened.Credential().and_then(|c| c.RequestSignAsync(&challenge_buf))?.join() {
            Ok(res) => res,
            Err(err) => {
                delete_credential_best_effort(name);
                return Err(err);
            }
        }
    };
    drop(banner);

    let status_second = signed_second.Status()?;
    if status_second != KeyCredentialStatus::Success {
        delete_credential_best_effort(name);
        return Ok(reply_outcome(status_second));
    }
    let sig2 = match signed_second.Result().and_then(|b| copy_signature_bytes(&b)) {
        Ok(bytes) => bytes,
        Err(err) => {
            delete_credential_best_effort(name);
            return Err(err);
        }
    };

    match verify_repeatable_signatures(&sig1, &sig2) {
        Ok(hex) => Ok(reply("ok", Some(("signature", &hex)))),
        Err(detail) => {
            delete_credential_best_effort(name);
            Ok(reply("failed", Some(("detail", detail))))
        }
    }
}

pub fn run(args: &[String]) -> String {
    // Enable Per-Monitor DPI Awareness v2 before any WinRT KeyCredentialManager or GDI call.
    enable_dpi_awareness();

    let parsed = parse_hello_args(args);
    let (Some(&action), Some(&name_raw)) = (parsed.positionals.first(), parsed.positionals.get(1)) else {
        return reply(
            "failed",
            Some((
                "detail",
                "usage: hello <status|create|create-verify|sign|delete> <name> [challenge-hex] [--reason <text>] [--parent-pid <pid>] [--theme <light|dark|auto>] [--lang <zh|en>] [--step <cur/total>]",
            )),
        );
    };

    if let Some(pid) = parsed.parent_pid {
        match crate::open_parent_for_wait(pid) {
            crate::ParentWait::AlreadyExited => return reply("cancelled", None),
            crate::ParentWait::Handle(handle) => {
                let _ = std::thread::Builder::new()
                    .name("hushkey-hello-parent-watch".into())
                    .spawn(move || {
                        use windows_sys::Win32::Foundation::HWND;
                        use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
                        use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};
                        let _guard = handle;
                        unsafe {
                            WaitForSingleObject(_guard.0, INFINITE);
                        }
                        let raw_hwnd = ACTIVE_BANNER_HWND.swap(0, Ordering::AcqRel);
                        if raw_hwnd != 0 {
                            unsafe {
                                PostMessageW(raw_hwnd as HWND, WM_CLOSE, 0, 0);
                            }
                            std::thread::sleep(Duration::from_millis(40));
                        }
                        std::process::exit(1);
                    });
            }
            crate::ParentWait::AccessDenied => {}
        }
    }

    let name = HSTRING::from(name_raw);
    let result: Result<String> = (|| match action {
        "status" => {
            if !KeyCredentialManager::IsSupportedAsync()?.join()? {
                return Ok(reply("unavailable", None));
            }
            Ok(reply_outcome(KeyCredentialManager::OpenAsync(&name)?.join()?.Status()?))
        }
        "create" | "sign" => {
            let Some(&raw) = parsed.positionals.get(2).filter(|s| !s.is_empty()) else {
                return Ok(reply("failed", Some(("detail", "missing challenge"))));
            };
            let Some(challenge) = unhex(raw) else {
                return Ok(reply("failed", Some(("detail", "invalid hex challenge"))));
            };
            sign(
                &name,
                action == "create",
                &challenge,
                parsed.reason.as_deref(),
                parsed.theme,
                parsed.lang,
                parsed.step,
            )
        }
        "create-verify" => {
            let Some(&raw) = parsed.positionals.get(2).filter(|s| !s.is_empty()) else {
                return Ok(reply("failed", Some(("detail", "missing challenge"))));
            };
            let Some(challenge) = unhex(raw) else {
                return Ok(reply("failed", Some(("detail", "invalid hex challenge"))));
            };
            create_and_verify(
                &name,
                &challenge,
                parsed.reason.as_deref(),
                parsed.theme,
                parsed.lang,
            )
        }
        "delete" => {
            KeyCredentialManager::DeleteAsync(&name)?.join()?;
            Ok(reply("ok", None))
        }
        _ => Ok(reply("failed", Some(("detail", "unknown action")))),
    })();
    result.unwrap_or_else(|error| {
        let detail = sanitize_detail(&error.message());
        reply("failed", Some(("detail", &detail)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Foundation::RECT;

    #[test]
    fn unhex_accepts_valid_hex() {
        assert_eq!(unhex("00ff0aB4"), Some(vec![0x00, 0xff, 0x0a, 0xb4]));
        assert_eq!(unhex("deadbeef"), Some(vec![0xde, 0xad, 0xbe, 0xef]));
    }

    #[test]
    fn unhex_rejects_invalid_inputs() {
        assert_eq!(unhex(""), None);
        assert_eq!(unhex("abc"), None);
        assert_eq!(unhex("+a"), None);
        assert_eq!(unhex("00+a"), None);
        assert_eq!(unhex("-1"), None);
        assert_eq!(unhex("zz"), None);
        assert_eq!(unhex("0g"), None);
        assert_eq!(unhex(" 0a"), None);
    }

    #[test]
    fn outcome_includes_detail_for_other_failures() {
        assert_eq!(outcome(KeyCredentialStatus::Success), ("ok", None));
        assert_eq!(outcome(KeyCredentialStatus::NotFound), ("missing", None));
        assert_eq!(outcome(KeyCredentialStatus::UserCanceled), ("cancelled", None));
        assert_eq!(
            outcome(KeyCredentialStatus::SecurityDeviceLocked),
            ("failed", Some("SecurityDeviceLocked".into()))
        );
    }

    #[test]
    fn parse_reason_extracts_optional_flag() {
        assert_eq!(parse_reason(&[]), None);
        assert_eq!(parse_reason(&["--reason".into()]), None);
        assert_eq!(parse_reason(&["--reason".into(), "   ".into()]), None);
        assert_eq!(
            parse_reason(&["--reason".into(), "Unlock vault for OPENAI_API_KEY".into()]),
            Some("Unlock vault for OPENAI_API_KEY".into())
        );
        assert_eq!(
            parse_reason(&["--reason=导出密钥库快照".into()]),
            Some("导出密钥库快照".into())
        );
        assert_eq!(
            parse_reason(&[
                "--other".into(),
                "--reason".into(),
                "  Read GH_TOKEN  ".into(),
            ]),
            Some("Read GH_TOKEN".into())
        );
    }

    #[test]
    fn sanitize_reason_collapses_whitespace_and_truncates_safely() {
        assert_eq!(sanitize_reason("  hello\r\n\tworld\x07  "), "hello world");
        let long_cjk = "密".repeat(120);
        let sanitized = sanitize_reason(&long_cjk);
        assert_eq!(sanitized.chars().count(), MAX_REASON_CHARS);
        assert!(sanitized.ends_with('…'));
    }

    #[test]
    fn parse_hello_args_extracts_positionals_reason_parent_pid_theme_lang_and_step() {
        let args: Vec<String> = [
            "create-verify",
            "hushkey-vault",
            "deadbeef",
            "--parent-pid",
            "4242",
            "--theme",
            "dark",
            "--lang",
            "zh",
            "--step",
            "2/3",
            "--reason",
            "Hushkey · 查看明文 (OPENAI_API_KEY)",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let parsed = parse_hello_args(&args);
        assert_eq!(parsed.positionals, vec!["create-verify", "hushkey-vault", "deadbeef"]);
        assert_eq!(parsed.parent_pid, Some(4242));
        assert_eq!(parsed.theme, ThemePreference::Dark);
        assert_eq!(parsed.lang, Some(LangPreference::Zh));
        assert_eq!(parsed.step, Some((2, 3)));
        assert_eq!(parsed.reason.as_deref(), Some("Hushkey · 查看明文 (OPENAI_API_KEY)"));

        let eq_args: Vec<String> = [
            "status",
            "hushkey-vault",
            "--parent-pid=999",
            "--theme=LIGHT",
            "--lang=en-US",
            "--step=1/2",
            "--reason=Test",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let parsed_eq = parse_hello_args(&eq_args);
        assert_eq!(parsed_eq.positionals, vec!["status", "hushkey-vault"]);
        assert_eq!(parsed_eq.parent_pid, Some(999));
        assert_eq!(parsed_eq.theme, ThemePreference::Light);
        assert_eq!(parsed_eq.lang, Some(LangPreference::En));
        assert_eq!(parsed_eq.step, Some((1, 2)));
        assert_eq!(parsed_eq.reason.as_deref(), Some("Test"));

        assert_eq!(parse_step_badge("0/2"), None);
        assert_eq!(parse_step_badge("3/2"), None);
        assert_eq!(parse_step_badge("bad"), None);

        let zero_pid: Vec<String> = ["status", "hushkey-vault", "--parent-pid", "0"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(parse_hello_args(&zero_pid).parent_pid, None);
    }

    #[test]
    fn semantic_reason_strips_redundant_prefix_and_extracts_key_badges() {
        let r1 = parse_semantic_reason(Some("Hushkey · 查看明文 (OPENAI_API_KEY)"), true);
        assert_eq!(r1.caller, "Hushkey 密钥库");
        assert_eq!(r1.action, "查看明文");
        assert_eq!(r1.badges, vec!["OPENAI_API_KEY"]);
        assert!(!r1.is_lock_op);

        let r2 = parse_semantic_reason(
            Some("Claude Code · Unlock to run approved command (OPENAI_API_KEY, GH_TOKEN +2)"),
            false,
        );
        assert_eq!(r2.caller, "Hushkey · Claude Code");
        assert_eq!(r2.action, "Unlock to run approved command");
        assert_eq!(r2.badges, vec!["OPENAI_API_KEY", "GH_TOKEN", "+2"]);

        let r3 = parse_semantic_reason(Some("MCP · 解锁以保存 CLOUDFLARE_API_TOKEN"), true);
        assert_eq!(r3.caller, "Hushkey · MCP");
        assert_eq!(r3.action, "解锁以保存");
        assert_eq!(r3.badges, vec!["CLOUDFLARE_API_TOKEN"]);

        let r4 = parse_semantic_reason(Some("Hushkey · 密钥改名 (OLD_KEY -> NEW_KEY)"), true);
        assert_eq!(r4.action, "密钥改名");
        assert_eq!(r4.badges, vec!["OLD_KEY → NEW_KEY"]);

        let r5 = parse_semantic_reason(Some("Hushkey · 关闭密钥库锁定"), true);
        assert_eq!(r5.action, "关闭密钥库锁定");
        assert!(r5.badges.is_empty());
        assert!(r5.is_lock_op);
    }

    #[test]
    fn capsule_layout_clamps_380_to_600_and_wraps_long_badges_to_line3() {
        let compact = decide_capsule_dimensions(1.0, 180, 90, 80, true);
        assert_eq!(compact.capsule_w, 380);
        assert_eq!(compact.capsule_h, 72);
        assert!(!compact.wrap_badges_to_line3);

        let medium = decide_capsule_dimensions(1.0, 220, 180, 210, true);
        assert!(medium.capsule_w > 380 && medium.capsule_w <= 600);
        assert_eq!(medium.capsule_h, 72);
        assert!(!medium.wrap_badges_to_line3);

        let wrapped = decide_capsule_dimensions(1.0, 240, 260, 320, true);
        assert!(wrapped.wrap_badges_to_line3);
        assert_eq!(wrapped.capsule_h, 98);
        assert!(wrapped.capsule_w <= 600);
    }

    #[test]
    fn three_state_smart_docking_handles_above_fullscreen_and_compact_top_cards() {
        let work = RECT {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        // State A: Normal centered modal -> 12px above prompt.top
        let modal = RECT {
            left: 730,
            top: 300,
            right: 1190,
            bottom: 660,
        };
        let dock_a = compute_dock_placement(work, Some(modal), 440, 72, 1.0);
        assert_eq!(dock_a.state, DockState::AboveModal);
        assert_eq!(dock_a.capsule_y, 300 - 72 - 12);
        assert_eq!(dock_a.capsule_x, 730 + (460 - 440) / 2);

        // State B: Fullscreen / near-full-height Win11 XAML host container -> Dynamic-Island top-center (NEVER bottom!)
        let fullscreen_host = RECT {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        let dock_b = compute_dock_placement(work, Some(fullscreen_host), 440, 72, 1.0);
        assert_eq!(dock_b.state, DockState::DynamicIslandTop);
        assert_eq!(dock_b.capsule_y, 28);
        assert_eq!(dock_b.capsule_x, (1920 - 440) / 2);

        // State C: Compact top face/camera card near top edge -> 10px below prompt.bottom
        let top_camera_card = RECT {
            left: 740,
            top: 24,
            right: 1180,
            bottom: 240,
        };
        let dock_c = compute_dock_placement(work, Some(top_camera_card), 440, 72, 1.0);
        assert_eq!(dock_c.state, DockState::BelowCompactCard);
        assert_eq!(dock_c.capsule_y, 240 + 10);
    }

    #[test]
    fn atelier_gallery_palette_and_sdf_renderer_match_spec() {
        let dark = banner_palette(true);
        assert_eq!(dark.grad_top, Rgb(0x1C, 0x1E, 0x25));
        assert_eq!(dark.grad_bottom, Rgb(0x12, 0x14, 0x19));
        assert_eq!(dark.outer_border, Rgba(0x38, 0x3B, 0x46, 1.0));
        assert_eq!(dark.title, Rgb(0xF0, 0xEC, 0xE4));
        assert_eq!(dark.eyebrow, Rgb(0x9E, 0xA3, 0xAE));
        assert_eq!(dark.badge_fill, Rgb(0x22, 0x25, 0x2D));
        assert_eq!(dark.badge_border, Rgb(0x3A, 0x3E, 0x4A));
        assert_eq!(dark.dot_bronze, Rgb(0xCF, 0xA8, 0x6E));
        assert_eq!(dark.dot_step, Rgb(0xE0, 0x52, 0x4C));

        let light = banner_palette(false);
        assert_eq!(light.grad_top, Rgb(0xFC, 0xFB, 0xF8));
        assert_eq!(light.grad_bottom, Rgb(0xF4, 0xF1, 0xEA));
        assert_eq!(light.title, Rgb(0x15, 0x1B, 0x26));
        assert_eq!(light.eyebrow, Rgb(0x55, 0x5B, 0x66));
        assert_eq!(light.badge_fill, Rgb(0xEB, 0xE8, 0xDF));
        assert_eq!(light.badge_border, Rgb(0xD2, 0xCE, 0xC3));
        assert_eq!(light.dot_bronze, Rgb(0x9B, 0x74, 0x39));

        // Verify icon linear resampler preserves transparent corners and opaque center
        let resampled = resample_rgba_to_premul_bgra(crate::ICON_RGBA_64, 64, 64, 36, 36);
        assert_eq!(resampled.len(), 36 * 36 * 4);
        assert_eq!(&resampled[0..4], &[0, 0, 0, 0]);
        let center = (18 * 36 + 18) * 4;
        assert_eq!(resampled[center + 3], 255);

        // Verify SDF surface renders transparent corners and ~97% opaque capsule center
        let win_w = 380 + 48;
        let win_h = 72 + 48;
        let mut buf = vec![0u8; (win_w * win_h * 4) as usize];
        render_capsule_surface(
            &mut SurfaceMut {
                buf: &mut buf,
                width: win_w,
                height: win_h,
            },
            24,
            1.0,
            &dark,
            &resampled,
            36,
        );
        assert_eq!(&buf[0..4], &[0, 0, 0, 0]);
        let cap_mid = (((win_h / 2) * win_w + (win_w / 2)) as usize) * 4;
        assert!(buf[cap_mid + 3] >= 245);
    }

    #[test]
    fn create_verify_validates_challenges_and_signature_repeatability() {
        assert_eq!(
            verify_repeatable_signatures(&[0xde, 0xad, 0xbe, 0xef], &[0xde, 0xad, 0xbe, 0xef]),
            Ok("deadbeef".to_string())
        );
        assert_eq!(
            verify_repeatable_signatures(&[0x01, 0x02], &[0x01, 0x03]),
            Err("non-repeatable signature")
        );
        assert_eq!(verify_repeatable_signatures(&[], &[]), Err("empty signature"));

        let missing_chal = run(&["create-verify".into(), "probe-key".into()]);
        assert_eq!(missing_chal, r#"{"status":"failed","detail":"missing challenge"}"#);

        let bad_chal = run(&["create-verify".into(), "probe-key".into(), "not_hex".into()]);
        assert_eq!(bad_chal, r#"{"status":"failed","detail":"invalid hex challenge"}"#);
    }

    #[test]
    fn build_surface_renders_dark_light_and_step_modes() {
        struct HudCase<'a> {
            name: &'a str,
            is_dark: bool,
            reason: Option<&'a str>,
            step: Option<(u8, u8)>,
        }
        let dump_dir = std::env::var_os("HUSHKEY_DUMP_HUD_DIR");
        let cases = [
            HudCase {
                name: "hud-dark",
                is_dark: true,
                reason: Some("Claude Code · 解锁以运行已批准命令 (CLOUDFLARE_API_TOKEN)"),
                step: None,
            },
            HudCase {
                name: "hud-light",
                is_dark: false,
                reason: Some("Claude Code · 解锁以运行已批准命令 (CLOUDFLARE_API_TOKEN)"),
                step: None,
            },
            HudCase {
                name: "hud-step-dark",
                is_dark: true,
                reason: Some("Hushkey · 设置 Windows Hello 锁定 (CLOUDFLARE_API_TOKEN, OPENAI_API_KEY)"),
                step: Some((2, 3)),
            },
        ];
        for HudCase {
            name,
            is_dark,
            reason,
            step,
        } in cases
        {
            let pal = banner_palette(is_dark);
            let mut built = BannerWindowState::build_surface(&pal, true, 192, reason, step)
                .expect("build_surface must succeed at 192 DPI");
            let win_w = built.capsule_w + 2 * built.margin;
            let win_h = built.capsule_h + 2 * built.margin;
            paint_jewel_dot(
                &mut SurfaceMut {
                    buf: &mut built.base_bgra,
                    width: win_w,
                    height: win_h,
                },
                (built.dot_cx, built.dot_cy),
                2.0,
                built.dot_rgb,
                is_dark,
                0.75,
            );
            assert!(win_w > 700 && win_h > 180);
            if let Some(ref dir) = dump_dir {
                let path = std::path::PathBuf::from(dir).join(format!("{name}.bgra"));
                let mut out = Vec::with_capacity(8 + built.base_bgra.len());
                out.extend_from_slice(&(win_w as u32).to_le_bytes());
                out.extend_from_slice(&(win_h as u32).to_le_bytes());
                out.extend_from_slice(&built.base_bgra);
                std::fs::write(path, out).expect("dump HUD preview buffer");
            }
        }
    }
}
