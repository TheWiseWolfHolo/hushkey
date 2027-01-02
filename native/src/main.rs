//! Frameless window that shows the hushkey prompt page in the system webview.
//!
//! The page talks back over `window.ipc.postMessage`: `ready` shows the window,
//! `show` uncloaks immediately once layout settles, `hide` / `unhide` temporarily cloak and
//! restore the window (e.g. while Windows Hello runs), `fit:<w>,<h>` sizes it to the content,
//! `attention` alerts the user, `drag` starts a window drag, `minimize` / `maximize` control
//! resizable windows, `theme:dark` / `theme:light` / `theme:auto` sync DWM borders, `close` exits.
//! The URL comes from `--url` or, as hushkey does it, the first line of stdin.

#![windows_subsystem = "windows"]

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use tao::dpi::{LogicalSize, PhysicalPosition};
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::monitor::MonitorHandle;
use tao::window::{Icon, Theme, Window, WindowBuilder};
use wry::{NewWindowResponse, WebContext, WebViewBuilder};

#[cfg(windows)]
mod hello;
#[cfg(windows)]
mod tray;

const MIN_RESIZABLE_WIDTH: f64 = 520.0;
const MIN_RESIZABLE_HEIGHT: f64 = 380.0;
const DEFAULT_MANAGER_WIDTH: f64 = 1080.0;
const DEFAULT_MANAGER_HEIGHT: f64 = 700.0;
const MAX_STATE_DIM: f64 = 16384.0;

#[derive(Debug, PartialEq)]
enum Message {
    Ready,
    Show,
    Hide,
    Unhide,
    AllowForeground,
    Attention,
    Fit(f64, f64),
    Drag,
    Minimize,
    Maximize,
    ThemeDark,
    ThemeLight,
    ThemeAuto,
    Close,
}

#[derive(Debug, PartialEq)]
struct Config {
    url: Option<String>,
    title: String,
    data_dir: Option<PathBuf>,
    state_file: Option<PathBuf>,
    offset: i32,
    topmost: bool,
    resizable: bool,
    parent_pid: Option<u32>,
    launch_ui: bool,
    tray: bool,
    stop_tray: bool,
    cli_path: Option<PathBuf>,
    theme: Option<Theme>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct WindowState {
    x: i32,
    y: i32,
    width: f64,
    height: f64,
    maximized: bool,
}

fn parse_args(args: &[String]) -> Config {
    let mut config = Config {
        url: None,
        title: "hushkey".into(),
        data_dir: None,
        state_file: None,
        offset: 0,
        topmost: true,
        resizable: false,
        parent_pid: None,
        launch_ui: false,
        tray: false,
        stop_tray: false,
        cli_path: None,
        theme: None,
    };
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--url" => {
                if let Some(value) = args.get(i + 1) {
                    config.url = Some(value.clone());
                    i += 1;
                }
            }
            "--title" => {
                if let Some(value) = args.get(i + 1) {
                    config.title = value.clone();
                    i += 1;
                }
            }
            "--data-dir" => {
                if let Some(value) = args.get(i + 1) {
                    config.data_dir = Some(PathBuf::from(value));
                    i += 1;
                }
            }
            "--state-file" => {
                if let Some(value) = args.get(i + 1) {
                    config.state_file = Some(PathBuf::from(value));
                    i += 1;
                }
            }
            "--offset" => {
                if let Some(raw) = args.get(i + 1) {
                    if let Ok(value) = raw.parse() {
                        config.offset = value;
                    }
                    i += 1;
                }
            }
            "--parent-pid" => {
                if let Some(raw) = args.get(i + 1) {
                    if let Ok(pid) = raw.parse::<u32>() {
                        if pid > 0 {
                            config.parent_pid = Some(pid);
                        }
                    }
                    i += 1;
                }
            }
            "--cli" => {
                if let Some(value) = args.get(i + 1) {
                    config.cli_path = Some(PathBuf::from(value));
                    i += 1;
                }
            }
            "--theme" => {
                if let Some(value) = args.get(i + 1) {
                    config.theme = match value.to_ascii_lowercase().as_str() {
                        "dark" => Some(Theme::Dark),
                        "light" => Some(Theme::Light),
                        "auto" => None,
                        _ => config.theme,
                    };
                    i += 1;
                }
            }
            "--no-topmost" => config.topmost = false,
            "--resizable" => config.resizable = true,
            "--launch-ui" => config.launch_ui = true,
            "--tray" => config.tray = true,
            "--stop-tray" => config.stop_tray = true,
            _ => {}
        }
        i += 1;
    }
    config
}

fn parse(message: &str) -> Option<Message> {
    match message {
        "ready" => Some(Message::Ready),
        "show" => Some(Message::Show),
        "hide" => Some(Message::Hide),
        "unhide" => Some(Message::Unhide),
        "allow-foreground" => Some(Message::AllowForeground),
        "attention" => Some(Message::Attention),
        "drag" => Some(Message::Drag),
        "minimize" => Some(Message::Minimize),
        "maximize" => Some(Message::Maximize),
        "theme:dark" => Some(Message::ThemeDark),
        "theme:light" => Some(Message::ThemeLight),
        "theme:auto" => Some(Message::ThemeAuto),
        "close" => Some(Message::Close),
        _ => {
            let (w, h) = message.strip_prefix("fit:")?.split_once(',')?;
            Some(Message::Fit(w.parse().ok()?, h.parse().ok()?))
        }
    }
}

fn extract_loopback_origin(url: &str) -> Option<&str> {
    if url.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) {
        return None;
    }
    let prefix = if url.starts_with("http://127.0.0.1:") {
        "http://127.0.0.1:"
    } else if url.starts_with("http://[::1]:") {
        "http://[::1]:"
    } else {
        return None;
    };
    let rest = &url[prefix.len()..];
    let port_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if port_len == 0 || port_len > 5 {
        return None;
    }
    let port: u16 = rest[..port_len].parse().ok()?;
    if port == 0 {
        return None;
    }
    let after_port = &rest[port_len..];
    if !after_port.is_empty() && !after_port.starts_with('/') {
        return None;
    }
    Some(&url[..prefix.len() + port_len])
}

fn is_allowed_loopback_url(url: &str) -> bool {
    extract_loopback_origin(url).is_some()
}

fn contains_forbidden_escape(text: &str) -> bool {
    if text.contains('\\') {
        return true;
    }
    text.as_bytes().windows(3).any(|w| {
        w[0] == b'%'
            && ((w[1] == b'2' && w[2].eq_ignore_ascii_case(&b'e'))
                || (w[1] == b'5' && w[2].eq_ignore_ascii_case(&b'c')))
    })
}

/// Strict navigation filter: only allows the exact initial `origin + path + query`
/// (with optional in-page `#hash` anchor), rejecting any sub-path, `?query` change,
/// backslash, `..` traversal, or percent-encoded `%2e` / `%5c`.
fn is_allowed_navigation(initial_url: &str, target_url: &str) -> bool {
    let Some(initial_origin) = extract_loopback_origin(initial_url) else {
        return false;
    };
    let Some(target_origin) = extract_loopback_origin(target_url) else {
        return false;
    };
    if initial_origin != target_origin {
        return false;
    }
    let initial_base = initial_url.split('#').next().unwrap_or(initial_url);
    let target_base = target_url.split('#').next().unwrap_or(target_url);
    if contains_forbidden_escape(target_base) {
        return false;
    }
    let target_path = target_base[target_origin.len()..]
        .split('?')
        .next()
        .unwrap_or("");
    if target_path.split('/').any(|seg| seg == "..") {
        return false;
    }
    if target_base == initial_base {
        return true;
    }
    initial_base.len() == initial_origin.len() && &target_base[target_origin.len()..] == "/"
}

fn serialize_window_state(state: &WindowState) -> String {
    let w = state.width.round().clamp(MIN_RESIZABLE_WIDTH, MAX_STATE_DIM) as i64;
    let h = state.height.round().clamp(MIN_RESIZABLE_HEIGHT, MAX_STATE_DIM) as i64;
    format!(
        r#"{{"x":{},"y":{},"width":{},"height":{},"maximized":{}}}"#,
        state.x, state.y, w, h, state.maximized
    )
}

fn parse_window_state(raw: &str) -> Option<WindowState> {
    let body = raw.trim().strip_prefix('{')?.strip_suffix('}')?.trim();
    if body.is_empty() {
        return None;
    }

    let bytes = body.as_bytes();
    let mut i = 0usize;
    let mut x: Option<i32> = None;
    let mut y: Option<i32> = None;
    let mut width: Option<f64> = None;
    let mut height: Option<f64> = None;
    let mut maximized: Option<bool> = None;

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
            if bytes[i] == b'\\' {
                i += 2;
            } else {
                i += 1;
            }
        }
        if i >= bytes.len() {
            return None;
        }
        let key = &body[key_start..i];
        i += 1; // closing '"'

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
                if bytes[i] == b'\\' {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i >= bytes.len() {
                return None;
            }
            i += 1;
        } else {
            let mut depth = 0i32;
            while i < bytes.len() {
                match bytes[i] {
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
            if depth != 0 {
                return None;
            }
        }
        let val = body[val_start..i].trim();
        if val.is_empty() {
            return None;
        }

        match key {
            "x" => x = Some(val.parse::<i32>().ok()?),
            "y" => y = Some(val.parse::<i32>().ok()?),
            "width" => width = Some(val.parse::<f64>().ok()?),
            "height" => height = Some(val.parse::<f64>().ok()?),
            "maximized" => {
                maximized = Some(match val {
                    "true" => true,
                    "false" => false,
                    _ => return None,
                });
            }
            _ => {}
        }

        skip_ws(&mut i);
        if i < bytes.len() {
            if bytes[i] != b',' {
                return None;
            }
            i += 1;
        }
    }

    let width = width?;
    let height = height?;
    if !width.is_finite()
        || !height.is_finite()
        || !(MIN_RESIZABLE_WIDTH..=MAX_STATE_DIM).contains(&width)
        || !(MIN_RESIZABLE_HEIGHT..=MAX_STATE_DIM).contains(&height)
    {
        return None;
    }

    Some(WindowState {
        x: x?,
        y: y?,
        width,
        height,
        maximized: maximized.unwrap_or(false),
    })
}

