//! 桌面端大文件流式下载（C2 Phase 3 前置能力）。
//!
//! 与 `pf_fetch` 同口径的出站安全模型，但响应体不整块进内存、也不再经 IPC 返回字节：
//! 逐块写入 `<data>/downloads/` 下的隐藏 `.part` 临时文件，完成后原子改名；
//! 失败/取消/超限由 RAII guard 清理临时文件，绝不落半成品。
//!
//! 边界：
//! - 仅 GET，仅 http/https；逐跳复检目标（环回/私网/链路本地/云元数据拦截、DNS 解析锁定）、
//!   最多 5 跳重定向、跨源跳转剥离非安全白名单头；
//! - 凭据经 Rust 安全凭据库按绑定来源注入（`build_hop_headers`），口令条目不注入；
//! - 目录固定 `<data>/downloads/`，文件名白名单 + 单段普通组件 + canonicalize 复核；
//! - 不覆盖已有文件（自动追加 `-1`…`-99`，仍冲突则报错）；从不读取或写入 downloads 之外路径；
//! - 所有返回错误先经 `redact_secrets` 脱敏并截断到 300 字符；不记录令牌/密码。
//! - 取消复用 `pf_fetch` 的取消表：前端 `invoke('pf_abort', { requestId })` 即可打断流式下载。

use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::http_fetch::{
    hop_client_for_url, register_cancel, strip_unsafe_cross_origin_headers, with_cancel,
    CancelFlag, FETCH_CANCELED_ERR, MAX_REDIRECTS,
};
use crate::net_guard::{allowed_host_for, base_http_client, check_target};
use crate::secret_vault::{build_hop_headers, load_auth_refs, refs_match_url};
use crate::secrets::{app_data_dir, redact_secrets};

/// 单文件硬上限：1 GiB（`max_bytes` 只能收窄，不能超过）。
pub(crate) const MAX_STREAM_BYTES: u64 = 1024 * 1024 * 1024;
/// 分块读取单次最大字节数：8MB（`pf_read_download_chunk` 的 `len` 上限，超过直接拒绝）。
pub(crate) const MAX_READ_CHUNK_BYTES: u32 = 8 * 1024 * 1024;
/// 文件名最大长度（与前端 `isValidDownloadName` 一致）。
pub(crate) const MAX_FILE_NAME_LEN: usize = 80;
/// 返回错误文本的最大字符数（先脱敏再截断）。
pub(crate) const MAX_ERROR_CHARS: usize = 300;
/// 非 2xx 响应体最多读取字节数（仅用于生成脱敏错误摘要）。
const MAX_ERROR_BODY_BYTES: usize = 16 * 1024;
/// 下载总超时（30 分钟；取消由 `pf_abort` 即时触发，不依赖此超时）。
const STREAM_TIMEOUT: Duration = Duration::from_secs(30 * 60);

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamFetchArgs {
    pub url: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    #[serde(default)]
    pub auth_refs: Option<Vec<String>>,
    #[serde(default)]
    pub auth_username: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub max_bytes: Option<u64>,
}

/// 成功结果：只返回落盘路径/文件名/字节数/内容类型/最终 URL，不回显请求头或凭据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamFetchResult {
    pub path: String,
    pub file_name: String,
    pub bytes: u64,
    pub content_type: Option<String>,
    pub url: String,
}

/* ---------------- 纯逻辑：文件名 / 上限 / 错误脱敏 ---------------- */

/// 下载文件名白名单：`[A-Za-z0-9._-]{1,80}`，不以 `.` 开头/结尾、不含 `..`。
/// （尾点也会被 Windows 静默吞掉导致重名绕过，这里一并拒绝。）
pub(crate) fn is_valid_download_file_name(name: &str) -> bool {
    (1..=MAX_FILE_NAME_LEN).contains(&name.len())
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(crate) fn validate_download_file_name(name: &str) -> Result<(), String> {
    if is_valid_download_file_name(name) {
        Ok(())
    } else {
        Err(
            "下载文件名非法（仅允许 1–80 位字母、数字、点、下划线、连字符，且不得以点开头/结尾或包含 ..）"
                .to_string(),
        )
    }
}

fn strip_unsafe_name_edges(mut s: String) -> String {
    while s.starts_with('.') {
        s.remove(0);
    }
    while s.contains("..") {
        s = s.replace("..", ".");
    }
    while s.ends_with('.') {
        s.pop();
    }
    s
}

/// 从 URL path 最后一段清洗出默认文件名：仅保留 `[A-Za-z0-9._-]`，
/// 去首尾点/折叠连续点，最多 80 字符，空则回退 `download.bin`。
pub(crate) fn derive_file_name_from_url(url: &reqwest::Url) -> String {
    let raw = url
        .path_segments()
        .and_then(|mut segs| segs.next_back())
        .unwrap_or("");
    let filtered: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    let mut cleaned = strip_unsafe_name_edges(filtered);
    if cleaned.len() > MAX_FILE_NAME_LEN {
        cleaned.truncate(MAX_FILE_NAME_LEN);
        cleaned = strip_unsafe_name_edges(cleaned);
    }
    if cleaned.is_empty() || !is_valid_download_file_name(&cleaned) {
        return "download.bin".to_string();
    }
    cleaned
}

/// 解析请求上限：缺省 1 GiB；`0` 或超过硬上限 1 GiB 直接拒绝（不静默放宽）。
pub(crate) fn resolve_max_bytes(requested: Option<u64>) -> Result<u64, String> {
    match requested {
        None => Ok(MAX_STREAM_BYTES),
        Some(0) => Err("下载大小上限必须大于 0".to_string()),
        Some(n) if n > MAX_STREAM_BYTES => Err("下载大小上限超过 1GB 硬上限".to_string()),
        Some(n) => Ok(n),
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// 错误文本脱敏 + 压成单行 + 截断到 300 字符；任何返回给前端的错误都经此收口。
pub(crate) fn sanitize_stream_error(raw: &str) -> String {
    let redacted = redact_secrets(raw);
    let single_line: String = redacted
        .chars()
        .map(|c| {
            if c.is_control() || c == '\n' || c == '\r' || c == '\t' {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed = single_line.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, MAX_ERROR_CHARS)
}

/// 重名时生成 `-<序号>` 候选名（序号 0 为原名；扩展名保留，总长压到 80 内）。
pub(crate) fn candidate_name(base: &str, n: usize) -> Option<String> {
    if !is_valid_download_file_name(base) {
        return None;
    }
    if n == 0 {
        return Some(base.to_string());
    }
    let suffix = format!("-{n}");
    let (stem, ext) = match base.rfind('.') {
        Some(i) if i > 0 => (&base[..i], &base[i..]),
        _ => (base, ""),
    };
    let max_stem = MAX_FILE_NAME_LEN.saturating_sub(suffix.len() + ext.len());
    if max_stem == 0 {
        return None;
    }
    let stem_part = &stem[..stem.len().min(max_stem)];
    let name = format!("{stem_part}{suffix}{ext}");
    if is_valid_download_file_name(&name) {
        Some(name)
    } else {
        None
    }
}

/* ---------------- 落盘：目录校验 / 临时文件 / 不覆盖提交 ---------------- */

/// RAII：未提交前（失败/取消/超限/panic）删除 `.part` 临时文件。
struct PartGuard {
    path: Option<PathBuf>,
}

impl PartGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }
    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for PartGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = fs::remove_file(p);
        }
    }
}

/// 准备 `<data_dir>/downloads/`：存在则必须是真实目录（拒绝符号链接/普通文件），
/// canonicalize 后必须严格等于 `<canonical(data_dir)>/downloads`。
fn prepare_downloads_dir(data_dir: &Path) -> Result<PathBuf, String> {
    let downloads = data_dir.join("downloads");
    match fs::symlink_metadata(&downloads) {
        Ok(md) if md.file_type().is_symlink() || !md.is_dir() => {
            return Err("下载目录校验失败（疑似符号链接或非目录）".to_string())
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(&downloads).map_err(|e| format!("创建下载目录失败：{e}"))?;
        }
        Err(e) => return Err(format!("检查下载目录失败：{e}")),
    }
    let data_real = fs::canonicalize(data_dir).map_err(|e| format!("解析应用数据目录失败：{e}"))?;
    let dir_real = fs::canonicalize(&downloads).map_err(|e| format!("解析下载目录失败：{e}"))?;
    if dir_real != data_real.join("downloads") || !dir_real.is_dir() {
        return Err("下载目录校验失败（疑似路径穿越或符号链接）".to_string());
    }
    Ok(downloads)
}

fn create_part_file(downloads: &Path) -> Result<(PathBuf, File), String> {
    for _ in 0..16 {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = downloads.join(format!(".pf-download-{}-{seq}.part", std::process::id()));
        if path.parent() != Some(downloads) {
            continue;
        }
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("创建下载临时文件失败：{e}")),
        }
    }
    Err("无法创建下载临时文件".to_string())
}

