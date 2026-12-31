//! Windows 原生「是/否」确认框共享实现（M-030：消除 net_guard 与 secret_vault 整段 FFI/常量复制）。
//! 固定默认按钮为「否」（MB_DEFBUTTON2）、置顶与前台激活，用户误触回车不会放行。

/// 弹出默认按钮为「否」的 Yes/No 警告确认框；仅当用户显式点击「是」时返回 true。
#[cfg(windows)]
pub(crate) fn message_box_yesno_default_no(text: &str, caption: &str) -> bool {
    use std::ffi::c_void;

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut c_void,
            lp_text: *const u16,
            lp_caption: *const u16,
            u_type: u32,
        ) -> i32;
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    const MB_YESNO: u32 = 0x4;
    const MB_ICONWARNING: u32 = 0x30;
    const MB_DEFBUTTON2: u32 = 0x100;
    const MB_TOPMOST: u32 = 0x40000;
    const MB_SETFOREGROUND: u32 = 0x10000;
    const IDYES: i32 = 6;

    let text_w = wide(text);
    let cap_w = wide(caption);
    let r = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text_w.as_ptr(),
            cap_w.as_ptr(),
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 | MB_TOPMOST | MB_SETFOREGROUND,
        )
    };
    r == IDYES
}