fn load_window_state(path: &Path) -> Option<WindowState> {
    let raw = std::fs::read_to_string(path).ok()?;
    parse_window_state(&raw)
}

fn save_window_state(path: &Path, state: &WindowState) {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    let tmp_name = format!(
        "{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("window-state.json"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);
    let payload = serialize_window_state(state);
    if std::fs::write(&tmp_path, payload).is_ok() && std::fs::rename(&tmp_path, path).is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct MonitorWorkArea {
    left: i32,
    top: i32,
    width: i32,
    height: i32,
    scale: f64,
}

/// Checks whether `state`'s rectangle overlaps at least one monitor's `work_area` by
/// `>= min(160, w/2) × min(80, h/2)` (scaled to that monitor's DPI). Returns the monitor
/// work area with the largest visible intersection area.
fn select_visible_monitor(state: &WindowState, monitors: &[MonitorWorkArea]) -> Option<MonitorWorkArea> {
    let mut best: Option<(i64, MonitorWorkArea)> = None;
    for &mon in monitors {
        if mon.width <= 0 || mon.height <= 0 {
            continue;
        }
        let scale = mon.scale.max(0.5);
        let phys_w = (state.width * scale).round().max(1.0) as i64;
        let phys_h = (state.height * scale).round().max(1.0) as i64;
        let wx1 = i64::from(state.x);
        let wy1 = i64::from(state.y);
        let wx2 = wx1 + phys_w;
        let wy2 = wy1 + phys_h;

        let mx1 = i64::from(mon.left);
        let my1 = i64::from(mon.top);
        let mx2 = mx1 + i64::from(mon.width);
        let my2 = my1 + i64::from(mon.height);

        let ix = (wx2.min(mx2) - wx1.max(mx1)).max(0);
        let iy = (wy2.min(my2) - wy1.max(my1)).max(0);

        let req_w = (160.0_f64.min(state.width / 2.0) * scale).floor() as i64;
        let req_h = (80.0_f64.min(state.height / 2.0) * scale).floor() as i64;
        if ix >= req_w && iy >= req_h {
            let area = ix.saturating_mul(iy);
            if best.is_none_or(|(best_area, _)| area > best_area) {
                best = Some((area, mon));
            }
        }
    }
    best.map(|(_, mon)| mon)
}

#[cfg(windows)]
pub(crate) struct OwnedHandle(pub(crate) windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for OwnedHandle {}

#[cfg(windows)]
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
pub(crate) enum ParentWait {
    Handle(OwnedHandle),
    AlreadyExited,
    AccessDenied,
}

#[cfg(windows)]
pub(crate) fn open_parent_for_wait(pid: u32) -> ParentWait {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ACCESS_DENIED, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return if GetLastError() == ERROR_ACCESS_DENIED {
                ParentWait::AccessDenied
            } else {
                ParentWait::AlreadyExited
            };
        }
        let owned = OwnedHandle(handle);
        if WaitForSingleObject(owned.0, 0) == WAIT_OBJECT_0 {
            return ParentWait::AlreadyExited;
        }
        ParentWait::Handle(owned)
    }
}

#[cfg(not(windows))]
fn is_process_alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return false;
    }
    if unsafe { kill(pid, 0) } == 0 {
        return true;
    }
    // EPERM (1 on Linux/macOS/BSD) means the process exists under a different UID.
    std::io::Error::last_os_error().raw_os_error() == Some(1)
}

#[cfg(windows)]
pub(crate) fn is_hushkey_window_process(hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

    let mut pid: u32 = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid);
    }
    if pid == 0 {
        return false;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return false;
    }
    let _guard = OwnedHandle(handle);
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len) };
    if ok == 0 || len == 0 {
        return false;
    }
    let image_path = String::from_utf16_lossy(&buf[..len as usize]);
    let file_name = image_path.rsplit(['\\', '/']).next().unwrap_or("");
    file_name.eq_ignore_ascii_case("hushkey-window.exe")
}

#[cfg(windows)]
const MANAGER_INSTANCE_MUTEX_NAME: &str = "Local\\HushkeyControlCenterInstance";

#[cfg(windows)]
fn allow_any_foreground() {
    use windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;
    const ASFW_ANY: u32 = u32::MAX;
    unsafe {
        AllowSetForegroundWindow(ASFW_ANY);
    }
}

#[cfg(windows)]
fn manager_prop_wide() -> [u16; 15] {
    [
        b'H' as u16,
        b'u' as u16,
        b's' as u16,
        b'h' as u16,
        b'k' as u16,
        b'e' as u16,
        b'y' as u16,
        b'M' as u16,
        b'a' as u16,
        b'n' as u16,
        b'a' as u16,
        b'g' as u16,
        b'e' as u16,
        b'r' as u16,
        0,
    ]
}

#[cfg(windows)]
fn has_manager_prop(hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetPropW;
    let prop = manager_prop_wide();
    (unsafe { GetPropW(hwnd, prop.as_ptr()) } as usize) == 1
}

#[cfg(windows)]
fn tag_manager_window(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::UI::WindowsAndMessaging::SetPropW;
    let prop = manager_prop_wide();
    unsafe {
        SetPropW(hwnd, prop.as_ptr(), std::ptr::without_provenance_mut(1));
    }
}

#[cfg(windows)]
fn untag_manager_window(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::UI::WindowsAndMessaging::RemovePropW;
    let prop = manager_prop_wide();
    unsafe {
        RemovePropW(hwnd, prop.as_ptr());
    }
}

#[cfg(windows)]
fn find_tagged_manager_window() -> windows_sys::Win32::Foundation::HWND {
    use windows_sys::Win32::UI::WindowsAndMessaging::FindWindowExW;
    let mut prev = std::ptr::null_mut();
    loop {
        let hwnd = unsafe { FindWindowExW(std::ptr::null_mut(), prev, std::ptr::null(), std::ptr::null()) };
        if hwnd.is_null() {
            return std::ptr::null_mut();
        }
        prev = hwnd;
        if has_manager_prop(hwnd) && is_hushkey_window_process(hwnd) {
            return hwnd;
        }
    }
}

#[cfg(windows)]
fn find_window_by_title(title: &str, require_non_topmost: bool) -> windows_sys::Win32::Foundation::HWND {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, GetWindowLongW, IsWindowVisible, GWL_EXSTYLE, WS_EX_TOPMOST,
    };
    let title_wide: Vec<u16> = title.encode_utf16().chain(Some(0)).collect();
    let mut prev = std::ptr::null_mut();
    let mut hidden_fallback = std::ptr::null_mut();
    loop {
        let hwnd = unsafe { FindWindowExW(std::ptr::null_mut(), prev, std::ptr::null(), title_wide.as_ptr()) };
        if hwnd.is_null() {
            return hidden_fallback;
        }
        prev = hwnd;
        if !is_hushkey_window_process(hwnd) {
            continue;
        }
        if require_non_topmost {
            let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) };
            if (ex_style & WS_EX_TOPMOST as i32) != 0 {
                continue;
            }
        }
        if has_manager_prop(hwnd) || unsafe { IsWindowVisible(hwnd) != 0 } {
            return hwnd;
        }
        if hidden_fallback.is_null() {
            hidden_fallback = hwnd;
        }
    }
}

#[cfg(windows)]
fn wake_and_focus_window(hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
    use windows_sys::Win32::Foundation::BOOL;
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed,
        SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW, SW_SHOWMAXIMIZED,
    };
    if hwnd.is_null() {
        return false;
    }
    let uncloak: BOOL = 0;
    let mut pid: u32 = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid != 0 {
            AllowSetForegroundWindow(pid);
        }
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_CLOAK as u32,
            &uncloak as *const _ as *const _,
            std::mem::size_of_val(&uncloak) as u32,
        );
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        } else if IsWindowVisible(hwnd) == 0 && IsZoomed(hwnd) != 0 {
            ShowWindow(hwnd, SW_SHOWMAXIMIZED);
        } else {
            ShowWindow(hwnd, SW_SHOW);
        }
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
    }
    true
}

#[cfg(windows)]
fn find_and_focus_window(title: &str, require_non_topmost: bool) -> bool {
    let hwnd = find_window_by_title(title, require_non_topmost);
    wake_and_focus_window(hwnd)
}

#[cfg(windows)]
pub(crate) fn find_existing_manager_window() -> windows_sys::Win32::Foundation::HWND {
    let tagged = find_tagged_manager_window();
    if !tagged.is_null() {
        return tagged;
    }
    find_window_by_title("Hushkey", true)
}

#[cfg(windows)]
fn has_existing_manager_window() -> bool {
    !find_existing_manager_window().is_null()
}

#[cfg(windows)]
pub(crate) fn focus_existing_manager_window() -> bool {
    let hwnd = find_existing_manager_window();
    if !hwnd.is_null() {
        return wake_and_focus_window(hwnd);
    }
    find_and_focus_window("Hushkey", true)
}

