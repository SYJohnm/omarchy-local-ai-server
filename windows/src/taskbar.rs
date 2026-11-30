//! Keeping the sheet out of the taskbar. It stays up until it is put away, which would
//! otherwise earn it a button of its own - but it is a flyout belonging to the tray
//! icon, not a window of its own, and it has no titlebar to put a name in. A tool
//! window is the Windows way to say that: no taskbar button, and no Alt-Tab entry.

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, SetWindowLongPtrW, ShowWindow, GWL_EXSTYLE, SW_HIDE, SW_SHOWNA,
    WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
};

fn hwnd_of(window: &gpui::Window) -> Option<HWND> {
    // gpui has a window_handle() of its own, so this one is named in full
    let handle = HasWindowHandle::window_handle(window).ok()?;
    match handle.as_raw() {
        RawWindowHandle::Win32(w) => Some(w.hwnd.get() as HWND),
        _ => None,
    }
}

pub fn keep_out_of_taskbar(window: &gpui::Window) {
    let Some(hwnd) = hwnd_of(window) else { return };
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let want = (ex & !(WS_EX_APPWINDOW as isize)) | WS_EX_TOOLWINDOW as isize;
        if ex != want {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
            // the flag is read when the window is shown, so show it again
            ShowWindow(hwnd, SW_HIDE);
            ShowWindow(hwnd, SW_SHOWNA);
        }
    }
}
