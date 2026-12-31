//! `hushkey-window hello <status|create|sign|delete> <name> [challenge-hex] [--reason <text>] [--parent-pid <pid>] [--theme <light|dark|auto>]`
//!
//! Signs a fixed challenge with a Windows Hello key and prints one line of JSON. The signature
//! of an RSA Hello key over the same challenge is always the same bytes, so hushkey derives the
//! key that wraps its vault master key from it: no Hello gesture, no master key.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::{Array, Result, HSTRING};
use windows::Security::Credentials::{KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialStatus};
use windows::Security::Cryptography::CryptographicBuffer;

const MAX_REASON_CHARS: usize = 96;
const BANNER_CLASS_NAME: &str = "HushkeyHelloBannerWnd";
const BANNER_MIN_LOGICAL_W: f32 = 420.0;
const BANNER_MAX_LOGICAL_W: f32 = 540.0;
const BANNER_LOGICAL_H: f32 = 64.0;
const BANNER_TOP_MARGIN: f32 = 28.0;
const BANNER_PROMPT_GAP: f32 = 14.0;
const BANNER_CLOSE_TIMEOUT: Duration = Duration::from_millis(300);

static ACTIVE_BANNER_HWND: AtomicIsize = AtomicIsize::new(0);

const fn make_int_resource(id: u16) -> *const u16 {
    std::ptr::without_provenance(id as usize)
}

const fn rgb(r: u8, g: u8, b: u8) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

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

#[derive(Debug, PartialEq)]
struct ParsedHelloArgs<'a> {
    positionals: Vec<&'a str>,
    reason: Option<String>,
    parent_pid: Option<u32>,
    theme: ThemePreference,
}

fn parse_theme_preference(raw: &str) -> Option<ThemePreference> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "dark" => Some(ThemePreference::Dark),
        "light" => Some(ThemePreference::Light),
        "auto" => Some(ThemePreference::Auto),
        _ => None,
    }
}

fn parse_hello_args(args: &[String]) -> ParsedHelloArgs<'_> {
    let mut positionals = Vec::new();
    let mut reason: Option<String> = None;
    let mut parent_pid: Option<u32> = None;
    let mut theme = ThemePreference::Auto;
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
    }
}

#[cfg(test)]
fn parse_reason(extra_args: &[String]) -> Option<String> {
    parse_hello_args(extra_args).reason
}

fn compute_banner_logical_width(reason: &str) -> f32 {
    let text_px: f32 = reason
        .chars()
        .map(|ch| {
            if !ch.is_ascii() {
                13.5
            } else if ch.is_ascii_uppercase() {
                8.2
            } else {
                7.2
            }
        })
        .sum();
    (96.0 + text_px).clamp(BANNER_MIN_LOGICAL_W, BANNER_MAX_LOGICAL_W)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BannerPalette {
    is_dark: bool,
    bg: u32,
    border: u32,
    title: u32,
    subtitle: u32,
    dot: u32,
    badge_fallback: u32,
}

const fn banner_palette(is_dark: bool) -> BannerPalette {
    if is_dark {
        BannerPalette {
            is_dark: true,
            bg: rgb(0x10, 0x10, 0x12),             // #101012 (Matte Carbon)
            border: rgb(0x2A, 0x2A, 0x2E),         // #2A2A2E
            title: rgb(0xF4, 0xF4, 0xF5),          // #F4F4F5
            subtitle: rgb(0xA1, 0xA1, 0xAA),       // #A1A1AA
            dot: rgb(0xFF, 0x4F, 0x1F),            // #FF4F1F (International Vermilion)
            badge_fallback: rgb(0x10, 0x10, 0x12), // #101012
        }
    } else {
        BannerPalette {
            is_dark: false,
            bg: rgb(0xFF, 0xFF, 0xFF),             // #FFFFFF (Archival White)
            border: rgb(0xD4, 0xD3, 0xCE),         // #D4D3CE
            title: rgb(0x11, 0x11, 0x13),          // #111113
            subtitle: rgb(0x52, 0x52, 0x5B),       // #52525B
            dot: rgb(0xD9, 0x3E, 0x14),            // #D93E14 (Leica Vermilion)
            badge_fallback: rgb(0x10, 0x10, 0x12), // #101012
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
        return true;
    }
    let mut reg_type: u32 = 0;
    let mut value: u32 = 0;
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
        return true;
    }
    value == 0
}

fn sanitize_reason(text: &str) -> String {
    let mut collapsed = String::with_capacity(text.len().min(MAX_REASON_CHARS * 4));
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

fn monitor_work_area_and_dpi(monitor: windows_sys::Win32::Graphics::Gdi::HMONITOR) -> (windows_sys::Win32::Foundation::RECT, u32) {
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

    // Prefer per-monitor effective DPI from shcore.dll, falling back to system GDI DPI.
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
                // MDT_EFFECTIVE_DPI = 0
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

fn primary_monitor_work_area_and_dpi() -> (windows_sys::Win32::Foundation::RECT, u32) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTOPRIMARY};
    let monitor = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) };
    monitor_work_area_and_dpi(monitor)
}