#[cfg(windows)]
fn show_error_dialog(message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let text_wide: Vec<u16> = message.encode_utf16().chain(Some(0)).collect();
    let title_wide: Vec<u16> = "Hushkey".encode_utf16().chain(Some(0)).collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text_wide.as_ptr(),
            title_wide.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

pub(crate) fn resolve_cli_path(explicit: Option<&Path>, exe_path: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = explicit {
        return Some(path.to_path_buf());
    }
    let exe_dir = exe_path?.parent()?;
    for ancestor in exe_dir.ancestors().take(4) {
        let candidate = ancestor.join("dist").join("src").join("cli.js");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub(crate) fn launch_ui(explicit_cli: Option<&Path>) -> i32 {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::OpenMutexW;
        const SYNCHRONIZE: u32 = 0x0010_0000;
        let inst_wide: Vec<u16> = MANAGER_INSTANCE_MUTEX_NAME.encode_utf16().chain(Some(0)).collect();
        let existing_inst = unsafe { OpenMutexW(SYNCHRONIZE, 0, inst_wide.as_ptr()) };
        if !existing_inst.is_null() {
            let _guard = OwnedHandle(existing_inst);
            for attempt in 0..30 {
                if focus_existing_manager_window() {
                    return 0;
                }
                if attempt < 29 {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
            return 0;
        }
    }
    #[cfg(windows)]
    let _launch_mutex = {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
        use windows_sys::Win32::System::Threading::CreateMutexW;

        let name_wide: Vec<u16> = "Local\\HushkeyControlCenterLaunch".encode_utf16().chain(Some(0)).collect();
        let mutex = unsafe { CreateMutexW(std::ptr::null(), 0, name_wide.as_ptr()) };
        let already_exists = !mutex.is_null() && unsafe { GetLastError() == ERROR_ALREADY_EXISTS };
        let guard = if mutex.is_null() { None } else { Some(OwnedHandle(mutex)) };
        if already_exists {
            for attempt in 0..50 {
                if focus_existing_manager_window() {
                    return 0;
                }
                if attempt < 49 {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            return 0;
        }
        if focus_existing_manager_window() {
            return 0;
        }
        guard
    };

    let exe_path = std::env::current_exe().ok();
    let Some(cli_path) = resolve_cli_path(explicit_cli, exe_path.as_deref()) else {
        let msg = "Could not locate Hushkey CLI (dist/src/cli.js).\nPlease reinstall Hushkey or pass --cli <path>.";
        eprintln!("hushkey-window: {msg}");
        #[cfg(windows)]
        show_error_dialog(msg);
        return 1;
    };
    let mut cmd = Command::new("node");
    cmd.arg("--disable-sigusr1")
        .arg(&cli_path)
        .arg("ui")
        .arg("--foreground")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.spawn() {
        Ok(mut child) => {
            // Hold the launch mutex until the new Control Center window appears (up to 5s) or child exits,
            // so rapid double-clicks on the tray/shortcut see ERROR_ALREADY_EXISTS and focus this instance.
            #[cfg(windows)]
            {
                for _ in 0..50 {
                    std::thread::sleep(Duration::from_millis(100));
                    if has_existing_manager_window() || matches!(child.try_wait(), Ok(Some(_))) {
                        break;
                    }
                }
            }
            #[cfg(not(windows))]
            let _ = &mut child;
            0
        }
        Err(err) => {
            let msg = format!(
                "Failed to launch Hushkey Control Center via Node.js.\n\nError: {err}\nCLI: {}",
                cli_path.display()
            );
            eprintln!("hushkey-window: {msg}");
            #[cfg(windows)]
            show_error_dialog(&msg);
            1
        }
    }
}

fn target_monitor(window: &Window, prefer_cursor: bool) -> Option<MonitorHandle> {
    if prefer_cursor {
        window
            .cursor_position()
            .ok()
            .and_then(|p| window.monitor_from_point(p.x, p.y))
            .or_else(|| window.current_monitor())
            .or_else(|| window.primary_monitor())
    } else {
        window.current_monitor().or_else(|| window.primary_monitor())
    }
}

/// Returns `(left, top, width, height)` of the monitor work area (excluding taskbar) in physical pixels.
#[cfg(windows)]
fn work_area(monitor: &MonitorHandle) -> (i32, i32, i32, i32) {
    use tao::platform::windows::MonitorHandleExtWindows;
    use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITORINFO};
    let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    let ok = unsafe { GetMonitorInfoW(monitor.hmonitor() as _, &mut info) };
    if ok != 0 {
        let r = info.rcWork;
        let w = r.right - r.left;
        let h = r.bottom - r.top;
        if w > 0 && h > 0 {
            return (r.left, r.top, w, h);
        }
    }
    let (pos, size) = (monitor.position(), monitor.size());
    (pos.x, pos.y, size.width as i32, size.height as i32)
}

#[cfg(not(windows))]
fn work_area(monitor: &MonitorHandle) -> (i32, i32, i32, i32) {
    let (pos, size) = (monitor.position(), monitor.size());
    (pos.x, pos.y, size.width as i32, size.height as i32)
}

fn clamp_fit_size(window: &Window, prefer_cursor: bool, width: f64, height: f64) -> (f64, f64) {
    let Some(monitor) = target_monitor(window, prefer_cursor) else {
        return (width, height);
    };
    let (_, _, area_w, area_h) = work_area(&monitor);
    let scale = monitor.scale_factor().max(0.5);
    let max_w = (area_w as f64 / scale - 24.0).max(320.0);
    let max_h = (area_h as f64 / scale - 32.0).max(200.0);
    (width.clamp(200.0, max_w), height.clamp(120.0, max_h))
}

/// Centers the window on its target monitor's work area, scaling `offset` by monitor DPI
/// and clamping inside `rcWork` so tall windows never overlap the taskbar.
fn center(window: &Window, offset: i32, prefer_cursor: bool, last_fit: Option<(f64, f64)>) {
    let Some(monitor) = target_monitor(window, prefer_cursor) else {
        return;
    };
    let (left, top, area_w, area_h) = work_area(&monitor);
    let scale = monitor.scale_factor().max(0.5);
    let prev_scale = window.scale_factor();
    if (scale - prev_scale).abs() > f64::EPSILON {
        let pad_x = (12.0 * scale).round() as i32;
        let pad_y = (16.0 * scale).round() as i32;
        window.set_outer_position(PhysicalPosition::new(left + pad_x, top + pad_y));
        if let Some((w, h)) = last_fit {
            window.set_inner_size(LogicalSize::new(w, h));
        }
    }
    let outer = window.outer_size();
    let phys_offset = (offset as f64 * scale).round() as i32;
    let pad_x = (12.0 * scale).round() as i32;
    let pad_y = (16.0 * scale).round() as i32;
    let raw_x = left + (area_w - outer.width as i32) / 2 + phys_offset;
    let raw_y = top + ((area_h as f64 - outer.height as f64) / 2.4) as i32 + phys_offset;
    let min_x = left + pad_x;
    let min_y = top + pad_y;
    let max_x = (left + area_w - outer.width as i32 - pad_x).max(min_x);
    let max_y = (top + area_h - outer.height as i32 - pad_y).max(min_y);
    let x = raw_x.clamp(min_x, max_x);
    let y = raw_y.clamp(min_y, max_y);
    window.set_outer_position(PhysicalPosition::new(x, y));
}

/// Plays the system notification sound (unless `HUSHKEY_SOUND=off`) and flashes the taskbar
/// button of `hwnd` until the window gains focus.
#[cfg(windows)]
pub fn call_attention(hwnd: *mut std::ffi::c_void) {
    use windows_sys::Win32::System::Diagnostics::Debug::MessageBeep;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FlashWindowEx, FLASHWINFO, FLASHW_TIMERNOFG, FLASHW_TRAY, MB_ICONASTERISK,
    };
    let info = FLASHWINFO {
        cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
        hwnd: hwnd as _,
        dwFlags: FLASHW_TRAY | FLASHW_TIMERNOFG,
        uCount: 0,
        dwTimeout: 0,
    };
    let sound_enabled = std::env::var("HUSHKEY_SOUND")
        .map(|v| !v.eq_ignore_ascii_case("off"))
        .unwrap_or(true);
    unsafe {
        if sound_enabled {
            MessageBeep(MB_ICONASTERISK);
        }
        FlashWindowEx(&info);
    }
}

#[cfg(windows)]
fn round_corners(window: &Window) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND};
    let preference = DWMWCP_ROUND;
    // Ignored before Windows 11, where corners stay square.
    unsafe {
        DwmSetWindowAttribute(
            window.hwnd() as _,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            &preference as *const _ as *const _,
            std::mem::size_of_val(&preference) as u32,
        );
    }
}

#[cfg(any(windows, test))]
const fn colorref(r: u8, g: u8, b: u8) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

#[cfg(any(windows, test))]
fn dwm_border_colorref(theme: Theme, focused: bool) -> u32 {
    match (theme, focused) {
        (Theme::Dark, true) => colorref(0x34, 0x37, 0x40),
        (Theme::Dark, false) => colorref(0x22, 0x24, 0x2B),
        (Theme::Light, true) => colorref(0xC8, 0xC3, 0xB8),
        (Theme::Light, false) => colorref(0xDD, 0xD9, 0xCF),
        (_, true) => colorref(0xC8, 0xC3, 0xB8),
        (_, false) => colorref(0xDD, 0xD9, 0xCF),
    }
}

#[cfg(any(windows, test))]
fn dwm_caption_colorref(theme: Theme, resizable: bool) -> u32 {
    match (theme, resizable) {
        (Theme::Dark, true) => colorref(0x16, 0x18, 0x1D),
        (Theme::Dark, false) => colorref(0x10, 0x11, 0x14),
        (Theme::Light, true) => colorref(0xEA, 0xE7, 0xDF),
        (Theme::Light, false) => colorref(0xF3, 0xF1, 0xEB),
        (_, true) => colorref(0xEA, 0xE7, 0xDF),
        (_, false) => colorref(0xF3, 0xF1, 0xEB),
    }
}

#[cfg(windows)]
fn apply_dwm_chrome(window: &Window, theme: Theme, focused: bool, resizable: bool) -> bool {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Foundation::BOOL;
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMSBT_NONE, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR,
        DWMWA_SYSTEMBACKDROP_TYPE, DWMWA_USE_IMMERSIVE_DARK_MODE,
    };
    let hwnd = window.hwnd() as _;
    let dark: BOOL = i32::from(theme == Theme::Dark);
    let backdrop = DWMSBT_NONE;
    let caption = dwm_caption_colorref(theme, resizable);
    let border = dwm_border_colorref(theme, focused);
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
            &dark as *const _ as *const _,
            std::mem::size_of_val(&dark) as u32,
        );
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_SYSTEMBACKDROP_TYPE as u32,
            &backdrop as *const _ as *const _,
            std::mem::size_of_val(&backdrop) as u32,
        );
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_CAPTION_COLOR as u32,
            &caption as *const _ as *const _,
            std::mem::size_of_val(&caption) as u32,
        );
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR as u32,
            &border as *const _ as *const _,
            std::mem::size_of_val(&border) as u32,
        ) == 0
    }
}

