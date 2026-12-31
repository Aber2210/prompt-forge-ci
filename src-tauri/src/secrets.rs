/// 绿色版（免安装）数据目录：跟随可执行文件，落在 exe 同级的 `data/`。
///
/// 默认行为是 Tauri 在 Windows 上强制把 WebView2 用户数据目录设到
/// `%LOCALAPPDATA%\<identifier>\`，也就是写进 C 盘，拷走 exe 数据不会跟着走。
/// 这里改成跟随程序，整个文件夹拷到 U 盘就能带着数据跑。
///
/// 返回 `None` 表示当前位置不可写（例如 exe 在只读目录 / Program Files），
/// 这时不指定目录，交回 Tauri 用默认位置，保证应用仍然可用。
// 进程内数据根单次解析缓存（N108）：Windows 下便携探测需要写临时探针文件，若每次调用都重探，
// 并发线程会因探针文件共享冲突偶发返回 None 回落标准目录，导致同进程分裂成「便携 data/ + 标准目录」两个数据根。
// OnceLock 自 Rust 1.70 稳定（符合 MSRV 1.77.2），保证全进程所有线程共享同一个解析结果。
static PORTABLE_DATA_DIR_CACHE: std::sync::OnceLock<Option<std::path::PathBuf>> =
    std::sync::OnceLock::new();
static APP_DATA_DIR_CACHE: std::sync::OnceLock<Option<std::path::PathBuf>> =
    std::sync::OnceLock::new();

