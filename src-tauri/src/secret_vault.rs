//! 桌面端安全凭据库（B1）：WebDAV 密码/自定义头、Provider token、源订阅 headers、
//! 同步口令。
//!
//! 目标：已保存的凭据不再以可解封密文的形式交给 WebView，也不由前端读取明文。
//! 凭据由本模块用 Windows DPAPI 加密后落在 `data/secrets.json`，每条记录与
//! 「来源（scheme + host + port）」以及类型（basic / bearer / headers / passphrase）
//! 绑定。`pf_fetch` 只在请求目标与绑定来源完全一致时，才在 Rust 内解封并注入对应
//! 请求头；重定向的每一跳都会重新判断，绝不把凭据带到其它主机。同步口令（passphrase）
//! 不绑定任何主机（origin 固定为 `local`），只用于 Rust 内 PBKDF2/HMAC-SHA256
//! 签名与验签，绝不经 `pf_fetch` 注入、也不会返回前端。
//!
//! 兼容：升级用户 IndexedDB 里已有的 `enc:v1:<hex>`（旧 `pf_protect` 生成的
//! DPAPI 密文）通过 `pf_vault_import_legacy` 在 Rust 内部解封、重封入本库，
//! 明文不经过前端；`plain:v1:` 与更早的明文由前端读入后调用 `pf_vault_set`
//! 注册并擦除旧存储。
//!
//! 威胁边界：
//! - DPAPI 只防离线拷贝/其他系统用户；同用户恶意进程仍可读进程内存。
//! - 同源脚本仍可把已保存凭据当「能力」使用（对绑定来源发起请求），只是不再
//!   能读取明文；无法把它改绑到其他主机（改绑只接受新明文 `pf_vault_set`，
//!   旧密文迁移 `pf_vault_import_legacy` 换绑必须经原生确认，默认拒绝）。
//! - 非 Windows 平台 DPAPI 不可用，前端不启用本库并保持原有明文降级路径。

use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use sha2::{Digest, Sha256};

use crate::net_guard::sanitize_allowed_host;
use crate::secrets::{app_data_dir, dpapi, hex_decode, hex_encode};

const VAULT_FILE: &str = "secrets.json";
const VAULT_VERSION: u8 = 1;
/// 上限覆盖多 Provider + 多源订阅 + WebDAV + 同步口令（每条很小）。
const MAX_ENTRIES: usize = 128;
const MAX_SECRET_BYTES: usize = 8 * 1024;
const MAX_SEALED_HEX_BYTES: usize = 64 * 1024;
const MAX_LEGACY_CIPHER_BYTES: usize = 64 * 1024;
const MAX_VAULT_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_AUTH_REFS: usize = 4;
const MAX_HEADER_ENTRIES: usize = 64;

/// `mode = passphrase` 的凭据不绑定任何主机，统一使用该来源标识（与前端 LOCAL_ORIGIN 一致）。
const LOCAL_ORIGIN: &str = "local";
const LOCAL_SCHEME: &str = "local";
const LOCAL_HOST: &str = "local";

/// 同步口令派生参数：必须与 `src/lib/syncauth.ts` 完全一致
/// （PBKDF2-HMAC-SHA256, 120_000 次, dkLen = 32 字节, salt 随包传输）。
const SYNC_PBKDF2_ITERATIONS: u32 = 120_000;
const SHA256_BLOCK: usize = 64;
const SYNC_KEY_LEN: usize = 32;
const SYNC_SIG_LEN: usize = 32;
const MAX_SALT_BYTES: usize = 1024;
const MAX_HMAC_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;

/// 凭据绑定的来源：协议 + 归一化主机 + 生效端口（默认端口已折算）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SecretBinding {
    pub(crate) scheme: String,
    pub(crate) host: String,
    pub(crate) port: u16,
}

impl SecretBinding {
    fn local() -> Self {
        Self {
            scheme: LOCAL_SCHEME.to_string(),
            host: LOCAL_HOST.to_string(),
            port: 0,
        }
    }

    fn is_local(&self) -> bool {
        self.scheme == LOCAL_SCHEME && self.host == LOCAL_HOST && self.port == 0
    }

    pub(crate) fn origin(&self) -> String {
        if self.is_local() {
            LOCAL_ORIGIN.to_string()
        } else {
            format!("{}://{}:{}", self.scheme, self.host, self.port)
        }
    }

    /// 请求 URL 是否与绑定来源完全一致（协议、主机、端口三者都得匹配）。
    /// 主机按 net_guard 规则归一化（小写、去尾点、IPv6 保留方括号）。
    /// 非主机绑定的口令条目永不匹配任何 URL。
    pub(crate) fn matches_url(&self, url: &reqwest::Url) -> bool {
        if self.is_local() {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        let Some(host) = sanitize_allowed_host(host) else {
            return false;
        };
        url.scheme().eq_ignore_ascii_case(&self.scheme)
            && host == self.host
            && url.port_or_known_default() == Some(self.port)
    }
}

/// 解析并校验前端传来的「来源」字符串（`scheme://host[:port]`）。
/// 只接受来源：拒绝通配符、路径、查询、片段、userinfo、非 http(s)。
pub(crate) fn parse_binding(origin: &str) -> Result<SecretBinding, String> {
    let raw = origin.trim();
    if raw.is_empty() {
        return Err("凭据绑定地址不能为空".to_string());
    }
    let url = reqwest::Url::parse(raw).map_err(|_| "凭据绑定地址非法".to_string())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("凭据绑定只接受来源，不允许包含用户名或密码".to_string());
    }
    if url.query().is_some() || url.fragment().is_some() || url.path() != "/" {
        return Err("凭据绑定只接受来源（scheme://host[:port]），不允许路径/查询/片段".to_string());
    }
    let scheme = url.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err("凭据绑定仅支持 http/https".to_string());
    }
    let host_raw = url
        .host_str()
        .ok_or_else(|| "凭据绑定缺少主机".to_string())?;
    let host = sanitize_allowed_host(host_raw).ok_or_else(|| {
        "凭据绑定主机格式非法（只接受主机名/IP，不允许通配符、端口或空白）".to_string()
    })?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "凭据绑定端口无法确定".to_string())?;
    Ok(SecretBinding { scheme, host, port })
}

/// 按凭据类型解析绑定：`passphrase` 只接受 `local`（不绑定主机），其余类型必须绑定 http/https 来源。
pub(crate) fn parse_binding_for_mode(mode: &str, origin: &str) -> Result<SecretBinding, String> {
    validate_mode(mode)?;
    if mode == "passphrase" {
        if origin.trim() != LOCAL_ORIGIN {
            return Err("同步口令凭据不绑定主机（origin 必须为 local）".to_string());
        }
        return Ok(SecretBinding::local());
    }
    if origin.trim() == LOCAL_ORIGIN {
        return Err("该类型凭据必须绑定 http/https 来源".to_string());
    }
    parse_binding(origin)
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct VaultEntry {
    id: String,
    mode: String,
    scheme: String,
    host: String,
    port: u16,
    /// DPAPI 密文的 hex；明文是 [`VaultPayload`] 的 JSON（含绑定信息，防改绑）。
    sealed: String,
    #[serde(default)]
    updated_at: u64,
}

fn entry_binding(entry: &VaultEntry) -> SecretBinding {
    SecretBinding {
        scheme: entry.scheme.clone(),
        host: entry.host.clone(),
        port: entry.port,
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct VaultPayload {
    v: u8,
    id: String,
    mode: String,
    scheme: String,
    host: String,
    port: u16,
    secret: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct VaultFile {
    version: u8,
    entries: Vec<VaultEntry>,
}

/// 凭据库条目对外状态（不含任何秘密值）。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    pub id: String,
    pub mode: String,
    pub origin: String,
    pub updated_at: u64,
    pub broken: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 64
        || !id.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b':' | b'_' | b'-' | b'.')
        })
    {
        return Err("凭据条目 id 非法".to_string());
    }
    Ok(())
}

fn validate_mode(mode: &str) -> Result<(), String> {
    match mode {
        "basic" | "bearer" | "headers" | "passphrase" => Ok(()),
        _ => Err("凭据类型非法".to_string()),
    }
}