/// 把已写完的临时文件提交为最终文件：不覆盖已有文件（先选未占用的 `base` / `base-1`…`base-99`），
/// 优先用 `hard_link`（跨平台原子 no-clobber，目标存在即失败），文件系统不支持硬链接时回退
/// `OpenOptions::create_new(true)` 独占原子创建（不覆盖目标）后拷贝。成功后删除临时文件（M-035）。
/// 不支持硬链接文件系统上的原子 no-clobber 回退：create_new 在 OS 层独占创建目标（无 check-then-rename 窗口），
/// 成功后由调用方删除临时文件；写失败仅清理本次自建半成品；目标已存在返回 Ok(false) 让上层换下一个候选名。
fn copy_part_exclusive_no_clobber(tmp: &Path, target: &Path) -> std::io::Result<bool> {
    let mut dst = match OpenOptions::new().write(true).create_new(true).open(target) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
        Err(e) => return Err(e),
    };
    let copy_result = (|| {
        let mut src = fs::File::open(tmp)?;
        std::io::copy(&mut src, &mut dst)?;
        std::io::Write::flush(&mut dst)?;
        Ok(())
    })();
    drop(dst);
    match copy_result {
        Ok(()) => Ok(true),
        Err(e) => {
            let _ = fs::remove_file(target);
            Err(e)
        }
    }
}

fn commit_part_file(tmp: &Path, downloads: &Path, base: &str) -> Result<(String, PathBuf), String> {
    for n in 0..=99 {
        let Some(candidate) = candidate_name(base, n) else {
            continue;
        };
        let target = downloads.join(&candidate);
        if target.parent() != Some(downloads) {
            continue;
        }
        match fs::symlink_metadata(&target) {
            Ok(_) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("检查目标文件失败：{e}")),
        }
        match fs::hard_link(tmp, &target) {
            Ok(()) => {
                let _ = fs::remove_file(tmp);
                return Ok((candidate, target));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => match copy_part_exclusive_no_clobber(tmp, &target) {
                Ok(true) => {
                    let _ = fs::remove_file(tmp);
                    return Ok((candidate, target));
                }
                Ok(false) => continue,
                Err(re) => return Err(format!("保存下载文件失败：{re}")),
            },
        }
    }
    Err("同名文件过多（已尝试 99 个序号），已拒绝覆盖".to_string())
}

/* ---------------- 网络流式下载 ---------------- */

/// 桌面端命令入口：数据目录取自统一 `app_data_dir()`（Windows 优先便携 data/，只读/非 Windows 回落标准目录）。
#[tauri::command]
pub async fn pf_fetch_stream(args: StreamFetchArgs) -> Result<StreamFetchResult, String> {
    let data_dir = app_data_dir().ok_or_else(|| "无法定位应用数据目录".to_string())?;
    download_stream_to_dir(args, &data_dir).await
}

/// 可注入数据目录的核心实现（单测直接传临时目录，不依赖 exe 位置）。
pub(crate) async fn download_stream_to_dir(
    args: StreamFetchArgs,
    data_dir: &Path,
) -> Result<StreamFetchResult, String> {
    run_stream(args, data_dir)
        .await
        .map_err(|e| sanitize_stream_error(&e))
}