fn resolve_portable_data_dir_uncached() -> Option<std::path::PathBuf> {
    // PM-13：便携 data/ 策略仅限 Windows（Windows 目录结构可随目录拷贝）。
    // macOS 的 current_exe 在 PromptForge.app/Contents/MacOS/ 下，写同级 data/ 会写进 .app 包内，
    // 破坏 codesign 封缄并在 Tauri 更新整包替换 .app 时丢库；Linux 同样统一走标准数据目录。
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().ok()?;
        let base = exe.parent()?;
        let dir = base.join("data");

        std::fs::create_dir_all(&dir).ok()?;

        // 可写性探测：别在只读位置硬写一个跑不起来的目录
        // 探针文件名带 PID：跨进程并发探测同一 data/ 目录也不互踩同一文件句柄
        let probe = dir.join(format!(".write-probe-{}", std::process::id()));
        std::fs::write(&probe, b"1").ok()?;
        let _ = std::fs::remove_file(&probe);

        Some(dir)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

pub(crate) fn portable_data_dir() -> Option<std::path::PathBuf> {
    PORTABLE_DATA_DIR_CACHE
        .get_or_init(resolve_portable_data_dir_uncached)
        .clone()
}

/// 纯函数：按目标 OS 与候选环境路径解析平台标准数据目录（便于跨平台单测，不依赖运行宿主 OS）。
/// - Windows：%LOCALAPPDATA%\com.promptforge.desktop（与原非便携 vault 回落路径完全一致，已有凭据不丢）；
/// - macOS：~/Library/Application Support/com.promptforge.desktop；
/// - Linux / 其它 Unix：$XDG_DATA_HOME/com.promptforge.desktop 或 ~/.local/share/com.promptforge.desktop。
pub(crate) fn resolve_platform_data_dir(
    os_name: &str,
    local_appdata: Option<&std::path::Path>,
    xdg_data_home: Option<&std::path::Path>,
    home: Option<&std::path::Path>,
) -> Option<std::path::PathBuf> {
    if os_name == "windows" {
        if let Some(la) = local_appdata.filter(|p| !p.as_os_str().is_empty()) {
            return Some(la.join("com.promptforge.desktop"));
        }
        if let Some(h) = home.filter(|p| !p.as_os_str().is_empty()) {
            return Some(
                h.join("AppData")
                    .join("Local")
                    .join("com.promptforge.desktop"),
            );
        }
        return None;
    }
    let home_ok = home.filter(|p| !p.as_os_str().is_empty());
    if os_name == "macos" {
        return home_ok.map(|h| {
            h.join("Library")
                .join("Application Support")
                .join("com.promptforge.desktop")
        });
    }
    if let Some(x) = xdg_data_home.filter(|p| !p.as_os_str().is_empty()) {
        return Some(x.join("com.promptforge.desktop"));
    }
    home_ok.map(|h| {
        h.join(".local")
            .join("share")
            .join("com.promptforge.desktop")
    })
}

/// 平台标准数据根目录（创建目录确保可写后返回）。
pub(crate) fn platform_standard_data_dir() -> Option<std::path::PathBuf> {
    let la = std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from);
    let xdg = std::env::var_os("XDG_DATA_HOME").map(std::path::PathBuf::from);
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    let os = std::env::consts::OS;
    let dir = resolve_platform_data_dir(os, la.as_deref(), xdg.as_deref(), home.as_deref())?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// 全模块统一的「应用数据根目录」（QA-07 / PM-13 / PM-30）：
/// - Windows 优先便携 exe 同级 data/；只读不可写时回落平台标准目录（与 vault 原回落路径一致）；
/// - macOS/Linux 直接使用平台标准数据目录，绝不写 .app 或可执行文件目录。
///
/// WebView data_directory、凭据 vault secrets.json、流式下载 downloads/、拼接 exports/、crash.log 全部共用此根，
/// 彻底消除原先「WebView 一套、vault 一套、流式/拼接报错」的三向分裂。
pub(crate) fn app_data_dir() -> Option<std::path::PathBuf> {
    APP_DATA_DIR_CACHE
        .get_or_init(|| portable_data_dir().or_else(platform_standard_data_dir))
        .clone()
}

/// 崩溃日志脱敏：不作为安全边界，只避免明显凭据被原样写进本地 crash.log。
/// 覆盖 `key=value` / `key: value` 与 URL 里的 userinfo 两种最常见形态。
pub(crate) fn redact_secrets(input: &str) -> String {
    const KEYS: [&str; 8] = [
        "password=",
        "password:",
        "pass=",
        "token=",
        "token:",
        "authorization:",
        "x-api-key:",
        "secret=",
    ];
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    loop {
        let lower = rest.to_ascii_lowercase();
        let hit = KEYS
            .iter()
            .filter_map(|k| lower.find(k).map(|i| (i, *k)))
            .min_by_key(|(i, _)| *i);
        match hit {
            Some((i, k)) => {
                out.push_str(&rest[..i + k.len()]);
                let after = &rest[i + k.len()..];
                // 值前面可能有空格（`password: x`）：先原样保留空白，再从第一个非空白字符开始吃掉值
                let lead = after.len() - after.trim_start().len();
                out.push_str(&after[..lead]);
                let body = &after[lead..];
                let end = body
                    .find(|c: char| c.is_whitespace() || c == '&' || c == ',' || c == '}')
                    .unwrap_or(body.len());
                out.push_str("[REDACTED]");
                rest = &body[end..];
            }
            None => {
                out.push_str(rest);
                break;
            }
        }
    }

    // URL userinfo：scheme://user:pass@host → scheme://[REDACTED]@host
    let mut final_out = String::with_capacity(out.len());
    for part in out.split_inclusive(char::is_whitespace) {
        let body = part.trim_end_matches(char::is_whitespace);
        let tail = &part[body.len()..];
        let redacted = body.find("://").and_then(|i| {
            let rest = &body[i + 3..];
            rest.rfind('@').map(|at| {
                let mut s = String::new();
                s.push_str(&body[..i + 3]);
                s.push_str("[REDACTED]@");
                s.push_str(&rest[at + 1..]);
                s
            })
        });
        match redacted {
            Some(s) => {
                final_out.push_str(&s);
                final_out.push_str(tail);
            }
            None => final_out.push_str(part),
        }
    }
    final_out
}

/* ---------------- 凭据密封（旧格式 / DPAPI 原语） ----------------
 * 所有落盘凭据（WebDAV 密码与请求头、Provider token、源订阅 headers、同步口令）已统一
 * 由 secret_vault.rs 管理，不再向前端暴露 pf_protect / pf_unprotect 命令。
 * 本模块只保留：
 *   - DPAPI 加解密原语（vault 内部密封与新写入用 DPAPI 保护明文）；
 *   - hex 编解码；`dpapi::unprotect` 仅由 vault 内部迁移旧 `enc:v1:` 密文时调用；
 *   - 数据目录与崩溃日志脱敏工具。
 * 桌面端用 Windows DPAPI 加密后落盘：DPAPI 绑定当前用户账户——把绿色版 data/ 目录
 * 拷到别的设备无法解密。非 Windows 平台返回 Err，前端不启用 vault 并保持明文降级披露。
 * 威胁模型：DPAPI 只防「离线拷贝 data/ 目录到其他设备/账户」，不防同一 WebView
 * 上下文内的代码注入（真正缓解见 docs/CREDENTIALS.md）。
 * 注意用 // 行注释：块注释里出现 URL/星号组合容易踩嵌套注释。
 */

pub(crate) fn hex_encode(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub(crate) fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    if s.len() % 2 != 0 {
        return Err("密文 hex 长度非法".to_string());
    }
    // 先确认全为 ASCII 十六进制字符：&str 按字节下标切片时，若含多字节 UTF-8
    // 会切在非字符边界上直接 panic（release 为 panic=abort，等于整应用崩溃）。
    if !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("密文 hex 含非法字符".to_string());
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| format!("密文 hex 非法：{e}")))
        .collect()
}