/// 校验自定义请求头 JSON：必须是对象；头名/头值合法；只接受字符串/数字/布尔。
/// 错误信息只含头名（不含头值），避免把 Token 写进错误/日志。
fn parse_header_secret(
    raw: &str,
) -> Result<Vec<(reqwest::header::HeaderName, reqwest::header::HeaderValue)>, String> {
    use reqwest::header::{HeaderName, HeaderValue};
    let parsed: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| "自定义请求头不是合法 JSON".to_string())?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| "自定义请求头不是合法 JSON 对象".to_string())?;
    if obj.len() > MAX_HEADER_ENTRIES {
        return Err("自定义请求头数量过多".to_string());
    }
    let mut out = Vec::with_capacity(obj.len());
    for (k, v) in obj {
        let name = HeaderName::from_bytes(k.as_bytes())
            .map_err(|_| format!("自定义请求头名称非法：{k}"))?;
        let s = match v {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Number(n) => n.to_string(),
            serde_json::Value::Bool(b) => b.to_string(),
            _ => return Err(format!("自定义请求头值必须是字符串/数字/布尔：{k}")),
        };
        let value = HeaderValue::from_bytes(s.as_bytes())
            .map_err(|_| format!("自定义请求头值非法：{k}"))?;
        out.push((name, value));
    }
    Ok(out)
}

fn validate_secret_value(mode: &str, value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err("凭据内容不能为空".to_string());
    }
    if value.len() > MAX_SECRET_BYTES {
        return Err("凭据内容超过 8KB 上限".to_string());
    }
    match mode {
        "headers" => {
            parse_header_secret(value)?;
        }
        "bearer" => {
            if value.trim().is_empty() || value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
            {
                return Err("Bearer 令牌格式非法（不能为空或包含换行/控制字符）".to_string());
            }
        }
        "passphrase" if value.trim().is_empty() => {
            return Err("同步口令不能为空".to_string());
        }
        _ => {}
    }
    Ok(())
}

fn seal_entry(
    id: &str,
    mode: &str,
    binding: &SecretBinding,
    secret: &str,
) -> Result<VaultEntry, String> {
    let payload = VaultPayload {
        v: 1,
        id: id.to_string(),
        mode: mode.to_string(),
        scheme: binding.scheme.clone(),
        host: binding.host.clone(),
        port: binding.port,
        secret: secret.to_string(),
    };
    let bytes = serde_json::to_vec(&payload).map_err(|_| "凭据序列化失败".to_string())?;
    let cipher = dpapi::protect(&bytes)?;
    Ok(VaultEntry {
        id: id.to_string(),
        mode: mode.to_string(),
        scheme: binding.scheme.clone(),
        host: binding.host.clone(),
        port: binding.port,
        sealed: hex_encode(&cipher),
        updated_at: now_ms(),
    })
}

fn open_secret(entry: &VaultEntry) -> Result<String, String> {
    let raw = hex_decode(&entry.sealed).map_err(|_| "凭据库密文格式非法".to_string())?;
    let pt = dpapi::unprotect(&raw)
        .map_err(|_| "已保存的凭据无法解密（可能来自其他设备/用户账户），请重新输入".to_string())?;
    let payload: VaultPayload =
        serde_json::from_slice(&pt).map_err(|_| "凭据库条目已损坏，请重新输入".to_string())?;
    if payload.v != 1
        || payload.id != entry.id
        || payload.mode != entry.mode
        || payload.scheme != entry.scheme
        || payload.host != entry.host
        || payload.port != entry.port
    {
        return Err("凭据库条目校验失败（绑定信息不一致），请重新输入".to_string());
    }
    Ok(payload.secret)
}

fn entry_is_valid(entry: &VaultEntry) -> bool {
    if !(validate_id(&entry.id).is_ok()
        && validate_mode(&entry.mode).is_ok()
        && !entry.sealed.is_empty()
        && entry.sealed.len() <= MAX_SEALED_HEX_BYTES
        && hex_decode(&entry.sealed).is_ok())
    {
        return false;
    }
    if entry.mode == "passphrase" {
        entry.scheme == LOCAL_SCHEME && entry.host == LOCAL_HOST && entry.port == 0
    } else {
        (entry.scheme == "http" || entry.scheme == "https")
            && sanitize_allowed_host(&entry.host).as_deref() == Some(entry.host.as_str())
            && entry.port != 0
    }
}

fn load_entries_from(path: &Path) -> Result<HashMap<String, VaultEntry>, String> {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(_) => return Err("读取凭据库失败".to_string()),
    };
    if meta.len() > MAX_VAULT_FILE_BYTES {
        return Err("凭据库文件过大".to_string());
    }
    let text = std::fs::read_to_string(path).map_err(|_| "读取凭据库失败".to_string())?;
    let file: VaultFile = match serde_json::from_str(&text) {
        Ok(f) => f,
        Err(_) => {
            eprintln!("[secret_vault] 凭据库文件损坏，拒绝读写以防覆盖原数据");
            return Err(
                "凭据库文件已损坏，已拒绝读写以保护原数据（请从备份恢复或确认后显式重建）"
                    .to_string(),
            );
        }
    };
    if file.version != VAULT_VERSION {
        eprintln!(
            "[secret_vault] 凭据库版本不受支持（{}），拒绝读写以防旧版覆盖新版数据",
            file.version
        );
        return Err(format!(
            "凭据库版本不受支持（{}），已拒绝读写以防旧版本覆盖数据",
            file.version
        ));
    }
    let input_len = file.entries.len();
    let mut map = HashMap::new();
    for entry in file.entries.into_iter().filter(entry_is_valid) {
        if map.len() >= MAX_ENTRIES {
            break;
        }
        map.insert(entry.id.clone(), entry);
    }
    if input_len > 0 && map.is_empty() {
        return Err("凭据库内条目均无法通过当前版本校验，已拒绝写回以保护原数据".to_string());
    }
    Ok(map)
}

fn persist_entries_to(path: &Path, entries: &HashMap<String, VaultEntry>) -> Result<(), String> {
    if entries.len() > MAX_ENTRIES {
        return Err("凭据库条目数已达上限".to_string());
    }
    let mut list: Vec<VaultEntry> = entries.values().cloned().collect();
    list.sort_by(|a, b| a.id.cmp(&b.id));
    let file = VaultFile {
        version: VAULT_VERSION,
        entries: list,
    };
    let bytes = serde_json::to_vec(&file).map_err(|_| "凭据库序列化失败".to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "无法创建凭据库目录".to_string())?;
    }
    let tmp = path.with_file_name(format!(
        ".secrets-{}-{}.tmp",
        std::process::id(),
        TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let write_result = (|| -> Result<(), String> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|_| "创建凭据库临时文件失败".to_string())?;
        f.write_all(&bytes)
            .map_err(|_| "写入凭据库失败".to_string())?;
        f.sync_all().map_err(|_| "同步凭据库文件失败".to_string())?;
        Ok(())
    })();
    if let Err(e) = write_result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if path.exists() {
        // 写前保留上一份完好库备份（best-effort，绝不用备份自动覆盖原文件）
        let bak = path.with_extension("json.bak");
        let _ = std::fs::copy(path, &bak);
    }
    std::fs::rename(&tmp, path).map_err(|_| {
        let _ = std::fs::remove_file(&tmp);
        "保存凭据库失败".to_string()
    })
}

fn vault_dir() -> Option<PathBuf> {
    // 与 WebView/stream/assembly 共用同一个统一数据根，消除 QA-07 回落分裂
    app_data_dir()
}

fn vault_path() -> Result<PathBuf, String> {
    let dir = vault_dir().ok_or_else(|| "无法定位凭据库目录".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|_| "无法创建凭据库目录".to_string())?;
    Ok(dir.join(VAULT_FILE))
}

static VAULT_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn vault_lock() -> std::sync::MutexGuard<'static, ()> {
    VAULT_IO_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 跨进程排他写锁（OS 级文件锁，由 OS 在句柄关闭/进程退出时自动释放）。
/// 必须在持有 vault_lock() 进程内互斥锁之后调用（统一锁序：进程 Mutex → OS 文件锁）。
/// 说明：不使用 std::fs::File::lock（Rust 1.89 才稳定，超出 MSRV 1.77.2），
/// 改为与 single_instance.rs 一致的零新依赖系统 FFI 实现（Windows LockFileEx / Unix flock）。
fn acquire_vault_file_lock(path: &Path) -> Result<std::fs::File, String> {
    let lock_path = path.with_extension("lock");
    if let Some(parent) = lock_path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "无法创建凭据库锁目录".to_string())?;
    }
    let f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        // 锁文件不存业务数据，显式 truncate(false) 防 clippy suspicious_open_options 且避免误清
        .truncate(false)
        .open(&lock_path)
        .map_err(|_| "无法打开凭据库锁文件".to_string())?;
    lock_file_exclusive(&f).map_err(|_| "获取凭据库跨进程写锁失败".to_string())?;
    Ok(f)
}

