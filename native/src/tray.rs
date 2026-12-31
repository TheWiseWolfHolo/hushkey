//! Native Windows System Tray host (`hushkey-window --tray` / `--stop-tray`).
//!
//! Runs a lightweight pure-Win32 message loop with a single-instance mutex, a hidden
//! top-level helper window (so `TaskbarCreated` and `WM_ENDSESSION` broadcasts are
//! received), embedded icon resource #1, and a locale-aware context menu.

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    GetLastError, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, HINSTANCE, HWND, LPARAM, LRESULT,
    POINT, WPARAM,
};
use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
    HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_SZ,
};
use windows_sys::Win32::System::Threading::{
    CreateMutexW, OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
};
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, AppendMenuW, BringWindowToTop, CreatePopupMenu, CreateWindowExW, DefWindowProcW,
    DestroyMenu, DestroyWindow, DispatchMessageW, FindWindowExW, GetCursorPos, GetMessageW, GetSystemMetrics,
    GetWindowLongPtrW, GetWindowThreadProcessId, IsIconic, IsWindow, LoadIconW, LoadImageW, PostMessageW,
    PostQuitMessage, RegisterClassExW, RegisterWindowMessageW, SetForegroundWindow, SetMenuDefaultItem,
    SetProcessDPIAware, SetWindowLongPtrW, ShowWindow, TrackPopupMenuEx, TranslateMessage, UnregisterClassW,
    GWLP_USERDATA, HICON, IMAGE_ICON, LR_DEFAULTCOLOR, LR_SHARED, MF_CHECKED, MF_SEPARATOR, MF_STRING, MF_UNCHECKED,
    MSG, SM_CXSMICON, SM_CYSMICON, SW_RESTORE, SW_SHOW, TPM_NONOTIFY, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_APP,
    WM_CLOSE, WM_CONTEXTMENU, WM_DESTROY, WM_ENDSESSION, WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_NULL,
    WM_QUERYENDSESSION, WM_RBUTTONUP, WNDCLASSEXW, WS_EX_TOOLWINDOW, WS_POPUP,
};

const TRAY_MUTEX_NAME: &str = "Local\\HushkeyTrayHost";
const TRAY_CLASS_NAME: &str = "HushkeyTrayHostWnd";
const TRAY_WINDOW_TITLE: &str = "HushkeyTrayHost";
const TRAY_TOOLTIP: &str = "Hushkey";
const TRAY_ICON_ID: u32 = 1;
const WM_TRAY_ICON: u32 = WM_APP + 1;

const CMD_OPEN_UI: u32 = 1001;
const CMD_TOGGLE_AUTOSTART: u32 = 1002;
const CMD_EXIT_TRAY: u32 = 1003;

const RUN_REG_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_REG_VALUE_NAME: &str = "Hushkey";
const STOP_TRAY_TIMEOUT: Duration = Duration::from_millis(600);
const CLICK_DEBOUNCE_MS: u64 = 450;
const ASFW_ANY: u32 = u32::MAX;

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

fn is_chinese_ui_locale() -> bool {
    (unsafe { GetUserDefaultUILanguage() } & 0x00FF) == 0x0004
}

/// Formats the Windows Run registry command line for silent tray autostart.
pub fn autostart_command(exe_path: &Path) -> String {
    format!("\"{}\" --tray", exe_path.display())
}

