//! 单实例保护：防止同一用户启动多个 PromptForge 进程，同时写同一份 data/ 目录
//! （WebView IndexedDB / 快照文件）。
//! - Windows：命名互斥量（`Local\` 会话作用域），不引入新 crate，直接 FFI kernel32
//!   （与 secrets.rs 的 DPAPI 写法一致）。
//! - macOS / Linux（Unix）：临时目录下的锁文件 + `flock(LOCK_EX | LOCK_NB)` 非阻塞独占锁，
//!   不引入新 crate，直接 FFI libc 的 flock；锁随进程退出（文件描述符关闭）自动释放。

#[cfg(windows)]
mod win {
    use core::ffi::c_void;

    pub(super) type Handle = *mut c_void;

    #[link(name = "kernel32")]
    extern "system" {
        pub(super) fn CreateMutexW(
            lp_mutex_attributes: *mut c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> Handle;
        pub(super) fn GetLastError() -> u32;
        pub(super) fn CloseHandle(h_object: Handle) -> i32;
    }
}

/// 应用级单实例互斥量名称（Local\ 会话内命名空间）
#[cfg(windows)]
const APP_MUTEX_NAME: &str = "Local\\PromptForge.SingleInstance";

/// CreateMutexW 返回已有同名对象时的 GetLastError 值
#[cfg(windows)]
const ERROR_ALREADY_EXISTS: u32 = 183;

/// 尝试创建/打开命名互斥量。
/// 返回 Some(handle) 表示本进程首次创建（成功取得实例所有权）；
/// 返回 None 表示同名互斥量已存在（已有实例在运行）或创建失败。
#[cfg(windows)]
pub(crate) fn acquire_named_mutex(name: &str) -> Option<isize> {
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: wide 以 NUL 结尾且在调用期间存活；属性指针与名称指针可为 NULL/有效指针。
    let handle = unsafe { win::CreateMutexW(std::ptr::null_mut(), 0, wide.as_ptr()) };
    if handle.is_null() {
        return None;
    }
    // 必须紧跟 CreateMutexW 读取错误码，中间不能插入其它 Win32 调用
    let already_exists = unsafe { win::GetLastError() } == ERROR_ALREADY_EXISTS;
    if already_exists {
        // 已存在同名互斥量：关闭本次拿到的重复句柄，视为未取得实例
        unsafe {
            win::CloseHandle(handle);
        }
        return None;
    }
    Some(handle as isize)
}

/// 释放命名互斥量句柄（供测试与显式释放使用）
#[cfg(windows)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn release_named_mutex(handle: isize) {
    if handle != 0 {
        // SAFETY: handle 来自 acquire_named_mutex 的成功返回值，且只释放一次
        unsafe {
            win::CloseHandle(handle as *mut core::ffi::c_void);
        }
    }
}

/// 进程内单实例句柄缓存：OnceLock 保证重复调用返回同一结果且只创建一次。
#[cfg(windows)]
static APP_INSTANCE: std::sync::OnceLock<Option<isize>> = std::sync::OnceLock::new();

/// 获取应用单实例所有权：首次调用创建命名互斥量并缓存结果，后续调用直接复用。
/// 返回 false 表示已有实例在运行，调用方应直接退出。
#[cfg(windows)]
pub(crate) fn acquire_app_instance() -> bool {
    APP_INSTANCE
        .get_or_init(|| acquire_named_mutex(APP_MUTEX_NAME))
        .is_some()
}

#[cfg(unix)]
mod unix {
    use std::fs::{File, OpenOptions};
    use std::os::unix::io::AsRawFd;
    use std::path::Path;

    /// flock(2) 操作码：独占锁 + 非阻塞（Linux 与 macOS 取值一致）。
    const LOCK_EX: i32 = 2;
    const LOCK_NB: i32 = 4;

    #[link(name = "c")]
    extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }

    /// 尝试对指定路径加非阻塞独占文件锁。
    /// 成功返回持有锁的 `File`（drop 或进程退出即释放）；已被其它实例持有时返回 None。
    /// 打不开锁文件（只读临时目录/权限不足）同样返回 None，按「已有实例」fail-closed。
    pub(crate) fn try_lock_path(path: &Path) -> Option<File> {
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(path)
            .ok()?;
        // SAFETY: file 在调用期间存活，as_raw_fd 返回有效文件描述符；flock 不保留任何指针。
        let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
        if rc == 0 {
            Some(file)
        } else {
            None
        }
    }
}

#[cfg(unix)]
pub(crate) use unix::try_lock_path;

#[cfg(unix)]
extern "C" {
    fn getuid() -> u32;
}

/// 当前进程真实 uid（FFI 零新 crate，用于把共享临时目录中的锁文件按 OS 用户隔离）
#[cfg(unix)]
pub(crate) fn current_uid() -> u32 {
    // SAFETY: getuid() 是 POSIX 标准无参无副作用系统调用。
    unsafe { getuid() }
}

/// Unix 单实例锁文件名（位于系统临时目录，含 uid 按用户隔离；进程退出自动释放 flock）。
/// PM-13：原先固定名 promptforge-single-instance.lock 放在共享 /tmp，用户 A 的锁文件属主可能阻止
/// 同机用户 B 打开（flock 失败按已有实例 fail-closed 退出），加 uid 后各用户锁互不干扰。
#[cfg(unix)]
pub(crate) fn user_lock_file_name(uid: u32) -> String {
    format!("promptforge-single-instance-{}.lock", uid)
}

/// Unix 进程内单实例句柄缓存：OnceLock 持有 `File` 以维持 flock 直到进程退出。
#[cfg(unix)]
static APP_INSTANCE: std::sync::OnceLock<Option<std::fs::File>> = std::sync::OnceLock::new();

/// 获取应用单实例所有权（Unix 文件锁）：首次调用加锁并缓存结果，后续调用直接复用。
/// 返回 false 表示已有实例在运行（或锁文件不可用），调用方应直接退出。
#[cfg(unix)]
pub(crate) fn acquire_app_instance() -> bool {
    APP_INSTANCE
        .get_or_init(|| {
            try_lock_path(&std::env::temp_dir().join(user_lock_file_name(current_uid())))
        })
        .is_some()
}

/// 既非 Windows 也非 Unix 的平台暂无单实例实现，保持放行。
#[cfg(all(not(windows), not(unix)))]
pub(crate) fn acquire_app_instance() -> bool {
    true
}

#[cfg(test)]
mod n99_lock_tests {
    #[test]
    #[cfg(unix)]
    fn n99_unix_lock_filename_is_isolated_by_uid() {
        let a = super::user_lock_file_name(1000);
        let b = super::user_lock_file_name(1001);
        assert!(a.contains("1000") && b.contains("1001") && a != b);
        let uid = super::current_uid();
        assert_eq!(
            super::user_lock_file_name(uid),
            format!("promptforge-single-instance-{uid}.lock")
        );
    }
}