#[cfg(windows)]
fn lock_file_exclusive(file: &std::fs::File) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: *mut core::ffi::c_void,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LockFileEx(
            h_file: *mut core::ffi::c_void,
            dw_flags: u32,
            dw_reserved: u32,
            n_number_of_bytes_to_lock_low: u32,
            n_number_of_bytes_to_lock_high: u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
    }

    const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x0000_0002;
    let mut overlapped = Overlapped {
        internal: 0,
        internal_high: 0,
        offset: 0,
        offset_high: 0,
        h_event: std::ptr::null_mut(),
    };
    // SAFETY: file 在调用期间存活；同步句柄（未带 FILE_FLAG_OVERLAPPED）配零初始化 OVERLAPPED 阻塞等待锁，
    // 不设置 LOCKFILE_FAIL_IMMEDIATELY；锁在文件句柄关闭（File drop）时由 OS 释放。
    let ok = unsafe {
        LockFileEx(
            file.as_raw_handle(),
            LOCKFILE_EXCLUSIVE_LOCK,
            0,
            1,
            0,
            &mut overlapped,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(unix)]
fn lock_file_exclusive(file: &std::fs::File) -> std::io::Result<()> {
    use std::os::unix::io::AsRawFd;

    const LOCK_EX: i32 = 2;
    #[link(name = "c")]
    extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }

    loop {
        // SAFETY: file 在调用期间存活，as_raw_fd 有效；flock 不持有任何指针，关闭 fd 自动解锁。
        let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX) };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.kind() != std::io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

#[cfg(not(any(windows, unix)))]
fn lock_file_exclusive(_file: &std::fs::File) -> std::io::Result<()> {
    Ok(())
}

fn status_of(entry: &VaultEntry, broken: bool) -> VaultStatus {
    VaultStatus {
        id: entry.id.clone(),
        mode: entry.mode.clone(),
        origin: entry_binding(entry).origin(),
        updated_at: entry.updated_at,
        broken,
    }
}

/// 已从凭据库解封、仅存活于单次请求栈帧内的凭据。
pub(crate) struct LoadedSecret {
    pub(crate) binding: SecretBinding,
    pub(crate) mode: String,
    pub(crate) secret: String,
}

/// 读取并解封 pf_fetch 请求引用的凭据。任何缺失/解密失败都在发网络请求前返回错误。
pub(crate) fn load_auth_refs(ids: &[String]) -> Result<Vec<LoadedSecret>, String> {
    let path = vault_path()?;
    load_auth_refs_from(&path, ids)
}

fn load_auth_refs_from(path: &Path, ids: &[String]) -> Result<Vec<LoadedSecret>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    if ids.len() > MAX_AUTH_REFS {
        return Err("凭据引用数量过多".to_string());
    }
    for id in ids {
        validate_id(id)?;
    }
    let entries = {
        let _guard = vault_lock();
        load_entries_from(path)?
    };
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let entry = entries
            .get(id)
            .ok_or_else(|| "未找到已保存的凭据，请重新输入".to_string())?;
        if !matches!(entry.mode.as_str(), "basic" | "bearer" | "headers") {
            return Err("该凭据类型不能用于请求注入".to_string());
        }
        let secret = open_secret(entry)?;
        out.push(LoadedSecret {
            binding: entry_binding(entry),
            mode: entry.mode.clone(),
            secret,
        });
    }
    Ok(out)
}

/// 首跳绑定校验：引用凭据的来源必须与首个请求 URL 完全一致，否则直接拒绝（不发请求）。
pub(crate) fn refs_match_url(url: &reqwest::Url, secrets: &[LoadedSecret]) -> bool {
    secrets.iter().all(|s| s.binding.matches_url(url))
}

/// 构造某一跳实际发送的请求头：先复制基础头，再只为「来源与绑定完全一致」的凭据
/// 注入 Authorization / 自定义头（同名头覆盖前端传入值）。
/// 调用方负责在重定向的每一跳重新调用本函数。
pub(crate) fn build_hop_headers(
    base: &reqwest::header::HeaderMap,
    url: &reqwest::Url,
    secrets: &[LoadedSecret],
    username: Option<&str>,
) -> Result<reqwest::header::HeaderMap, String> {
    let mut out = base.clone();
    for item in secrets {
        if !item.binding.matches_url(url) {
            continue;
        }
        match item.mode.as_str() {
            "basic" => {
                let raw = format!("{}:{}", username.unwrap_or(""), item.secret);
                let encoded = base64::engine::general_purpose::STANDARD.encode(raw.as_bytes());
                let value = reqwest::header::HeaderValue::from_str(&format!("Basic {encoded}"))
                    .map_err(|_| "Basic 鉴权头构造失败".to_string())?;
                out.insert(reqwest::header::AUTHORIZATION, value);
            }
            "bearer" => {
                if item.secret.bytes().any(|b| b == b'\r' || b == b'\n') {
                    return Err("Bearer 令牌格式非法".to_string());
                }
                let value =
                    reqwest::header::HeaderValue::from_str(&format!("Bearer {}", item.secret))
                        .map_err(|_| "Bearer 鉴权头构造失败".to_string())?;
                out.insert(reqwest::header::AUTHORIZATION, value);
            }
            "headers" => {
                for (name, value) in parse_header_secret(&item.secret)? {
                    out.insert(name, value);
                }
            }
            _ => return Err("凭据类型非法".to_string()),
        }
    }
    Ok(out)
}

fn set_in_file(
    path: &Path,
    id: &str,
    value: &str,
    mode: &str,
    origin: &str,
) -> Result<VaultStatus, String> {
    validate_id(id)?;
    validate_mode(mode)?;
    let binding = parse_binding_for_mode(mode, origin)?;
    // 同步口令与旧前端一致按 trim 后使用（避免首尾空白导致两端口令不一致）
    let value = if mode == "passphrase" {
        value.trim()
    } else {
        value
    };
    validate_secret_value(mode, value)?;
    let entry = seal_entry(id, mode, &binding, value)?;
    let _guard = vault_lock();
    let _file_lock = acquire_vault_file_lock(path)?;
    let mut entries = load_entries_from(path)?;
    if !entries.contains_key(id) && entries.len() >= MAX_ENTRIES {
        return Err("凭据库条目数已达上限".to_string());
    }
    entries.insert(id.to_string(), entry.clone());
    persist_entries_to(path, &entries)?;
    Ok(status_of(&entry, false))
}

fn delete_in_file(path: &Path, id: &str) -> Result<(), String> {
    validate_id(id)?;
    let _guard = vault_lock();
    let _file_lock = acquire_vault_file_lock(path)?;
    let mut entries = load_entries_from(path)?;
    if entries.remove(id).is_some() {
        persist_entries_to(path, &entries)?;
    }
    Ok(())
}

fn clear_in_file(path: &Path) -> Result<(), String> {
    let _guard = vault_lock();
    let _file_lock = acquire_vault_file_lock(path)?;
    let entries = load_entries_from(path)?;
    if entries.is_empty() {
        return Ok(());
    }
    persist_entries_to(path, &HashMap::new())
}

/// LR-24 / DEV-09：清空整个凭据库前必须经原生确认（默认按钮「否」）。弹窗期间不持 vault 锁，避免跨线程死锁。
fn clear_vault_in_file_with_confirm(path: &Path, confirm: &dyn Fn() -> bool) -> Result<(), String> {
    let has_entries = {
        let _guard = vault_lock();
        !load_entries_from(path)?.is_empty()
    };
    if !has_entries {
        return Ok(());
    }
    if !confirm() {
        return Err("已取消或拒绝清空凭据库".to_string());
    }
    clear_in_file(path)
}

#[cfg(windows)]
fn confirm_clear_vault() -> bool {
    let text = "确定清空安全凭据库中的全部凭据吗？\n\n将永久删除已保存的 WebDAV 密码、自定义请求头、生成服务令牌与同步口令，此操作不可撤销。\n\n只有在你本人刚刚点击了「清空全部数据」并希望同时抹除所有凭据时才点「是」。\n若非你本人操作，请点「否」（默认按钮）。";
    crate::native_confirm::message_box_yesno_default_no(text, "PromptForge 清空安全凭据库确认")
}