#[cfg(windows)]
fn set_transitions_disabled(window: &Window, disabled: bool) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Foundation::BOOL;
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED};
    let value: BOOL = i32::from(disabled);
    unsafe {
        DwmSetWindowAttribute(
            window.hwnd() as _,
            DWMWA_TRANSITIONS_FORCEDISABLED as u32,
            &value as *const _ as *const _,
            std::mem::size_of_val(&value) as u32,
        );
    }
}

#[cfg(windows)]
fn set_cloaked(window: &Window, cloaked: bool) -> bool {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Foundation::BOOL;
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK};
    let value: BOOL = i32::from(cloaked);
    let hr = unsafe {
        DwmSetWindowAttribute(
            window.hwnd() as _,
            DWMWA_CLOAK as u32,
            &value as *const _ as *const _,
            std::mem::size_of_val(&value) as u32,
        )
    };
    hr == 0
}

#[cfg(not(windows))]
fn set_cloaked(_window: &Window, _cloaked: bool) -> bool {
    false
}

#[cfg(windows)]
fn show_window_preserving_maximized(window: &Window, maximized: bool) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::UI::WindowsAndMessaging::{IsWindowVisible, ShowWindow, SW_SHOWMAXIMIZED};
    if maximized {
        // Calling `window.set_maximized(true)` alone is a no-op in tao when WS_MAXIMIZE is already
        // set on a hidden window (after `set_visible(false)` during uncloak or Hide/Unhide), which
        // leaves WS_VISIBLE=false permanently. `SW_SHOWMAXIMIZED` always sets both WS_VISIBLE and
        // WS_MAXIMIZE atomically.
        let hwnd = window.hwnd() as _;
        unsafe {
            ShowWindow(hwnd, SW_SHOWMAXIMIZED);
            if IsWindowVisible(hwnd) == 0 {
                window.set_visible(true);
            }
        }
    } else {
        window.set_visible(true);
    }
}

#[cfg(not(windows))]
fn show_window_preserving_maximized(window: &Window, maximized: bool) {
    window.set_visible(true);
    if maximized {
        window.set_maximized(true);
    }
}

fn canvas_background(theme: Theme) -> (u8, u8, u8, u8) {
    if theme == Theme::Dark {
        (0x10, 0x11, 0x14, 255)
    } else {
        (0xF3, 0xF1, 0xEB, 255)
    }
}

/// Pure-Rust FIPS 180-4 SHA-256 hex digest (zero external crates), used for conditional clipboard auto-clear.
#[cfg(any(windows, test))]
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9 + 63) & !63);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, &word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(word);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, delta) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(delta);
        }
    }
    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(&mut out, "{word:08x}");
    }
    out
}

#[cfg(windows)]
mod native_clipboard {
    use super::sha256_hex;
    use std::ffi::c_void;
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{compiler_fence, Ordering};
    use std::time::Duration;

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(format: u32, mem: *mut c_void) -> *mut c_void;
        fn GetClipboardData(format: u32) -> *mut c_void;
        fn RegisterClipboardFormatW(format_name: *const u16) -> u32;
        fn GetClipboardSequenceNumber() -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(flags: u32, bytes: usize) -> *mut c_void;
        fn GlobalLock(mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(mem: *mut c_void) -> i32;
        fn GlobalFree(mem: *mut c_void) -> *mut c_void;
        fn GlobalSize(mem: *mut c_void) -> usize;
    }

    struct ClipboardGuard;

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }

    fn zeroize_bytes(buf: &mut [u8]) {
        for slot in buf.iter_mut() {
            unsafe {
                std::ptr::write_volatile(slot, 0);
            }
        }
        compiler_fence(Ordering::SeqCst);
    }

    fn zeroize_u16(buf: &mut [u16]) {
        for slot in buf.iter_mut() {
            unsafe {
                std::ptr::write_volatile(slot, 0);
            }
        }
        compiler_fence(Ordering::SeqCst);
    }

    fn open_with_retry(attempts: usize, delay: Duration) -> Option<ClipboardGuard> {
        for i in 0..attempts {
            if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
                return Some(ClipboardGuard);
            }
            if i + 1 < attempts {
                std::thread::sleep(delay);
            }
        }
        None
    }

    fn set_clipboard_bytes(format: u32, bytes: &[u8]) -> bool {
        let alloc_size = bytes.len().max(1);
        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, alloc_size) };
        if hmem.is_null() {
            return false;
        }
        let dst = unsafe { GlobalLock(hmem) } as *mut u8;
        if dst.is_null() {
            unsafe {
                GlobalFree(hmem);
            }
            return false;
        }
        unsafe {
            if !bytes.is_empty() {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, bytes.len());
            } else {
                *dst = 0;
            }
            GlobalUnlock(hmem);
        }
        let placed = unsafe { SetClipboardData(format, hmem) };
        if placed.is_null() {
            unsafe {
                GlobalFree(hmem);
            }
            return false;
        }
        true
    }

    fn register_format(name: &str) -> Option<u32> {
        let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let id = unsafe { RegisterClipboardFormatW(wide.as_ptr()) };
        if id == 0 { None } else { Some(id) }
    }

    #[derive(Debug, PartialEq, Eq)]
    pub(crate) enum ClearHashSource {
        Arg(String),
        Stdin,
    }

    fn normalize_sha256_hex(raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        Some(trimmed.to_ascii_lowercase())
    }

    pub(crate) fn clear_now() -> bool {
        let Some(_guard) = open_with_retry(12, Duration::from_millis(20)) else {
            return false;
        };
        unsafe { EmptyClipboard() != 0 }
    }

    pub(crate) fn parse_write_args(args: &[String]) -> Option<(Option<u64>, bool)> {
        let mut clear_ms: Option<u64> = None;
        let mut plain = false;
        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "--plain" => plain = true,
                "--clear-ms" => {
                    let raw = args.get(i + 1)?;
                    clear_ms = Some(raw.parse::<u64>().ok()?);
                    i += 1;
                }
                other => {
                    let raw = other.strip_prefix("--clear-ms=")?;
                    clear_ms = Some(raw.parse::<u64>().ok()?);
                }
            }
            i += 1;
        }
        Some((clear_ms, plain))
    }

    pub(crate) fn parse_clear_invocation(args: &[String]) -> Option<(ClearHashSource, u64, Option<u32>)> {
        if args.len() < 2 || args.len() > 3 {
            return None;
        }
        let source = if args[0] == "--hash-stdin" {
            ClearHashSource::Stdin
        } else {
            ClearHashSource::Arg(normalize_sha256_hex(&args[0])?)
        };
        let ms = args[1].parse::<u64>().ok()?;
        let expected_seq = match args.get(2) {
            Some(raw) => Some(raw.trim().parse::<u32>().ok()?),
            None => None,
        };
        Some((source, ms, expected_seq))
    }

    #[cfg(test)]
    pub(crate) fn parse_clear_args(args: &[String]) -> Option<(String, u64, Option<u32>)> {
        let (ClearHashSource::Arg(expected), ms, seq) = parse_clear_invocation(args)? else {
            return None;
        };
        Some((expected, ms, seq))
    }

    pub(crate) fn resolve_clear_request(
        args: &[String],
        stdin_line: Option<&str>,
    ) -> Option<(String, u64, Option<u32>)> {
        let (source, ms, seq) = parse_clear_invocation(args)?;
        let hash = match source {
            ClearHashSource::Arg(h) => h,
            ClearHashSource::Stdin => {
                let first_line = stdin_line?.lines().next().unwrap_or("");
                normalize_sha256_hex(first_line)?
            }
        };
        Some((hash, ms, seq))
    }

    fn read_stdin_first_line() -> Option<String> {
        let mut buf = [0u8; 256];
        let mut total = 0usize;
        let mut stdin = std::io::stdin().lock();
        while total < buf.len() {
            match stdin.read(&mut buf[total..]) {
                Ok(0) => break,
                Ok(n) => {
                    total += n;
                    if buf[..total].contains(&b'\n') {
                        break;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    zeroize_bytes(&mut buf);
                    return None;
                }
            }
        }
        let line = std::str::from_utf8(&buf[..total])
            .ok()
            .and_then(|s| s.lines().next())
            .map(String::from);
        zeroize_bytes(&mut buf);
        line
    }

    pub(crate) fn write(args: &[String]) -> i32 {
        let Some((clear_ms, plain)) = parse_write_args(args) else {
            return 2;
        };
        let mut raw = Vec::new();
        if std::io::stdin().read_to_end(&mut raw).is_err() {
            zeroize_bytes(&mut raw);
            return 1;
        }
        let clear_hash = clear_ms.filter(|&ms| ms > 0).map(|_| sha256_hex(&raw));
        let Ok(text) = String::from_utf8(raw) else {
            return 1;
        };
        let mut utf16: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
        let mut utf8_owned = text.into_bytes();
        zeroize_bytes(&mut utf8_owned);

        let mut utf16_bytes = Vec::with_capacity(utf16.len() * 2);
        for &unit in &utf16 {
            utf16_bytes.extend_from_slice(&unit.to_le_bytes());
        }
        zeroize_u16(&mut utf16);

        let written_seq: Option<u32> = (|| -> Option<u32> {
            {
                let _guard = open_with_retry(15, Duration::from_millis(20))?;
                if unsafe { EmptyClipboard() } == 0 {
                    return None;
                }
                if !set_clipboard_bytes(CF_UNICODETEXT, &utf16_bytes) {
                    return None;
                }
                if !plain {
                    let zero_dword = 0u32.to_le_bytes();
                    for fmt_name in [
                        "ExcludeClipboardContentFromMonitorProcessing",
                        "CanIncludeInClipboardHistory",
                        "CanUploadToCloudClipboard",
                    ] {
                        let Some(fmt_id) = register_format(fmt_name) else {
                            unsafe {
                                EmptyClipboard();
                            }
                            return None;
                        };
                        if !set_clipboard_bytes(fmt_id, &zero_dword) {
                            unsafe {
                                EmptyClipboard();
                            }
                            return None;
                        }
                    }
                }
            }
            Some(unsafe { GetClipboardSequenceNumber() })
        })();
        zeroize_bytes(&mut utf16_bytes);

        let Some(seq) = written_seq else {
            if let Some(h) = clear_hash {
                let mut hb = h.into_bytes();
                zeroize_bytes(&mut hb);
            }
            return 1;
        };

        if let (Some(ms), Some(hash)) = (clear_ms.filter(|&ms| ms > 0), clear_hash) {
            if let Ok(exe) = std::env::current_exe() {
                let mut cmd = Command::new(exe);
                cmd.arg("clipboard-clear").arg("--hash-stdin").arg(ms.to_string());
                if seq != 0 {
                    cmd.arg(seq.to_string());
                }
                if let Ok(mut child) = cmd
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn()
                {
                    if let Some(mut child_stdin) = child.stdin.take() {
                        use std::io::Write;
                        let _ = child_stdin.write_all(hash.as_bytes());
                        let _ = child_stdin.write_all(b"\n");
                    }
                }
            }
            let mut hash_bytes = hash.into_bytes();
            zeroize_bytes(&mut hash_bytes);
        }
        0
    }

    pub(crate) fn clear(args: &[String]) -> i32 {
        let needs_stdin = matches!(
            parse_clear_invocation(args),
            Some((ClearHashSource::Stdin, _, _))
        );
        let mut stdin_line = if needs_stdin {
            read_stdin_first_line()
        } else {
            None
        };
        let resolved = resolve_clear_request(args, stdin_line.as_deref());
        if let Some(ref mut s) = stdin_line {
            let mut sb = std::mem::take(s).into_bytes();
            zeroize_bytes(&mut sb);
        }
        let Some((expected_str, ms, _expected_seq)) = resolved else {
            return 2;
        };
        let mut expected = expected_str.into_bytes();
        if ms > 0 {
            std::thread::sleep(Duration::from_millis(ms));
        }
        // Always inspect current CF_UNICODETEXT even if GetClipboardSequenceNumber() changed:
        // clipboard monitors / delayed-render probes can bump the sequence number without
        // replacing the copied secret, and we must still wipe it cleanly if the digest matches.
        let Some(_guard) = open_with_retry(10, Duration::from_millis(50)) else {
            zeroize_bytes(&mut expected);
            return 0;
        };
        let handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if handle.is_null() {
            zeroize_bytes(&mut expected);
            return 0;
        }
        let byte_len = unsafe { GlobalSize(handle) };
        if byte_len < 2 {
            zeroize_bytes(&mut expected);
            return 0;
        }
        let ptr = unsafe { GlobalLock(handle) } as *const u16;
        if ptr.is_null() {
            zeroize_bytes(&mut expected);
            return 0;
        }
        let max_units = byte_len / 2;
        let units = unsafe { std::slice::from_raw_parts(ptr, max_units) };
        let text_len = units.iter().position(|&u| u == 0).unwrap_or(max_units);
        let mut current_utf8 = String::from_utf16_lossy(&units[..text_len]).into_bytes();
        unsafe {
            GlobalUnlock(handle);
        }
        let mut current_hash = sha256_hex(&current_utf8).into_bytes();
        zeroize_bytes(&mut current_utf8);
        if current_hash == expected {
            unsafe {
                EmptyClipboard();
            }
        }
        zeroize_bytes(&mut current_hash);
        zeroize_bytes(&mut expected);
        0
    }
}