fn matches_autostart_value(reg_value: &str, exe_path: &Path) -> bool {
    let trimmed = reg_value.trim_matches(|c: char| c == '\0' || c.is_whitespace());
    if trimmed.is_empty() {
        return false;
    }
    let quoted = autostart_command(exe_path);
    if trimmed.eq_ignore_ascii_case(&quoted) {
        return true;
    }
    let unquoted = format!("{} --tray", exe_path.display());
    trimmed.eq_ignore_ascii_case(&unquoted)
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

fn set_autostart_enabled(exe_path: &Path, enable: bool) -> bool {
    let subkey = wide(RUN_REG_SUBKEY);
    let value_name = wide(RUN_REG_VALUE_NAME);
    let mut hkey: HKEY = std::ptr::null_mut();

    if enable {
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
        let cmd_wide = wide(&autostart_command(exe_path));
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

fn enable_dpi_awareness() {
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

fn load_tray_icon(hinstance: HINSTANCE) -> HICON {
    let cx = unsafe { GetSystemMetrics(SM_CXSMICON) }.max(16);
    let cy = unsafe { GetSystemMetrics(SM_CYSMICON) }.max(16);
    let icon_res = make_int_resource(1);
    let icon = unsafe {
        LoadImageW(
            hinstance,
            icon_res,
            IMAGE_ICON,
            cx,
            cy,
            LR_DEFAULTCOLOR | LR_SHARED,
        )
    };
    if !icon.is_null() {
        return icon;
    }
    unsafe { LoadIconW(hinstance, icon_res) }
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

struct TrayState {
    cli_path: Option<PathBuf>,
    exe_path: PathBuf,
    icon: HICON,
    taskbar_created_msg: u32,
    started_at: Instant,
    last_left_click_ms: AtomicU64,
    icon_added: AtomicBool,
    menu_open: AtomicBool,
    launching_ui: Arc<AtomicBool>,
}

impl TrayState {
    fn notify_icon_data(&self, hwnd: HWND) -> NOTIFYICONDATAW {
        let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd;
        nid.uID = TRAY_ICON_ID;
        nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
        nid.uCallbackMessage = WM_TRAY_ICON;
        nid.hIcon = self.icon;
        for (slot, unit) in nid.szTip.iter_mut().zip(TRAY_TOOLTIP.encode_utf16()) {
            *slot = unit;
        }
        nid
    }

    fn add_icon(&self, hwnd: HWND) -> bool {
        let nid = self.notify_icon_data(hwnd);
        let ok = unsafe { Shell_NotifyIconW(NIM_ADD, &nid) != 0 };
        if ok {
            self.icon_added.store(true, Ordering::Release);
        }
        ok
    }

    fn remove_icon(&self, hwnd: HWND) {
        if !self.icon_added.swap(false, Ordering::AcqRel) {
            return;
        }
        let nid = self.notify_icon_data(hwnd);
        unsafe {
            Shell_NotifyIconW(NIM_DELETE, &nid);
        }
    }

    fn activate_or_launch_ui(&self, tray_hwnd: HWND) {
        // Claim foreground rights on the tray UI thread while handling the user's click,
        // so Windows allows focusing an existing Control Center or newly launched window.
        unsafe {
            SetForegroundWindow(tray_hwnd);
        }

        let target_hwnd = crate::find_existing_manager_window();
        if !target_hwnd.is_null() {
            let mut target_pid: u32 = 0;
            unsafe {
                GetWindowThreadProcessId(target_hwnd, &mut target_pid);
                if target_pid != 0 {
                    AllowSetForegroundWindow(target_pid);
                }
                if IsIconic(target_hwnd) != 0 {
                    ShowWindow(target_hwnd, SW_RESTORE);
                } else {
                    ShowWindow(target_hwnd, SW_SHOW);
                }
                BringWindowToTop(target_hwnd);
                SetForegroundWindow(target_hwnd);
            }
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

    fn show_context_menu(&self, hwnd: HWND) {
        if self
            .menu_open
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let _menu_guard = AtomicFlagGuard(&self.menu_open);

        let menu = unsafe { CreatePopupMenu() };
        if menu.is_null() {
            return;
        }

        let is_zh = is_chinese_ui_locale();
        let open_label = wide(if is_zh {
            "打开 Hushkey 控制中心"
        } else {
            "Open Hushkey Control Center"
        });
        let autostart_label = wide(if is_zh {
            "开机静默自启"
        } else {
            "Start silently at sign-in"
        });
        let exit_label = wide(if is_zh { "退出托盘" } else { "Exit Tray" });
        let autostart_on = is_autostart_enabled(&self.exe_path);

        unsafe {
            AppendMenuW(menu, MF_STRING, CMD_OPEN_UI as usize, open_label.as_ptr());
            SetMenuDefaultItem(menu, CMD_OPEN_UI, 0);
            AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            let autostart_flags = MF_STRING | if autostart_on { MF_CHECKED } else { MF_UNCHECKED };
            AppendMenuW(menu, autostart_flags, CMD_TOGGLE_AUTOSTART as usize, autostart_label.as_ptr());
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
            DestroyMenu(menu);
        }

        match chosen {
            CMD_OPEN_UI => self.activate_or_launch_ui(hwnd),
            CMD_TOGGLE_AUTOSTART => {
                let _ = set_autostart_enabled(&self.exe_path, !autostart_on);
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
            state.icon_added.store(false, Ordering::Release);
            let _ = state.add_icon(hwnd);
            return 0;
        }
        match msg {
            WM_TRAY_ICON => {
                let event = (lparam as u32) & 0xFFFF;
                match event {
                    WM_LBUTTONUP | WM_LBUTTONDBLCLK => state.handle_left_click(hwnd),
                    WM_RBUTTONUP | WM_CONTEXTMENU => state.show_context_menu(hwnd),
                    _ => {}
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
                    PostQuitMessage(0);
                }
                return 0;
            }
            WM_DESTROY => {
                state.remove_icon(hwnd);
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

    // Create a hidden top-level WS_POPUP window (NOT HWND_MESSAGE) so TaskbarCreated
    // and WM_ENDSESSION broadcast messages are delivered when Explorer restarts or logs off.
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

    let taskbar_created_wide = wide("TaskbarCreated");
    let taskbar_created_msg = unsafe { RegisterWindowMessageW(taskbar_created_wide.as_ptr()) };
    let icon = load_tray_icon(hinstance);

    let state = Box::new(TrayState {
        cli_path: cli_path.map(Path::to_path_buf),
        exe_path,
        icon,
        taskbar_created_msg,
        started_at: Instant::now(),
        last_left_click_ms: AtomicU64::new(u64::MAX),
        icon_added: AtomicBool::new(false),
        menu_open: AtomicBool::new(false),
        launching_ui: Arc::new(AtomicBool::new(false)),
    });

    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, (&*state as *const TrayState) as isize);
    }

    if !state.add_icon(hwnd) {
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
    fn autostart_command_quotes_exe_path_with_tray_flag() {
        let exe = Path::new(r"C:\Program Files\Hushkey\bin\hushkey-window.exe");
        assert_eq!(
            autostart_command(exe),
            r#""C:\Program Files\Hushkey\bin\hushkey-window.exe" --tray"#
        );
    }

    #[test]
    fn matches_autostart_value_checks_exe_and_tray_flag() {
        let exe = Path::new(r"C:\Program Files\Hushkey\bin\hushkey-window.exe");
        assert!(matches_autostart_value(
            r#""C:\Program Files\Hushkey\bin\hushkey-window.exe" --tray"#,
            exe
        ));
        assert!(matches_autostart_value(
            "  \"c:\\program files\\hushkey\\bin\\hushkey-window.exe\" --tray\0 ",
            exe
        ));
        assert!(matches_autostart_value(
            r"C:\Program Files\Hushkey\bin\hushkey-window.exe --tray",
            exe
        ));
        assert!(!matches_autostart_value(
            r#""C:\Program Files\Hushkey\bin\hushkey-window.exe" --launch-ui"#,
            exe
        ));
        assert!(!matches_autostart_value(
            r#""C:\Other\hushkey-window.exe" --tray"#,
            exe
        ));
        assert!(!matches_autostart_value("", exe));
    }

    #[test]
    fn autostart_reg_type_accepts_sz_and_expand_sz() {
        use windows_sys::Win32::System::Registry::REG_DWORD;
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
}