#[cfg(not(windows))]
fn confirm_clear_vault() -> bool {
    // 与 confirm_legacy_binding 一致：无原生确认框的平台 fail-closed（前端 supportsSecretVault 仅 Windows 启用）
    false
}

fn status_in_file(path: &Path, id: &str) -> Result<Option<VaultStatus>, String> {
    validate_id(id)?;
    let _guard = vault_lock();
    let entries = load_entries_from(path)?;
    let Some(entry) = entries.get(id) else {
        return Ok(None);
    };
    let broken = open_secret(entry).is_err();
    Ok(Some(status_of(entry, broken)))
}

/// 兼容迁移：把旧 `pf_protect` 生成的 DPAPI 密文在 Rust 内部解封并重封入凭据库。
/// 同一 id 已绑定同一来源时幂等返回（不重复弹确认）；否则必须先经原生确认
/// （默认拒绝），防止拿到旧密文的脚本把它改绑到任意主机。
fn import_legacy_in_file(
    path: &Path,
    id: &str,
    cipher_hex: &str,
    mode: &str,
    origin: &str,
    confirm: &dyn Fn(&str, &SecretBinding) -> bool,
) -> Result<VaultStatus, String> {
    validate_id(id)?;
    validate_mode(mode)?;
    let binding = parse_binding_for_mode(mode, origin)?;
    if cipher_hex.is_empty() || cipher_hex.len() > MAX_SEALED_HEX_BYTES {
        return Err("旧凭据密文格式非法".to_string());
    }
    {
        let _guard = vault_lock();
        let entries = load_entries_from(path)?;
        if let Some(existing) = entries.get(id) {
            let same = existing.mode == mode && entry_binding(existing) == binding;
            if same {
                // 只有解密出的明文也一致才可免确认幂等返回；同绑定不同内容需经确认后覆盖或拒绝保留原值
                if let Ok(raw) = hex_decode(cipher_hex) {
                    if let Ok(pt) = dpapi::unprotect(&raw) {
                        if let (Ok(incoming), Ok(saved)) =
                            (String::from_utf8(pt), open_secret(existing))
                        {
                            let norm_in = if mode == "passphrase" {
                                incoming.trim()
                            } else {
                                &incoming
                            };
                            if norm_in == saved {
                                return Ok(status_of(existing, false));
                            }
                        }
                    }
                }
            }
        }
    }
    if !confirm(id, &binding) {
        return Err("用户未确认将旧凭据迁移到该主机，已拒绝（可用新密码重新保存）".to_string());
    }
    let raw = hex_decode(cipher_hex).map_err(|_| "旧凭据密文格式非法".to_string())?;
    if raw.len() > MAX_LEGACY_CIPHER_BYTES {
        return Err("旧凭据密文过大".to_string());
    }
    let pt = dpapi::unprotect(&raw)
        .map_err(|_| "旧凭据无法解密（可能来自其他设备/用户账户），请重新输入密码".to_string())?;
    let value = String::from_utf8(pt).map_err(|_| "旧凭据解密结果不是合法文本".to_string())?;
    let value = if mode == "passphrase" {
        value.trim().to_string()
    } else {
        value
    };
    validate_secret_value(mode, &value)?;
    let entry = seal_entry(id, mode, &binding, &value)?;
    let _guard = vault_lock();
    let _file_lock = acquire_vault_file_lock(path)?;
    let mut entries = load_entries_from(path)?;
    if !entries.contains_key(id) && entries.len() >= MAX_ENTRIES {
        return Err("凭据库条目数已达上限".to_string());
    }
    entries.insert(id.to_string(), entry.clone());
    persist_entries_to(path, &entries)?;
    Ok(status_of(&entry, false))
}

/// 原生确认：把旧凭据绑定到某主机。默认按钮「否」，fail-closed；非 Windows 直接拒绝。
#[cfg(windows)]
fn confirm_legacy_binding(id: &str, binding: &SecretBinding) -> bool {
    let origin = binding.origin();
    eprintln!("[secret_vault] 请求迁移旧凭据 {id} → {origin}");
    let text = format!(
        "PromptForge 需要将已保存的旧凭据（{id}）迁入本机安全凭据库，并绑定到以下主机：\n\n{origin}\n\n凭据明文不会显示，也不会进入网页；只有请求发往该主机时才会由应用附加。\n\n只有在你本人刚刚升级或配置了该 WebDAV 主机时才点「是」。\n若非你本人操作，请点「否」（默认按钮）。"
    );
    // M-030：共用 native_confirm.rs 的原生确认 FFI 与默认拒绝常量（不再整段复制）
    let granted =
        crate::native_confirm::message_box_yesno_default_no(&text, "PromptForge 凭据迁移确认");
    eprintln!(
        "[secret_vault] 旧凭据 {id} → {origin} 用户{}",
        if granted { "同意" } else { "拒绝" }
    );
    granted
}

#[cfg(not(windows))]
fn confirm_legacy_binding(_id: &str, _binding: &SecretBinding) -> bool {
    false
}

/* ---------------- Tauri commands ---------------- */

#[tauri::command]
pub fn pf_vault_set(
    id: String,
    value: String,
    mode: String,
    origin: String,
) -> Result<VaultStatus, String> {
    let path = vault_path()?;
    set_in_file(&path, &id, &value, &mode, &origin)
}

#[tauri::command]
pub fn pf_vault_import_legacy(
    id: String,
    cipher_hex: String,
    mode: String,
    origin: String,
) -> Result<VaultStatus, String> {
    let path = vault_path()?;
    import_legacy_in_file(
        &path,
        &id,
        &cipher_hex,
        &mode,
        &origin,
        &confirm_legacy_binding,
    )
}

#[tauri::command]
pub fn pf_vault_delete(id: String) -> Result<(), String> {
    let path = vault_path()?;
    delete_in_file(&path, &id)
}

#[tauri::command]
pub fn pf_vault_status(id: String) -> Result<Option<VaultStatus>, String> {
    let path = vault_path()?;
    status_in_file(&path, &id)
}

#[tauri::command]
pub fn pf_vault_clear() -> Result<(), String> {
    let path = vault_path()?;
    clear_vault_in_file_with_confirm(&path, &confirm_clear_vault)
}

