/// 绿色版（免安装）数据目录：跟随可执行文件，落在 exe 同级的 `data/`。
///
/// 默认行为是 Tauri 在 Windows 上强制把 WebView2 用户数据目录设到
/// `%LOCALAPPDATA%\<identifier>\`，也就是写进 C 盘，拷走 exe 数据不会跟着走。
/// 这里改成跟随程序，整个文件夹拷到 U 盘就能带着数据跑。
///
/// 返回 `None` 表示当前位置不可写（例如 exe 在只读目录 / Program Files），
/// 这时不指定目录，交回 Tauri 用默认位置，保证应用仍然可用。
pub(crate) fn portable_data_dir() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let base = exe.parent()?;
    let dir = base.join("data");

    std::fs::create_dir_all(&dir).ok()?;

    // 可写性探测：别在只读位置硬写一个跑不起来的目录
    let probe = dir.join(".write-probe");
    std::fs::write(&probe, b"1").ok()?;
    let _ = std::fs::remove_file(&probe);

    Some(dir)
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