#[cfg(windows)]
pub(crate) fn clear_clipboard_now() -> bool {
    native_clipboard::clear_now()
}

pub(crate) const ICON_RGBA_64: &[u8] = include_bytes!("icon_64.rgba");

/// Returns the 64x64 Prism Vault squircle RGBA icon bytes embedded from `native/src/icon_64.rgba`,
/// kept in lockstep with `assets/hushkey.ico` and `assets/icon-64.png` by `scripts/generate-icon.mjs`.
fn render_icon_rgba_64() -> Vec<u8> {
    ICON_RGBA_64.to_vec()
}

/// The window and taskbar icon backed by the embedded 64x64 Prism Vault artwork.
fn icon() -> Option<Icon> {
    Icon::from_rgba(render_icon_rgba_64(), 64, 64).ok()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if matches!(args.first().map(String::as_str), Some("--version" | "-V")) {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return;
    }
    // `hello ...` is the Windows Hello helper; it prints its answer and never opens a window.
    if args.first().map(String::as_str) == Some("hello") {
        #[cfg(windows)]
        println!("{}", hello::run(&args[1..]));
        #[cfg(not(windows))]
        println!(r#"{{"status":"unavailable"}}"#);
        return;
    }
    // Lightweight Win32 clipboard helpers (zero PowerShell startup latency).
    if args.first().map(String::as_str) == Some("clipboard-write") {
        #[cfg(windows)]
        std::process::exit(native_clipboard::write(&args[1..]));
        #[cfg(not(windows))]
        std::process::exit(1);
    }
    if args.first().map(String::as_str) == Some("clipboard-clear") {
        #[cfg(windows)]
        std::process::exit(native_clipboard::clear(&args[1..]));
        #[cfg(not(windows))]
        std::process::exit(1);
    }

    let config = parse_args(&args);
    if config.stop_tray {
        #[cfg(windows)]
        std::process::exit(tray::stop_tray());
        #[cfg(not(windows))]
        std::process::exit(0);
    }
    if config.tray {
        #[cfg(windows)]
        std::process::exit(tray::run(config.cli_path.as_deref()));
        #[cfg(not(windows))]
        {
            eprintln!("hushkey-window: --tray is only supported on Windows");
            std::process::exit(1);
        }
    }
    if config.launch_ui {
        std::process::exit(launch_ui(config.cli_path.as_deref()));
    }

    let is_manager = config.resizable && !config.topmost;
    #[cfg(windows)]
    let manager_instance_mutex: Option<OwnedHandle> = if is_manager {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
        use windows_sys::Win32::System::Threading::CreateMutexW;
        let name_wide: Vec<u16> = MANAGER_INSTANCE_MUTEX_NAME.encode_utf16().chain(Some(0)).collect();
        let mutex = unsafe { CreateMutexW(std::ptr::null(), 0, name_wide.as_ptr()) };
        let already_exists = !mutex.is_null() && unsafe { GetLastError() == ERROR_ALREADY_EXISTS };
        let guard = if mutex.is_null() { None } else { Some(OwnedHandle(mutex)) };
        if already_exists {
            for attempt in 0..30 {
                if focus_existing_manager_window() {
                    break;
                }
                if attempt < 29 {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
            return;
        }
        guard
    } else {
        None
    };

    #[cfg(windows)]
    let parent_handle = match config.parent_pid {
        Some(pid) => match open_parent_for_wait(pid) {
            ParentWait::Handle(handle) => Some(handle),
            ParentWait::AlreadyExited => return,
            ParentWait::AccessDenied => None,
        },
        None => None,
    };

    #[cfg(not(windows))]
    if let Some(pid) = config.parent_pid {
        if !is_process_alive(pid) {
            return;
        }
    }

    // hushkey passes the URL on stdin so its one-time token never appears in a process listing.
    let url = config.url.or_else(|| {
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).ok()?;
        Some(line.trim().to_string()).filter(|url| !url.is_empty())
    });
    let Some(url) = url else {
        eprintln!(
            "usage: echo <url> | hushkey-window [--title <title>] [--data-dir <dir>] [--state-file <path>] [--offset <px>] [--parent-pid <pid>] [--theme <light|dark|auto>] [--no-topmost] [--resizable]"
        );
        std::process::exit(2);
    };
    if !is_allowed_loopback_url(&url) {
        eprintln!("hushkey-window: refused non-loopback URL");
        std::process::exit(2);
    }
    let initial_url = url.clone();

    let event_loop = EventLoopBuilder::<Message>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    #[cfg(windows)]
    if let Some(handle) = parent_handle {
        let parent_proxy = event_loop.create_proxy();
        std::thread::spawn(move || {
            use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
            let _guard = handle;
            unsafe {
                WaitForSingleObject(_guard.0, INFINITE);
            }
            let _ = parent_proxy.send_event(Message::Close);
        });
    }

    #[cfg(not(windows))]
    if let Some(pid) = config.parent_pid {
        let parent_proxy = event_loop.create_proxy();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(500));
            if !is_process_alive(pid) {
                let _ = parent_proxy.send_event(Message::Close);
                break;
            }
        });
    }

    let mut builder = WindowBuilder::new()
        .with_title(config.title)
        .with_decorations(false)
        .with_resizable(config.resizable)
        .with_always_on_top(config.topmost)
        .with_visible(false)
        .with_window_icon(icon())
        .with_inner_size(LogicalSize::new(440.0, 400.0));
    if config.resizable {
        builder = builder.with_min_inner_size(LogicalSize::new(MIN_RESIZABLE_WIDTH, MIN_RESIZABLE_HEIGHT));
    }
    #[cfg(windows)]
    let builder = {
        use tao::platform::windows::WindowBuilderExtWindows;
        builder.with_undecorated_shadow(true).with_taskbar_icon(icon())
    };
    let window = match builder.build(&event_loop) {
        Ok(window) => window,
        Err(err) => {
            eprintln!("hushkey-window: failed to create window: {err}");
            std::process::exit(1);
        }
    };
    #[cfg(windows)]
    if is_manager {
        use tao::platform::windows::WindowExtWindows;
        tag_manager_window(window.hwnd() as _);
    }
    let effective_theme = config.theme.unwrap_or_else(|| window.theme());
    let resizable = config.resizable;
    #[cfg(windows)]
    let has_dwm_border = {
        round_corners(&window);
        apply_dwm_chrome(&window, effective_theme, true, resizable)
    };
    #[cfg(not(windows))]
    let has_dwm_border = false;

    let mut restored_bounds = false;
    let mut pending_maximize = false;
    let mut last_normal_bounds: Option<(i32, i32, f64, f64)> = None;
    let mut last_fit: Option<(f64, f64)> = None;

    if let Some(saved) = config.state_file.as_deref().and_then(load_window_state) {
        let monitors: Vec<MonitorWorkArea> = event_loop
            .available_monitors()
            .map(|m| {
                let (left, top, width, height) = work_area(&m);
                MonitorWorkArea {
                    left,
                    top,
                    width,
                    height,
                    scale: m.scale_factor().max(0.5),
                }
            })
            .collect();
        if let Some(mon) = select_visible_monitor(&saved, &monitors) {
            let max_w = (mon.width as f64 / mon.scale - 24.0).max(MIN_RESIZABLE_WIDTH);
            let max_h = (mon.height as f64 / mon.scale - 32.0).max(MIN_RESIZABLE_HEIGHT);
            let w = saved.width.clamp(MIN_RESIZABLE_WIDTH, max_w);
            let h = saved.height.clamp(MIN_RESIZABLE_HEIGHT, max_h);
            window.set_outer_position(PhysicalPosition::new(saved.x, saved.y));
            window.set_inner_size(LogicalSize::new(w, h));
            window.set_outer_position(PhysicalPosition::new(saved.x, saved.y));
            restored_bounds = true;
            pending_maximize = saved.maximized;
            last_fit = Some((w, h));
            last_normal_bounds = Some((saved.x, saved.y, w, h));
        } else {
            // Secondary monitor unplugged or saved coordinates out of bounds: keep reasonable size and center on active monitor.
            let (raw_w, raw_h) = clamp_fit_size(&window, true, saved.width, saved.height);
            let w = raw_w.max(MIN_RESIZABLE_WIDTH);
            let h = raw_h.max(MIN_RESIZABLE_HEIGHT);
            window.set_inner_size(LogicalSize::new(w, h));
            center(&window, config.offset, true, Some((w, h)));
            restored_bounds = true;
            pending_maximize = saved.maximized;
            last_fit = Some((w, h));
            if let Ok(pos) = window.outer_position() {
                last_normal_bounds = Some((pos.x, pos.y, w, h));
            }
        }
    } else if resizable {
        // Pre-allocate the Control Center window to 1080x700 (clamped to cursor monitor work area)
        // before WebView2 initializes so there is zero 440 -> 1080 layout reflow.
        let (w, h) = clamp_fit_size(&window, true, DEFAULT_MANAGER_WIDTH, DEFAULT_MANAGER_HEIGHT);
        window.set_inner_size(LogicalSize::new(w, h));
        center(&window, config.offset, true, Some((w, h)));
        last_fit = Some((w, h));
    } else {
        // Move the hidden window onto the cursor's monitor before WebView2 initializes so
        // DPI, scale factor, and screen.availHeight match the target display from the start.
        center(&window, config.offset, true, None);
    }

    let background = canvas_background(effective_theme);
    let init_script = format!(
        "window.__hkNative = {{ restoredBounds: {}, dwmBorder: {} }};",
        restored_bounds, has_dwm_border
    );
    let mut context = WebContext::new(config.data_dir);
    let webview_builder = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(url)
        .with_background_color(background)
        .with_initialization_script(&init_script)
        .with_devtools(false)
        .with_navigation_handler(move |target| is_allowed_navigation(&initial_url, &target))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_ipc_handler(move |request| {
            if let Some(message) = parse(request.body()) {
                let _ = proxy.send_event(message);
            }
        });
    #[cfg(windows)]
    let webview_builder = {
        use wry::WebViewBuilderExtWindows;
        webview_builder
            .with_browser_accelerator_keys(false)
            .with_default_context_menus(false)
    };
    let webview = match webview_builder.build(&window) {
        Ok(webview) => webview,
        Err(err) => {
            eprintln!("hushkey-window: failed to create webview: {err}");
            std::process::exit(1);
        }
    };

    // Never reveal a blank frameless zombie window if the page fails to initialize;
    // exit non-zero so dialog.ts can cleanly fall back or surface the failure.
    let ready_deadline = Instant::now() + Duration::from_secs(15);
    let offset = config.offset;
    let state_file = config.state_file;
    let mut shown = false;
    let mut revealed = false;
    let mut cloaked = false;
    let mut hidden = false;
    let mut uncloak_at: Option<Instant> = None;
    let mut cloak_deadline: Option<Instant> = None;
    let mut pending_attention = false;
    let mut user_moved = false;
    let mut is_maximized = false;
    #[cfg(windows)]
    let mut is_focused = true;
    let mut theme_override: Option<Theme> = config.theme;

    event_loop.run(move |event, _, control_flow| {
        let _keep_alive = &webview;
        #[cfg(windows)]
        let _keep_instance_mutex = &manager_instance_mutex;
        let reveal_now = |window: &Window,
                          webview: &wry::WebView,
                          cloaked: &mut bool,
                          revealed: &mut bool,
                          is_maximized: bool,
                          uncloak_at: &mut Option<Instant>,
                          cloak_deadline: &mut Option<Instant>,
                          pending_attention: &mut bool| {
            #[cfg(windows)]
            unsafe {
                windows_sys::Win32::Graphics::Dwm::DwmFlush();
            }
            #[cfg(windows)]
            {
                use tao::platform::windows::WindowExtWindows;
                use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;
                let hwnd = window.hwnd() as _;
                let already_visible = unsafe { IsWindowVisible(hwnd) != 0 };
                let want_max = is_maximized || window.is_maximized();
                if *cloaked || !already_visible {
                    set_transitions_disabled(window, true);
                    if *cloaked {
                        let _ = set_cloaked(window, false);
                        *cloaked = false;
                    }
                    if !already_visible || (want_max && !window.is_maximized()) {
                        show_window_preserving_maximized(window, want_max);
                    }
                    set_transitions_disabled(window, false);
                }
            }
            #[cfg(not(windows))]
            if *cloaked {
                let want_max = is_maximized || window.is_maximized();
                let _ = set_cloaked(window, false);
                *cloaked = false;
                show_window_preserving_maximized(window, want_max);
            }
            *uncloak_at = None;
            *cloak_deadline = None;
            if !*revealed {
                *revealed = true;
                let _ = webview.evaluate_script("window.__hkRevealed?.()");
            }
            window.set_focus();
            if std::mem::take(pending_attention) {
                #[cfg(windows)]
                {
                    use tao::platform::windows::WindowExtWindows;
                    call_attention(window.hwnd() as _);
                }
            }
        };

        let mut exit_code: Option<i32> = None;
        match event {
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) | Event::MainEventsCleared => {
                let now = Instant::now();
                if !shown && now >= ready_deadline {
                    let _ = set_cloaked(&window, true);
                    window.set_visible(false);
                    eprintln!("hushkey-window: timed out waiting for page ready");
                    exit_code = Some(3);
                } else if shown && cloaked && uncloak_at.is_some_and(|deadline| now >= deadline) {
                    reveal_now(
                        &window,
                        &webview,
                        &mut cloaked,
                        &mut revealed,
                        is_maximized,
                        &mut uncloak_at,
                        &mut cloak_deadline,
                        &mut pending_attention,
                    );
                }
            }
            Event::UserEvent(Message::Fit(width, height)) => {
                if !restored_bounds
                    && width.is_finite()
                    && height.is_finite()
                    && width > 0.0
                    && height > 0.0
                    && !window.is_maximized()
                {
                    let (w, h) = clamp_fit_size(&window, !shown, width, height);
                    last_fit = Some((w, h));
                    window.set_inner_size(LogicalSize::new(w, h));
                    if shown && !user_moved {
                        center(&window, offset, false, last_fit);
                    }
                    if shown && cloaked && !hidden && cloak_deadline.is_some() {
                        let now = Instant::now();
                        let cap = cloak_deadline.unwrap_or(now);
                        uncloak_at = Some((now + Duration::from_millis(70)).min(cap));
                    }
                }
            }
            Event::UserEvent(Message::Ready) => {
                if !shown {
                    shown = true;
                    if !restored_bounds {
                        center(&window, offset, true, last_fit);
                    }
                    cloaked = set_cloaked(&window, true);
                    if std::mem::take(&mut pending_maximize) {
                        show_window_preserving_maximized(&window, true);
                        is_maximized = true;
                        let _ = webview.evaluate_script("window.__hkSetMaximized?.(true)");
                    } else {
                        window.set_visible(true);
                    }
                    if cloaked {
                        let now = Instant::now();
                        uncloak_at = Some(now + Duration::from_millis(90));
                        cloak_deadline = Some(now + Duration::from_millis(350));
                    } else {
                        reveal_now(
                            &window,
                            &webview,
                            &mut cloaked,
                            &mut revealed,
                            is_maximized,
                            &mut uncloak_at,
                            &mut cloak_deadline,
                            &mut pending_attention,
                        );
                    }
                }
            }
            Event::UserEvent(Message::Show) => {
                hidden = false;
                if !shown {
                    shown = true;
                    if !restored_bounds {
                        center(&window, offset, true, last_fit);
                    }
                    if std::mem::take(&mut pending_maximize) {
                        show_window_preserving_maximized(&window, true);
                        is_maximized = true;
                        let _ = webview.evaluate_script("window.__hkSetMaximized?.(true)");
                    } else {
                        window.set_visible(true);
                    }
                }
                reveal_now(
                    &window,
                    &webview,
                    &mut cloaked,
                    &mut revealed,
                    is_maximized,
                    &mut uncloak_at,
                    &mut cloak_deadline,
                    &mut pending_attention,
                );
            }
            Event::UserEvent(Message::AllowForeground) => {
                #[cfg(windows)]
                allow_any_foreground();
            }
            Event::UserEvent(Message::Hide) => {
                #[cfg(windows)]
                allow_any_foreground();
                hidden = true;
                uncloak_at = None;
                cloak_deadline = None;
                let _ = set_cloaked(&window, true);
                cloaked = true;
                window.set_visible(false);
            }
            Event::UserEvent(Message::Unhide) => {
                hidden = false;
                if !shown {
                    shown = true;
                    if !restored_bounds {
                        center(&window, offset, true, last_fit);
                    }
                }
                reveal_now(
                    &window,
                    &webview,
                    &mut cloaked,
                    &mut revealed,
                    is_maximized,
                    &mut uncloak_at,
                    &mut cloak_deadline,
                    &mut pending_attention,
                );
            }
            Event::UserEvent(Message::Attention) => {
                if cloaked || hidden {
                    pending_attention = true;
                } else {
                    #[cfg(windows)]
                    {
                        use tao::platform::windows::WindowExtWindows;
                        call_attention(window.hwnd() as _);
                    }
                }
            }
            Event::UserEvent(Message::Drag) => {
                user_moved = true;
                let _ = window.drag_window();
            }
            Event::UserEvent(Message::Minimize) => {
                window.set_minimized(true);
            }
            Event::UserEvent(Message::Maximize) => {
                let target = !window.is_maximized();
                window.set_maximized(target);
                let now_max = window.is_maximized();
                if now_max != is_maximized {
                    is_maximized = now_max;
                    let _ = webview.evaluate_script(if now_max {
                        "window.__hkSetMaximized?.(true)"
                    } else {
                        "window.__hkSetMaximized?.(false)"
                    });
                }
            }
            Event::UserEvent(Message::ThemeDark) => {
                theme_override = Some(Theme::Dark);
                #[cfg(windows)]
                {
                    let _ = apply_dwm_chrome(&window, Theme::Dark, is_focused, resizable);
                }
                let _ = webview.set_background_color(canvas_background(Theme::Dark));
            }
            Event::UserEvent(Message::ThemeLight) => {
                theme_override = Some(Theme::Light);
                #[cfg(windows)]
                {
                    let _ = apply_dwm_chrome(&window, Theme::Light, is_focused, resizable);
                }
                let _ = webview.set_background_color(canvas_background(Theme::Light));
            }
            Event::UserEvent(Message::ThemeAuto) => {
                theme_override = None;
                let current = window.theme();
                #[cfg(windows)]
                {
                    let _ = apply_dwm_chrome(&window, current, is_focused, resizable);
                }
                let _ = webview.set_background_color(canvas_background(current));
            }
            Event::WindowEvent { event: WindowEvent::ThemeChanged(theme), .. } => {
                if theme_override.is_none() {
                    #[cfg(windows)]
                    {
                        let _ = apply_dwm_chrome(&window, theme, is_focused, resizable);
                    }
                    let _ = webview.set_background_color(canvas_background(theme));
                }
            }
            Event::WindowEvent { event: WindowEvent::Focused(focused), .. } => {
                #[cfg(windows)]
                {
                    is_focused = focused;
                    let current = theme_override.unwrap_or_else(|| window.theme());
                    let _ = apply_dwm_chrome(&window, current, focused, resizable);
                }
                #[cfg(not(windows))]
                let _ = focused;
            }
            Event::WindowEvent {
                event: WindowEvent::Moved(_) | WindowEvent::Resized(_),
                ..
            } => {
                let now_max = window.is_maximized();
                if now_max != is_maximized {
                    is_maximized = now_max;
                    let _ = webview.evaluate_script(if now_max {
                        "window.__hkSetMaximized?.(true)"
                    } else {
                        "window.__hkSetMaximized?.(false)"
                    });
                }
                if shown && !hidden && !window.is_minimized() && !now_max {
                    let scale = window.scale_factor().max(0.5);
                    let inner = window.inner_size().to_logical::<f64>(scale);
                    if inner.width >= MIN_RESIZABLE_WIDTH && inner.height >= MIN_RESIZABLE_HEIGHT {
                        if let Ok(pos) = window.outer_position() {
                            last_normal_bounds = Some((pos.x, pos.y, inner.width, inner.height));
                        }
                    }
                }
            }
            Event::UserEvent(Message::Close) | Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                #[cfg(windows)]
                {
                    allow_any_foreground();
                    if is_manager {
                        use tao::platform::windows::WindowExtWindows;
                        untag_manager_window(window.hwnd() as _);
                    }
                }
                if shown {
                    if let Some(ref path) = state_file {
                        let bounds = last_normal_bounds.or_else(|| {
                            if window.is_minimized() || window.is_maximized() {
                                return None;
                            }
                            let scale = window.scale_factor().max(0.5);
                            let inner = window.inner_size().to_logical::<f64>(scale);
                            if inner.width >= MIN_RESIZABLE_WIDTH && inner.height >= MIN_RESIZABLE_HEIGHT {
                                window.outer_position().ok().map(|p| (p.x, p.y, inner.width, inner.height))
                            } else {
                                None
                            }
                        });
                        if let Some((x, y, width, height)) = bounds {
                            save_window_state(
                                path,
                                &WindowState {
                                    x,
                                    y,
                                    width,
                                    height,
                                    maximized: is_maximized,
                                },
                            );
                        }
                    }
                }
                // Take the window off the screen before anything is torn down. The page goes away
                // a moment before the window does, and a window left visible in between shows up
                // as a black or half-painted rectangle.
                let _ = set_cloaked(&window, true);
                window.set_visible(false);
                exit_code = Some(0);
            }
            _ => {}
        }

        if let Some(code) = exit_code {
            *control_flow = if code == 0 {
                ControlFlow::Exit
            } else {
                ControlFlow::ExitWithCode(code)
            };
        } else if !shown {
            *control_flow = ControlFlow::WaitUntil(ready_deadline);
        } else if let Some(deadline) = uncloak_at {
            *control_flow = ControlFlow::WaitUntil(deadline);
        } else {
            *control_flow = ControlFlow::Wait;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_loopback_urls() {
        assert!(is_allowed_loopback_url("http://127.0.0.1:12345/tok"));
        assert!(is_allowed_loopback_url("http://[::1]:12345/tok"));
        assert!(is_allowed_loopback_url("http://127.0.0.1:80"));
        assert!(!is_allowed_loopback_url("file:///C:/Windows/win.ini"));
        assert!(!is_allowed_loopback_url("https://evil.com"));
        assert!(!is_allowed_loopback_url("http://127.0.0.1.evil.com:80/"));
        assert!(!is_allowed_loopback_url("javascript:alert(1)"));
        assert!(!is_allowed_loopback_url("http://127.0.0.1:12345@evil.com/"));
        assert!(!is_allowed_loopback_url("http://127.0.0.1:0/tok"));
        assert!(!is_allowed_loopback_url("http://127.0.0.1:99999/tok"));
        assert!(!is_allowed_loopback_url("http://127.0.0.1:/tok"));
    }

    #[test]
    fn navigation_allows_only_exact_initial_url_and_hash() {
        let initial = "http://127.0.0.1:12345/tok";
        assert!(is_allowed_navigation(initial, "http://127.0.0.1:12345/tok"));
        assert!(is_allowed_navigation(initial, "http://127.0.0.1:12345/tok#sec"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/tok?tab=audit"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/tok/sub"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/tok/"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/tok2"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/other"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/tok/../other"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/tok/%2e%2e/other"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/tok/%2E/sub"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/tok%5cother"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:12345/tok%5Cother"));
        assert!(!is_allowed_navigation(initial, "http://127.0.0.1:54321/tok"));
        assert!(!is_allowed_navigation(initial, "file:///C:/secret.txt"));
        assert!(!is_allowed_navigation(initial, "https://evil.com/tok"));

        let initial_with_query = "http://127.0.0.1:12345/tok?mode=manage";
        assert!(is_allowed_navigation(
            initial_with_query,
            "http://127.0.0.1:12345/tok?mode=manage#audit"
        ));
        assert!(!is_allowed_navigation(
            initial_with_query,
            "http://127.0.0.1:12345/tok?mode=other"
        ));
        assert!(!is_allowed_navigation(initial_with_query, "http://127.0.0.1:12345/tok"));
    }

    #[test]
    fn parse_args_covers_new_and_existing_flags() {
        let args: Vec<String> = [
            "--title",
            "Hushkey",
            "--state-file",
            r"C:\Users\Alice\.hushkey\window-state.json",
            "--parent-pid",
            "4242",
            "--offset",
            "28",
            "--theme",
            "dark",
            "--no-topmost",
            "--resizable",
            "--launch-ui",
            "--cli",
            r"C:\Program Files\Hushkey\dist\src\cli.js",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let config = parse_args(&args);
        assert_eq!(config.title, "Hushkey");
        assert_eq!(
            config.state_file,
            Some(PathBuf::from(r"C:\Users\Alice\.hushkey\window-state.json"))
        );
        assert_eq!(config.parent_pid, Some(4242));
        assert_eq!(config.offset, 28);
        assert_eq!(config.theme, Some(Theme::Dark));
        assert!(!config.topmost);
        assert!(config.resizable);
        assert!(config.launch_ui);
        assert!(!config.tray);
        assert!(!config.stop_tray);
        assert_eq!(
            config.cli_path,
            Some(PathBuf::from(r"C:\Program Files\Hushkey\dist\src\cli.js"))
        );

        let tray_cfg = parse_args(&["--tray".into(), "--cli".into(), r"C:\Program Files\Hushkey\cli.js".into()]);
        assert!(tray_cfg.tray);
        assert!(!tray_cfg.stop_tray);
        assert_eq!(tray_cfg.cli_path, Some(PathBuf::from(r"C:\Program Files\Hushkey\cli.js")));

        let stop_tray_cfg = parse_args(&["--stop-tray".into()]);
        assert!(stop_tray_cfg.stop_tray);
        assert!(!stop_tray_cfg.tray);

        let light = parse_args(&["--theme".into(), "light".into()]);
        assert_eq!(light.theme, Some(Theme::Light));
        let auto = parse_args(&["--theme".into(), "dark".into(), "--theme".into(), "auto".into()]);
        assert_eq!(auto.theme, None);
        let invalid = parse_args(&["--theme".into(), "sepia".into()]);
        assert_eq!(invalid.theme, None);
    }

    #[test]
    fn canvas_background_and_dwm_colors_match_atelier_gallery_palette() {
        assert_eq!(canvas_background(Theme::Dark), (0x10, 0x11, 0x14, 255));
        assert_eq!(canvas_background(Theme::Light), (0xF3, 0xF1, 0xEB, 255));
        assert_eq!(dwm_border_colorref(Theme::Dark, true), 0x0040_3734);
        assert_eq!(dwm_border_colorref(Theme::Dark, false), 0x002B_2422);
        assert_eq!(dwm_border_colorref(Theme::Light, true), 0x00B8_C3C8);
        assert_eq!(dwm_border_colorref(Theme::Light, false), 0x00CF_D9DD);
        assert_eq!(dwm_caption_colorref(Theme::Dark, true), 0x001D_1816);
        assert_eq!(dwm_caption_colorref(Theme::Dark, false), 0x0014_1110);
        assert_eq!(dwm_caption_colorref(Theme::Light, true), 0x00DF_E7EA);
        assert_eq!(dwm_caption_colorref(Theme::Light, false), 0x00EB_F1F3);
    }

    #[test]
    fn sha256_matches_nist_test_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[cfg(windows)]
    #[test]
    fn clipboard_write_arg_parser_handles_flags() {
        assert_eq!(native_clipboard::parse_write_args(&[]), Some((None, false)));
        assert_eq!(
            native_clipboard::parse_write_args(&["--clear-ms".into(), "30000".into()]),
            Some((Some(30_000), false))
        );
        assert_eq!(
            native_clipboard::parse_write_args(&["--plain".into(), "--clear-ms=5000".into()]),
            Some((Some(5000), true))
        );
        assert_eq!(native_clipboard::parse_write_args(&["--clear-ms".into()]), None);
        assert_eq!(native_clipboard::parse_write_args(&["--clear-ms".into(), "abc".into()]), None);
        assert_eq!(native_clipboard::parse_write_args(&["--unknown".into()]), None);
    }

    #[cfg(windows)]
    #[test]
    fn clipboard_clear_arg_parser_handles_optional_seq_and_stdin_hash() {
        let valid_hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(
            native_clipboard::parse_clear_args(&[valid_hash.into(), "30000".into()]),
            Some((valid_hash.into(), 30_000, None))
        );
        assert_eq!(
            native_clipboard::parse_clear_args(&[valid_hash.to_uppercase(), "30000".into(), "42".into()]),
            Some((valid_hash.into(), 30_000, Some(42)))
        );
        assert_eq!(native_clipboard::parse_clear_args(&[valid_hash.into()]), None);
        assert_eq!(
            native_clipboard::parse_clear_args(&[valid_hash.into(), "30000".into(), "bad".into()]),
            None
        );
        assert_eq!(
            native_clipboard::parse_clear_args(&[valid_hash.into(), "30000".into(), "42".into(), "extra".into()]),
            None
        );

        // --hash-stdin mode reads SHA-256 from stdin line 1 and never puts secret hash in argv
        assert_eq!(
            native_clipboard::parse_clear_invocation(&["--hash-stdin".into(), "30000".into(), "7".into()]),
            Some((native_clipboard::ClearHashSource::Stdin, 30_000, Some(7)))
        );
        assert_eq!(
            native_clipboard::resolve_clear_request(
                &["--hash-stdin".into(), "15000".into()],
                Some(&format!("  {} \r\nextra_ignored", valid_hash.to_uppercase()))
            ),
            Some((valid_hash.into(), 15_000, None))
        );
        assert_eq!(
            native_clipboard::resolve_clear_request(&["--hash-stdin".into(), "15000".into()], None),
            None
        );
        assert_eq!(
            native_clipboard::resolve_clear_request(&["--hash-stdin".into(), "15000".into()], Some("not-a-sha256")),
            None
        );
    }

    #[test]
    fn runtime_icon_embeds_prism_vault_rgba() {
        let rgba = render_icon_rgba_64();
        assert_eq!(rgba.len(), 64 * 64 * 4);
        // All 4 outer corners outside the superellipse squircle must be completely transparent
        assert_eq!(&rgba[0..4], &[0, 0, 0, 0]);
        assert_eq!(&rgba[63 * 4..63 * 4 + 4], &[0, 0, 0, 0]);
        assert_eq!(&rgba[(63 * 64) * 4..(63 * 64) * 4 + 4], &[0, 0, 0, 0]);
        assert_eq!(&rgba[(63 * 64 + 63) * 4..(63 * 64 + 63) * 4 + 4], &[0, 0, 0, 0]);
        // Center pixel inside the squircle must be fully opaque and non-black
        let center_idx = (32 * 64 + 32) * 4;
        assert_eq!(rgba[center_idx + 3], 255);
        assert!(rgba[center_idx] > 0 || rgba[center_idx + 1] > 0 || rgba[center_idx + 2] > 0);
        // Byte-exact parity with on-disk `native/src/icon_64.rgba` and valid tao::window::Icon
        let on_disk = std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("src").join("icon_64.rgba"))
            .expect("native/src/icon_64.rgba exists");
        assert_eq!(rgba, on_disk);
        assert!(Icon::from_rgba(rgba, 64, 64).is_ok());
    }

    #[test]
    fn parse_ipc_messages() {
        assert_eq!(parse("ready"), Some(Message::Ready));
        assert_eq!(parse("show"), Some(Message::Show));
        assert_eq!(parse("hide"), Some(Message::Hide));
        assert_eq!(parse("unhide"), Some(Message::Unhide));
        assert_eq!(parse("allow-foreground"), Some(Message::AllowForeground));
        assert_eq!(parse("attention"), Some(Message::Attention));
        assert_eq!(parse("drag"), Some(Message::Drag));
        assert_eq!(parse("minimize"), Some(Message::Minimize));
        assert_eq!(parse("maximize"), Some(Message::Maximize));
        assert_eq!(parse("theme:dark"), Some(Message::ThemeDark));
        assert_eq!(parse("theme:light"), Some(Message::ThemeLight));
        assert_eq!(parse("theme:auto"), Some(Message::ThemeAuto));
        assert_eq!(parse("close"), Some(Message::Close));
        assert_eq!(parse("fit:920,660"), Some(Message::Fit(920.0, 660.0)));
        assert_eq!(parse("theme:sepia"), None);
        assert_eq!(parse("unknown"), None);
        assert_eq!(parse("fit:abc,100"), None);
    }

    #[test]
    fn window_state_json_roundtrip_and_validation() {
        let state = WindowState {
            x: -1440,
            y: 120,
            width: 980.0,
            height: 700.0,
            maximized: true,
        };
        let encoded = serialize_window_state(&state);
        assert_eq!(
            encoded,
            r#"{"x":-1440,"y":120,"width":980,"height":700,"maximized":true}"#
        );
        assert_eq!(parse_window_state(&encoded), Some(state));

        // Flexible whitespace, float sizes, and extra keys
        let pretty = r#"{
            "maximized": false,
            "height": 640.5,
            "width": 920.25,
            "y": 48,
            "x": 160,
            "extra": "ignored"
        }"#;
        assert_eq!(
            parse_window_state(pretty),
            Some(WindowState {
                x: 160,
                y: 48,
                width: 920.25,
                height: 640.5,
                maximized: false,
            })
        );

        // Reject malformed or out-of-range states
        assert_eq!(parse_window_state(""), None);
        assert_eq!(parse_window_state("{}"), None);
        assert_eq!(
            parse_window_state(r#"{"x":0,"y":0,"width":200,"height":200,"maximized":false}"#),
            None
        );
        assert_eq!(
            parse_window_state(r#"{"x":0,"y":0,"width":900,"height":600,"maximized":"yes"}"#),
            None
        );
        assert_eq!(
            parse_window_state(r#"{"x":"bad","y":0,"width":900,"height":600,"maximized":false}"#),
            None
        );
    }

    #[test]
    fn visible_monitor_selection_handles_unplugged_secondary() {
        let primary = MonitorWorkArea {
            left: 0,
            top: 0,
            width: 1920,
            height: 1040,
            scale: 1.0,
        };
        let secondary = MonitorWorkArea {
            left: 1920,
            top: 0,
            width: 2560,
            height: 1400,
            scale: 1.25,
        };

        let on_secondary = WindowState {
            x: 2100,
            y: 120,
            width: 960.0,
            height: 680.0,
            maximized: false,
        };
        assert_eq!(select_visible_monitor(&on_secondary, &[primary, secondary]), Some(secondary));
        // Secondary monitor unplugged
        assert_eq!(select_visible_monitor(&on_secondary, &[primary]), None);

        // Barely peeking by 100px (< 160px threshold) should be rejected
        let barely_visible = WindowState {
            x: 1820,
            y: 100,
            width: 960.0,
            height: 680.0,
            maximized: false,
        };
        assert_eq!(select_visible_monitor(&barely_visible, &[primary]), None);

        // Overlapping by 200x400 meets >= 160x80 threshold
        let mostly_visible = WindowState {
            x: 1720,
            y: 100,
            width: 960.0,
            height: 680.0,
            maximized: false,
        };
        assert_eq!(select_visible_monitor(&mostly_visible, &[primary]), Some(primary));
    }
}