/* ---------------- 同步口令 HMAC-SHA256（与 src/lib/syncauth.ts 兼容） ---------------- */

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; SYNC_SIG_LEN] {
    let mut block = [0u8; SHA256_BLOCK];
    if key.len() > SHA256_BLOCK {
        let digest = Sha256::digest(key);
        block[..digest.len()].copy_from_slice(&digest);
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; SHA256_BLOCK];
    let mut opad = [0x5cu8; SHA256_BLOCK];
    for i in 0..SHA256_BLOCK {
        ipad[i] ^= block[i];
        opad[i] ^= block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let out = outer.finalize();
    let mut sig = [0u8; SYNC_SIG_LEN];
    sig.copy_from_slice(&out);
    sig
}

/// PBKDF2-HMAC-SHA256，dkLen = 32（= hLen 单块），迭代次数与 WebCrypto 侧一致。
pub(crate) fn derive_sync_key(passphrase: &str, salt: &[u8]) -> [u8; SYNC_KEY_LEN] {
    let mut block_salt = Vec::with_capacity(salt.len() + 4);
    block_salt.extend_from_slice(salt);
    block_salt.extend_from_slice(&1u32.to_be_bytes());
    let mut u = hmac_sha256(passphrase.as_bytes(), &block_salt);
    let mut out = u;
    for _ in 1..SYNC_PBKDF2_ITERATIONS {
        u = hmac_sha256(passphrase.as_bytes(), &u);
        for i in 0..SYNC_KEY_LEN {
            out[i] ^= u[i];
        }
    }
    out
}

fn decode_salt(salt_b64: &str) -> Result<Vec<u8>, String> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(salt_b64.trim())
        .map_err(|_| "盐值不是合法 base64".to_string())?;
    if raw.is_empty() || raw.len() > MAX_SALT_BYTES {
        return Err("盐值长度非法".to_string());
    }
    Ok(raw)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// LR-24 / DEV-09：HMAC 签名仅限同步包/备份包结构 JSON 对象（format 为 prompt-forge-sync 或 prompt-forge），
/// 避免凭据库口令条目沦为可对任意字符串签名的预言机；验签端保持原宽容语义以兼容历史包验签。
fn is_signable_sync_payload(payload: &str) -> bool {
    match serde_json::from_str::<serde_json::Value>(payload) {
        Ok(serde_json::Value::Object(map)) => matches!(
            map.get("format").and_then(|v| v.as_str()),
            Some("prompt-forge-sync") | Some("prompt-forge")
        ),
        _ => false,
    }
}

/// 用显式口令对同步载荷签名（返回标准 base64 签名）；与网页 WebCrypto 输出逐字节一致。
pub(crate) fn sign_sync_payload_with_passphrase(
    passphrase: &str,
    salt_b64: &str,
    payload: &str,
) -> Result<String, String> {
    if payload.len() > MAX_HMAC_PAYLOAD_BYTES {
        return Err("签名载荷过大".to_string());
    }
    if !is_signable_sync_payload(payload) {
        return Err("签名载荷不是合法的同步/备份包结构（须为 format=prompt-forge-sync 或 prompt-forge 的 JSON 对象）".to_string());
    }
    let salt = decode_salt(salt_b64)?;
    let key = derive_sync_key(passphrase, &salt);
    let sig = hmac_sha256(&key, payload.as_bytes());
    Ok(base64::engine::general_purpose::STANDARD.encode(sig))
}

/// 常量时间校验同步载荷签名；盐/签名格式非法统一返回 `Ok(false)`（与 verifyBundle 失败语义一致）。
pub(crate) fn verify_sync_payload_with_passphrase(
    passphrase: &str,
    salt_b64: &str,
    payload: &str,
    sig_b64: &str,
) -> Result<bool, String> {
    if payload.len() > MAX_HMAC_PAYLOAD_BYTES {
        return Ok(false);
    }
    let Ok(salt) = decode_salt(salt_b64) else {
        return Ok(false);
    };
    let Ok(sig) = base64::engine::general_purpose::STANDARD.decode(sig_b64.trim()) else {
        return Ok(false);
    };
    if sig.len() != SYNC_SIG_LEN {
        return Ok(false);
    }
    let key = derive_sync_key(passphrase, &salt);
    let expected = hmac_sha256(&key, payload.as_bytes());
    Ok(constant_time_eq(&expected, &sig))
}

fn load_passphrase_from(path: &Path, id: &str) -> Result<String, String> {
    validate_id(id)?;
    let entries = {
        let _guard = vault_lock();
        load_entries_from(path)?
    };
    let entry = entries
        .get(id)
        .ok_or_else(|| "未找到已保存的同步口令，请在 WebDAV 设置里重新输入".to_string())?;
    if entry.mode != "passphrase" {
        return Err("该凭据不是同步口令".to_string());
    }
    open_secret(entry)
}

fn sign_sync_payload_in_file(
    path: &Path,
    id: &str,
    salt_b64: &str,
    payload: &str,
) -> Result<String, String> {
    let passphrase = load_passphrase_from(path, id)?;
    sign_sync_payload_with_passphrase(&passphrase, salt_b64, payload)
}

fn verify_sync_payload_in_file(
    path: &Path,
    id: &str,
    salt_b64: &str,
    payload: &str,
    sig_b64: &str,
) -> Result<bool, String> {
    let passphrase = load_passphrase_from(path, id)?;
    verify_sync_payload_with_passphrase(&passphrase, salt_b64, payload, sig_b64)
}

/// 用凭据库中的同步口令签名规范化载荷（salt 为 base64；明文口令不出 Rust）。
#[tauri::command]
pub fn pf_vault_hmac_sha256(
    id: String,
    salt_b64: String,
    payload: String,
) -> Result<String, String> {
    let path = vault_path()?;
    sign_sync_payload_in_file(&path, &id, &salt_b64, &payload)
}

/// 用凭据库中的同步口令以常量时间比较验签。
#[tauri::command]
pub fn pf_vault_verify_hmac(
    id: String,
    salt_b64: String,
    payload: String,
    sig_b64: String,
) -> Result<bool, String> {
    let path = vault_path()?;
    verify_sync_payload_in_file(&path, &id, &salt_b64, &payload, &sig_b64)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    fn temp_vault_path(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!(
            "pf-secret-vault-test-{}-{}-{}.json",
            std::process::id(),
            tag,
            n
        ))
    }

    fn cleanup(path: &Path) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(path.with_extension("json.tmp"));
        let _ = std::fs::remove_file(path.with_extension("json.bak"));
        let _ = std::fs::remove_file(path.with_extension("lock"));
    }

    fn header_map(pairs: &[(&str, &str)]) -> reqwest::header::HeaderMap {
        let mut out = reqwest::header::HeaderMap::new();
        for (k, v) in pairs {
            out.insert(
                reqwest::header::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                reqwest::header::HeaderValue::from_str(v).unwrap(),
            );
        }
        out
    }

    fn secret_for(mode: &str, binding: &SecretBinding, secret: &str) -> LoadedSecret {
        LoadedSecret {
            binding: binding.clone(),
            mode: mode.to_string(),
            secret: secret.to_string(),
        }
    }

    #[test]
    fn parse_binding_normalizes_and_rejects_bad_origins() {
        let b = parse_binding("https://DAV.Example.COM./").unwrap();
        assert_eq!(b.scheme, "https");
        assert_eq!(b.host, "dav.example.com");
        assert_eq!(b.port, 443);
        assert_eq!(b.origin(), "https://dav.example.com:443");

        let b = parse_binding("http://192.168.1.10:5006").unwrap();
        assert_eq!(b.port, 5006);
        assert_eq!(b.origin(), "http://192.168.1.10:5006");

        let b = parse_binding("https://[::1]:8443/").unwrap();
        assert_eq!(b.host, "[::1]");
        assert_eq!(b.port, 8443);

        for bad in [
            "",
            "   ",
            "dav.example.com",
            "ftp://dav.example.com/",
            "https://*.example.com/",
            "https://dav.example.com/dav/",
            "https://dav.example.com/?x=1",
            "https://dav.example.com/#frag",
            "https://user:pass@dav.example.com/",
            "https://user@dav.example.com/",
            "https://dav.example.com:99999/",
            "https://dav example.com/",
        ] {
            assert!(parse_binding(bad).is_err(), "{bad} 应被拒绝");
        }
    }

    #[test]
    fn binding_matches_url_requires_exact_origin() {
        let b = parse_binding("https://dav.example.com").unwrap();
        for ok in [
            "https://dav.example.com/dav/",
            "https://DAV.EXAMPLE.COM./dav/file.json",
            "https://dav.example.com:443/dav/",
        ] {
            let u = reqwest::Url::parse(ok).unwrap();
            assert!(b.matches_url(&u), "{ok} 应匹配");
        }
        for bad in [
            "http://dav.example.com/dav/",
            "https://dav.example.com:8443/dav/",
            "https://evil.example.com/dav/",
            "https://sub.dav.example.com/dav/",
            "https://dav.example.com.evil.com/dav/",
            "https://dav.example.com@evil.com/dav/",
        ] {
            let u = reqwest::Url::parse(bad).unwrap();
            assert!(!b.matches_url(&u), "{bad} 不应匹配");
        }
    }

    #[test]
    fn hop_headers_inject_only_on_bound_origin() {
        let binding = parse_binding("https://dav.example.com").unwrap();
        let secrets = vec![
            secret_for("basic", &binding, "s3cret"),
            secret_for("headers", &binding, r#"{"X-Api-Key":"k1","X-Num":2}"#),
        ];
        let base = header_map(&[("Depth", "1"), ("Authorization", "Bearer frontend")]);

        let ok_url = reqwest::Url::parse("https://DAV.EXAMPLE.COM./dav/").unwrap();
        let injected = build_hop_headers(&base, &ok_url, &secrets, Some("alice")).unwrap();
        assert_eq!(
            injected.get("authorization").unwrap().to_str().unwrap(),
            "Basic YWxpY2U6czNjcmV0"
        );
        assert_eq!(injected.get("x-api-key").unwrap().to_str().unwrap(), "k1");
        assert_eq!(injected.get("x-num").unwrap().to_str().unwrap(), "2");
        assert_eq!(injected.get("depth").unwrap().to_str().unwrap(), "1");

        // 跨主机（重定向目标）：不注入任何凭据；基础头保留但不含 Authorization
        let other_url = reqwest::Url::parse("https://evil.example.com/dav/").unwrap();
        let plain = build_hop_headers(
            &header_map(&[("Depth", "1")]),
            &other_url,
            &secrets,
            Some("alice"),
        )
        .unwrap();
        assert!(plain.get("authorization").is_none());
        assert!(plain.get("x-api-key").is_none());
        assert!(plain.get("x-num").is_none());

        // scheme / port 不一致同样不注入
        for bad in [
            "http://dav.example.com/dav/",
            "https://dav.example.com:8443/dav/",
        ] {
            let u = reqwest::Url::parse(bad).unwrap();
            let hop = build_hop_headers(
                &reqwest::header::HeaderMap::new(),
                &u,
                &secrets,
                Some("alice"),
            )
            .unwrap();
            assert!(hop.is_empty(), "{bad} 不应携带凭据");
        }
    }

    #[test]
    fn refs_match_url_rejects_any_mismatch() {
        let binding = parse_binding("https://dav.example.com").unwrap();
        let secrets = vec![secret_for("basic", &binding, "pw")];
        let ok = reqwest::Url::parse("https://dav.example.com/a").unwrap();
        let bad = reqwest::Url::parse("https://other.example.com/a").unwrap();
        assert!(refs_match_url(&ok, &secrets));
        assert!(!refs_match_url(&bad, &secrets));
        assert!(refs_match_url(&ok, &[]));
    }

    #[test]
    fn secret_validation_rules() {
        assert!(validate_secret_value("basic", "p@ss 中文").is_ok());
        assert!(validate_secret_value("basic", "").is_err());
        let too_big = "x".repeat(MAX_SECRET_BYTES + 1);
        assert!(validate_secret_value("basic", &too_big).is_err());

        assert!(validate_secret_value("headers", r#"{"Authorization":"Bearer t"}"#).is_ok());
        assert!(validate_secret_value("headers", r#"{"X-Num":2,"X-Bool":true}"#).is_ok());
        for bad in [
            "",
            "not json",
            "[]",
            r#"{"Bad Header":"v"}"#,
            r#"{"X-Test":"line\r\ninject"}"#,
            r#"{"X-Test":{"nested":1}}"#,
            r#"{"X-Test":null}"#,
        ] {
            assert!(
                validate_secret_value("headers", bad).is_err(),
                "{bad} 应被拒绝"
            );
        }

        for bad in ["", "A", "webdav password", "webdav/pw", "webdav:密码", "*"] {
            assert!(validate_id(bad).is_err(), "{bad} 应被拒绝");
        }
        assert!(validate_id("webdav:password").is_ok());
        assert!(validate_id("webdav:headers").is_ok());
        for mode in ["basic", "bearer", "headers", "passphrase"] {
            assert!(validate_mode(mode).is_ok(), "{mode} 应为合法类型");
        }
        for mode in ["", "oauth", "webdav"] {
            assert!(validate_mode(mode).is_err(), "{mode} 应被拒绝");
        }
    }

    #[test]
    fn vault_file_roundtrip_and_corruption_tolerance() {
        let path = temp_vault_path("file");
        cleanup(&path);
        let entries = load_entries_from(&path).unwrap();
        assert!(entries.is_empty());

        let entry = VaultEntry {
            id: "webdav:password".to_string(),
            mode: "basic".to_string(),
            scheme: "https".to_string(),
            host: "dav.example.com".to_string(),
            port: 443,
            sealed: "00ff".to_string(),
            updated_at: 123,
        };
        let mut map = HashMap::new();
        map.insert(entry.id.clone(), entry);
        persist_entries_to(&path, &map).unwrap();
        let loaded = load_entries_from(&path).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded.get("webdav:password").unwrap().sealed, "00ff");
        assert_eq!(loaded.get("webdav:password").unwrap().updated_at, 123);

        // 损坏 JSON：不 panic、返回 Err 拒绝读写（严禁当作空库覆盖写回）
        std::fs::write(&path, b"{not json").unwrap();
        assert!(load_entries_from(&path).is_err());

        // 非法条目被过滤
        std::fs::write(
            &path,
            r#"{"version":1,"entries":[
                {"id":"bad id","mode":"basic","scheme":"https","host":"a.com","port":443,"sealed":"00","updated_at":1},
                {"id":"webdav:headers","mode":"headers","scheme":"ftp","host":"a.com","port":21,"sealed":"00","updated_at":1},
                {"id":"webdav:password","mode":"basic","scheme":"https","host":"a.com","port":443,"sealed":"zz","updated_at":1},
                {"id":"webdav:password","mode":"basic","scheme":"https","host":"a.com","port":443,"sealed":"00","updated_at":1}
            ]}"#,
        )
        .unwrap();
        let loaded = load_entries_from(&path).unwrap();
        assert_eq!(loaded.len(), 1);
        assert!(loaded.contains_key("webdav:password"));

        cleanup(&path);
    }

    #[test]
    fn vault_corrupt_and_version_mismatch_never_overwrite_file() {
        let path = temp_vault_path("protect");
        cleanup(&path);
        let mut map = HashMap::new();
        for id in ["webdav:password", "webdav:headers"] {
            map.insert(
                id.to_string(),
                VaultEntry {
                    id: id.to_string(),
                    mode: "basic".to_string(),
                    scheme: "https".to_string(),
                    host: "dav.example.com".to_string(),
                    port: 443,
                    sealed: "00ff".to_string(),
                    updated_at: 123,
                },
            );
        }
        persist_entries_to(&path, &map).unwrap();

        // 1) 损坏 JSON：写入新凭据必须返回 Err，且原文件字节完全不变
        std::fs::write(&path, b"{corrupted-vault").unwrap();
        let before = std::fs::read(&path).unwrap();
        let r = set_in_file(
            &path,
            "bearer:token",
            "new-tok",
            "bearer",
            "https://api.example.com",
        );
        assert!(r.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);

        // 2) 更高版本 v2：旧二进制写入不得覆盖或把版本号改回 v1
        std::fs::write(&path, b"{\"version\":2,\"entries\":[\"dummy\"]}").unwrap();
        // 上面的 entries 形状非法会先报损坏 Err；下面写合法形状但 version=2 测版本分支
        let v2 = r#"{"version":2,"entries":[{"id":"webdav:password","mode":"basic","scheme":"https","host":"dav.example.com","port":443,"sealed":"00ff","updated_at":1}]}"#;
        std::fs::write(&path, v2).unwrap();
        let v2_before = std::fs::read(&path).unwrap();
        let r2 = set_in_file(
            &path,
            "bearer:token",
            "new-tok",
            "bearer",
            "https://api.example.com",
        );
        assert!(r2.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), v2_before);
        cleanup(&path);
    }

    #[cfg(windows)]
    #[test]
    fn vault_bak_backup_and_same_origin_different_plaintext_reconfirm() {
        let path = temp_vault_path("bak");
        cleanup(&path);
        set_in_file(
            &path,
            "webdav:password",
            "first-pw",
            "basic",
            "https://dav.example.com",
        )
        .unwrap();
        set_in_file(
            &path,
            "webdav:password",
            "second-pw",
            "basic",
            "https://dav.example.com",
        )
        .unwrap();
        assert!(
            path.with_extension("json.bak").exists(),
            "第二次写应生成 .bak 备份"
        );

        // 同 id 同来源不同明文：不得冒充幂等返回成功（未经确认时返回 Err 且原值不变）
        let different = hex_encode(&dpapi::protect(b"different-pw").unwrap());
        let denied = import_legacy_in_file(
            &path,
            "webdav:password",
            &different,
            "basic",
            "https://dav.example.com",
            &|_, _| false,
        );
        assert!(denied.is_err());
        assert_eq!(
            load_auth_refs_from(&path, &["webdav:password".to_string()]).unwrap()[0].secret,
            "second-pw"
        );

        // 明文一致的密文：免确认幂等返回
        let same = hex_encode(&dpapi::protect(b"second-pw").unwrap());
        assert!(import_legacy_in_file(
            &path,
            "webdav:password",
            &same,
            "basic",
            "https://dav.example.com",
            &|_, _| panic!("明文一致时不应再确认"),
        )
        .is_ok());
        cleanup(&path);
    }

    #[test]
    fn entries_limit_enforced_on_load_and_save() {
        let mut many = HashMap::new();
        for i in 0..(MAX_ENTRIES + 5) {
            let id = format!("entry:{i}");
            many.insert(
                id.clone(),
                VaultEntry {
                    id,
                    mode: "basic".to_string(),
                    scheme: "https".to_string(),
                    host: "a.com".to_string(),
                    port: 443,
                    sealed: "00".to_string(),
                    updated_at: 1,
                },
            );
        }
        let path = temp_vault_path("limit");
        cleanup(&path);
        assert!(persist_entries_to(&path, &many).is_err());
        cleanup(&path);
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_vault_entry_seals_and_binds_metadata() {
        let binding = parse_binding("https://dav.example.com").unwrap();
        let entry = seal_entry("webdav:password", "basic", &binding, "p@ss 中文").unwrap();
        assert!(!entry.sealed.contains("p@ss"));
        assert_eq!(open_secret(&entry).unwrap(), "p@ss 中文");

        let mut tampered_host = entry.clone();
        tampered_host.host = "evil.example.com".to_string();
        assert!(open_secret(&tampered_host).is_err());

        let mut tampered_mode = entry.clone();
        tampered_mode.mode = "headers".to_string();
        assert!(open_secret(&tampered_mode).is_err());

        let mut tampered_id = entry.clone();
        tampered_id.id = "webdav:headers".to_string();
        assert!(open_secret(&tampered_id).is_err());

        let mut garbage = entry;
        garbage.sealed = "00ff00ff".to_string();
        assert!(open_secret(&garbage).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn vault_file_set_status_delete_roundtrip() {
        let path = temp_vault_path("ops");
        cleanup(&path);
        let status = set_in_file(
            &path,
            "webdav:password",
            "p@ss",
            "basic",
            "https://dav.example.com",
        )
        .unwrap();
        assert_eq!(status.id, "webdav:password");
        assert_eq!(status.mode, "basic");
        assert_eq!(status.origin, "https://dav.example.com:443");
        assert!(!status.broken);

        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("p@ss"), "落盘内容不应含明文");
        assert!(text.contains("webdav:password"));

        let got = load_auth_refs_from(&path, &["webdav:password".to_string()]).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].secret, "p@ss");
        assert_eq!(got[0].mode, "basic");

        let status = status_in_file(&path, "webdav:password").unwrap().unwrap();
        assert!(!status.broken);
        assert!(status_in_file(&path, "missing").unwrap().is_none());

        delete_in_file(&path, "webdav:password").unwrap();
        assert!(status_in_file(&path, "webdav:password").unwrap().is_none());
        assert!(load_auth_refs_from(&path, &["webdav:password".to_string()]).is_err());

        set_in_file(
            &path,
            "webdav:headers",
            r#"{"X-Key":"v"}"#,
            "headers",
            "https://dav.example.com",
        )
        .unwrap();
        clear_in_file(&path).unwrap();
        assert!(load_entries_from(&path).unwrap().is_empty());
        cleanup(&path);
    }

    #[cfg(windows)]
    #[test]
    fn import_legacy_requires_confirmation_and_is_idempotent() {
        let path = temp_vault_path("legacy");
        cleanup(&path);
        let legacy = hex_encode(&dpapi::protect(b"legacy-pw").unwrap());

        // 拒绝确认：失败关闭，不落库
        let denied = import_legacy_in_file(
            &path,
            "webdav:password",
            &legacy,
            "basic",
            "https://dav.example.com",
            &|_, _| false,
        );
        assert!(denied.is_err());
        assert!(load_entries_from(&path).unwrap().is_empty());

        // 同意确认：迁移成功，Rust 内部重封，明文不落盘
        let status = import_legacy_in_file(
            &path,
            "webdav:password",
            &legacy,
            "basic",
            "https://dav.example.com",
            &|_, _| true,
        )
        .unwrap();
        assert!(!status.broken);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("legacy-pw"));
        let got = load_auth_refs_from(&path, &["webdav:password".to_string()]).unwrap();
        assert_eq!(got[0].secret, "legacy-pw");

        // 同 id + 同来源幂等：不再弹确认
        let again = import_legacy_in_file(
            &path,
            "webdav:password",
            &legacy,
            "basic",
            "https://dav.example.com",
            &|_, _| panic!("同绑定重复迁移不应再确认"),
        )
        .unwrap();
        assert_eq!(again.origin, "https://dav.example.com:443");

        // 换绑到其它主机必须重新确认；拒绝时保留原绑定
        let rebind_denied = import_legacy_in_file(
            &path,
            "webdav:password",
            &legacy,
            "basic",
            "https://evil.example.com",
            &|_, _| false,
        );
        assert!(rebind_denied.is_err());
        let got = load_auth_refs_from(&path, &["webdav:password".to_string()]).unwrap();
        assert_eq!(got[0].binding.host, "dav.example.com");

        // 坏密文 / 坏形状被拒绝（用未占用的 id，避免命中同绑定幂等返回）
        assert!(import_legacy_in_file(
            &path,
            "webdav:headers",
            "zz",
            "basic",
            "https://dav.example.com",
            &|_, _| true,
        )
        .is_err());
        cleanup(&path);
    }

    #[test]
    fn sync_hmac_matches_webcrypto_fixed_vector() {
        // 与 scripts/check-syncauth.mjs 的固定向量逐字节一致（同口令/盐/载荷）。
        const PASS: &str = "pf-b1-sync-vector";
        const SALT_B64: &str = "AAECAwQFBgcICQoLDA0ODw==";
        const PAYLOAD: &str = r#"{"format":"prompt-forge-sync","nested":{"a":1,"b":2},"title":"固定向量","version":2}"#;
        let sig_b64 = sign_sync_payload_with_passphrase(PASS, SALT_B64, PAYLOAD).unwrap();
        assert_eq!(sig_b64, "YAuZ+HUl+gXcHlGA7P56fK7/PCdJQwdCc7cibFc/Z4U=");
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&sig_b64)
            .unwrap();
        let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "600b99f87525fa05dc1e5180ecfe7a7caeff3c274943074273b7226c573f6785"
        );

        assert!(verify_sync_payload_with_passphrase(PASS, SALT_B64, PAYLOAD, &sig_b64).unwrap());
        // 错口令 / 篡改载荷 / 截断签名 / 非法盐均失败
        assert!(
            !verify_sync_payload_with_passphrase("wrong-pass", SALT_B64, PAYLOAD, &sig_b64)
                .unwrap()
        );
        assert!(!verify_sync_payload_with_passphrase(
            PASS,
            SALT_B64,
            &format!("{PAYLOAD} "),
            &sig_b64
        )
        .unwrap());
        assert!(!verify_sync_payload_with_passphrase(PASS, SALT_B64, PAYLOAD, "AAAA").unwrap());
        assert!(!verify_sync_payload_with_passphrase(PASS, "bad!", PAYLOAD, &sig_b64).unwrap());
        assert!(sign_sync_payload_with_passphrase(PASS, "bad!", PAYLOAD).is_err());
    }

    #[test]
    fn hmac_sign_rejects_non_sync_payload_oracle() {
        // LR-24 / DEV-09：签名预言机只能签同步包/备份包结构 JSON，拒绝任意字符串/数组/伪 format
        let pass = "pf-oracle-test-pass";
        let salt = "AAECAwQFBgcICQoLDA0ODw==";
        for bad in [
            "payload",
            "pf-e2e",
            "not json at all",
            "null",
            "[1,2,3]",
            "\"just a string\"",
            "{\"format\":\"evil-format\",\"prompts\":[]}",
            "{\"version\":2,\"title\":\"missing format\"}",
        ] {
            assert!(
                sign_sync_payload_with_passphrase(pass, salt, bad).is_err(),
                "非同步/备份包结构载荷不得签名：{bad}"
            );
        }
        for good in [
            r#"{"format":"prompt-forge-sync","version":2}"#,
            r#"{"format":"prompt-forge","version":3,"prompts":[]}"#,
        ] {
            let sig = sign_sync_payload_with_passphrase(pass, salt, good)
                .expect("合法同步/备份包 JSON 结构应允许签名");
            assert!(verify_sync_payload_with_passphrase(pass, salt, good, &sig).unwrap());
        }
    }

    #[test]
    fn vault_clear_requires_confirm_when_non_empty() {
        let path = temp_vault_path("clear-confirm");
        cleanup(&path);
        let calls = std::cell::Cell::new(0u32);

        // 空库幂等成功且不触发确认弹窗
        clear_vault_in_file_with_confirm(&path, &|| {
            calls.set(calls.get() + 1);
            false
        })
        .unwrap();
        assert_eq!(calls.get(), 0);

        // 直接写入合法结构的 passphrase 条目 JSON（不经 DPAPI），使本测试在 Linux/macOS CI 同样真实执行
        let entry = VaultEntry {
            id: "webdav:passphrase".to_string(),
            mode: "passphrase".to_string(),
            scheme: LOCAL_SCHEME.to_string(),
            host: LOCAL_HOST.to_string(),
            port: 0,
            sealed: "00ff".to_string(),
            updated_at: 1,
        };
        assert!(entry_is_valid(&entry));
        let mut seed = HashMap::new();
        seed.insert(entry.id.clone(), entry);
        persist_entries_to(&path, &seed).unwrap();

        // 未确认（默认拒绝）→ 返回 Err 且条目原样保留
        let denied = clear_vault_in_file_with_confirm(&path, &|| {
            calls.set(calls.get() + 1);
            false
        });
        assert!(denied.is_err());
        assert_eq!(calls.get(), 1);
        assert!(load_entries_from(&path)
            .unwrap()
            .contains_key("webdav:passphrase"));

        // 显式确认 → 清空全部条目
        clear_vault_in_file_with_confirm(&path, &|| {
            calls.set(calls.get() + 1);
            true
        })
        .unwrap();
        assert_eq!(calls.get(), 2);
        assert!(load_entries_from(&path).unwrap().is_empty());
        cleanup(&path);
    }

    #[test]
    fn passphrase_mode_is_local_and_never_injectable() {
        assert!(parse_binding_for_mode("passphrase", "https://dav.example.com").is_err());
        assert!(parse_binding_for_mode("basic", "local").is_err());
        assert!(parse_binding_for_mode("bearer", "local").is_err());
        let binding = parse_binding_for_mode("passphrase", "local").unwrap();
        assert_eq!(binding.origin(), "local");
        assert!(!binding.matches_url(&reqwest::Url::parse("https://local/").unwrap()));

        let secrets = vec![secret_for("passphrase", &binding, "pass-123")];
        let url = reqwest::Url::parse("https://dav.example.com/dav/").unwrap();
        let hop = build_hop_headers(
            &reqwest::header::HeaderMap::new(),
            &url,
            &secrets,
            Some("alice"),
        )
        .unwrap();
        assert!(hop.is_empty(), "口令条目不得注入任何请求");

        assert!(validate_secret_value("passphrase", "pw").is_ok());
        assert!(validate_secret_value("passphrase", "   ").is_err());
    }

    #[test]
    fn bearer_mode_injects_only_on_bound_origin() {
        let binding = parse_binding("https://api.example.com").unwrap();
        let secrets = vec![secret_for("bearer", &binding, "tok-123")];
        let base = header_map(&[("Authorization", "Bearer frontend"), ("Accept", "*/*")]);

        let ok_url = reqwest::Url::parse("https://api.example.com/generate").unwrap();
        let injected = build_hop_headers(&base, &ok_url, &secrets, None).unwrap();
        assert_eq!(
            injected.get("authorization").unwrap().to_str().unwrap(),
            "Bearer tok-123"
        );
        assert_eq!(injected.get("accept").unwrap().to_str().unwrap(), "*/*");

        for bad in [
            "http://api.example.com/generate",
            "https://api.example.com:8443/generate",
            "https://evil.example.com/generate",
            "https://sub.api.example.com/generate",
        ] {
            let u = reqwest::Url::parse(bad).unwrap();
            let hop = build_hop_headers(&base, &u, &secrets, None).unwrap();
            assert_eq!(
                hop.get("authorization").unwrap().to_str().unwrap(),
                "Bearer frontend",
                "{bad} 不应注入 Rust 侧令牌（保留前端基础头即可）"
            );
        }

        assert!(validate_secret_value("bearer", "tok-123").is_ok());
        for bad in ["", "   ", "tok\r\nX-Inject: 1", "tok\n", "tok\0"] {
            assert!(
                validate_secret_value("bearer", bad).is_err(),
                "{bad:?} 应被拒绝"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn passphrase_vault_signs_and_rejects_fetch_injection() {
        let path = temp_vault_path("passphrase");
        cleanup(&path);
        let st = set_in_file(
            &path,
            "webdav:passphrase",
            "  pf-pass-中文  ",
            "passphrase",
            "local",
        )
        .unwrap();
        assert_eq!(st.mode, "passphrase");
        assert_eq!(st.origin, "local");
        assert!(!st.broken);
        assert_eq!(
            load_passphrase_from(&path, "webdav:passphrase").unwrap(),
            "pf-pass-中文"
        );

        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("pf-pass-中文"));

        let salt = "AAECAwQFBgcICQoLDA0ODw==";
        const P_A: &str = r#"{"format":"prompt-forge-sync","version":2,"prompts":[{"id":"a"}]}"#;
        const P_B: &str = r#"{"format":"prompt-forge-sync","version":2,"prompts":[{"id":"b"}]}"#;
        let sig = sign_sync_payload_in_file(&path, "webdav:passphrase", salt, P_A).unwrap();
        assert!(verify_sync_payload_in_file(&path, "webdav:passphrase", salt, P_A, &sig).unwrap());
        // P_B 同为合法同步包结构但内容不同 → 必须因 HMAC 摘要不匹配而验签失败
        assert!(!verify_sync_payload_in_file(&path, "webdav:passphrase", salt, P_B, &sig).unwrap());

        // 口令条目不能作为 pf_fetch 的 authRef
        assert!(load_auth_refs_from(&path, &["webdav:passphrase".to_string()]).is_err());

        // 非口令条目不能用于同步签名
        set_in_file(
            &path,
            "webdav:password",
            "pw",
            "basic",
            "https://dav.example.com",
        )
        .unwrap();
        assert!(sign_sync_payload_in_file(&path, "webdav:password", salt, P_A).is_err());
        assert!(load_auth_refs_from(&path, &["webdav:password".to_string()]).is_ok());

        // 旧 enc:v1 密文迁移到本地口令条目（需确认）
        let legacy = hex_encode(&dpapi::protect(b"old-pass").unwrap());
        let denied = import_legacy_in_file(
            &path,
            "webdav:passphrase-legacy",
            &legacy,
            "passphrase",
            "local",
            &|_, _| false,
        );
        assert!(denied.is_err());
        let status = import_legacy_in_file(
            &path,
            "webdav:passphrase-legacy",
            &legacy,
            "passphrase",
            "local",
            &|_, _| true,
        )
        .unwrap();
        assert_eq!(status.origin, "local");
        let sig2 = sign_sync_payload_in_file(&path, "webdav:passphrase-legacy", salt, P_A).unwrap();
        assert!(
            verify_sync_payload_in_file(&path, "webdav:passphrase-legacy", salt, P_A, &sig2)
                .unwrap()
        );
        cleanup(&path);
    }

    #[test]
    fn passphrase_entry_shape_is_validated() {
        let good = VaultEntry {
            id: "webdav:passphrase".to_string(),
            mode: "passphrase".to_string(),
            scheme: "local".to_string(),
            host: "local".to_string(),
            port: 0,
            sealed: "00ff".to_string(),
            updated_at: 1,
        };
        assert!(entry_is_valid(&good));
        let mut bad_port = good.clone();
        bad_port.port = 443;
        assert!(!entry_is_valid(&bad_port));
        let mut bad_scheme = good.clone();
        bad_scheme.scheme = "https".to_string();
        assert!(!entry_is_valid(&bad_scheme));
        // 非 passphrase 条目不能使用 local 形态
        let mut wrong_mode = good;
        wrong_mode.mode = "basic".to_string();
        assert!(!entry_is_valid(&wrong_mode));
        // bearer 条目走普通来源校验
        let bearer = VaultEntry {
            id: "provider:token:abc".to_string(),
            mode: "bearer".to_string(),
            scheme: "https".to_string(),
            host: "api.example.com".to_string(),
            port: 443,
            sealed: "00ff".to_string(),
            updated_at: 1,
        };
        assert!(entry_is_valid(&bearer));
    }

    #[test]
    fn n93_vault_file_lock_releases_on_drop_and_does_not_truncate() {
        let path = temp_vault_path("n93_lock");
        let lock_path = path.with_extension("lock");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&lock_path, b"KEEP-LOCK-CONTENT").unwrap();

        let guard1 = acquire_vault_file_lock(&path).expect("first lock should succeed");
        drop(guard1);

        // drop(guard1) 后再次加锁必须能拿到（验证 OS 锁随 File drop 释放而非泄漏占用）。
        // 注意：Windows LockFileEx 持有期间不允许其它句柄读被锁字节，故在释放后再读内容。
        let guard2 = acquire_vault_file_lock(&path).expect("lock must be released after drop");
        drop(guard2);

        let content = std::fs::read(&lock_path).expect("lock released, file readable");
        assert_eq!(
            content, b"KEEP-LOCK-CONTENT",
            "open with create must not truncate existing lock file"
        );
        let _ = std::fs::remove_file(&lock_path);
        cleanup(&path);
    }
}
