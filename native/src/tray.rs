//! Native Windows System Tray host (`hushkey-window --tray` / `--stop-tray`).
//!
//! Runs a lightweight pure-Win32 message loop with a single-instance mutex, a hidden
//! top-level helper window (so `TaskbarCreated`, `WM_DPICHANGED`, and `WM_ENDSESSION`
//! broadcasts are received), Win11 native dark context menu styling via `uxtheme.dll`
//! ordinals 135/136, DPI-matched `HICON` reloading via `GetSystemMetricsForDpi`, and
//! non-sensitive status/activity reads (`ui-prefs.json`, `runtime-state.json`, `activity.jsonl`).

use std::cell::Cell;
use std::ffi::c_void;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows_sys::Win32::Foundation::{
    GetLastError, BOOL, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, HINSTANCE, HWND, LPARAM, LRESULT,
    POINT, WPARAM,
};
use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;
use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
    HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_DWORD, REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_SZ,
};
use windows_sys::Win32::System::Threading::{
    CreateMutexW, OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
};
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyMenu,
    DestroyWindow, DispatchMessageW, FindWindowExW, FindWindowW, GetCursorPos, GetMessageW, GetSystemMetrics,
    GetWindowLongPtrW, GetWindowThreadProcessId, IsWindow, LoadIconW, LoadImageW, PostMessageW, PostQuitMessage,
    RegisterClassExW, RegisterWindowMessageW, SetForegroundWindow, SetMenuDefaultItem, SetProcessDPIAware,
    SetWindowLongPtrW, TrackPopupMenuEx, TranslateMessage, UnregisterClassW, GWLP_USERDATA, HICON, IMAGE_ICON,
    LR_DEFAULTCOLOR, LR_SHARED, MF_CHECKED, MF_DISABLED, MF_GRAYED, MF_POPUP, MF_SEPARATOR, MF_STRING, MF_UNCHECKED,
    MSG, SM_CXSMICON, SM_CYSMICON, TPM_NONOTIFY, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_APP, WM_CLOSE, WM_CONTEXTMENU,
    WM_DESTROY, WM_DPICHANGED, WM_ENDSESSION, WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_MOUSEMOVE, WM_NULL,
    WM_QUERYENDSESSION, WM_RBUTTONUP, WM_SETTINGCHANGE, WNDCLASSEXW, WS_EX_TOOLWINDOW, WS_POPUP,
};

const TRAY_MUTEX_NAME: &str = "Local\\HushkeyTrayHost";
const TRAY_CLASS_NAME: &str = "HushkeyTrayHostWnd";
const TRAY_WINDOW_TITLE: &str = "HushkeyTrayHost";
const TRAY_ICON_ID: u32 = 1;
const WM_TRAY_ICON: u32 = WM_APP + 1;

const CMD_OPEN_UI: u32 = 1001;
const CMD_TOGGLE_AUTOSTART: u32 = 1002;
const CMD_EXIT_TRAY: u32 = 1003;
const CMD_LOCK_NOW: u32 = 1004;
const CMD_REVOKE_ALL: u32 = 1005;

const RUN_REG_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_REG_VALUE_NAME: &str = "Hushkey";
const STOP_TRAY_TIMEOUT: Duration = Duration::from_millis(600);
const CLICK_DEBOUNCE_MS: u64 = 450;
const TOOLTIP_REFRESH_THROTTLE_MS: u64 = 1500;
const ACTIVITY_TAIL_READ_BYTES: u64 = 32 * 1024;
const ASFW_ANY: u32 = u32::MAX;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[link(name = "kernel32")]
extern "system" {
    fn ExpandEnvironmentStringsW(src: *const u16, dst: *mut u16, size: u32) -> u32;
}

fn is_supported_autostart_reg_type(reg_type: u32) -> bool {
    reg_type == REG_SZ || reg_type == REG_EXPAND_SZ
}

fn should_debounce_click(prev_ms: Option<u64>, now_ms: u64, window_ms: u64) -> bool {
    prev_ms.is_some_and(|prev| now_ms.saturating_sub(prev) < window_ms)
}

fn expand_env_string(value: &str) -> String {
    if !value.contains('%') {
        return value.to_string();
    }
    let src = wide(value);
    let required = unsafe { ExpandEnvironmentStringsW(src.as_ptr(), std::ptr::null_mut(), 0) };
    if required == 0 || required > 32_768 {
        return value.to_string();
    }
    let mut buf = vec![0u16; required as usize];
    let written = unsafe { ExpandEnvironmentStringsW(src.as_ptr(), buf.as_mut_ptr(), required) };
    if written == 0 || written > required {
        return value.to_string();
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

const fn make_int_resource(id: u16) -> *const u16 {
    std::ptr::without_provenance(id as usize)
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

fn escape_menu_text(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    text.replace('&', "&&")
}

fn is_chinese_ui_locale() -> bool {
    (unsafe { GetUserDefaultUILanguage() } & 0x00FF) == 0x0004
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn hushkey_data_dir() -> PathBuf {
    if let Some(home) = std::env::var_os("HUSHKEY_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home);
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
        return PathBuf::from(local).join("hushkey");
    }
    if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
        return PathBuf::from(profile).join("AppData").join("Local").join("hushkey");
    }
    PathBuf::from("hushkey")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayThemeMode {
    AllowDark = 1,
    ForceDark = 2,
    ForceLight = 3,
}

fn is_windows_dark_theme() -> bool {
    let subkey = wide("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
    let value_name = wide("AppsUseLightTheme");
    let mut hkey: HKEY = std::ptr::null_mut();
    let open_status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) };
    if open_status != ERROR_SUCCESS || hkey.is_null() {
        return false;
    }
    let _guard = RegKeyGuard(hkey);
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
    if status != ERROR_SUCCESS || reg_type != REG_DWORD {
        return false;
    }
    value == 0
}

/// Enables Win11 native dark context menu styling via `uxtheme.dll` ordinals 135 (`SetPreferredAppMode`)
/// and 136 (`FlushMenuThemes`). Graceful no-op on systems where those ordinals are absent.
fn apply_win11_menu_theme(hwnd: HWND, mode: TrayThemeMode) {
    type SetPreferredAppModeFn = unsafe extern "system" fn(i32) -> i32;
    type FlushMenuThemesFn = unsafe extern "system" fn();

    let uxtheme_name = wide("uxtheme.dll");
    let mut uxtheme = unsafe { GetModuleHandleW(uxtheme_name.as_ptr()) };
    if uxtheme.is_null() {
        uxtheme = unsafe { LoadLibraryW(uxtheme_name.as_ptr()) };
    }
    if !uxtheme.is_null() {
        let ord_135 = std::ptr::without_provenance::<u8>(135);
        let ord_136 = std::ptr::without_provenance::<u8>(136);
        if let Some(raw_set_mode) = unsafe { GetProcAddress(uxtheme, ord_135) } {
            let set_mode: SetPreferredAppModeFn = unsafe { std::mem::transmute(raw_set_mode) };
            unsafe {
                set_mode(mode as i32);
            }
        }
        if let Some(raw_flush) = unsafe { GetProcAddress(uxtheme, ord_136) } {
            let flush: FlushMenuThemesFn = unsafe { std::mem::transmute(raw_flush) };
            unsafe {
                flush();
            }
        }
    }
    if !hwnd.is_null() {
        let is_dark = match mode {
            TrayThemeMode::ForceDark => true,
            TrayThemeMode::ForceLight => false,
            TrayThemeMode::AllowDark => is_windows_dark_theme(),
        };
        let dark_bool: BOOL = i32::from(is_dark);
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                &dark_bool as *const _ as *const c_void,
                std::mem::size_of_val(&dark_bool) as u32,
            );
        }
    }
}

/// Formats the Windows Run registry command line, preserving `--cli "<path>"` when provided.
pub fn autostart_command_with_cli(exe_path: &Path, cli_path: Option<&Path>) -> String {
    match cli_path {
        Some(cli) => format!("{} --cli \"{}\"", autostart_command(exe_path), cli.display()),
        None => autostart_command(exe_path),
    }
}

/// Formats the Windows Run registry command line for silent tray autostart.
pub fn autostart_command(exe_path: &Path) -> String {
    format!("\"{}\" --tray", exe_path.display())
}

fn normalize_win_path_key(raw: &str) -> String {
    raw.trim()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

fn split_autostart_exe_and_args(reg_value: &str) -> Option<(&str, &str)> {
    let trimmed = reg_value.trim_matches(|c: char| c == '\0' || c.is_whitespace());
    if trimmed.is_empty() {
        return None;
    }
    if let Some(after_open) = trimmed.strip_prefix('"') {
        let end_quote = after_open.find('"')?;
        let exe_part = &after_open[..end_quote];
        let rest = &after_open[end_quote + 1..];
        if exe_part.is_empty() {
            return None;
        }
        Some((exe_part, rest))
    } else {
        // Match unquoted `<exe> --tray ...` exactly like `manager.ts`
        let lower = trimmed.to_ascii_lowercase();
        let mut search_from = 0usize;
        while let Some(rel) = lower[search_from..].find("--tray") {
            let idx = search_from + rel;
            let prev_ok = idx > 0 && lower.as_bytes()[idx - 1].is_ascii_whitespace();
            let after_idx = idx + "--tray".len();
            let next_ok = after_idx == lower.len() || lower.as_bytes()[after_idx].is_ascii_whitespace();
            if prev_ok && next_ok {
                let exe_part = trimmed[..idx].trim();
                if exe_part.is_empty() {
                    return None;
                }
                return Some((exe_part, &trimmed[idx..]));
            }
            search_from = after_idx;
        }
        None
    }
}

fn extract_cli_from_autostart_args(rest: &str) -> Option<PathBuf> {
    let mut rem = rest.trim();
    while !rem.is_empty() {
        if let Some(after_flag) = rem.strip_prefix("--cli") {
            if after_flag.is_empty() {
                return None;
            }
            if !after_flag.as_bytes()[0].is_ascii_whitespace() {
                rem = after_flag;
                continue;
            }
            let arg_part = after_flag.trim_start();
            if let Some(quoted) = arg_part.strip_prefix('"') {
                let end = quoted.find('"')?;
                let val = quoted[..end].trim();
                return (!val.is_empty()).then(|| PathBuf::from(val));
            }
            let val = arg_part.split_whitespace().next().unwrap_or("").trim();
            return (!val.is_empty()).then(|| PathBuf::from(val));
        }
        if let Some(quoted) = rem.strip_prefix('"') {
            if let Some(end) = quoted.find('"') {
                rem = quoted[end + 1..].trim_start();
            } else {
                break;
            }
        } else if let Some(idx) = rem.find(char::is_whitespace) {
            rem = rem[idx..].trim_start();
        } else {
            break;
        }
    }
    None
}

/// Matches `manager.ts` `matchesAutostartValue`: verifies executable path and `--tray` token,
/// allowing additional flags such as `--cli "<path>"`.
fn matches_autostart_value(reg_value: &str, exe_path: &Path) -> bool {
    let Some((exe_part, rest)) = split_autostart_exe_and_args(reg_value) else {
        return false;
    };
    if normalize_win_path_key(exe_part) != normalize_win_path_key(&exe_path.to_string_lossy()) {
        return false;
    }
    rest.split_whitespace()
        .any(|tok| tok.eq_ignore_ascii_case("--tray"))
}

struct RegKeyGuard(HKEY);

impl Drop for RegKeyGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                RegCloseKey(self.0);
            }
        }
    }
}