async fn read_error_body_limited(
    resp: &mut reqwest::Response,
    cancel_flag: &Arc<CancelFlag>,
) -> Result<String, String> {
    let mut buf: Vec<u8> = Vec::new();
    while buf.len() < MAX_ERROR_BODY_BYTES {
        let next = with_cancel(cancel_flag, async {
            resp.chunk()
                .await
                .map_err(|e| format!("读取错误响应失败：{e}"))
        })
        .await?;
        let Some(chunk) = next else { break };
        let take = (MAX_ERROR_BODY_BYTES - buf.len()).min(chunk.len());
        buf.extend_from_slice(&chunk[..take]);
        if take < chunk.len() {
            break;
        }
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn run_stream(args: StreamFetchArgs, data_dir: &Path) -> Result<StreamFetchResult, String> {
    let StreamFetchArgs {
        url,
        headers,
        auth_refs,
        auth_username,
        request_id,
        file_name,
        max_bytes,
    } = args;
    if let Some(name) = file_name.as_deref() {
        validate_download_file_name(name)?;
    }
    let max_bytes = resolve_max_bytes(max_bytes)?;
    let mut cur_url = reqwest::Url::parse(&url).map_err(|e| format!("URL 无效：{e}"))?;

    let cancel_guard = request_id.as_deref().map(register_cancel);
    let cancel_flag = cancel_guard
        .as_ref()
        .map(|g| g.flag.clone())
        .unwrap_or_else(|| Arc::new(CancelFlag::default()));
    if cancel_flag.is_canceled() {
        return Err(FETCH_CANCELED_ERR.to_string());
    }

    // 凭据引用：从 Rust 安全凭据库解封并校验首跳绑定来源（与 pf_fetch 同口径，失败关闭）。
    let auth_secrets = match auth_refs {
        Some(refs) if !refs.is_empty() => load_auth_refs(&refs)?,
        _ => Vec::new(),
    };
    if !auth_secrets.is_empty() && !refs_match_url(&cur_url, &auth_secrets) {
        return Err("凭据绑定的主机与请求地址不一致，已拒绝发送".to_string());
    }

    let mut cur_headers = reqwest::header::HeaderMap::new();
    for (k, v) in &headers {
        let name = reqwest::header::HeaderName::from_bytes(k.as_bytes())
            .map_err(|e| format!("非法请求头名 {k}：{e}"))?;
        let value = reqwest::header::HeaderValue::from_bytes(v.as_bytes())
            .map_err(|e| format!("非法请求头值（{k}）：{e}"))?;
        cur_headers.append(name, value);
    }

    // 关掉 reqwest 自动跟跳：每一跳重新过目标校验、跨源剥离敏感头。
    let base_client = base_http_client()?;

    for hop in 0..=MAX_REDIRECTS {
        let allow_host = allowed_host_for(&cur_url);
        let check_url = cur_url.clone();
        let check_fut = async move {
            tauri::async_runtime::spawn_blocking(move || {
                check_target(&check_url, allow_host.as_deref())
            })
            .await
            .map_err(|e| format!("目标校验任务失败：{e}"))?
        };
        // DEV-10：流式下载的目标 DNS/校验阶段同样受取消与单次校验超时约束
        let ips = crate::http_fetch::run_cancellable_deadline(
            &cancel_flag,
            check_fut,
            Duration::from_secs(15),
            "DNS/目标校验超时（15s 上限）",
        )
        .await?;
        if cancel_flag.is_canceled() {
            return Err(FETCH_CANCELED_ERR.to_string());
        }
        let client = hop_client_for_url(&cur_url, &ips, &base_client)?;
        let hop_headers = build_hop_headers(
            &cur_headers,
            &cur_url,
            &auth_secrets,
            auth_username.as_deref(),
        )?;
        // 仅 GET：不接受调用方传入 method/body。
        let rb = client
            .get(cur_url.clone())
            .timeout(STREAM_TIMEOUT)
            .headers(hop_headers);
        let mut resp = with_cancel(&cancel_flag, async {
            rb.send().await.map_err(|e| format!("请求失败：{e}"))
        })
        .await?;

        let status = resp.status();
        if status.is_redirection() {
            if hop == MAX_REDIRECTS {
                return Err("重定向次数过多".to_string());
            }
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "重定向缺少 Location 头".to_string())?;
            let next = cur_url
                .join(loc)
                .map_err(|e| format!("重定向 URL 无效：{e}"))?;
            // 跨源跳转：仅保留安全头白名单（剥离 Authorization/Cookie/自定义令牌头等）。
            if next.origin() != cur_url.origin() {
                strip_unsafe_cross_origin_headers(&mut cur_headers);
            }
            cur_url = next;
            continue;
        }

        if !status.is_success() {
            // 非 2xx：只读取受限错误文本用于脱敏摘要，绝不落盘文件。
            let body = read_error_body_limited(&mut resp, &cancel_flag).await?;
            let summary = sanitize_stream_error(&body);
            let mut msg = format!("下载失败（HTTP {}）", status.as_u16());
            if !summary.is_empty() {
                msg.push('：');
                msg.push_str(&summary);
            }
            return Err(msg);
        }

        if let Some(len) = resp.content_length() {
            if len > max_bytes {
                return Err(format!("响应体超过下载上限（{} 字节）", max_bytes));
            }
        }

        let final_url = resp.url().to_string();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| truncate_chars(s.trim(), 200));
        let base_name = match file_name.as_deref() {
            Some(name) => name.to_string(),
            None => derive_file_name_from_url(resp.url()),
        };

        let downloads_dir = prepare_downloads_dir(data_dir)?;
        let (tmp_path, file) = create_part_file(&downloads_dir)?;
        let mut part_guard = PartGuard::new(tmp_path.clone());
        let mut writer = BufWriter::new(file);
        let mut total: u64 = 0;
        loop {
            if cancel_flag.is_canceled() {
                return Err(FETCH_CANCELED_ERR.to_string());
            }
            let next = with_cancel(&cancel_flag, async {
                resp.chunk().await.map_err(|e| format!("读取响应失败：{e}"))
            })
            .await?;
            let Some(chunk) = next else { break };
            total = total.saturating_add(chunk.len() as u64);
            if total > max_bytes {
                return Err(format!("下载内容超过下载上限（{} 字节）", max_bytes));
            }
            writer
                .write_all(&chunk)
                .map_err(|e| format!("写入下载文件失败：{e}"))?;
        }
        writer
            .flush()
            .map_err(|e| format!("刷新下载文件失败：{e}"))?;
        drop(writer);

        let (final_name, target) = commit_part_file(&tmp_path, &downloads_dir, &base_name)?;
        part_guard.disarm();
        return Ok(StreamFetchResult {
            path: target.to_string_lossy().into_owned(),
            file_name: final_name,
            bytes: total,
            content_type,
            url: final_url,
        });
    }
    Err("重定向次数过多".to_string())
}

/// `pf_download_info` 返回：仅文件名与字节数（不返回本机绝对路径，最小化信息暴露）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFileInfo {
    pub name: String,
    pub bytes: u64,
}

/* ---------------- `<data>/downloads/` 已落盘文件读取/清理（生成资产管线） ---------------- */

/// 校验并解析 `<data>/downloads/` 真实目录（不创建）；目录不存在返回 `Ok(None)`。
/// 与 `prepare_downloads_dir` 同口径：拒绝符号链接/普通文件占位与 canonicalize 穿越。
fn resolve_existing_downloads_dir(data_dir: &Path) -> Result<Option<PathBuf>, String> {
    let downloads = data_dir.join("downloads");
    match fs::symlink_metadata(&downloads) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(md) if md.file_type().is_symlink() || !md.is_dir() => {
            return Err("下载目录校验失败（疑似符号链接或非目录）".to_string())
        }
        Ok(_) => {}
        Err(e) => return Err(format!("检查下载目录失败：{e}")),
    }
    let data_real = fs::canonicalize(data_dir).map_err(|e| format!("解析应用数据目录失败：{e}"))?;
    let dir_real = fs::canonicalize(&downloads).map_err(|e| format!("解析下载目录失败：{e}"))?;
    if dir_real != data_real.join("downloads") || !dir_real.is_dir() {
        return Err("下载目录校验失败（疑似路径穿越或符号链接）".to_string());
    }
    Ok(Some(dir_real))
}

/// 定位 `<data>/downloads/<file_name>` 已存在的普通文件（不跟随符号链接）。
/// 文件名白名单校验；目录缺失/文件不存在返回 `Ok(None)`；符号链接/非普通文件/穿越一律报错。
fn resolve_existing_download_file(
    data_dir: &Path,
    file_name: &str,
) -> Result<Option<(PathBuf, PathBuf)>, String> {
    validate_download_file_name(file_name)?;
    let Some(dir_real) = resolve_existing_downloads_dir(data_dir)? else {
        return Ok(None);
    };
    let target = dir_real.join(file_name);
    match fs::symlink_metadata(&target) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(md) if md.file_type().is_symlink() || !md.is_file() => {
            return Err("下载文件校验失败（疑似符号链接或非普通文件）".to_string())
        }
        Ok(_) => {}
        Err(e) => return Err(format!("检查下载文件失败：{e}")),
    }
    let file_real = match fs::canonicalize(&target) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("解析下载文件失败：{e}")),
    };
    if file_real.parent() != Some(dir_real.as_path()) {
        return Err("下载文件校验失败（疑似路径穿越或符号链接）".to_string());
    }
    Ok(Some((dir_real, file_real)))
}

/// 可注入数据目录的核心：读取下载文件信息（只返回 name/bytes）。
pub(crate) fn download_info_in_dir(
    file_name: &str,
    data_dir: &Path,
) -> Result<DownloadFileInfo, String> {
    let Some((_, target)) = resolve_existing_download_file(data_dir, file_name)? else {
        return Err("下载文件不存在".to_string());
    };
    let file = File::open(&target).map_err(|e| format!("打开下载文件失败：{e}"))?;
    let md = file
        .metadata()
        .map_err(|e| format!("读取下载文件信息失败：{e}"))?;
    if !md.is_file() {
        return Err("下载文件校验失败（疑似非普通文件）".to_string());
    }
    Ok(DownloadFileInfo {
        name: file_name.to_string(),
        bytes: md.len(),
    })
}