struct BannerControl {
    closed: AtomicBool,
    done: AtomicBool,
    hwnd: AtomicIsize,
}

struct DoneGuard(Arc<BannerControl>);

impl Drop for DoneGuard {
    fn drop(&mut self) {
        self.0.done.store(true, Ordering::Release);
    }
}

struct BannerPaintState {
    control: Arc<BannerControl>,
    title_wide: Vec<u16>,
    reason_wide: Vec<u16>,
    font_face_wide: Vec<u16>,
    icon: windows_sys::Win32::UI::WindowsAndMessaging::HICON,
    palette: BannerPalette,
    scale: f32,
    width: i32,
    height: i32,
    has_dwm_border: bool,
}

unsafe extern "system" fn banner_wnd_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows_sys::Win32::Foundation::WPARAM,
    lparam: windows_sys::Win32::Foundation::LPARAM,
) -> windows_sys::Win32::Foundation::LRESULT {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Gdi::{
        BeginPaint, CreateFontW, CreateSolidBrush, DeleteObject, DrawTextW, Ellipse, EndPaint, FillRect, FrameRect,
        GetStockObject, RoundRect, SelectObject, SetBkMode, SetTextColor, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS,
        DEFAULT_CHARSET, DEFAULT_PITCH, DT_END_ELLIPSIS, DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, FF_DONTCARE,
        FW_NORMAL, FW_SEMIBOLD, NULL_PEN, OUT_TT_PRECIS, PAINTSTRUCT, TRANSPARENT,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DefWindowProcW, DestroyWindow, DrawIconEx, GetWindowLongPtrW, PostQuitMessage, SetWindowLongPtrW, DI_NORMAL,
        GWLP_USERDATA, MA_NOACTIVATE, WM_CLOSE, WM_DESTROY, WM_ERASEBKGND, WM_MOUSEACTIVATE, WM_PAINT,
    };

    match msg {
        WM_MOUSEACTIVATE => return MA_NOACTIVATE as isize,
        WM_ERASEBKGND => return 1,
        WM_PAINT => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const BannerPaintState;
            let mut ps: PAINTSTRUCT = std::mem::zeroed();
            let hdc = BeginPaint(hwnd, &mut ps);
            if !hdc.is_null() && !state_ptr.is_null() {
                let state = &*state_ptr;
                let s = state.scale;
                let palette = state.palette;
                let full_rect = RECT {
                    left: 0,
                    top: 0,
                    right: state.width,
                    bottom: state.height,
                };

                // Prism Vault surface fill
                let bg_brush = CreateSolidBrush(palette.bg);
                FillRect(hdc, &full_rect, bg_brush);
                DeleteObject(bg_brush);

                // On Windows 10 (without DWMWA_BORDER_COLOR), draw a crisp 1px border via GDI.
                if !state.has_dwm_border {
                    let border_brush = CreateSolidBrush(palette.border);
                    FrameRect(hdc, &full_rect, border_brush);
                    DeleteObject(border_brush);
                }

                // Left 28x28 brand icon badge
                let pad_x = (16.0 * s).round() as i32;
                let icon_sz = (28.0 * s).round() as i32;
                let icon_y = (state.height - icon_sz) / 2;
                if !state.icon.is_null() {
                    DrawIconEx(
                        hdc,
                        pad_x,
                        icon_y,
                        state.icon,
                        icon_sz,
                        icon_sz,
                        0,
                        std::ptr::null_mut(),
                        DI_NORMAL,
                    );
                } else {
                    let badge_brush = CreateSolidBrush(palette.badge_fallback);
                    let old_brush = SelectObject(hdc, badge_brush);
                    let old_pen = SelectObject(hdc, GetStockObject(NULL_PEN));
                    let radius = (8.0 * s).round() as i32;
                    RoundRect(
                        hdc,
                        pad_x,
                        icon_y,
                        pad_x + icon_sz,
                        icon_y + icon_sz,
                        radius,
                        radius,
                    );
                    SelectObject(hdc, old_pen);
                    SelectObject(hdc, old_brush);
                    DeleteObject(badge_brush);
                }

                let text_left = pad_x + icon_sz + (12.0 * s).round() as i32;
                let text_right = (state.width - pad_x).max(text_left + 16);
                SetBkMode(hdc, TRANSPARENT as i32);

                // Prism Vault glowing jewel indicator dot next to title line
                let dot_sz = (6.0 * s).round().max(5.0) as i32;
                let title_top = (12.0 * s).round() as i32;
                let title_bottom = (31.0 * s).round() as i32;
                let dot_y = title_top + ((title_bottom - title_top) - dot_sz) / 2;
                let dot_brush = CreateSolidBrush(palette.dot);
                let old_brush = SelectObject(hdc, dot_brush);
                let old_pen = SelectObject(hdc, GetStockObject(NULL_PEN));
                Ellipse(
                    hdc,
                    text_left,
                    dot_y,
                    text_left + dot_sz + 1,
                    dot_y + dot_sz + 1,
                );
                SelectObject(hdc, old_pen);
                SelectObject(hdc, old_brush);
                DeleteObject(dot_brush);

                let title_left = text_left + dot_sz + (7.0 * s).round() as i32;

                // Line 1: Prism Vault high-contrast title
                let font_title = CreateFontW(
                    -(12.0 * s).round() as i32,
                    0,
                    0,
                    0,
                    FW_SEMIBOLD as i32,
                    0,
                    0,
                    0,
                    u32::from(DEFAULT_CHARSET),
                    u32::from(OUT_TT_PRECIS),
                    u32::from(CLIP_DEFAULT_PRECIS),
                    u32::from(CLEARTYPE_QUALITY),
                    u32::from(DEFAULT_PITCH) | u32::from(FF_DONTCARE),
                    state.font_face_wide.as_ptr(),
                );
                let old_font = SelectObject(hdc, font_title);
                SetTextColor(hdc, palette.title);
                let mut title_rect = RECT {
                    left: title_left,
                    top: title_top,
                    right: text_right,
                    bottom: title_bottom,
                };
                let title_len = state.title_wide.len().saturating_sub(1) as i32;
                DrawTextW(
                    hdc,
                    state.title_wide.as_ptr(),
                    title_len,
                    &mut title_rect,
                    DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
                );
                SelectObject(hdc, old_font);
                DeleteObject(font_title);

                // Line 2: Prism Vault muted slate reason subtitle
                let font_reason = CreateFontW(
                    -(13.0 * s).round() as i32,
                    0,
                    0,
                    0,
                    FW_NORMAL as i32,
                    0,
                    0,
                    0,
                    u32::from(DEFAULT_CHARSET),
                    u32::from(OUT_TT_PRECIS),
                    u32::from(CLIP_DEFAULT_PRECIS),
                    u32::from(CLEARTYPE_QUALITY),
                    u32::from(DEFAULT_PITCH) | u32::from(FF_DONTCARE),
                    state.font_face_wide.as_ptr(),
                );
                let old_font = SelectObject(hdc, font_reason);
                SetTextColor(hdc, palette.subtitle);
                let mut reason_rect = RECT {
                    left: text_left,
                    top: (32.0 * s).round() as i32,
                    right: text_right,
                    bottom: (52.0 * s).round() as i32,
                };
                let reason_len = state.reason_wide.len().saturating_sub(1) as i32;
                DrawTextW(
                    hdc,
                    state.reason_wide.as_ptr(),
                    reason_len,
                    &mut reason_rect,
                    DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
                );
                SelectObject(hdc, old_font);
                DeleteObject(font_reason);
            }
            EndPaint(hwnd, &ps);
            return 0;
        }
        WM_CLOSE => {
            DestroyWindow(hwnd);
            return 0;
        }
        WM_DESTROY => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const BannerPaintState;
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

/// RAII floating context pill shown above the Windows Hello prompt so the user knows
/// which secret operation triggered verification. Automatically dismisses on drop.
struct ContextBanner {
    control: Arc<BannerControl>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl ContextBanner {
    fn control(&self) -> Arc<BannerControl> {
        Arc::clone(&self.control)
    }

    fn show(reason: Option<&str>, theme: ThemePreference) -> Self {
        let is_zh = is_chinese_ui_locale();
        let title_text = if is_zh {
            "Hushkey · Windows Hello 验证"
        } else {
            "Hushkey · Windows Hello"
        };
        let sanitized = reason.map(sanitize_reason).filter(|s| !s.is_empty());
        let reason_text = sanitized.unwrap_or_else(|| default_reason(is_zh).to_string());
        let font_face = if is_zh { "Microsoft YaHei UI" } else { "Segoe UI" };
        let logical_w = compute_banner_logical_width(&reason_text);
        let palette = banner_palette(resolve_is_dark(theme));

        let control = Arc::new(BannerControl {
            closed: AtomicBool::new(false),
            done: AtomicBool::new(false),
            hwnd: AtomicIsize::new(0),
        });
        let thread_control = Arc::clone(&control);
        let title_wide = wide(title_text);
        let reason_wide = wide(&reason_text);
        let font_face_wide = wide(font_face);

        let handle = std::thread::Builder::new()
            .name("hushkey-hello-banner".into())
            .spawn(move || {
                use windows_sys::Win32::Foundation::BOOL;
                use windows_sys::Win32::Graphics::Dwm::{
                    DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
                    DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
                };
                use windows_sys::Win32::Graphics::Gdi::UpdateWindow;
                use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
                use windows_sys::Win32::UI::WindowsAndMessaging::{
                    CreateWindowExW, DestroyWindow, DispatchMessageW, GetMessageW, IsWindow, LoadCursorW, LoadIconW,
                    LoadImageW, RegisterClassExW, SetWindowLongPtrW, ShowWindow, TranslateMessage, UnregisterClassW,
                    GWLP_USERDATA, IDC_ARROW, IMAGE_ICON, LR_DEFAULTCOLOR, LR_SHARED, MSG, SW_SHOWNOACTIVATE,
                    WNDCLASSEXW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
                };

                let _done_guard = DoneGuard(Arc::clone(&thread_control));
                if thread_control.closed.load(Ordering::Acquire) {
                    return;
                }

                let (work, dpi) = primary_monitor_work_area_and_dpi();
                let scale = (dpi as f32 / 96.0).clamp(1.0, 4.0);
                let width = (logical_w * scale).round() as i32;
                let height = (BANNER_LOGICAL_H * scale).round() as i32;
                let x = work.left + ((work.right - work.left) - width) / 2;
                let y = work.top + (BANNER_TOP_MARGIN * scale).round() as i32;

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
                        WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                        class_name.as_ptr(),
                        std::ptr::null(),
                        WS_POPUP,
                        x,
                        y,
                        width,
                        height,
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

                // Windows 11 rounded corners + theme-matched dark mode & hairline border (ignored on Win10).
                let dark_mode: BOOL = i32::from(palette.is_dark);
                let corner_pref = DWMWCP_ROUND;
                unsafe {
                    DwmSetWindowAttribute(
                        hwnd,
                        DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                        &dark_mode as *const _ as *const c_void,
                        std::mem::size_of_val(&dark_mode) as u32,
                    );
                    DwmSetWindowAttribute(
                        hwnd,
                        DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                        &corner_pref as *const _ as *const c_void,
                        std::mem::size_of_val(&corner_pref) as u32,
                    );
                }
                let border_color: u32 = palette.border;
                let has_dwm_border = unsafe {
                    DwmSetWindowAttribute(
                        hwnd,
                        DWMWA_BORDER_COLOR as u32,
                        &border_color as *const _ as *const c_void,
                        std::mem::size_of_val(&border_color) as u32,
                    ) == 0
                };

                let icon_sz = (28.0 * scale).round() as i32;
                let icon_res = make_int_resource(1);
                let mut icon = unsafe {
                    LoadImageW(
                        hinstance,
                        icon_res,
                        IMAGE_ICON,
                        icon_sz,
                        icon_sz,
                        LR_DEFAULTCOLOR | LR_SHARED,
                    )
                };
                if icon.is_null() {
                    icon = unsafe { LoadIconW(hinstance, icon_res) };
                }

                let paint_state = Box::new(BannerPaintState {
                    control: Arc::clone(&thread_control),
                    title_wide,
                    reason_wide,
                    font_face_wide,
                    icon,
                    palette,
                    scale,
                    width,
                    height,
                    has_dwm_border,
                });

                unsafe {
                    SetWindowLongPtrW(hwnd, GWLP_USERDATA, (&*paint_state as *const BannerPaintState) as isize);
                }
                thread_control.hwnd.store(hwnd as isize, Ordering::Release);
                ACTIVE_BANNER_HWND.store(hwnd as isize, Ordering::Release);

                if thread_control.closed.load(Ordering::Acquire) {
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

                unsafe {
                    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    UpdateWindow(hwnd);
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
}

impl Drop for ContextBanner {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};

        self.control.closed.store(true, Ordering::Release);
        let mut posted_close = false;
        let deadline = Instant::now() + BANNER_CLOSE_TIMEOUT;

        loop {
            if !posted_close {
                let raw_hwnd = self.control.hwnd.load(Ordering::Acquire);
                if raw_hwnd != 0 {
                    unsafe {
                        PostMessageW(raw_hwnd as HWND, WM_CLOSE, 0, 0);
                    }
                    posted_close = true;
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
            std::thread::sleep(Duration::from_millis(10));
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

fn reposition_banner_above_prompt(prompt: windows_sys::Win32::Foundation::HWND, banner: &BannerControl) -> bool {
    use windows_sys::Win32::Foundation::{HWND, RECT};
    use windows_sys::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTOPRIMARY};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOSIZE,
    };

    if banner.closed.load(Ordering::Acquire) || banner.done.load(Ordering::Acquire) {
        return true;
    }

    let raw_banner = banner.hwnd.load(Ordering::Acquire);
    if raw_banner == 0 {
        return false;
    }
    let banner_hwnd = raw_banner as HWND;

    let mut pr: RECT = unsafe { std::mem::zeroed() };
    if unsafe { GetWindowRect(prompt, &mut pr) } == 0 {
        return false;
    }
    if pr.right - pr.left < 120 || pr.bottom - pr.top < 80 {
        return false;
    }

    let mut br: RECT = unsafe { std::mem::zeroed() };
    if unsafe { GetWindowRect(banner_hwnd, &mut br) } == 0 {
        return false;
    }
    let bw = br.right - br.left;
    let bh = br.bottom - br.top;
    if bw <= 0 || bh <= 0 {
        return false;
    }

    let monitor = unsafe { MonitorFromWindow(prompt, MONITOR_DEFAULTTOPRIMARY) };
    let (work, dpi) = monitor_work_area_and_dpi(monitor);
    let scale = (dpi as f32 / 96.0).clamp(1.0, 4.0);
    let gap = (BANNER_PROMPT_GAP * scale).round() as i32;
    let edge_pad = (8.0 * scale).round() as i32;

    let raw_x = pr.left + ((pr.right - pr.left) - bw) / 2;
    let min_x = work.left + edge_pad;
    let max_x = (work.right - bw - edge_pad).max(min_x);
    let x = raw_x.clamp(min_x, max_x);

    let above_y = pr.top - bh - gap;
    let y = if above_y >= work.top + edge_pad {
        above_y
    } else {
        let below_y = pr.bottom + gap;
        if below_y + bh <= work.bottom - edge_pad {
            below_y
        } else {
            work.top + edge_pad
        }
    };

    unsafe {
        SetWindowPos(
            banner_hwnd,
            HWND_TOPMOST,
            x,
            y,
            0,
            0,
            SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
    true
}

/// The Hello prompt of a desktop program opens behind other windows. Bring it forward once it exists,
/// align the context banner centered directly above it, and flash its window if foreground activation is blocked.
/// Dropping the returned guard cancels the poller so consecutive prompts never race or double-alert.
fn raise_prompt(banner: Option<Arc<BannerControl>>) -> PromptRaiser {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, FlashWindowEx, IsWindow, IsWindowVisible, SetForegroundWindow, FLASHWINFO, FLASHW_ALL,
        FLASHW_TIMERNOFG,
    };
    let stop = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&stop);
    std::thread::spawn(move || {
        let class: Vec<u16> = "Credential Dialog Xaml Host".encode_utf16().chain(Some(0)).collect();
        for _ in 0..80 {
            if flag.load(Ordering::Relaxed) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
            if flag.load(Ordering::Relaxed) {
                return;
            }
            let prompt = unsafe { FindWindowW(class.as_ptr(), std::ptr::null()) };
            if !prompt.is_null() && unsafe { IsWindowVisible(prompt) != 0 } {
                if unsafe { SetForegroundWindow(prompt) } == 0 {
                    let info = FLASHWINFO {
                        cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                        hwnd: prompt,
                        dwFlags: FLASHW_ALL | FLASHW_TIMERNOFG,
                        uCount: 0,
                        dwTimeout: 0,
                    };
                    unsafe {
                        FlashWindowEx(&info);
                    }
                }
                if let Some(ref banner_ctrl) = banner {
                    // Retry up to 1.5s in case the banner HWND or prompt bounds are still initializing.
                    let deadline = Instant::now() + Duration::from_millis(1500);
                    while !reposition_banner_above_prompt(prompt, banner_ctrl) {
                        if flag.load(Ordering::Relaxed)
                            || Instant::now() >= deadline
                            || unsafe { IsWindow(prompt) == 0 }
                        {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(25));
                    }
                }
                return;
            }
        }
    });
    PromptRaiser { stop }
}

fn sign(
    name: &HSTRING,
    create: bool,
    challenge: &[u8],
    reason: Option<&str>,
    theme: ThemePreference,
) -> Result<String> {
    let create_banner = if create {
        Some(ContextBanner::show(reason, theme))
    } else {
        None
    };
    let opened = if create {
        let _raiser = raise_prompt(create_banner.as_ref().map(ContextBanner::control));
        KeyCredentialManager::RequestCreateAsync(name, KeyCredentialCreationOption::ReplaceExisting)?.join()?
    } else {
        KeyCredentialManager::OpenAsync(name)?.join()?
    };
    if opened.Status()? != KeyCredentialStatus::Success {
        return Ok(reply_outcome(opened.Status()?));
    }
    let sign_banner = if create_banner.is_none() {
        Some(ContextBanner::show(reason, theme))
    } else {
        None
    };
    let active_ctrl = sign_banner
        .as_ref()
        .or(create_banner.as_ref())
        .map(ContextBanner::control);
    let signed = {
        let _raiser = raise_prompt(active_ctrl);
        opened.Credential()?.RequestSignAsync(&CryptographicBuffer::CreateFromByteArray(challenge)?)?.join()?
    };
    drop(sign_banner);
    drop(create_banner);
    if signed.Status()? != KeyCredentialStatus::Success {
        return Ok(reply_outcome(signed.Status()?));
    }
    let mut bytes = Array::<u8>::new();
    CryptographicBuffer::CopyToByteArray(&signed.Result()?, &mut bytes)?;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(reply("ok", Some(("signature", &hex))))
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
                "usage: hello <status|create|sign|delete> <name> [challenge-hex] [--reason <text>] [--parent-pid <pid>] [--theme <light|dark|auto>]",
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
            sign(&name, action == "create", &challenge, parsed.reason.as_deref(), parsed.theme)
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
    fn parse_hello_args_extracts_positionals_reason_parent_pid_and_theme() {
        let args: Vec<String> = [
            "sign",
            "hushkey-vault",
            "deadbeef",
            "--parent-pid",
            "4242",
            "--theme",
            "dark",
            "--reason",
            "Hushkey · 查看明文 (OPENAI_API_KEY)",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let parsed = parse_hello_args(&args);
        assert_eq!(parsed.positionals, vec!["sign", "hushkey-vault", "deadbeef"]);
        assert_eq!(parsed.parent_pid, Some(4242));
        assert_eq!(parsed.theme, ThemePreference::Dark);
        assert_eq!(parsed.reason.as_deref(), Some("Hushkey · 查看明文 (OPENAI_API_KEY)"));

        let eq_args: Vec<String> = [
            "status",
            "hushkey-vault",
            "--parent-pid=999",
            "--theme=LIGHT",
            "--reason=Test",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let parsed_eq = parse_hello_args(&eq_args);
        assert_eq!(parsed_eq.positionals, vec!["status", "hushkey-vault"]);
        assert_eq!(parsed_eq.parent_pid, Some(999));
        assert_eq!(parsed_eq.theme, ThemePreference::Light);
        assert_eq!(parsed_eq.reason.as_deref(), Some("Test"));

        let auto_args: Vec<String> = ["status", "hushkey-vault", "--theme", "dark", "--theme=auto"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(parse_hello_args(&auto_args).theme, ThemePreference::Auto);

        let invalid_theme: Vec<String> = ["status", "hushkey-vault", "--theme", "sepia"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(parse_hello_args(&invalid_theme).theme, ThemePreference::Auto);

        let zero_pid: Vec<String> = ["status", "hushkey-vault", "--parent-pid", "0"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(parse_hello_args(&zero_pid).parent_pid, None);
    }

    #[test]
    fn banner_width_and_palette_match_monolith_spec() {
        assert_eq!(compute_banner_logical_width("short"), BANNER_MIN_LOGICAL_W);
        let mid = compute_banner_logical_width("Hushkey · 读取 2 把密钥 (OPENAI_API_KEY, GH_TOKEN)");
        assert!(mid > BANNER_MIN_LOGICAL_W && mid < BANNER_MAX_LOGICAL_W);
        assert_eq!(
            compute_banner_logical_width("Hushkey · 批量读取多把密钥 (OPENAI_API_KEY, ANTHROPIC_API_KEY, CLOUDFLARE_API_TOKEN)"),
            BANNER_MAX_LOGICAL_W
        );

        let dark = banner_palette(true);
        assert_eq!(dark.bg, rgb(0x10, 0x10, 0x12));
        assert_eq!(dark.border, rgb(0x2A, 0x2A, 0x2E));
        assert_eq!(dark.title, rgb(0xF4, 0xF4, 0xF5));
        assert_eq!(dark.subtitle, rgb(0xA1, 0xA1, 0xAA));
        assert_eq!(dark.dot, rgb(0xFF, 0x4F, 0x1F));

        let light = banner_palette(false);
        assert_eq!(light.bg, rgb(0xFF, 0xFF, 0xFF));
        assert_eq!(light.border, rgb(0xD4, 0xD3, 0xCE));
        assert_eq!(light.title, rgb(0x11, 0x11, 0x13));
        assert_eq!(light.subtitle, rgb(0x52, 0x52, 0x5B));
        assert_eq!(light.dot, rgb(0xD9, 0x3E, 0x14));
    }
}