fn query_autostart_value() -> Option<String> {
    let subkey = wide(RUN_REG_SUBKEY);
    let value_name = wide(RUN_REG_VALUE_NAME);
    let mut hkey: HKEY = std::ptr::null_mut();
    let open_status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) };
    if open_status != ERROR_SUCCESS || hkey.is_null() {
        return None;
    }
    let _key = RegKeyGuard(hkey);

    let mut reg_type: u32 = 0;
    let mut byte_len: u32 = 0;
    let size_status = unsafe {
        RegQueryValueExW(
            hkey,
            value_name.as_ptr(),
            std::ptr::null(),
            &mut reg_type,
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    if size_status != ERROR_SUCCESS || !is_supported_autostart_reg_type(reg_type) || byte_len == 0 {
        return None;
    }

    let mut buf = vec![0u8; byte_len as usize];
    let read_status = unsafe {
        RegQueryValueExW(
            hkey,
            value_name.as_ptr(),
            std::ptr::null(),
            &mut reg_type,
            buf.as_mut_ptr(),
            &mut byte_len,
        )
    };
    if read_status != ERROR_SUCCESS || !is_supported_autostart_reg_type(reg_type) {
        return None;
    }

    let valid_len = (byte_len as usize).min(buf.len());
    let units: Vec<u16> = buf[..valid_len]
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&chunk| u16::from_le_bytes(chunk))
        .collect();
    let trimmed_len = units.iter().position(|&ch| ch == 0).unwrap_or(units.len());
    let raw = String::from_utf16_lossy(&units[..trimmed_len]);
    if reg_type == REG_EXPAND_SZ {
        Some(expand_env_string(&raw))
    } else {
        Some(raw)
    }
}

fn is_autostart_enabled(exe_path: &Path) -> bool {
    query_autostart_value().is_some_and(|val| matches_autostart_value(&val, exe_path))
}

fn set_autostart_enabled(exe_path: &Path, cli_path: Option<&Path>, enable: bool) -> bool {
    let subkey = wide(RUN_REG_SUBKEY);
    let value_name = wide(RUN_REG_VALUE_NAME);
    let mut hkey: HKEY = std::ptr::null_mut();

    if enable {
        let preserved_cli = cli_path.map(Path::to_path_buf).or_else(|| {
            let existing = query_autostart_value()?;
            if !matches_autostart_value(&existing, exe_path) {
                return None;
            }
            let (_, rest) = split_autostart_exe_and_args(&existing)?;
            extract_cli_from_autostart_args(rest)
        });

        let mut status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_SET_VALUE, &mut hkey) };
        if status == ERROR_FILE_NOT_FOUND {
            status = unsafe {
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    subkey.as_ptr(),
                    0,
                    std::ptr::null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_SET_VALUE,
                    std::ptr::null(),
                    &mut hkey,
                    std::ptr::null_mut(),
                )
            };
        }
        if status != ERROR_SUCCESS || hkey.is_null() {
            return false;
        }
        let _key = RegKeyGuard(hkey);
        let cmd_str = autostart_command_with_cli(exe_path, preserved_cli.as_deref());
        let cmd_wide = wide(&cmd_str);
        let byte_len = (cmd_wide.len() * std::mem::size_of::<u16>()) as u32;
        let write_status = unsafe {
            RegSetValueExW(
                hkey,
                value_name.as_ptr(),
                0,
                REG_SZ,
                cmd_wide.as_ptr() as *const u8,
                byte_len,
            )
        };
        write_status == ERROR_SUCCESS
    } else {
        let status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_SET_VALUE, &mut hkey) };
        if status == ERROR_FILE_NOT_FOUND {
            return true;
        }
        if status != ERROR_SUCCESS || hkey.is_null() {
            return false;
        }
        let _key = RegKeyGuard(hkey);
        let del_status = unsafe { RegDeleteValueW(hkey, value_name.as_ptr()) };
        del_status == ERROR_SUCCESS || del_status == ERROR_FILE_NOT_FOUND
    }
}

// --- Lightweight zero-crate JSON object scanner for ui-prefs.json, runtime-state.json & activity.jsonl ---

fn unescape_json_string(raw: &str) -> String {
    if !raw.contains('\\') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('"') => out.push('"'),
            Some('\\') => out.push('\\'),
            Some('/') => out.push('/'),
            Some('n') => out.push(' '),
            Some('r') | Some('t') => out.push(' '),
            Some('u') => {
                let mut hex = String::with_capacity(4);
                for _ in 0..4 {
                    if let Some(h) = chars.next() {
                        hex.push(h);
                    }
                }
                if let Ok(code) = u16::from_str_radix(&hex, 16) {
                    if let Some(decoded) = char::from_u32(u32::from(code)) {
                        out.push(decoded);
                    }
                }
            }
            Some(other) => out.push(other),
            None => break,
        }
    }
    out
}