/// 可注入数据目录的核心：按 `offset`/`len` 分块读取下载文件。
/// `len` 上限 8MB（超过直接拒绝）；`len == 0`、`offset >= size` 或越界均返回空字节（EOF）。
pub(crate) fn read_download_chunk_in_dir(
    file_name: &str,
    offset: u64,
    len: u32,
    data_dir: &Path,
) -> Result<Vec<u8>, String> {
    if len > MAX_READ_CHUNK_BYTES {
        return Err(format!(
            "单次读取长度超过上限（{} 字节）",
            MAX_READ_CHUNK_BYTES
        ));
    }
    let Some((_, target)) = resolve_existing_download_file(data_dir, file_name)? else {
        return Err("下载文件不存在".to_string());
    };
    let mut file = File::open(&target).map_err(|e| format!("打开下载文件失败：{e}"))?;
    let size = file
        .metadata()
        .map_err(|e| format!("读取下载文件信息失败：{e}"))?
        .len();
    if len == 0 || offset >= size {
        return Ok(Vec::new());
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("定位下载文件失败：{e}"))?;
    let to_read = (size - offset).min(u64::from(len));
    let mut buf = Vec::with_capacity(to_read as usize);
    file.take(to_read)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取下载文件失败：{e}"))?;
    Ok(buf)
}

/// 可注入数据目录的核心：删除指定下载文件；不存在返回 `Ok(false)`。
pub(crate) fn remove_download_in_dir(file_name: &str, data_dir: &Path) -> Result<bool, String> {
    let Some((_, target)) = resolve_existing_download_file(data_dir, file_name)? else {
        return Ok(false);
    };
    match fs::remove_file(&target) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("删除下载文件失败：{e}")),
    }
}

/// 桌面端命令：查询 `<data>/downloads/<file_name>` 的名称与字节数（不返回路径）。
#[tauri::command]
pub fn pf_download_info(file_name: String) -> Result<DownloadFileInfo, String> {
    let data_dir = app_data_dir().ok_or_else(|| "无法定位应用数据目录".to_string())?;
    download_info_in_dir(&file_name, &data_dir).map_err(|e| sanitize_stream_error(&e))
}