#[cfg(windows)]
pub(crate) mod dpapi {
    use core::ffi::c_void;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            pdatain: *const DataBlob,
            szdatadescr: *const u16,
            poptionalentropy: *const c_void,
            pvreserved: *const c_void,
            ppromptstruct: *const c_void,
            dwflags: u32,
            pdataout: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            pdatain: *const DataBlob,
            ppszdatadescr: *mut *mut u16,
            poptionalentropy: *const c_void,
            pvreserved: *const c_void,
            ppromptstruct: *const c_void,
            dwflags: u32,
            pdataout: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(hmem: *mut c_void) -> *mut c_void;
    }

    // 输出 blob 由 DPAPI 用 LocalAlloc 分配，拷走后必须 LocalFree，
    // 否则每次密封泄一块堆内存。
    // 空指针/零长度不调用 from_raw_parts（安全前提），LocalFree 允许 NULL。
    fn take_blob(b: &DataBlob) -> Vec<u8> {
        if b.pb_data.is_null() || b.cb_data == 0 {
            unsafe { LocalFree(b.pb_data as *mut c_void) };
            return Vec::new();
        }
        let out = unsafe { std::slice::from_raw_parts(b.pb_data, b.cb_data as usize) }.to_vec();
        unsafe { LocalFree(b.pb_data as *mut c_void) };
        out
    }

    fn checked_len(len: usize) -> Result<u32, String> {
        u32::try_from(len).map_err(|_| "凭据数据过大，超出 DPAPI 长度上限".to_string())
    }

    pub(crate) fn protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let cb = checked_len(plaintext.len())?;
        let in_blob = DataBlob {
            cb_data: cb,
            pb_data: plaintext.as_ptr() as *mut u8,
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            return Err("DPAPI 加密失败".to_string());
        }
        Ok(take_blob(&out_blob))
    }

    pub(crate) fn unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
        let cb = checked_len(cipher.len())?;
        let in_blob = DataBlob {
            cb_data: cb,
            pb_data: cipher.as_ptr() as *mut u8,
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            return Err("DPAPI 解密失败（凭据可能来自其他设备/用户账户）".to_string());
        }
        Ok(take_blob(&out_blob))
    }
}

#[cfg(not(windows))]
pub(crate) mod dpapi {
    pub(crate) fn protect(_plaintext: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前平台不支持凭据加密".to_string())
    }
    pub(crate) fn unprotect(_cipher: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前平台不支持凭据加密".to_string())
    }
}

#[cfg(test)]
mod n108_data_dir_concurrency_tests {
    use std::sync::{Arc, Barrier};

    #[test]
    fn n108_concurrent_app_data_dir_returns_single_root() {
        // 32 线程 Barrier 同步后并发解析数据目录：旧实现每次写固定名 .write-probe 做可写探测，
        // Windows 并发打开同一文件触发共享冲突（ERROR_SHARING_VIOLATION）后 .ok()? 返回 None 回落标准目录，
        // 导致同进程并发调用得到「便携 data/」与「标准目录」两个不同根（QA-07 数据根分裂）。
        let threads = 32;
        let rounds = 40;
        let barrier = Arc::new(Barrier::new(threads));
        let mut handles = Vec::new();
        for _ in 0..threads {
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                let mut seen = std::collections::HashSet::new();
                for _ in 0..rounds {
                    let d = super::app_data_dir().expect("app_data_dir should resolve");
                    seen.insert(d);
                }
                seen
            }));
        }
        let mut all = std::collections::HashSet::new();
        for h in handles {
            for d in h.join().unwrap() {
                all.insert(d);
            }
        }
        assert_eq!(
            all.len(),
            1,
            "同一进程内并发 app_data_dir() 返回了多个不同数据根: {all:?}"
        );
    }

    #[test]
    fn n108_pf_data_dir_info_path_matches_app_data_dir_concurrently() {
        let threads = 16;
        let barrier = Arc::new(Barrier::new(threads));
        let mut handles = Vec::new();
        for _ in 0..threads {
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                for _ in 0..30 {
                    let d = super::app_data_dir().unwrap();
                    let info = crate::pf_data_dir_info();
                    let p = info.get("path").and_then(|v| v.as_str()).unwrap_or("");
                    assert_eq!(
                        p,
                        d.to_string_lossy().as_ref(),
                        "同一线程相邻两次解析 path 不一致"
                    );
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
    }
}