fn scan_json_fields(raw: &str) -> Option<Vec<(String, String)>> {
    let body = raw.trim().strip_prefix('{')?.strip_suffix('}')?.trim();
    let mut fields = Vec::new();
    if body.is_empty() {
        return Some(fields);
    }
    let bytes = body.as_bytes();
    let mut i = 0usize;
    let skip_ws = |idx: &mut usize| {
        while *idx < bytes.len() && bytes[*idx].is_ascii_whitespace() {
            *idx += 1;
        }
    };

    while i < bytes.len() {
        skip_ws(&mut i);
        if i >= bytes.len() {
            break;
        }
        if bytes[i] != b'"' {
            return None;
        }
        i += 1;
        let key_start = i;
        while i < bytes.len() && bytes[i] != b'"' {
            i += if bytes[i] == b'\\' { 2 } else { 1 };
        }
        if i >= bytes.len() {
            return None;
        }
        let key = unescape_json_string(&body[key_start..i]);
        i += 1;

        skip_ws(&mut i);
        if i >= bytes.len() || bytes[i] != b':' {
            return None;
        }
        i += 1;
        skip_ws(&mut i);
        if i >= bytes.len() {
            return None;
        }

        let val_start = i;
        if bytes[i] == b'"' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'"' {
                i += if bytes[i] == b'\\' { 2 } else { 1 };
            }
            if i >= bytes.len() {
                return None;
            }
            i += 1;
        } else {
            let mut depth = 0i32;
            let mut in_str = false;
            while i < bytes.len() {
                if in_str {
                    if bytes[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'"' {
                        in_str = false;
                    }
                    i += 1;
                    continue;
                }
                match bytes[i] {
                    b'"' => in_str = true,
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => {
                        depth -= 1;
                        if depth < 0 {
                            return None;
                        }
                    }
                    b',' if depth == 0 => break,
                    _ => {}
                }
                i += 1;
            }
            if depth != 0 || in_str {
                return None;
            }
        }
        fields.push((key, body[val_start..i].trim().to_string()));
        skip_ws(&mut i);
        if i < bytes.len() {
            if bytes[i] != b',' {
                return None;
            }
            i += 1;
        }
    }
    Some(fields)
}

fn json_val_as_str(val: &str) -> Option<String> {
    let inner = val.strip_prefix('"')?.strip_suffix('"')?;
    Some(unescape_json_string(inner))
}