/// 桌面端命令：分块读取 `<data>/downloads/<file_name>`（裸字节原始响应，单次 ≤8MB）。
#[tauri::command]
pub fn pf_read_download_chunk(
    file_name: String,
    offset: u64,
    len: u32,
) -> Result<tauri::ipc::Response, String> {
    let data_dir = app_data_dir().ok_or_else(|| "无法定位应用数据目录".to_string())?;
    let bytes = read_download_chunk_in_dir(&file_name, offset, len, &data_dir)
        .map_err(|e| sanitize_stream_error(&e))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 桌面端命令：删除 `<data>/downloads/<file_name>`；不存在返回 `false`。
#[tauri::command]
pub fn pf_remove_download(file_name: String) -> Result<bool, String> {
    let data_dir = app_data_dir().ok_or_else(|| "无法定位应用数据目录".to_string())?;
    remove_download_in_dir(&file_name, &data_dir).map_err(|e| sanitize_stream_error(&e))
}

#[cfg(test)]
mod tests {
    #[test]
    fn n87_exclusive_fallback_no_overwrite_and_concurrent_single_winner() {
        let dir = std::env::temp_dir().join(format!("pf-n87-noclobber-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let target = dir.join("target.bin");

        // 预置既有文件：回退绝不能覆盖它
        fs::write(&target, b"ORIGINAL_KEEP_ME").unwrap();
        let src_existing = dir.join("src_existing.part");
        fs::write(&src_existing, vec![7u8; 2048]).unwrap();
        let r0 = copy_part_exclusive_no_clobber(&src_existing, &target).unwrap();
        assert!(!r0, "目标已存在必须返回 false 而不覆盖");
        assert_eq!(fs::read(&target).unwrap(), b"ORIGINAL_KEEP_ME");

        // 并发 8 线程同写同一不存在目标：恰好 1 个成功，其余 AlreadyExists=false，内容完整不交错
        let target2 = dir.join("race_target.bin");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let mut hs = Vec::new();
        for i in 0..8usize {
            let d = dir.clone();
            let t = target2.clone();
            let b = barrier.clone();
            hs.push(std::thread::spawn(move || {
                let tmp = d.join(format!("src_{i}.part"));
                let len = 4096 + i * 137;
                fs::write(&tmp, vec![(i + 1) as u8; len]).unwrap();
                b.wait();
                let won = copy_part_exclusive_no_clobber(&tmp, &t).unwrap();
                let _ = fs::remove_file(&tmp);
                (won, len, (i + 1) as u8)
            }));
        }
        let outs: Vec<(bool, usize, u8)> = hs.into_iter().map(|h| h.join().unwrap()).collect();
        let winners: Vec<_> = outs.iter().filter(|x| x.0).collect();
        assert_eq!(
            winners.len(),
            1,
            "并发 create_new 只能有一个获胜者: {outs:?}"
        );
        let got = fs::read(&target2).unwrap();
        let (_, win_len, win_byte) = winners[0];
        assert_eq!(got.len(), *win_len);
        assert!(
            got.iter().all(|&x| x == *win_byte),
            "文件内容必须完整来自单一获胜者"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    use super::*;
    use crate::http_fetch::abort_request;
    use crate::net_guard::allowlist_test_lock;
    use crate::net_guard::set_allowed_private_hosts;
    use std::io::Read;
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::{Mutex, MutexGuard};
    use std::thread::{self, JoinHandle};
    use std::time::Instant;

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(tag: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("pf-stream-test-{tag}-{}-{seq}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            TempDir(unique_temp_dir(tag))
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// 测试期间放行 127.0.0.1，结束时（含 panic）恢复空名单。
    struct LoopbackAllowGuard {
        _lock: MutexGuard<'static, ()>,
    }

    impl LoopbackAllowGuard {
        fn new() -> Self {
            let lock = allowlist_test_lock();
            set_allowed_private_hosts(Vec::new());
            Self { _lock: lock }
        }
    }

    /// 按测试服务器的精确 127.0.0.1:port 加入白名单（DEV-05 端口粒度契约下测试与生产同口径）。
    fn allow_loopback_urls(urls: &[String]) {
        let mut auths = Vec::new();
        for u in urls {
            if let Ok(url) = reqwest::Url::parse(u) {
                if let (Some(h), Some(p)) = (url.host_str(), url.port_or_known_default()) {
                    let auth = format!("{}:{}", h, p);
                    if let Some(norm) = crate::net_guard::sanitize_allowed_authority(&auth) {
                        if !auths.contains(&norm) {
                            auths.push(norm);
                        }
                    }
                }
            }
        }
        set_allowed_private_hosts(auths);
    }

    impl Drop for LoopbackAllowGuard {
        fn drop(&mut self) {
            set_allowed_private_hosts(vec![]);
        }
    }

    struct TestServer {
        addr: SocketAddr,
        handle: Option<JoinHandle<()>>,
    }

    impl TestServer {
        fn start<F>(handler: F) -> Self
        where
            F: FnOnce(TcpStream) + Send + 'static,
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = thread::spawn(move || {
                if let Ok((stream, _)) = listener.accept() {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    handler(stream);
                }
            });
            Self {
                addr,
                handle: Some(handle),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("http://{}{}", self.addr, path)
        }

        fn join(&mut self) {
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.join();
        }
    }

    fn read_request_head(stream: &mut TcpStream) -> String {
        let mut buf: Vec<u8> = Vec::new();
        let mut tmp = [0u8; 1024];
        loop {
            match stream.read(&mut tmp) {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    fn files_in_dir(dir: &Path) -> Vec<String> {
        match fs::read_dir(dir) {
            Ok(rd) => {
                let mut names: Vec<String> = rd
                    .filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect();
                names.sort();
                names
            }
            Err(_) => Vec::new(),
        }
    }

    #[test]
    fn file_name_whitelist_and_derivation() {
        for ok in ["video.mp4", "a", "A_b-c.1.final", "a.b.mp4"] {
            assert!(is_valid_download_file_name(ok), "{ok} 应合法");
        }
        let longest = format!("{}.mp4", "a".repeat(76));
        assert_eq!(longest.len(), 80);
        assert!(is_valid_download_file_name(&longest));
        for bad in [
            "",
            ".hidden",
            ".",
            "..",
            "a..mp4",
            "a/b.mp4",
            "a\\b.mp4",
            "a b.mp4",
            "../evil.mp4",
            "trailing.",
            "中文.mp4",
            "a;rm -rf",
        ] {
            assert!(!is_valid_download_file_name(bad), "{bad:?} 应被拒绝");
        }
        let too_long = format!("{}.mp4", "a".repeat(77));
        assert!(!is_valid_download_file_name(&too_long));
        assert!(validate_download_file_name("ok.bin").is_ok());
        assert!(validate_download_file_name("../x")
            .unwrap_err()
            .contains("文件名非法"));

        let u = |s: &str| reqwest::Url::parse(s).unwrap();
        assert_eq!(
            derive_file_name_from_url(&u("https://example.com/a/b/clip.mp4?token=x")),
            "clip.mp4"
        );
        assert_eq!(
            derive_file_name_from_url(&u("https://example.com/files/%E8%A7%86%E9%A2%91.mp4")),
            "E8A786E9A291.mp4"
        );
        assert_eq!(
            derive_file_name_from_url(&u("https://example.com/a/")),
            "download.bin"
        );
        assert_eq!(
            derive_file_name_from_url(&u("https://example.com/")),
            "download.bin"
        );
        assert_eq!(
            derive_file_name_from_url(&u("https://example.com/a/..hidden")),
            "hidden"
        );
        assert_eq!(
            derive_file_name_from_url(&u("https://example.com/a/trailing.")),
            "trailing"
        );
        assert_eq!(
            derive_file_name_from_url(&u("https://example.com/a/..")),
            "download.bin"
        );
        let long_url = format!("https://example.com/{}", "x".repeat(120));
        let derived = derive_file_name_from_url(&u(&long_url));
        assert_eq!(derived.len(), 80);
        assert!(is_valid_download_file_name(&derived));
    }

    #[test]
    fn max_bytes_bounds_and_candidate_names() {
        assert_eq!(resolve_max_bytes(None).unwrap(), MAX_STREAM_BYTES);
        assert_eq!(resolve_max_bytes(Some(123)).unwrap(), 123);
        assert!(resolve_max_bytes(Some(0)).is_err());
        assert!(resolve_max_bytes(Some(MAX_STREAM_BYTES)).is_ok());
        assert!(resolve_max_bytes(Some(MAX_STREAM_BYTES + 1)).is_err());

        assert_eq!(candidate_name("clip.mp4", 0).as_deref(), Some("clip.mp4"));
        assert_eq!(candidate_name("clip.mp4", 1).as_deref(), Some("clip-1.mp4"));
        assert_eq!(candidate_name("noext", 2).as_deref(), Some("noext-2"));
        assert_eq!(candidate_name("a.tar.gz", 3).as_deref(), Some("a.tar-3.gz"));
        let long = format!("{}.mp4", "a".repeat(76));
        let renamed = candidate_name(&long, 99).unwrap();
        assert!(renamed.len() <= 80, "重名候选不应超过 80：{renamed}");
        assert!(is_valid_download_file_name(&renamed));
        assert_eq!(candidate_name("../evil", 1), None);
    }

    #[test]
    fn error_sanitizer_redacts_and_truncates() {
        let raw = "下载失败 password=hunter2 token=abc123 https://alice:s3cret@example.com/x Authorization: Bearer zzz";
        let out = sanitize_stream_error(raw);
        assert!(!out.contains("hunter2"), "{out}");
        assert!(!out.contains("abc123"), "{out}");
        assert!(!out.contains("s3cret"), "{out}");
        assert!(!out.contains("Bearer zzz"), "{out}");
        assert!(out.contains("[REDACTED]"), "{out}");
        assert!(out.contains("example.com"), "{out}");

        let long = format!("prefix token=secretvalue {}", "中".repeat(1000));
        let out = sanitize_stream_error(&long);
        assert!(
            out.chars().count() <= MAX_ERROR_CHARS,
            "len={}",
            out.chars().count()
        );
        assert!(!out.contains("secretvalue"));
        assert!(out.ends_with('…'));
        assert!(!out.contains('\n'));
    }

    #[test]
    fn invalid_file_name_rejected_before_any_request() {
        let dir = TempDir::new("invalid-name");
        let res = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: "http://127.0.0.1:9/x".to_string(),
                file_name: Some("../evil.bin".to_string()),
                ..Default::default()
            },
            dir.path(),
        ));
        let err = res.unwrap_err();
        assert!(err.contains("文件名非法"), "{err}");
        assert!(!dir.path().join("downloads").exists());
    }

    #[test]
    fn blocked_loopback_without_allowlist_is_rejected() {
        let dir = TempDir::new("blocked");
        let _lock = allowlist_test_lock();
        set_allowed_private_hosts(vec![]);
        let res = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: "http://127.0.0.1:9/file.bin".to_string(),
                ..Default::default()
            },
            dir.path(),
        ));
        let err = res.unwrap_err();
        assert!(err.contains("拦截"), "{err}");
        assert!(!dir.path().join("downloads").exists());
        // 非 http(s) 协议同样拒绝
        let res = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: "file:///etc/passwd".to_string(),
                ..Default::default()
            },
            dir.path(),
        ));
        assert!(res.unwrap_err().contains("协议被拒绝"));
    }

    #[test]
    fn pre_canceled_request_returns_canceled_without_network() {
        let dir = TempDir::new("pre-cancel");
        let id = "req_stream_pre_cancel";
        abort_request(id);
        let err = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: "http://127.0.0.1:9/file.bin".to_string(),
                request_id: Some(id.to_string()),
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap_err();
        assert!(err.contains("PF_FETCH_CANCELED"), "{err}");
        assert!(!dir.path().join("downloads").exists());
    }

    #[test]
    fn streams_large_body_to_downloads_without_part_leftover() {
        let dir = TempDir::new("ok");
        let body: Vec<u8> = (0..200_000).map(|i| (i % 251) as u8).collect();
        let body_srv = body.clone();
        let server = TestServer::start(move |mut s| {
            let req = read_request_head(&mut s);
            assert!(req.starts_with("GET /files/clip.mp4 HTTP/1.1"), "{req}");
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body_srv.len()
            );
            let _ = s.write_all(head.as_bytes());
            for chunk in body_srv.chunks(7168) {
                if s.write_all(chunk).is_err() {
                    return;
                }
            }
            let _ = s.flush();
        });
        let _allow = LoopbackAllowGuard::new();
        allow_loopback_urls(&[server.url("/")]);
        let url = server.url("/files/clip.mp4");
        let res = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: url.clone(),
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap();
        assert_eq!(res.bytes, body.len() as u64);
        assert_eq!(res.file_name, "clip.mp4");
        assert_eq!(res.content_type.as_deref(), Some("video/mp4"));
        assert_eq!(res.url, url);
        let final_path = PathBuf::from(&res.path);
        assert_eq!(final_path.parent().unwrap(), dir.path().join("downloads"));
        assert_eq!(fs::read(&final_path).unwrap(), body);
        assert_eq!(
            files_in_dir(&dir.path().join("downloads")),
            vec!["clip.mp4"]
        );
    }

    /// 超过 64MB 的真实流式下载：本地 `TcpListener` 逐块写 65MB+123 字节固定 64KB 块，
    /// 生产核心逐块落盘；只抽查头/尾/中段字节（不整体读入内存），校验无 `.part` 残留与目录清理。
    #[test]
    fn stream_download_over_64mb_writes_exact_bytes_without_part_leftover() {
        const BLOCK: usize = 64 * 1024;
        const TOTAL: u64 = 65 * 1024 * 1024 + 123;
        // 每个 64KB 块内为同一字节，按块序号变化；可 O(1) 计算任意偏移的期望值
        fn pattern_byte(offset: u64) -> u8 {
            ((offset / BLOCK as u64) as u8)
                .wrapping_mul(37)
                .wrapping_add(11)
        }

        let dir = TempDir::new("over-64mb");
        let server = TestServer::start(|mut s| {
            let _ = read_request_head(&mut s);
            let _ = s.set_write_timeout(Some(Duration::from_secs(15)));
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {TOTAL}\r\nConnection: close\r\n\r\n"
            );
            if s.write_all(head.as_bytes()).is_err() {
                return;
            }
            let mut block = vec![0u8; BLOCK];
            let mut written: u64 = 0;
            while written < TOTAL {
                let chunk_len = ((TOTAL - written) as usize).min(BLOCK);
                block[..chunk_len].fill(pattern_byte(written));
                if s.write_all(&block[..chunk_len]).is_err() {
                    return;
                }
                written += chunk_len as u64;
            }
            let _ = s.flush();
        });
        let _allow = LoopbackAllowGuard::new();
        allow_loopback_urls(&[server.url("/")]);
        let started = Instant::now();
        let res = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: server.url("/big.bin"),
                file_name: Some("big.bin".to_string()),
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap();
        let elapsed = started.elapsed();
        eprintln!(">64MB 流式下载 {TOTAL} 字节耗时 {elapsed:?}");

        assert_eq!(res.bytes, TOTAL);
        assert_eq!(res.file_name, "big.bin");
        let final_path = PathBuf::from(&res.path);
        assert_eq!(final_path.parent().unwrap(), dir.path().join("downloads"));
        assert_eq!(fs::metadata(&final_path).unwrap().len(), TOTAL);

        // 抽查头/块边界/中段/尾，不把 65MB 整体读入内存
        let mut file = File::open(&final_path).unwrap();
        let mut head = vec![0u8; 1024];
        file.read_exact(&mut head).unwrap();
        assert!(head.iter().all(|&b| b == pattern_byte(0)), "头部字节不符");

        file.seek(SeekFrom::Start(BLOCK as u64 - 2)).unwrap();
        let mut boundary = [0u8; 4];
        file.read_exact(&mut boundary).unwrap();
        assert_eq!(boundary[0], pattern_byte(0));
        assert_eq!(boundary[1], pattern_byte(0));
        assert_eq!(boundary[2], pattern_byte(BLOCK as u64));
        assert_eq!(boundary[3], pattern_byte(BLOCK as u64));

        let mid_offset = TOTAL / 2;
        file.seek(SeekFrom::Start(mid_offset)).unwrap();
        let mut mid = vec![0u8; 4096];
        file.read_exact(&mut mid).unwrap();
        assert!(
            mid.iter().all(|&b| b == pattern_byte(mid_offset)),
            "中段字节不符"
        );

        let tail_offset = TOTAL - 123;
        file.seek(SeekFrom::Start(tail_offset)).unwrap();
        let mut tail = [0u8; 123];
        file.read_exact(&mut tail).unwrap();
        assert!(
            tail.iter().all(|&b| b == pattern_byte(tail_offset)),
            "尾部字节不符"
        );

        // 只留下最终文件，无 `.part` 临时文件残留
        assert_eq!(files_in_dir(&dir.path().join("downloads")), vec!["big.bin"]);
        assert!(files_in_dir(dir.path()).contains(&"downloads".to_string()));
    }

    #[test]
    fn content_length_over_limit_is_rejected_without_creating_files() {
        let dir = TempDir::new("cl-limit");
        let server = TestServer::start(|mut s| {
            let _ = read_request_head(&mut s);
            let _ = s.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n",
            );
            let _ = s.write_all(&[1u8; 4096]);
        });
        let _allow = LoopbackAllowGuard::new();
        allow_loopback_urls(&[server.url("/")]);
        let err = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: server.url("/big.bin"),
                max_bytes: Some(1024),
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap_err();
        assert!(err.contains("超过下载上限"), "{err}");
        assert!(!dir.path().join("downloads").exists());
    }

    #[test]
    fn stream_over_limit_aborts_and_cleans_up_part_file() {
        let dir = TempDir::new("stream-limit");
        let server = TestServer::start(|mut s| {
            let _ = read_request_head(&mut s);
            // 无 Content-Length（close 界定长度），只能流式累计发现超限
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n");
            let chunk = [7u8; 2048];
            for _ in 0..8 {
                if s.write_all(&chunk).is_err() {
                    return;
                }
            }
            let _ = s.flush();
        });
        let _allow = LoopbackAllowGuard::new();
        allow_loopback_urls(&[server.url("/")]);
        let err = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: server.url("/stream.bin"),
                max_bytes: Some(1024),
                file_name: Some("stream.bin".to_string()),
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap_err();
        assert!(err.contains("超过下载上限"), "{err}");
        assert!(files_in_dir(&dir.path().join("downloads")).is_empty());
    }

    #[test]
    fn non_2xx_error_body_is_redacted_truncated_and_not_written() {
        let dir = TempDir::new("http-error");
        let server = TestServer::start(|mut s| {
            let _ = read_request_head(&mut s);
            let body = format!("password=hunter2 token=abc123 {}", "x".repeat(40_000));
            let head = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = s.write_all(head.as_bytes());
            let _ = s.write_all(body.as_bytes());
            let _ = s.flush();
        });
        let _allow = LoopbackAllowGuard::new();
        allow_loopback_urls(&[server.url("/")]);
        let err = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: server.url("/fail.bin"),
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap_err();
        assert!(err.starts_with("下载失败（HTTP 500）"), "{err}");
        assert!(!err.contains("hunter2"), "{err}");
        assert!(!err.contains("abc123"), "{err}");
        assert!(err.contains("[REDACTED]"), "{err}");
        assert!(
            err.chars().count() <= MAX_ERROR_CHARS,
            "len={}",
            err.chars().count()
        );
        assert!(!dir.path().join("downloads").exists());
    }

    #[test]
    fn cross_origin_redirect_strips_sensitive_headers_and_derives_final_name() {
        let dir = TempDir::new("redirect");
        let seen_headers: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let seen_for_server = seen_headers.clone();
        let final_server = TestServer::start(move |mut s| {
            let req = read_request_head(&mut s);
            *seen_for_server.lock().unwrap() = req.clone();
            let head = "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello";
            let _ = s.write_all(head.as_bytes());
            let _ = s.flush();
        });
        let final_url = final_server.url("/media/redirected.mp4");
        let target_loc = final_url.clone();
        let first_server = TestServer::start(move |mut s| {
            let req = read_request_head(&mut s);
            assert!(req
                .to_ascii_lowercase()
                .contains("authorization: bearer topsecret"));
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: {target_loc}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = s.write_all(resp.as_bytes());
            let _ = s.flush();
        });
        let _allow = LoopbackAllowGuard::new();
        allow_loopback_urls(&[first_server.url("/"), final_server.url("/")]);
        let res = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: first_server.url("/start"),
                headers: vec![
                    ("accept".to_string(), "application/json".to_string()),
                    ("authorization".to_string(), "Bearer topsecret".to_string()),
                    ("x-api-key".to_string(), "secret-key".to_string()),
                    ("cookie".to_string(), "sid=abc".to_string()),
                ],
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap();
        assert_eq!(res.file_name, "redirected.mp4");
        assert_eq!(res.bytes, 5);
        assert_eq!(res.url, final_url);
        drop(first_server);
        let mut final_server = final_server;
        final_server.join();
        let got = seen_headers.lock().unwrap().clone().to_ascii_lowercase();
        assert!(got.contains("get /media/redirected.mp4 http/1.1"), "{got}");
        assert!(got.contains("accept: application/json"), "{got}");
        assert!(!got.contains("authorization"), "{got}");
        assert!(!got.contains("topsecret"), "{got}");
        assert!(!got.contains("x-api-key"), "{got}");
        assert!(!got.contains("secret-key"), "{got}");
        assert!(!got.contains("cookie"), "{got}");
        assert_eq!(
            fs::read(dir.path().join("downloads").join("redirected.mp4")).unwrap(),
            b"hello"
        );
    }

    #[test]
    fn duplicate_file_name_appends_suffix_without_overwriting() {
        let dir = TempDir::new("dupe");
        let make_server = |body: &'static [u8]| {
            TestServer::start(move |mut s| {
                let _ = read_request_head(&mut s);
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(head.as_bytes());
                let _ = s.write_all(body);
                let _ = s.flush();
            })
        };
        let _allow = LoopbackAllowGuard::new();
        let s1 = make_server(b"first");
        allow_loopback_urls(&[s1.url("/")]);
        let r1 = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: s1.url("/a"),
                file_name: Some("same.bin".to_string()),
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap();
        let s2 = make_server(b"second");
        allow_loopback_urls(&[s2.url("/")]);
        let r2 = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: s2.url("/a"),
                file_name: Some("same.bin".to_string()),
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap();
        assert_eq!(r1.file_name, "same.bin");
        assert_eq!(r2.file_name, "same-1.bin");
        assert_eq!(fs::read(&r1.path).unwrap(), b"first");
        assert_eq!(fs::read(&r2.path).unwrap(), b"second");
        assert_eq!(
            files_in_dir(&dir.path().join("downloads")),
            vec!["same-1.bin", "same.bin"]
        );
        assert_ne!(r1.path, r2.path);
    }

    #[test]
    fn abort_during_stream_wakes_reader_and_cleans_part_file() {
        let dir = TempDir::new("cancel");
        let server = TestServer::start(|mut s| {
            let _ = read_request_head(&mut s);
            let _ = s.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n",
            );
            let _ = s.write_all(&[9u8; 1024]);
            let _ = s.flush();
            // 故意停顿，等待客户端读取下一块时被 pf_abort 唤醒。
            // 停顿给 1500ms（取消在 120ms 触发），留出充足的并行 CI 线程调度余量，
            // 避免线程短暂调度延迟撞上墙钟预算造成假失败；若取消失效仍会卡满 1500ms 而失败。
            thread::sleep(Duration::from_millis(1500));
            let _ = s.write_all(&[9u8; 1024]);
        });
        let _allow = LoopbackAllowGuard::new();
        allow_loopback_urls(&[server.url("/")]);
        let request_id = "req_stream_cancel_inflight";
        let cancel_id = request_id.to_string();
        let cancel_handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(120));
            abort_request(&cancel_id);
        });
        let started = Instant::now();
        let err = tauri::async_runtime::block_on(download_stream_to_dir(
            StreamFetchArgs {
                url: server.url("/slow.bin"),
                request_id: Some(request_id.to_string()),
                file_name: Some("slow.bin".to_string()),
                ..Default::default()
            },
            dir.path(),
        ))
        .unwrap_err();
        let elapsed = started.elapsed();
        cancel_handle.join().unwrap();
        assert!(err.contains("PF_FETCH_CANCELED"), "{err}");
        assert!(
            elapsed < Duration::from_millis(1000),
            "取消应即时返回（远早于服务端 1500ms 停顿结束），实际 {:?}",
            elapsed
        );
        assert!(files_in_dir(&dir.path().join("downloads")).is_empty());
    }

    #[test]
    fn downloads_dir_symlink_is_rejected() {
        let dir = TempDir::new("symlink");
        #[cfg(unix)]
        {
            let outside = TempDir::new("outside");
            std::os::unix::fs::symlink(outside.path(), dir.path().join("downloads")).unwrap();
            let server = TestServer::start(|mut s| {
                let _ = read_request_head(&mut s);
                let _ = s.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                );
            });
            let _allow = LoopbackAllowGuard::new();
            allow_loopback_urls(&[server.url("/")]);
            let err = tauri::async_runtime::block_on(download_stream_to_dir(
                StreamFetchArgs {
                    url: server.url("/x.bin"),
                    ..Default::default()
                },
                dir.path(),
            ))
            .unwrap_err();
            assert!(err.contains("下载目录校验失败"), "{err}");
            assert!(files_in_dir(outside.path()).is_empty());
        }
        #[cfg(windows)]
        {
            // Windows 创建符号链接需额外权限：改为验证 downloads 被普通文件占用时拒绝
            let downloads = dir.path().join("downloads");
            fs::write(&downloads, b"occupied").unwrap();
            let server = TestServer::start(|mut s| {
                let _ = read_request_head(&mut s);
                let _ = s.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                );
            });
            let _allow = LoopbackAllowGuard::new();
            allow_loopback_urls(&[server.url("/")]);
            let err = tauri::async_runtime::block_on(download_stream_to_dir(
                StreamFetchArgs {
                    url: server.url("/x.bin"),
                    ..Default::default()
                },
                dir.path(),
            ))
            .unwrap_err();
            assert!(err.contains("下载目录校验失败"), "{err}");
            assert_eq!(fs::read(&downloads).unwrap(), b"occupied");
        }
    }

    fn write_download(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let downloads = dir.join("downloads");
        fs::create_dir_all(&downloads).unwrap();
        let p = downloads.join(name);
        fs::write(&p, bytes).unwrap();
        p
    }

    #[test]
    fn download_info_and_chunk_read_roundtrip() {
        let dir = TempDir::new("dl-read");
        let body: Vec<u8> = (0..20_000).map(|i| (i % 253) as u8).collect();
        write_download(dir.path(), "clip.bin", &body);

        let info = download_info_in_dir("clip.bin", dir.path()).unwrap();
        assert_eq!(info.name, "clip.bin");
        assert_eq!(info.bytes, body.len() as u64);

        let mut joined: Vec<u8> = Vec::new();
        let mut offset: u64 = 0;
        loop {
            let chunk = read_download_chunk_in_dir("clip.bin", offset, 7000, dir.path()).unwrap();
            if chunk.is_empty() {
                break;
            }
            offset += chunk.len() as u64;
            joined.extend_from_slice(&chunk);
        }
        assert_eq!(joined, body);
        assert_eq!(offset, body.len() as u64);

        // EOF / 越界 / 0 长均返回空字节，不报错
        assert!(
            read_download_chunk_in_dir("clip.bin", offset, 7000, dir.path())
                .unwrap()
                .is_empty()
        );
        assert!(
            read_download_chunk_in_dir("clip.bin", offset + 10_000, 7000, dir.path())
                .unwrap()
                .is_empty()
        );
        assert!(read_download_chunk_in_dir("clip.bin", 0, 0, dir.path())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn read_chunk_max_len_boundary_and_over_limit_rejected() {
        let dir = TempDir::new("dl-chunk-max");
        let size = MAX_READ_CHUNK_BYTES as usize + 17;
        let body: Vec<u8> = (0..size).map(|i| (i % 241) as u8).collect();
        write_download(dir.path(), "big.bin", &body);

        let first =
            read_download_chunk_in_dir("big.bin", 0, MAX_READ_CHUNK_BYTES, dir.path()).unwrap();
        assert_eq!(first.len(), MAX_READ_CHUNK_BYTES as usize);
        let second = read_download_chunk_in_dir(
            "big.bin",
            u64::from(MAX_READ_CHUNK_BYTES),
            MAX_READ_CHUNK_BYTES,
            dir.path(),
        )
        .unwrap();
        assert_eq!(second.len(), 17);
        let mut joined = first;
        joined.extend_from_slice(&second);
        assert_eq!(joined, body);

        let err = read_download_chunk_in_dir("big.bin", 0, MAX_READ_CHUNK_BYTES + 1, dir.path())
            .unwrap_err();
        assert!(err.contains("单次读取长度超过上限"), "{err}");
    }

    #[test]
    fn download_helpers_reject_invalid_names_missing_and_traversal() {
        let dir = TempDir::new("dl-invalid");
        let body = b"ok";
        write_download(dir.path(), "ok.bin", body);

        let too_long = format!("{}.bin", "a".repeat(78));
        for bad in [
            "",
            ".hidden",
            "..",
            "a..bin",
            "../ok.bin",
            "sub/ok.bin",
            "sub\\ok.bin",
            "中文.bin",
            too_long.as_str(),
        ] {
            assert!(
                download_info_in_dir(bad, dir.path())
                    .unwrap_err()
                    .contains("文件名非法"),
                "info {bad:?}"
            );
            assert!(
                read_download_chunk_in_dir(bad, 0, 16, dir.path())
                    .unwrap_err()
                    .contains("文件名非法"),
                "read {bad:?}"
            );
            assert!(
                remove_download_in_dir(bad, dir.path())
                    .unwrap_err()
                    .contains("文件名非法"),
                "remove {bad:?}"
            );
        }

        assert!(download_info_in_dir("missing.bin", dir.path())
            .unwrap_err()
            .contains("不存在"));
        assert!(read_download_chunk_in_dir("missing.bin", 0, 16, dir.path())
            .unwrap_err()
            .contains("不存在"));
        assert!(!remove_download_in_dir("missing.bin", dir.path()).unwrap());
        assert_eq!(
            fs::read(dir.path().join("downloads").join("ok.bin")).unwrap(),
            body
        );

        // 下载目录不存在：info/read 报不存在，remove 返回 false（不创建目录）
        let empty = TempDir::new("dl-nodir");
        assert!(download_info_in_dir("ok.bin", empty.path())
            .unwrap_err()
            .contains("不存在"));
        assert!(read_download_chunk_in_dir("ok.bin", 0, 16, empty.path())
            .unwrap_err()
            .contains("不存在"));
        assert!(!remove_download_in_dir("ok.bin", empty.path()).unwrap());
        assert!(!empty.path().join("downloads").exists());
    }

    #[test]
    fn remove_download_deletes_file_and_missing_returns_false() {
        let dir = TempDir::new("dl-remove");
        let path = write_download(dir.path(), "temp.mp4", b"0123456789");
        assert!(remove_download_in_dir("temp.mp4", dir.path()).unwrap());
        assert!(!path.exists());
        assert!(!remove_download_in_dir("temp.mp4", dir.path()).unwrap());
        assert!(download_info_in_dir("temp.mp4", dir.path())
            .unwrap_err()
            .contains("不存在"));
    }

    #[test]
    fn downloads_dir_occupied_by_regular_file_is_rejected_for_read_and_remove() {
        let dir = TempDir::new("dl-dir-file");
        fs::write(dir.path().join("downloads"), b"occupied").unwrap();
        for err in [
            download_info_in_dir("a.bin", dir.path()).unwrap_err(),
            read_download_chunk_in_dir("a.bin", 0, 16, dir.path()).unwrap_err(),
            remove_download_in_dir("a.bin", dir.path()).unwrap_err(),
        ] {
            assert!(err.contains("下载目录校验失败"), "{err}");
        }
        assert_eq!(fs::read(dir.path().join("downloads")).unwrap(), b"occupied");
    }

    #[test]
    fn symlink_download_file_is_rejected_and_target_untouched() {
        #[cfg(unix)]
        {
            let dir = TempDir::new("dl-symlink-file");
            let outside = TempDir::new("dl-outside");
            let secret = outside.path().join("secret.bin");
            fs::write(&secret, b"outside-secret").unwrap();
            let downloads = dir.path().join("downloads");
            fs::create_dir_all(&downloads).unwrap();
            std::os::unix::fs::symlink(&secret, downloads.join("link.bin")).unwrap();

            assert!(download_info_in_dir("link.bin", dir.path())
                .unwrap_err()
                .contains("下载文件校验失败"));
            assert!(read_download_chunk_in_dir("link.bin", 0, 16, dir.path())
                .unwrap_err()
                .contains("下载文件校验失败"));
            assert!(remove_download_in_dir("link.bin", dir.path())
                .unwrap_err()
                .contains("下载文件校验失败"));
            assert_eq!(fs::read(&secret).unwrap(), b"outside-secret");
            assert!(downloads.join("link.bin").symlink_metadata().is_ok());
        }
        #[cfg(windows)]
        {
            // Windows 创建符号链接需额外权限：改为验证目录项（非普通文件）被拒绝
            let dir = TempDir::new("dl-nonfile");
            let downloads = dir.path().join("downloads");
            fs::create_dir_all(downloads.join("dir.bin")).unwrap();
            assert!(download_info_in_dir("dir.bin", dir.path())
                .unwrap_err()
                .contains("下载文件校验失败"));
            assert!(read_download_chunk_in_dir("dir.bin", 0, 16, dir.path())
                .unwrap_err()
                .contains("下载文件校验失败"));
            assert!(remove_download_in_dir("dir.bin", dir.path())
                .unwrap_err()
                .contains("下载文件校验失败"));
            assert!(downloads.join("dir.bin").is_dir());
        }
    }
}