fn json_val_as_bool(val: &str) -> Option<bool> {
    match val {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

fn json_val_as_u64(val: &str) -> Option<u64> {
    if let Ok(n) = val.parse::<u64>() {
        return Some(n);
    }
    val.parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| v as u64)
}

fn parse_json_string_array(val: &str) -> Vec<String> {
    let Some(inner) = val.trim().strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
        return Vec::new();
    };
    let bytes = inner.as_bytes();
    let mut i = 0usize;
    let mut items = Vec::new();
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b',') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] != b'"' {
            break;
        }
        i += 1;
        let start = i;
        while i < bytes.len() && bytes[i] != b'"' {
            i += if bytes[i] == b'\\' { 2 } else { 1 };
        }
        if i >= bytes.len() {
            break;
        }
        items.push(unescape_json_string(&inner[start..i]));
        i += 1;
    }
    items
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - i64::from(m <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(m);
    let d = u64::from(d);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Parses an ISO-8601 timestamp (`2027-01-02T16:12:48.123Z` or `±HH:MM`) into Unix epoch ms.
fn parse_iso8601_to_epoch_ms(s: &str) -> Option<u64> {
    let s = s.trim();
    if s.len() < 19 {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    if s.as_bytes().get(4) != Some(&b'-') || s.as_bytes().get(7) != Some(&b'-') {
        return None;
    }
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let sep = *s.as_bytes().get(10)?;
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    let hour: u64 = s.get(11..13)?.parse().ok()?;
    if s.as_bytes().get(13) != Some(&b':') || s.as_bytes().get(16) != Some(&b':') {
        return None;
    }
    let min: u64 = s.get(14..16)?.parse().ok()?;
    let sec: u64 = s.get(17..19)?.parse().ok()?;
    if hour > 23 || min > 59 || sec > 60 {
        return None;
    }

    let mut rest = &s[19..];
    let mut millis: u64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        let frac = &after_dot[..digits_len];
        millis = match frac.len() {
            0 => 0,
            1 => frac.parse::<u64>().ok()? * 100,
            2 => frac.parse::<u64>().ok()? * 10,
            _ => frac[..3].parse::<u64>().ok()?,
        };
        rest = &after_dot[digits_len..];
    }

    let tz_offset_ms: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else {
        let sign = rest
            .as_bytes()
            .first()
            .copied()
            .filter(|&b| b == b'+' || b == b'-')?;
        let tz = &rest[1..];
        let (th, tm) = if let Some((h, m)) = tz.split_once(':') {
            (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?)
        } else if tz.len() == 4 {
            (tz[0..2].parse::<i64>().ok()?, tz[2..4].parse::<i64>().ok()?)
        } else {
            return None;
        };
        let off = (th * 3600 + tm * 60) * 1000;
        if sign == b'+' { off } else { -off }
    };

    let days = days_from_civil(year, month, day);
    let base_ms = days
        .checked_mul(86_400_000)?
        .checked_add(((hour * 3600 + min * 60 + sec) * 1000 + millis) as i64)?
        .checked_sub(tz_offset_ms)?;
    u64::try_from(base_ms).ok()
}

fn parse_json_timestamp_ms(val: &str) -> Option<u64> {
    if let Some(n) = json_val_as_u64(val) {
        return (n > 0).then_some(n);
    }
    let s = json_val_as_str(val)?;
    parse_iso8601_to_epoch_ms(&s).or_else(|| s.trim().parse::<u64>().ok().filter(|&n| n > 0))
}

#[derive(Debug, Clone, Copy)]
struct TrayUiPrefs {
    is_zh: bool,
    theme_mode: TrayThemeMode,
}

fn read_tray_ui_prefs(data_dir: &Path) -> TrayUiPrefs {
    let mut explicit_lang: Option<bool> = None;
    let mut theme_mode = TrayThemeMode::AllowDark;

    if let Ok(env_lang) = std::env::var("HUSHKEY_LANG") {
        let lower = env_lang.trim().to_ascii_lowercase();
        if lower.starts_with("en") {
            explicit_lang = Some(false);
        } else if lower.starts_with("zh") {
            explicit_lang = Some(true);
        }
    }

    if let Ok(raw) = std::fs::read_to_string(data_dir.join("ui-prefs.json")) {
        if let Some(fields) = scan_json_fields(&raw) {
            for (k, v) in fields {
                match k.as_str() {
                    "lang" if explicit_lang.is_none() => {
                        if let Some(s) = json_val_as_str(&v) {
                            if s.eq_ignore_ascii_case("en") {
                                explicit_lang = Some(false);
                            } else if s.eq_ignore_ascii_case("zh") {
                                explicit_lang = Some(true);
                            }
                        }
                    }
                    "theme" => {
                        if let Some(s) = json_val_as_str(&v) {
                            match s.to_ascii_lowercase().as_str() {
                                "dark" => theme_mode = TrayThemeMode::ForceDark,
                                "light" => theme_mode = TrayThemeMode::ForceLight,
                                _ => theme_mode = TrayThemeMode::AllowDark,
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    TrayUiPrefs {
        is_zh: explicit_lang.unwrap_or_else(is_chinese_ui_locale),
        theme_mode,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TrayRuntimeStatus {
    unlocked: bool,
    unprotected: bool,
    remaining_minutes: Option<u64>,
    active_grants: u64,
}

impl TrayRuntimeStatus {
    fn format_tooltip(&self, is_zh: bool) -> String {
        if self.unprotected {
            return if is_zh {
                "Hushkey · 未设锁".to_string()
            } else {
                "Hushkey · Unprotected".to_string()
            };
        }
        if self.unlocked {
            match self.remaining_minutes {
                Some(mins) => {
                    if is_zh {
                        format!("Hushkey · 已解锁 (剩余 {mins}m)")
                    } else {
                        format!("Hushkey · Unlocked ({mins}m left)")
                    }
                }
                None => {
                    if is_zh {
                        "Hushkey · 已解锁".to_string()
                    } else {
                        "Hushkey · Unlocked".to_string()
                    }
                }
            }
        } else if is_zh {
            "Hushkey · 已锁定".to_string()
        } else {
            "Hushkey · Locked".to_string()
        }
    }

    fn format_menu_header(&self, is_zh: bool) -> String {
        let base = self.format_tooltip(is_zh);
        if self.active_grants > 0 {
            if is_zh {
                format!("{base} · {} 项放行", self.active_grants)
            } else if self.active_grants == 1 {
                format!("{base} · 1 active grant")
            } else {
                format!("{base} · {} active grants", self.active_grants)
            }
        } else {
            base
        }
    }
}

fn parse_runtime_state_json(
    raw: &str,
    now_ms: u64,
    state_file_mtime_ms: Option<u64>,
    relock_epoch_ms: Option<u64>,
) -> TrayRuntimeStatus {
    let Some(fields) = scan_json_fields(raw) else {
        return TrayRuntimeStatus {
            unlocked: false,
            unprotected: false,
            remaining_minutes: None,
            active_grants: 0,
        };
    };

    let mut lock_mode: Option<String> = None;
    let mut unlocked_flag: Option<bool> = None;
    let mut expires_at_ms: Option<u64> = None;
    let mut remaining_ms_field: Option<u64> = None;
    let mut updated_at_ms: Option<u64> = None;
    let mut active_grants: u64 = 0;

    for (k, v) in fields {
        match k.as_str() {
            "lockMode" => lock_mode = json_val_as_str(&v),
            "unlocked" | "unlockedCached" => {
                if let Some(b) = json_val_as_bool(&v) {
                    unlocked_flag = Some(b);
                }
            }
            "unlockedUntilMs" | "expiresAt" | "unlockedUntil" | "unlockExpiresAt" => {
                if v == "null" {
                    expires_at_ms = None;
                    if unlocked_flag.is_none() {
                        unlocked_flag = Some(false);
                    }
                } else if let Some(ts) = parse_json_timestamp_ms(&v) {
                    expires_at_ms = Some(ts);
                }
            }
            "remainingMs" => remaining_ms_field = json_val_as_u64(&v),
            "remainingMinutes" => {
                if let Some(m) = json_val_as_u64(&v) {
                    remaining_ms_field = Some(m.saturating_mul(60_000));
                }
            }
            "updatedAt" | "unlockedAt" | "at" => {
                if let Some(ts) = parse_json_timestamp_ms(&v) {
                    updated_at_ms = Some(ts);
                }
            }
            "activeGrants" | "grantsCount" | "activeGrantCount" => {
                if let Some(n) = json_val_as_u64(&v) {
                    active_grants = n;
                }
            }
            _ => {}
        }
    }

    let unprotected = lock_mode
        .as_deref()
        .is_some_and(|m| m.eq_ignore_ascii_case("none"));
    let state_stamp = updated_at_ms.or(state_file_mtime_ms).unwrap_or(0);
    let relocked_after_state = relock_epoch_ms.is_some_and(|r| r > 0 && (state_stamp == 0 || r > state_stamp));

    if unprotected {
        return TrayRuntimeStatus {
            unlocked: true,
            unprotected: true,
            remaining_minutes: None,
            active_grants,
        };
    }

    if relocked_after_state {
        return TrayRuntimeStatus {
            unlocked: false,
            unprotected: false,
            remaining_minutes: None,
            active_grants,
        };
    }

    if let Some(exp) = expires_at_ms {
        if exp <= now_ms {
            return TrayRuntimeStatus {
                unlocked: false,
                unprotected: false,
                remaining_minutes: None,
                active_grants,
            };
        }
        if unlocked_flag != Some(false) {
            let rem_mins = (exp - now_ms).div_ceil(60_000);
            return TrayRuntimeStatus {
                unlocked: true,
                unprotected: false,
                remaining_minutes: Some(rem_mins.max(1)),
                active_grants,
            };
        }
    }

    let is_unlocked = unlocked_flag.unwrap_or(false);
    let remaining_minutes = if is_unlocked {
        remaining_ms_field
            .filter(|&ms| ms > 0)
            .map(|ms| ms.div_ceil(60_000).max(1))
    } else {
        None
    };
    TrayRuntimeStatus {
        unlocked: is_unlocked,
        unprotected: false,
        remaining_minutes,
        active_grants,
    }
}

fn read_relock_epoch_ms(data_dir: &Path) -> Option<u64> {
    let path = data_dir.join("relock.epoch");
    let mtime_ms = std::fs::metadata(&path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0);
    let content_ms = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let best = mtime_ms.max(content_ms);
    (best > 0).then_some(best)
}

fn read_runtime_status(data_dir: &Path, now_ms: u64) -> TrayRuntimeStatus {
    let relock_ms = read_relock_epoch_ms(data_dir);
    let state_path = data_dir.join("runtime-state.json");
    let Ok(raw) = std::fs::read_to_string(&state_path) else {
        return TrayRuntimeStatus {
            unlocked: false,
            unprotected: false,
            remaining_minutes: None,
            active_grants: 0,
        };
    };
    let mtime_ms = std::fs::metadata(&state_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64);
    parse_runtime_state_json(&raw, now_ms, mtime_ms, relock_ms)
}

fn write_relock_epoch(data_dir: &Path, now_ms: u64) -> bool {
    let _ = std::fs::create_dir_all(data_dir);
    let prior_relock = read_relock_epoch_ms(data_dir).unwrap_or(0);
    let prior_state = std::fs::read_to_string(data_dir.join("runtime-state.json"))
        .ok()
        .and_then(|raw| scan_json_fields(&raw))
        .and_then(|fields| {
            fields
                .into_iter()
                .find(|(k, _)| k == "updatedAt")
                .and_then(|(_, v)| parse_json_timestamp_ms(&v))
        })
        .unwrap_or(0);
    let epoch_ms = (now_ms.saturating_add(1))
        .max(prior_relock.saturating_add(1))
        .max(prior_state.saturating_add(1));
    let target = data_dir.join("relock.epoch");
    let tmp = data_dir.join(format!(".hk-rt-tray-{}.tmp", std::process::id()));
    let payload = format!("{epoch_ms}\n");
    if std::fs::write(&tmp, &payload).is_ok() {
        if std::fs::rename(&tmp, &target).is_ok() {
            return true;
        }
        let _ = std::fs::remove_file(&tmp);
    }
    std::fs::write(&target, payload).is_ok()
}

// --- Safe read-only preview of last 4 entries in `activity.jsonl` (NEVER reads `vault.json`!) ---

fn is_safe_secret_label(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn sanitize_client_label(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_control() {
            continue;
        }
        out.push(ch);
        if out.chars().count() >= 22 {
            out.push('…');
            break;
        }
    }
    out.trim().to_string()
}

fn localize_activity_event(event: &str, is_zh: bool) -> &'static str {
    match (event, is_zh) {
        ("run", true) => "注入运行",
        ("run", false) => "Ran with",
        ("denied", true) => "已拒绝",
        ("denied", false) => "Denied",
        ("store", true) => "已保存",
        ("store", false) => "Saved",
        ("delete", true) => "已删除",
        ("delete", false) => "Deleted",
        ("rename", true) => "已改名",
        ("rename", false) => "Renamed",
        ("import", true) => "批量导入",
        ("import", false) => "Imported",
        ("reveal", true) => "查看/复制",
        ("reveal", false) => "Revealed",
        ("update", true) => "更新策略",
        ("update", false) => "Updated",
        ("revoke", true) => "撤销放行",
        ("revoke", false) => "Revoked grant",
        ("export", true) => "导出备份",
        ("export", false) => "Exported",
        ("expire", true) => "到期清理",
        ("expire", false) => "Expired",
        ("lock", true) => "已设锁",
        ("lock", false) => "Locked",
        ("unlock", true) => "关闭锁定",
        ("unlock", false) => "Unlocked",
        ("migrate", true) => "格式升级",
        ("migrate", false) => "Migrated",
        (_, true) => "活动",
        (_, false) => "Activity",
    }
}

fn format_relative_age(at_ms: Option<u64>, now_ms: u64, is_zh: bool) -> String {
    let Some(ts) = at_ms else {
        return "--".to_string();
    };
    let diff_secs = now_ms.saturating_sub(ts) / 1000;
    if diff_secs < 60 {
        if is_zh { "刚刚".into() } else { "now".into() }
    } else if diff_secs < 3600 {
        let m = diff_secs / 60;
        if is_zh { format!("{m}m 前") } else { format!("{m}m ago") }
    } else if diff_secs < 86_400 {
        let h = diff_secs / 3600;
        if is_zh { format!("{h}h 前") } else { format!("{h}h ago") }
    } else {
        let d = diff_secs / 86_400;
        if is_zh { format!("{d}d 前") } else { format!("{d}d ago") }
    }
}

fn parse_activity_preview_lines(jsonl_tail: &str, max_items: usize, now_ms: u64, is_zh: bool) -> Vec<String> {
    let mut items = Vec::with_capacity(max_items);
    for raw_line in jsonl_tail.lines().rev() {
        if items.len() >= max_items {
            break;
        }
        let line = raw_line.trim();
        if line.is_empty() || !line.starts_with('{') {
            continue;
        }
        let Some(fields) = scan_json_fields(line) else {
            continue;
        };
        let mut at_ms: Option<u64> = None;
        let mut event: Option<String> = None;
        let mut secrets: Option<Vec<String>> = None;
        let mut client: Option<String> = None;

        for (k, v) in fields {
            match k.as_str() {
                "at" => at_ms = parse_json_timestamp_ms(&v),
                "event" => event = json_val_as_str(&v),
                "secrets" => secrets = Some(parse_json_string_array(&v)),
                "client" => client = json_val_as_str(&v).map(|s| sanitize_client_label(&s)).filter(|s| !s.is_empty()),
                _ => {}
            }
        }
        let (Some(ev), Some(sec_list)) = (event, secrets) else {
            continue;
        };
        let safe_names: Vec<&str> = sec_list
            .iter()
            .map(String::as_str)
            .filter(|s| is_safe_secret_label(s))
            .collect();

        let age = format_relative_age(at_ms, now_ms, is_zh);
        let verb = localize_activity_event(&ev, is_zh);
        let target = match safe_names.as_slice() {
            [] => String::new(),
            [single] => format!(" {single}"),
            [first, rest @ ..] => format!(" {first} +{}", rest.len()),
        };
        let caller_suffix = match client.as_deref() {
            Some(c) if !c.eq_ignore_ascii_case("hushkey") => format!(" ({c})"),
            _ => String::new(),
        };
        items.push(format!("{age} · {verb}{target}{caller_suffix}"));
    }
    items
}

fn read_recent_activity_preview(data_dir: &Path, now_ms: u64, is_zh: bool) -> Vec<String> {
    let path = data_dir.join("activity.jsonl");
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len == 0 {
        return Vec::new();
    }
    let skip_first_partial = if len > ACTIVITY_TAIL_READ_BYTES {
        let _ = file.seek(SeekFrom::End(-(ACTIVITY_TAIL_READ_BYTES as i64)));
        true
    } else {
        false
    };
    let mut buf = Vec::with_capacity((len.min(ACTIVITY_TAIL_READ_BYTES) as usize) + 16);
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let slice = if skip_first_partial {
        match buf.iter().position(|&b| b == b'\n') {
            Some(pos) => &buf[pos + 1..],
            None => &buf[..],
        }
    } else {
        &buf[..]
    };
    let text = String::from_utf8_lossy(slice);
    parse_activity_preview_lines(&text, 4, now_ms, is_zh)
}

// --- Per-Monitor DPI v2 & DPI-matched HICON loading via `GetSystemMetricsForDpi` ---

fn enable_dpi_awareness() {
    type SetProcessDpiAwarenessContextFn = unsafe extern "system" fn(*mut c_void) -> i32;
    let user32_name = wide("user32.dll");
    let user32 = unsafe { GetModuleHandleW(user32_name.as_ptr()) };
    if !user32.is_null() {
        let proc = unsafe { GetProcAddress(user32, c"SetProcessDpiAwarenessContext".as_ptr() as *const u8) };
        if let Some(raw_fn) = proc {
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

fn query_taskbar_dpi(fallback_hwnd: HWND) -> u32 {
    type GetDpiForWindowFn = unsafe extern "system" fn(HWND) -> u32;
    type GetDpiForSystemFn = unsafe extern "system" fn() -> u32;

    let user32_name = wide("user32.dll");
    let user32 = unsafe { GetModuleHandleW(user32_name.as_ptr()) };
    if !user32.is_null() {
        let dpi_for_wnd = unsafe { GetProcAddress(user32, c"GetDpiForWindow".as_ptr() as *const u8) }
            .map(|f| unsafe { std::mem::transmute::<_, GetDpiForWindowFn>(f) });
        if let Some(get_wnd_dpi) = dpi_for_wnd {
            let tray_cls = wide("Shell_TrayWnd");
            let taskbar = unsafe { FindWindowW(tray_cls.as_ptr(), std::ptr::null()) };
            if !taskbar.is_null() {
                let dpi = unsafe { get_wnd_dpi(taskbar) };
                if dpi >= 72 {
                    return dpi;
                }
            }
            if !fallback_hwnd.is_null() {
                let dpi = unsafe { get_wnd_dpi(fallback_hwnd) };
                if dpi >= 72 {
                    return dpi;
                }
            }
        }
        if let Some(raw_sys) = unsafe { GetProcAddress(user32, c"GetDpiForSystem".as_ptr() as *const u8) } {
            let get_sys_dpi: GetDpiForSystemFn = unsafe { std::mem::transmute(raw_sys) };
            let dpi = unsafe { get_sys_dpi() };
            if dpi >= 72 {
                return dpi;
            }
        }
    }
    96
}

fn small_icon_metrics_for_dpi(dpi: u32) -> (i32, i32) {
    type GetSystemMetricsForDpiFn = unsafe extern "system" fn(i32, u32) -> i32;
    let user32_name = wide("user32.dll");
    let user32 = unsafe { GetModuleHandleW(user32_name.as_ptr()) };
    if !user32.is_null() && dpi >= 72 {
        if let Some(raw_fn) = unsafe { GetProcAddress(user32, c"GetSystemMetricsForDpi".as_ptr() as *const u8) } {
            let get_metrics: GetSystemMetricsForDpiFn = unsafe { std::mem::transmute(raw_fn) };
            let cx = unsafe { get_metrics(SM_CXSMICON, dpi) };
            let cy = unsafe { get_metrics(SM_CYSMICON, dpi) };
            if cx >= 16 && cy >= 16 {
                return (cx, cy);
            }
        }
    }
    let cx = unsafe { GetSystemMetrics(SM_CXSMICON) }.max(16);
    let cy = unsafe { GetSystemMetrics(SM_CYSMICON) }.max(16);
    (cx, cy)
}

/// Loads a crisp DPI-matched `HICON` (non-shared when `LoadImageW` succeeds so Windows decodes
/// the exact frame size for `dpi` instead of returning a cached stale-DPI shared handle).
fn load_tray_icon_for_dpi(hinstance: HINSTANCE, dpi: u32) -> (HICON, bool) {
    let (cx, cy) = small_icon_metrics_for_dpi(dpi);
    let icon_res = make_int_resource(1);
    let owned = unsafe { LoadImageW(hinstance, icon_res, IMAGE_ICON, cx, cy, LR_DEFAULTCOLOR) };
    if !owned.is_null() {
        return (owned, true);
    }
    let shared = unsafe {
        LoadImageW(
            hinstance,
            icon_res,
            IMAGE_ICON,
            cx,
            cy,
            LR_DEFAULTCOLOR | LR_SHARED,
        )
    };
    if !shared.is_null() {
        return (shared, false);
    }
    (unsafe { LoadIconW(hinstance, icon_res) }, false)
}

struct AtomicFlagGuard<'a>(&'a AtomicBool);

impl Drop for AtomicFlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct LaunchGuard(Arc<AtomicBool>);

impl Drop for LaunchGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct MenuGuard(windows_sys::Win32::UI::WindowsAndMessaging::HMENU);

impl Drop for MenuGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                DestroyMenu(self.0);
            }
        }
    }
}

struct TrayState {
    hinstance: HINSTANCE,
    cli_path: Option<PathBuf>,
    exe_path: PathBuf,
    icon: Cell<HICON>,
    icon_owned: Cell<bool>,
    current_dpi: Cell<u32>,
    taskbar_created_msg: u32,
    started_at: Instant,
    last_left_click_ms: AtomicU64,
    last_tooltip_refresh_ms: AtomicU64,
    icon_added: AtomicBool,
    menu_open: AtomicBool,
    launching_ui: Arc<AtomicBool>,
}

impl TrayState {
    fn current_tooltip(&self) -> String {
        let dir = hushkey_data_dir();
        let prefs = read_tray_ui_prefs(&dir);
        let status = read_runtime_status(&dir, now_epoch_ms());
        status.format_tooltip(prefs.is_zh)
    }

    fn notify_icon_data(&self, hwnd: HWND, tip: &str) -> NOTIFYICONDATAW {
        let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd;
        nid.uID = TRAY_ICON_ID;
        nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
        nid.uCallbackMessage = WM_TRAY_ICON;
        nid.hIcon = self.icon.get();
        let max_units = nid.szTip.len().saturating_sub(1);
        for (slot, unit) in nid.szTip[..max_units].iter_mut().zip(tip.encode_utf16()) {
            *slot = unit;
        }
        nid
    }

    fn add_icon(&self, hwnd: HWND) -> bool {
        let tip = self.current_tooltip();
        let nid = self.notify_icon_data(hwnd, &tip);
        let ok = unsafe { Shell_NotifyIconW(NIM_ADD, &nid) != 0 };
        if ok {
            self.icon_added.store(true, Ordering::Release);
        }
        ok
    }

    fn modify_icon(&self, hwnd: HWND) {
        if !self.icon_added.load(Ordering::Acquire) {
            return;
        }
        let tip = self.current_tooltip();
        let nid = self.notify_icon_data(hwnd, &tip);
        unsafe {
            Shell_NotifyIconW(NIM_MODIFY, &nid);
        }
    }

    fn reload_icon_for_dpi(&self, hwnd: HWND, new_dpi: u32, force_readd: bool) {
        let dpi = new_dpi.max(72);
        let (new_icon, new_owned) = load_tray_icon_for_dpi(self.hinstance, dpi);
        let old_icon = self.icon.replace(new_icon);
        let old_owned = self.icon_owned.replace(new_owned);
        self.current_dpi.set(dpi);

        if force_readd {
            self.icon_added.store(false, Ordering::Release);
            let _ = self.add_icon(hwnd);
        } else {
            self.modify_icon(hwnd);
        }

        if old_owned && !old_icon.is_null() && old_icon != new_icon {
            unsafe {
                DestroyIcon(old_icon);
            }
        }
    }

    fn destroy_owned_icon(&self) {
        if self.icon_owned.replace(false) {
            let icon = self.icon.replace(std::ptr::null_mut());
            if !icon.is_null() {
                unsafe {
                    DestroyIcon(icon);
                }
            }
        }
    }

    fn remove_icon(&self, hwnd: HWND) {
        if !self.icon_added.swap(false, Ordering::AcqRel) {
            return;
        }
        let nid = self.notify_icon_data(hwnd, "Hushkey");
        unsafe {
            Shell_NotifyIconW(NIM_DELETE, &nid);
        }
    }

    fn maybe_refresh_tooltip_on_hover(&self, hwnd: HWND) {
        let now_ms = self.started_at.elapsed().as_millis().min(u64::MAX as u128 - 1) as u64;
        let prev = self.last_tooltip_refresh_ms.load(Ordering::Acquire);
        if prev != u64::MAX && now_ms.saturating_sub(prev) < TOOLTIP_REFRESH_THROTTLE_MS {
            return;
        }
        self.last_tooltip_refresh_ms.store(now_ms, Ordering::Release);
        self.modify_icon(hwnd);
    }

    fn activate_or_launch_ui(&self, tray_hwnd: HWND) {
        unsafe {
            SetForegroundWindow(tray_hwnd);
        }
        if crate::focus_existing_manager_window() {
            return;
        }
        unsafe {
            AllowSetForegroundWindow(ASFW_ANY);
        }
        self.spawn_launch_ui();
    }

    fn handle_left_click(&self, tray_hwnd: HWND) {
        let now_ms = self.started_at.elapsed().as_millis().min(u64::MAX as u128 - 1) as u64;
        let prev_raw = self.last_left_click_ms.load(Ordering::Acquire);
        let prev = if prev_raw == u64::MAX { None } else { Some(prev_raw) };
        if should_debounce_click(prev, now_ms, CLICK_DEBOUNCE_MS) {
            return;
        }
        self.last_left_click_ms.store(now_ms, Ordering::Release);
        self.activate_or_launch_ui(tray_hwnd);
    }

    fn spawn_launch_ui(&self) {
        if self
            .launching_ui
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let cli_path = self.cli_path.clone();
        let flag = Arc::clone(&self.launching_ui);
        std::thread::spawn(move || {
            let _guard = LaunchGuard(flag);
            let _ = crate::launch_ui(cli_path.as_deref());
        });
    }

    fn lock_now_and_clear_clipboard(&self, hwnd: HWND) {
        let dir = hushkey_data_dir();
        let _ = write_relock_epoch(&dir, now_epoch_ms());
        let _ = crate::clear_clipboard_now();
        self.modify_icon(hwnd);
    }

    fn spawn_revoke_all_grants(&self, hwnd: HWND) {
        let Some(cli) = crate::resolve_cli_path(self.cli_path.as_deref(), Some(&self.exe_path)) else {
            return;
        };
        unsafe {
            AllowSetForegroundWindow(ASFW_ANY);
        }
        let _ = Command::new("node")
            .arg("--disable-sigusr1")
            .arg(cli)
            .arg("grants")
            .arg("--revoke-all")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
        self.modify_icon(hwnd);
    }

    fn show_context_menu(&self, hwnd: HWND) {
        if self
            .menu_open
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let _menu_guard = AtomicFlagGuard(&self.menu_open);

        let dir = hushkey_data_dir();
        let prefs = read_tray_ui_prefs(&dir);
        apply_win11_menu_theme(hwnd, prefs.theme_mode);

        let now_ms = now_epoch_ms();
        let status = read_runtime_status(&dir, now_ms);
        self.modify_icon(hwnd);

        let menu = unsafe { CreatePopupMenu() };
        if menu.is_null() {
            return;
        }
        let _destroy_main = MenuGuard(menu);

        let submenu = unsafe { CreatePopupMenu() };
        let is_zh = prefs.is_zh;

        let header_label = wide(&escape_menu_text(&status.format_menu_header(is_zh)));
        let open_label = wide(if is_zh {
            "打开控制中心"
        } else {
            "Open Control Center"
        });
        let lock_label = wide(if is_zh {
            "立即锁定并清空剪贴板"
        } else {
            "Lock Now && Clear Clipboard"
        });
        let revoke_label = wide(if is_zh {
            "撤销全部临时放行"
        } else {
            "Revoke All Temporary Grants"
        });
        let recent_label = wide(if is_zh { "最近活动" } else { "Recent Activity" });
        let autostart_label = wide(if is_zh {
            "开机静默驻留托盘"
        } else {
            "Keep in Tray at Sign-In"
        });
        let exit_label = wide(if is_zh { "退出托盘" } else { "Exit Tray" });
        let autostart_on = is_autostart_enabled(&self.exe_path);

        if !submenu.is_null() {
            let preview_lines = read_recent_activity_preview(&dir, now_ms, is_zh);
            if preview_lines.is_empty() {
                let empty_wide = wide(if is_zh {
                    "暂无活动记录"
                } else {
                    "No recent activity"
                });
                unsafe {
                    AppendMenuW(submenu, MF_STRING | MF_DISABLED | MF_GRAYED, 0, empty_wide.as_ptr());
                }
            } else {
                for line in preview_lines {
                    let item_wide = wide(&escape_menu_text(&line));
                    unsafe {
                        AppendMenuW(submenu, MF_STRING | MF_DISABLED | MF_GRAYED, 0, item_wide.as_ptr());
                    }
                }
            }
        }

        unsafe {
            AppendMenuW(
                menu,
                MF_STRING | MF_DISABLED | MF_GRAYED,
                0,
                header_label.as_ptr(),
            );
            AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());

            AppendMenuW(menu, MF_STRING, CMD_OPEN_UI as usize, open_label.as_ptr());
            SetMenuDefaultItem(menu, CMD_OPEN_UI, 0);

            AppendMenuW(menu, MF_STRING, CMD_LOCK_NOW as usize, lock_label.as_ptr());
            if status.active_grants > 0 {
                AppendMenuW(menu, MF_STRING, CMD_REVOKE_ALL as usize, revoke_label.as_ptr());
            }

            if !submenu.is_null() {
                AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
                // Ownership of `submenu` transfers to `menu` once appended with `MF_POPUP`.
                if AppendMenuW(menu, MF_POPUP, submenu as usize, recent_label.as_ptr()) == 0 {
                    DestroyMenu(submenu);
                }
            }

            AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            let autostart_flags = MF_STRING | if autostart_on { MF_CHECKED } else { MF_UNCHECKED };
            AppendMenuW(
                menu,
                autostart_flags,
                CMD_TOGGLE_AUTOSTART as usize,
                autostart_label.as_ptr(),
            );

            AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            AppendMenuW(menu, MF_STRING, CMD_EXIT_TRAY as usize, exit_label.as_ptr());
        }

        let mut pt = POINT { x: 0, y: 0 };
        unsafe {
            GetCursorPos(&mut pt);
            SetForegroundWindow(hwnd);
        }
        let chosen = unsafe {
            TrackPopupMenuEx(
                menu,
                TPM_RIGHTBUTTON | TPM_RETURNCMD | TPM_NONOTIFY,
                pt.x,
                pt.y,
                hwnd,
                std::ptr::null(),
            ) as u32
        };
        unsafe {
            PostMessageW(hwnd, WM_NULL, 0, 0);
        }

        match chosen {
            CMD_OPEN_UI => self.activate_or_launch_ui(hwnd),
            CMD_LOCK_NOW => self.lock_now_and_clear_clipboard(hwnd),
            CMD_REVOKE_ALL => self.spawn_revoke_all_grants(hwnd),
            CMD_TOGGLE_AUTOSTART => {
                let _ = set_autostart_enabled(&self.exe_path, self.cli_path.as_deref(), !autostart_on);
            }
            CMD_EXIT_TRAY => {
                self.remove_icon(hwnd);
                unsafe {
                    PostMessageW(hwnd, WM_CLOSE, 0, 0);
                }
            }
            _ => {}
        }
    }
}

unsafe extern "system" fn tray_wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const TrayState;
    if !state_ptr.is_null() {
        let state = &*state_ptr;
        if state.taskbar_created_msg != 0 && msg == state.taskbar_created_msg {
            let dpi = query_taskbar_dpi(hwnd);
            state.reload_icon_for_dpi(hwnd, dpi, true);
            return 0;
        }
        match msg {
            WM_TRAY_ICON => {
                let event = (lparam as u32) & 0xFFFF;
                match event {
                    WM_MOUSEMOVE => state.maybe_refresh_tooltip_on_hover(hwnd),
                    WM_LBUTTONUP | WM_LBUTTONDBLCLK => state.handle_left_click(hwnd),
                    WM_RBUTTONUP | WM_CONTEXTMENU => state.show_context_menu(hwnd),
                    _ => {}
                }
                return 0;
            }
            WM_DPICHANGED => {
                let new_dpi = ((wparam as u32) & 0xFFFF).max(72);
                if new_dpi != state.current_dpi.get() {
                    state.reload_icon_for_dpi(hwnd, new_dpi, false);
                }
                return 0;
            }
            WM_SETTINGCHANGE => {
                let prefs = read_tray_ui_prefs(&hushkey_data_dir());
                apply_win11_menu_theme(hwnd, prefs.theme_mode);
                let dpi = query_taskbar_dpi(hwnd);
                if dpi != state.current_dpi.get() {
                    state.reload_icon_for_dpi(hwnd, dpi, false);
                }
                return 0;
            }
            WM_CLOSE => {
                DestroyWindow(hwnd);
                return 0;
            }
            WM_QUERYENDSESSION => return 1,
            WM_ENDSESSION => {
                if wparam != 0 {
                    state.remove_icon(hwnd);
                    state.destroy_owned_icon();
                    PostQuitMessage(0);
                }
                return 0;
            }
            WM_DESTROY => {
                state.remove_icon(hwnd);
                state.destroy_owned_icon();
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                PostQuitMessage(0);
                return 0;
            }
            _ => {}
        }
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

/// Runs the persistent Windows system tray host until closed by the user or `--stop-tray`.
pub fn run(cli_path: Option<&Path>) -> i32 {
    enable_dpi_awareness();

    let mutex_name = wide(TRAY_MUTEX_NAME);
    let mutex = unsafe { CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr()) };
    let already_running = !mutex.is_null() && unsafe { GetLastError() == ERROR_ALREADY_EXISTS };
    let _mutex_guard = if mutex.is_null() {
        None
    } else {
        Some(crate::OwnedHandle(mutex))
    };
    if already_running {
        return 0;
    }

    let initial_prefs = read_tray_ui_prefs(&hushkey_data_dir());
    apply_win11_menu_theme(std::ptr::null_mut(), initial_prefs.theme_mode);

    let exe_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("hushkey-window.exe"));
    let hinstance: HINSTANCE = unsafe { GetModuleHandleW(std::ptr::null()) };
    let class_name = wide(TRAY_CLASS_NAME);
    let window_title = wide(TRAY_WINDOW_TITLE);

    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        style: 0,
        lpfnWndProc: Some(tray_wnd_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: hinstance,
        hIcon: std::ptr::null_mut(),
        hCursor: std::ptr::null_mut(),
        hbrBackground: std::ptr::null_mut(),
        lpszMenuName: std::ptr::null(),
        lpszClassName: class_name.as_ptr(),
        hIconSm: std::ptr::null_mut(),
    };
    if unsafe { RegisterClassExW(&wc) } == 0 {
        return 1;
    }

    // Hidden top-level WS_POPUP window (NOT HWND_MESSAGE) so TaskbarCreated, WM_SETTINGCHANGE,
    // and WM_ENDSESSION broadcasts are delivered when Explorer restarts or theme/DPI changes.
    let hwnd = unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW,
            class_name.as_ptr(),
            window_title.as_ptr(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            hinstance,
            std::ptr::null(),
        )
    };
    if hwnd.is_null() {
        unsafe {
            UnregisterClassW(class_name.as_ptr(), hinstance);
        }
        return 1;
    }

    apply_win11_menu_theme(hwnd, initial_prefs.theme_mode);

    let taskbar_created_wide = wide("TaskbarCreated");
    let taskbar_created_msg = unsafe { RegisterWindowMessageW(taskbar_created_wide.as_ptr()) };
    let initial_dpi = query_taskbar_dpi(hwnd);
    let (icon, icon_owned) = load_tray_icon_for_dpi(hinstance, initial_dpi);

    let state = Box::new(TrayState {
        hinstance,
        cli_path: cli_path.map(Path::to_path_buf),
        exe_path,
        icon: Cell::new(icon),
        icon_owned: Cell::new(icon_owned),
        current_dpi: Cell::new(initial_dpi),
        taskbar_created_msg,
        started_at: Instant::now(),
        last_left_click_ms: AtomicU64::new(u64::MAX),
        last_tooltip_refresh_ms: AtomicU64::new(u64::MAX),
        icon_added: AtomicBool::new(false),
        menu_open: AtomicBool::new(false),
        launching_ui: Arc::new(AtomicBool::new(false)),
    });

    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, (&*state as *const TrayState) as isize);
    }

    if !state.add_icon(hwnd) {
        state.destroy_owned_icon();
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            DestroyWindow(hwnd);
            UnregisterClassW(class_name.as_ptr(), hinstance);
        }
        return 1;
    }

    let mut msg: MSG = unsafe { std::mem::zeroed() };
    while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
        unsafe {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    state.remove_icon(hwnd);
    state.destroy_owned_icon();
    if unsafe { IsWindow(hwnd) != 0 } {
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            DestroyWindow(hwnd);
        }
    }
    unsafe {
        UnregisterClassW(class_name.as_ptr(), hinstance);
    }
    0
}

/// Signals any running Hushkey tray host to exit cleanly and waits briefly for shutdown.
pub fn stop_tray() -> i32 {
    let class_name = wide(TRAY_CLASS_NAME);
    let window_title = wide(TRAY_WINDOW_TITLE);
    let self_pid = std::process::id();

    let mut targets: Vec<HWND> = Vec::new();
    let mut process_handles: Vec<crate::OwnedHandle> = Vec::new();
    let mut prev: HWND = std::ptr::null_mut();

    loop {
        let hwnd = unsafe {
            FindWindowExW(
                std::ptr::null_mut(),
                prev,
                class_name.as_ptr(),
                window_title.as_ptr(),
            )
        };
        if hwnd.is_null() {
            break;
        }
        prev = hwnd;
        if !crate::is_hushkey_window_process(hwnd) {
            continue;
        }

        let mut pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
        }
        if pid != 0 && pid != self_pid {
            let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
            if !handle.is_null() {
                process_handles.push(crate::OwnedHandle(handle));
            }
        }
        targets.push(hwnd);
        unsafe {
            PostMessageW(hwnd, WM_CLOSE, 0, 0);
        }
    }

    if targets.is_empty() {
        return 0;
    }

    let deadline = Instant::now() + STOP_TRAY_TIMEOUT;
    for handle in &process_handles {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        unsafe {
            WaitForSingleObject(handle.0, remaining.as_millis().min(u32::MAX as u128) as u32);
        }
    }

    while Instant::now() < deadline {
        if targets.iter().all(|&hwnd| unsafe { IsWindow(hwnd) == 0 }) {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn autostart_command_quotes_exe_path_and_preserves_optional_cli() {
        let exe = Path::new(r"D:\Program Files\Hushkey\bin\hushkey-window.exe");
        let cli = Path::new(r"D:\Program Files\Hushkey\dist\src\cli.js");
        assert_eq!(
            autostart_command(exe),
            r#""D:\Program Files\Hushkey\bin\hushkey-window.exe" --tray"#
        );
        assert_eq!(
            autostart_command_with_cli(exe, Some(cli)),
            r#""D:\Program Files\Hushkey\bin\hushkey-window.exe" --tray --cli "D:\Program Files\Hushkey\dist\src\cli.js""#
        );
    }

    #[test]
    fn matches_autostart_value_matches_manager_ts_with_or_without_cli() {
        let exe = Path::new(r"D:\Program Files\Hushkey\bin\hushkey-window.exe");
        assert!(matches_autostart_value(
            r#""D:\Program Files\Hushkey\bin\hushkey-window.exe" --tray"#,
            exe
        ));
        assert!(matches_autostart_value(
            r#""D:\Program Files\Hushkey\bin\hushkey-window.exe" --tray --cli "D:\Program Files\Hushkey\dist\src\cli.js""#,
            exe
        ));
        assert!(matches_autostart_value(
            "  \"d:/program files/hushkey/bin/hushkey-window.exe\" --tray\0 ",
            exe
        ));
        assert!(matches_autostart_value(
            r"D:\Program Files\Hushkey\bin\hushkey-window.exe --tray",
            exe
        ));
        assert!(!matches_autostart_value(
            r#""D:\Program Files\Hushkey\bin\hushkey-window.exe" --launch-ui"#,
            exe
        ));
        assert!(!matches_autostart_value(
            r#""C:\Other\hushkey-window.exe" --tray"#,
            exe
        ));
        assert!(!matches_autostart_value("", exe));

        let (_, rest) = split_autostart_exe_and_args(
            r#""D:\Program Files\Hushkey\bin\hushkey-window.exe" --tray --cli "D:\Program Files\Hushkey\dist\src\cli.js""#,
        )
        .unwrap();
        assert_eq!(
            extract_cli_from_autostart_args(rest),
            Some(PathBuf::from(r"D:\Program Files\Hushkey\dist\src\cli.js"))
        );
    }

    #[test]
    fn autostart_reg_type_accepts_sz_and_expand_sz() {
        assert!(is_supported_autostart_reg_type(REG_SZ));
        assert!(is_supported_autostart_reg_type(REG_EXPAND_SZ));
        assert!(!is_supported_autostart_reg_type(REG_DWORD));
    }

    #[test]
    fn left_click_debounce_blocks_rapid_double_click() {
        assert!(!should_debounce_click(None, 0, CLICK_DEBOUNCE_MS));
        assert!(should_debounce_click(Some(100), 150, CLICK_DEBOUNCE_MS));
        assert!(should_debounce_click(Some(100), 549, CLICK_DEBOUNCE_MS));
        assert!(!should_debounce_click(Some(100), 550, CLICK_DEBOUNCE_MS));
    }

    #[test]
    fn runtime_state_and_relock_epoch_format_localized_tooltips() {
        let now = parse_iso8601_to_epoch_ms("2027-01-02T16:12:48.000Z").unwrap();
        // Exact vault.ts RuntimeState JSON shape (`unlockedUntilMs` + ISO `updatedAt`)
        let json = format!(
            r#"{{"lockMode":"hello-v2","unlockedUntilMs":{},"activeGrants":2,"updatedAt":"2027-01-02T16:12:38.000Z"}}"#,
            now + 11 * 60_000 + 15_000
        );
        let st = parse_runtime_state_json(&json, now, None, None);
        assert!(st.unlocked);
        assert_eq!(st.remaining_minutes, Some(12));
        assert_eq!(st.active_grants, 2);
        assert_eq!(st.format_tooltip(true), "Hushkey · 已解锁 (剩余 12m)");
        assert_eq!(st.format_tooltip(false), "Hushkey · Unlocked (12m left)");
        assert_eq!(st.format_menu_header(true), "Hushkey · 已解锁 (剩余 12m) · 2 项放行");

        // Null unlockedUntilMs -> Locked
        let locked_json =
            r#"{"lockMode":"hello-v2","unlockedUntilMs":null,"activeGrants":0,"updatedAt":"2027-01-02T16:12:48.000Z"}"#;
        let locked_st = parse_runtime_state_json(locked_json, now, None, None);
        assert!(!locked_st.unlocked);
        assert_eq!(locked_st.format_tooltip(true), "Hushkey · 已锁定");

        // Newer relock.epoch immediately flips status to Locked
        let relocked = parse_runtime_state_json(&json, now, None, Some(now - 5_000));
        assert!(!relocked.unlocked);
        assert_eq!(relocked.format_tooltip(true), "Hushkey · 已锁定");
        assert_eq!(relocked.format_tooltip(false), "Hushkey · Locked");

        // Re-unlocking after an older relock.epoch restores Unlocked status cleanly
        let older_relock = parse_runtime_state_json(&json, now, None, Some(now - 20_000));
        assert!(older_relock.unlocked);
        assert_eq!(older_relock.remaining_minutes, Some(12));

        // Expired unlock window flips status to Locked automatically
        let expired = parse_runtime_state_json(&json, now + 20 * 60_000, None, None);
        assert!(!expired.unlocked);
        assert_eq!(expired.format_tooltip(true), "Hushkey · 已锁定");
    }

    #[test]
    fn activity_preview_parses_last_4_entries_safely() {
        let jsonl = "\
{\"at\":\"2027-01-02T16:00:00.000Z\",\"event\":\"store\",\"secrets\":[\"KEY_1\"],\"client\":\"hushkey\"}\n\
{\"at\":\"2027-01-02T16:05:00.000Z\",\"event\":\"run\",\"secrets\":[\"OPENAI_API_KEY\",\"GH_TOKEN\"],\"client\":\"Claude Code\",\"command\":\"ignored secret cmd\"}\n\
{\"at\":\"2027-01-02T16:08:00.000Z\",\"event\":\"reveal\",\"secrets\":[\"CF_TOKEN\"],\"client\":\"hushkey\"}\n\
{\"at\":\"2027-01-02T16:10:00.000Z\",\"event\":\"denied\",\"secrets\":[\"PROD_DB\"],\"client\":\"Codex\"}\n\
{\"at\":\"2027-01-02T16:12:30.000Z\",\"event\":\"revoke\",\"secrets\":[],\"client\":\"hushkey\"}\n";
        let now_ms = parse_iso8601_to_epoch_ms("2027-01-02T16:12:48.000Z").unwrap();
        let zh_lines = parse_activity_preview_lines(jsonl, 4, now_ms, true);
        assert_eq!(zh_lines.len(), 4);
        assert_eq!(zh_lines[0], "刚刚 · 撤销放行");
        assert_eq!(zh_lines[1], "2m 前 · 已拒绝 PROD_DB (Codex)");
        assert_eq!(zh_lines[2], "4m 前 · 查看/复制 CF_TOKEN");
        assert_eq!(zh_lines[3], "7m 前 · 注入运行 OPENAI_API_KEY +1 (Claude Code)");
    }
}
