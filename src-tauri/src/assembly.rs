//! 桌面端 ffmpeg 拼接执行（C2 Phase 3）。
//!
//! 边界：
//! - 只负责“在本机执行拼接”这一件事：探测 ffmpeg、把片段上传到按 job 隔离的沙箱目录、
//!   以固定参数数组调用 ffmpeg、取消运行中的子进程。
//! - 不读取/修改前端数据库（IndexedDB），不调用任何云厂商，不发起网络请求；输出写到
//!   `<data_dir>/exports/<output_name>`，任务临时目录 `<data_dir>/exports/jobs/<job>/` 在任务结束时清理。
//! - ffmpeg 永远是 `Command::new(path).args([...])`，绝不经过 shell；不接受的任意 ffmpeg 参数。
//! - 所有进入路径的字符串都先过白名单；job 名与片段名必须是单个普通路径组件；写入/执行前
//!   用 canonicalize 复核目录仍在 `exports/jobs/<job>` 之下，防路径穿越与符号链接改写。

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

#[cfg(test)]
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::http::HeaderMap;
use tauri::ipc::InvokeBody;

use crate::secrets::{app_data_dir, redact_secrets};

/// 单个片段上限：512MB（前端资产上限 200MB，这里留出余量并防御异常调用）。
pub(crate) const MAX_CLIP_BYTES: usize = 512 * 1024 * 1024;
/// 元数据头解码后的 JSON 字节上限（job/name 很短，留足余量）。
const MAX_META_BYTES: usize = 4 * 1024;
/// 原始字节上传形态下携带 `{ job, name }` 的 IPC 请求头名。
const META_HEADER: &str = "x-pf-assembly-meta";
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(50);
const STDERR_TAIL_BYTES: usize = 16 * 1024;
const ERROR_TAIL_LINES: usize = 8;
const ERROR_TAIL_CHARS: usize = 1200;
/// 取消时返回给前端的固定错误文本（前端按此识别取消，而非失败）。
pub(crate) const ASSEMBLY_CANCELED_ERR: &str = "已取消";

/// `pf_ffmpeg_probe` 返回：不可用时 `available=false`，`reason` 为可读原因，不 panic。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FfmpegInfo {
    available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

/// `pf_assembly_run` 返回：输出绝对路径、文件大小与耗时。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssemblyResult {
    path: String,
    bytes: u64,
    elapsed_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
struct UploadMeta {
    job: String,
    name: String,
}

/* ---------------- 白名单校验 ---------------- */

/// job：仅 `[a-z0-9-]{8,40}`。不含点/斜杠，天然不能作为路径穿越段。
pub(crate) fn validate_job_id(job: &str) -> Result<(), String> {
    let ok = (8..=40).contains(&job.len())
        && job
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if ok {
        Ok(())
    } else {
        Err("任务标识非法（仅允许 8–40 位小写字母、数字、连字符）".to_string())
    }
}

fn is_valid_clip_name(name: &str) -> bool {
    (1..=80).contains(&name.len())
        && !name.starts_with('.')
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// 片段名：仅 `[A-Za-z0-9._-]{1,80}`，不得以 `.` 开头、不得包含 `..`。
pub(crate) fn validate_clip_name(name: &str) -> Result<(), String> {
    if is_valid_clip_name(name) {
        Ok(())
    } else {
        Err(
            "片段文件名非法（仅允许 1–80 位字母、数字、点、下划线、连字符，且不得以点开头或包含 ..）"
                .to_string(),
        )
    }
}

fn single_normal_component(text: &str) -> bool {
    let mut comps = Path::new(text).components();
    matches!(
        (comps.next(), comps.next()),
        (Some(Component::Normal(part)), None) if part == OsStr::new(text)
    )
}

/// 输出名白名单（与 TS `safeOutputName` 的字符集/去首尾 `-.`/100 字符/`.mp4` 后缀规则等价）。
/// 与 TS 的“剥离非法字符”不同：这里遇到非法字符直接报错，不落盘；前端先经
/// `safeOutputFileName` 清洗后再传入，因此正常调用不会触发错误。
fn normalize_output_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 1024
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(
            "输出文件名非法（仅允许字母、数字、点、下划线、连字符，且不能为空）".to_string(),
        );
    }
    let base = trimmed.trim_matches(|c| c == '-' || c == '.');
    let base = if base.len() > 100 { &base[..100] } else { base };
    if base.is_empty() {
        return Err("输出文件名非法：去掉首尾 . 和 - 后为空".to_string());
    }
    let out = if base.to_ascii_lowercase().ends_with(".mp4") {
        base.to_string()
    } else {
        format!("{base}.mp4")
    };
    if !single_normal_component(&out) {
        return Err("输出文件名非法".to_string());
    }
    Ok(out)
}

/* ---------------- ffmpeg 定位与探测 ---------------- */

fn ffmpeg_bin_name() -> &'static str {
    if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    }
}

fn clean_env_path(raw: &str) -> String {
    raw.trim().trim_matches('"').trim().to_string()
}

/// 纯函数：按优先级定位 ffmpeg。
/// - `override_path` 非空（`PF_FFMPEG_PATH`）：只认它，不存在即失败，不回退 PATH（避免测试或自定义安装被静默绕过）。
/// - 否则在 `path_env` 的目录里找 `ffmpeg` / `ffmpeg.exe`；跳过空目录项（防当前工作目录注入）。
fn resolve_ffmpeg_executable(
    override_path: Option<&OsStr>,
    path_env: Option<&OsStr>,
) -> Result<PathBuf, String> {
    if let Some(raw) = override_path {
        let cleaned = clean_env_path(&raw.to_string_lossy());
        if !cleaned.is_empty() {
            let p = PathBuf::from(&cleaned);
            if p.is_file() {
                return Ok(p);
            }
            return Err(format!(
                "环境变量 PF_FFMPEG_PATH 指向的文件不存在或不是文件：{cleaned}"
            ));
        }
    }
    let path_value = path_env.unwrap_or_else(|| OsStr::new(""));
    for dir in std::env::split_paths(path_value) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(ffmpeg_bin_name());
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err(
        "未找到 ffmpeg：请安装 ffmpeg 并加入 PATH，或设置环境变量 PF_FFMPEG_PATH 指向 ffmpeg 可执行文件"
            .to_string(),
    )
}

fn resolve_ffmpeg_from_env() -> Result<PathBuf, String> {
    let override_path = std::env::var_os("PF_FFMPEG_PATH");
    let path_env = std::env::var_os("PATH");
    resolve_ffmpeg_executable(override_path.as_deref(), path_env.as_deref())
}

fn extract_version_line(raw: &str) -> Option<String> {
    let line = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    let cleaned: String = line.chars().filter(|c| !c.is_control()).take(200).collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// 探测实现（环境读取抽为参数，便于并发单测隔离，不修改全局 env）。
fn probe_ffmpeg_with(override_path: Option<&OsStr>, path_env: Option<&OsStr>) -> FfmpegInfo {
    let path = match resolve_ffmpeg_executable(override_path, path_env) {
        Ok(p) => p,
        Err(reason) => {
            return FfmpegInfo {
                available: false,
                path: None,
                version: None,
                reason: Some(reason),
            }
        }
    };
    let path_str = path.to_string_lossy().into_owned();
    let mut child = match Command::new(&path)
        .arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return FfmpegInfo {
                available: false,
                path: Some(path_str),
                version: None,
                reason: Some(format!("无法启动 ffmpeg：{e}")),
            }
        }
    };

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if started.elapsed() >= PROBE_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return FfmpegInfo {
                    available: false,
                    path: Some(path_str),
                    version: None,
                    reason: Some(format!("等待 ffmpeg 退出失败：{e}")),
                };
            }
        }
    };

    // 进程已退出或已被 kill：此时读取管道不会无限阻塞（-version 输出很小，超时场景也已关闭管道）。
    let mut stdout_buf = Vec::new();
    if let Some(mut out) = child.stdout.take() {
        let _ = out.read_to_end(&mut stdout_buf);
    }
    let mut stderr_buf = Vec::new();
    if let Some(mut err) = child.stderr.take() {
        let _ = err.read_to_end(&mut stderr_buf);
    }

    let Some(status) = status else {
        return FfmpegInfo {
            available: false,
            path: Some(path_str),
            version: None,
            reason: Some("检查 ffmpeg 超时（5 秒），已终止".to_string()),
        };
    };
    if !status.success() {
        let code = status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "未知".to_string());
        let combined = if stderr_buf.is_empty() {
            &stdout_buf
        } else {
            &stderr_buf
        };
        let tail = sanitize_error_tail(
            &String::from_utf8_lossy(combined),
            ERROR_TAIL_LINES,
            ERROR_TAIL_CHARS,
        );
        let reason = if tail.is_empty() {
            format!("ffmpeg -version 执行失败（退出码 {code}）")
        } else {
            format!("ffmpeg -version 执行失败（退出码 {code}）：{tail}")
        };
        return FfmpegInfo {
            available: false,
            path: Some(path_str),
            version: None,
            reason: Some(reason),
        };
    }
    let version = extract_version_line(&String::from_utf8_lossy(&stdout_buf));
    FfmpegInfo {
        available: true,
        path: Some(path_str),
        version,
        reason: None,
    }
}

/// 检查本机 ffmpeg 是否可用（`PF_FFMPEG_PATH` 优先，否则 PATH）。
#[tauri::command]
pub async fn pf_ffmpeg_probe() -> Result<FfmpegInfo, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let override_path = std::env::var_os("PF_FFMPEG_PATH");
        let path_env = std::env::var_os("PATH");
        probe_ffmpeg_with(override_path.as_deref(), path_env.as_deref())
    })
    .await
    .map_err(|e| format!("检查 ffmpeg 失败：{e}"))
}

/* ---------------- 上传载荷解析 ---------------- */

#[derive(Debug)]
struct UploadPayload<'a> {
    meta: UploadMeta,
    data: Cow<'a, [u8]>,
}

fn ensure_clip_size_with(len: usize, max: usize) -> Result<(), String> {
    if len > max {
        Err(format!("片段超过 {}MB 上限", max / 1024 / 1024))
    } else {
        Ok(())
    }
}

fn ensure_clip_size(len: usize) -> Result<(), String> {
    ensure_clip_size_with(len, MAX_CLIP_BYTES)
}

fn parse_json_byte_array(v: &serde_json::Value) -> Result<Vec<u8>, String> {
    crate::ipc_payload::parse_json_bytes_array(v, "pf_assembly_upload", &ensure_clip_size)
}

/// 旧 JSON 参数形态：`{ job, name, body?: base64 | number[] | null }`（或 `data` 别名）。
fn parse_legacy_upload_json(v: &serde_json::Value) -> Result<(UploadMeta, Vec<u8>), String> {
    let obj = v
        .as_object()
        .ok_or_else(|| "pf_assembly_upload 参数非法：应为 JSON 对象".to_string())?;
    let job = obj
        .get("job")
        .and_then(|x| x.as_str())
        .ok_or_else(|| "pf_assembly_upload 缺少 job".to_string())?;
    let name = obj
        .get("name")
        .and_then(|x| x.as_str())
        .ok_or_else(|| "pf_assembly_upload 缺少 name".to_string())?;
    let data = match obj.get("body").or_else(|| obj.get("data")) {
        None | Some(serde_json::Value::Null) => Vec::new(),
        Some(serde_json::Value::String(s)) => {
            if s.len() > MAX_CLIP_BYTES.div_ceil(3) * 4 {
                return Err(format!("片段超过 {}MB 上限", MAX_CLIP_BYTES / 1024 / 1024));
            }
            crate::ipc_payload::base64_decode(s, "片段 base64 解码失败")?
        }
        Some(other) => parse_json_byte_array(other)?,
    };
    ensure_clip_size(data.len())?;
    Ok((
        UploadMeta {
            job: job.to_string(),
            name: name.to_string(),
        },
        data,
    ))
}

fn validate_upload_meta(meta: &UploadMeta) -> Result<(), String> {
    validate_job_id(&meta.job)?;
    validate_clip_name(&meta.name)?;
    Ok(())
}

fn parse_upload_payload<'a>(
    body: &'a InvokeBody,
    headers: &HeaderMap,
) -> Result<UploadPayload<'a>, String> {
    if let Some((meta, data)) = crate::ipc_payload::extract_meta_and_body::<UploadMeta>(
        body,
        headers,
        META_HEADER,
        MAX_META_BYTES,
        "pf_assembly_upload",
        &ensure_clip_size,
    )? {
        validate_upload_meta(&meta)?;
        if data.is_empty() {
            return Err("片段内容为空".to_string());
        }
        return Ok(UploadPayload { meta, data });
    }
    match body {
        InvokeBody::Json(v) => {
            let (meta, data) = parse_legacy_upload_json(v)?;
            validate_upload_meta(&meta)?;
            if data.is_empty() {
                return Err("片段内容为空".to_string());
            }
            Ok(UploadPayload {
                meta,
                data: Cow::Owned(data),
            })
        }
        InvokeBody::Raw(_) => Err("pf_assembly_upload 原始请求体缺少元数据头".to_string()),
    }
}

/* ---------------- 文件沙箱 ---------------- */

fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn reject_symlink_or_non_dir(path: &Path, label: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(md) if md.file_type().is_symlink() || !md.is_dir() => {
            Err(format!("{label}校验失败（疑似符号链接或非目录）"))
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("检查{label}失败：{e}")),
    }
}

/// 创建并复核 `<data_dir>/exports/jobs/<job>/clips`，返回**原始**（非 `\\?\` 前缀）路径。
fn prepare_clip_dir(data_dir: &Path, job: &str) -> Result<PathBuf, String> {
    validate_job_id(job)?;
    if !single_normal_component(job) {
        return Err("任务标识非法".to_string());
    }
    let jobs_base = data_dir.join("exports").join("jobs");
    fs::create_dir_all(&jobs_base).map_err(|e| format!("创建导出任务目录失败：{e}"))?;
    let jobs_real =
        fs::canonicalize(&jobs_base).map_err(|e| format!("解析导出任务目录失败：{e}"))?;
    let job_dir = jobs_base.join(job);
    reject_symlink_or_non_dir(&job_dir, "任务目录")?;
    let clips_dir = job_dir.join("clips");
    reject_symlink_or_non_dir(&clips_dir, "片段目录")?;
    fs::create_dir_all(&clips_dir).map_err(|e| format!("创建片段目录失败：{e}"))?;
    let job_real = fs::canonicalize(&job_dir).map_err(|e| format!("解析任务目录失败：{e}"))?;
    let clips_real = fs::canonicalize(&clips_dir).map_err(|e| format!("解析片段目录失败：{e}"))?;
    if job_real != jobs_real.join(job) || clips_real != jobs_real.join(job).join("clips") {
        return Err("任务目录校验失败（疑似路径穿越或符号链接）".to_string());
    }
    Ok(clips_dir)
}

/// 写入单个片段：先写隐藏临时文件再改名，任何失败都清理临时文件；目标存在时先移除，避免跟随旧符号链接。
fn write_clip_in(clips_dir: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    validate_clip_name(name)?;
    if !single_normal_component(name) {
        return Err("片段文件名非法".to_string());
    }
    if bytes.is_empty() {
        return Err("片段内容为空".to_string());
    }
    ensure_clip_size(bytes.len())?;
    let target = clips_dir.join(name);
    if target.parent() != Some(clips_dir) || target.file_name() != Some(OsStr::new(name)) {
        return Err("片段路径非法".to_string());
    }
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = clips_dir.join(format!(".upload-{}-{seq}.part", std::process::id()));
    let result = (|| -> Result<(), String> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("创建片段临时文件失败：{e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("写入片段失败：{e}"))?;
        f.flush().map_err(|e| format!("刷新片段失败：{e}"))?;
        drop(f);
        match fs::symlink_metadata(&target) {
            Ok(md) if md.is_dir() && !md.file_type().is_symlink() => {
                return Err("目标片段名被目录占用".to_string())
            }
            Ok(_) => fs::remove_file(&target).map_err(|e| format!("替换已有片段失败：{e}"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("检查目标片段失败：{e}")),
        }
        fs::rename(&tmp, &target).map_err(|e| format!("保存片段失败：{e}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn upload_clip_in(data_dir: &Path, job: &str, name: &str, bytes: &[u8]) -> Result<(), String> {
    let clips_dir = prepare_clip_dir(data_dir, job)?;
    write_clip_in(&clips_dir, name, bytes)
}

/// 上传单个片段到 `<data_dir>/exports/jobs/<job>/clips/<name>`。
#[tauri::command]
pub async fn pf_assembly_upload(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let payload = parse_upload_payload(request.body(), request.headers())?;
    let data_dir = app_data_dir().ok_or_else(|| "无法定位应用数据目录".to_string())?;
    // M-023：与 run_assembly_in 共用同一 per-job 互斥锁；运行中或上传中同 job 重入上传立即拒绝，
    // 杜绝 ffmpeg 编码读取 clips 期间 remove+rename 替换片段（函数内无 .await，锁不跨 await，future 仍 Send）
    let busy_lock = job_busy_mutex(&payload.meta.job);
    let _upload_busy_guard = busy_lock
        .try_lock()
        .map_err(|_| "该任务正在拼接或正在上传，拒绝并发上传替换片段".to_string())?;
    upload_clip_in(
        &data_dir,
        &payload.meta.job,
        &payload.meta.name,
        payload.data.as_ref(),
    )
}

/* ---------------- 拼接计划、执行与取消 ---------------- */

fn escape_concat_path(path: &str) -> String {
    // ffmpeg concat demuxer：单引号写成 '\''（先闭合、转义引号、再开启）
    path.replace('\'', "'\\''")
}

/// 生成 concat.txt 内容：每行 `file '<path>'`；路径含换行直接拒绝（会破坏 concat 语法）。
fn build_concat_file(paths: &[PathBuf]) -> Result<String, String> {
    let mut out = String::new();
    for p in paths {
        let s = p
            .to_str()
            .ok_or_else(|| "片段路径不是合法 UTF-8".to_string())?;
        if s.contains(['\n', '\r']) {
            return Err("片段路径含换行符，无法写入 concat 列表".to_string());
        }
        out.push_str("file '");
        out.push_str(&escape_concat_path(s));
        out.push_str("'\n");
    }
    Ok(out)
}

/// 固定安全参数：不接受调用方传入任何 ffmpeg 参数。
fn build_ffmpeg_args(concat_file: &Path, output: &Path) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = ["-y", "-f", "concat", "-safe", "0", "-i"]
        .iter()
        .map(std::ffi::OsString::from)
        .collect();
    args.push(concat_file.as_os_str().to_os_string());
    args.extend(
        [
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
        ]
        .iter()
        .map(std::ffi::OsString::from),
    );
    args.push(output.as_os_str().to_os_string());
    args
}

/// 错误文本脱敏 + 取末尾若干行 + 截断：stderr 可能带凭据形态或超长日志，不能原样回显。
fn sanitize_error_tail(raw: &str, max_lines: usize, max_chars: usize) -> String {
    let redacted = redact_secrets(raw);
    let lines: Vec<&str> = redacted
        .lines()
        .map(|l| l.trim_end_matches('\r').trim())
        .filter(|l| !l.is_empty())
        .collect();
    let start = lines.len().saturating_sub(max_lines);
    let mut out = String::new();
    for line in &lines[start..] {
        let cleaned: String = line
            .chars()
            .filter(|c| !c.is_control() || *c == '\t')
            .collect();
        if cleaned.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&cleaned);
    }
    let count = out.chars().count();
    if count > max_chars {
        let skipped: String = out.chars().skip(count - max_chars).collect();
        out = format!("…{skipped}");
    }
    out
}

/// 只保留流末尾 `cap` 字节（避免 ffmpeg 长日志撑爆内存）。
fn read_stream_tail<R: Read>(mut reader: R, cap: usize) -> String {
    let mut tail: Vec<u8> = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if n >= cap {
                    tail.clear();
                    tail.extend_from_slice(&buf[n - cap..n]);
                } else {
                    if tail.len() + n > cap {
                        let drop_n = tail.len() + n - cap;
                        tail.drain(..drop_n);
                    }
                    tail.extend_from_slice(&buf[..n]);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&tail).into_owned()
}

struct JobControl {
    child: Mutex<Option<Child>>,
    canceled: AtomicBool,
}

static RUNNING_JOBS: OnceLock<Mutex<HashMap<String, Arc<JobControl>>>> = OnceLock::new();
/// per-job 忙闲互斥锁：上传片段与执行拼接互斥（M-023）
static JOB_BUSY_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
/// 输出路径忙集合（跨不同 job 同 output_name 互斥，M-024）
static BUSY_OUTPUT_PATHS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn job_busy_mutex(job: &str) -> Arc<Mutex<()>> {
    let mut map = lock_unpoisoned(JOB_BUSY_LOCKS.get_or_init(|| Mutex::new(HashMap::new())));
    map.entry(job.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

struct OutputPathBusyGuard {
    key: String,
}

impl Drop for OutputPathBusyGuard {
    fn drop(&mut self) {
        let mut set = lock_unpoisoned(BUSY_OUTPUT_PATHS.get_or_init(|| Mutex::new(HashSet::new())));
        set.remove(&self.key);
    }
}

fn reserve_output_path(path: &Path) -> Result<OutputPathBusyGuard, String> {
    // Windows 路径大小写不敏感；统一小写键让 a.mp4 与 A.mp4 也共享互斥
    let key = path.to_string_lossy().to_lowercase();
    let mut set = lock_unpoisoned(BUSY_OUTPUT_PATHS.get_or_init(|| Mutex::new(HashSet::new())));
    if !set.insert(key.clone()) {
        return Err("相同输出文件正在被另一个拼接任务写入，请稍后重试或更换输出名".to_string());
    }
    Ok(OutputPathBusyGuard { key })
}

fn running_jobs() -> &'static Mutex<HashMap<String, Arc<JobControl>>> {
    RUNNING_JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// RAII：任务结束（成功/失败/取消/panic）时从活跃表移除。
struct JobGuard {
    job: String,
    control: Arc<JobControl>,
}

impl Drop for JobGuard {
    fn drop(&mut self) {
        let mut map = lock_unpoisoned(running_jobs());
        if map
            .get(&self.job)
            .is_some_and(|c| Arc::ptr_eq(c, &self.control))
        {
            map.remove(&self.job);
        }
    }
}

fn register_running_job(job: &str) -> Result<JobGuard, String> {
    let mut map = lock_unpoisoned(running_jobs());
    if map.contains_key(job) {
        return Err("该任务正在运行，请等待完成或先取消".to_string());
    }
    let control = Arc::new(JobControl {
        child: Mutex::new(None),
        canceled: AtomicBool::new(false),
    });
    map.insert(job.to_string(), control.clone());
    Ok(JobGuard {
        job: job.to_string(),
        control,
    })
}

fn kill_job_control(control: &JobControl) {
    control.canceled.store(true, Ordering::SeqCst);
    let mut slot = lock_unpoisoned(&control.child);
    if let Some(child) = slot.as_mut() {
        let _ = child.kill();
    }
}

/// 仅操作活跃表：找到就置取消标记并 kill，返回是否命中。
fn cancel_running_job(job: &str) -> bool {
    let control = { lock_unpoisoned(running_jobs()).get(job).cloned() };
    match control {
        Some(ctrl) => {
            kill_job_control(&ctrl);
            true
        }
        None => false,
    }
}

fn job_dir_of(data_dir: &Path, job: &str) -> PathBuf {
    data_dir.join("exports").join("jobs").join(job)
}

fn remove_job_dir(data_dir: &Path, job: &str) {
    if validate_job_id(job).is_ok() {
        let _ = fs::remove_dir_all(job_dir_of(data_dir, job));
    }
}

/// 取消正在运行的 job；若没有运行中的子进程，则尽力清理该 job 的临时目录（上传中被取消时避免残留）。
#[tauri::command]
pub fn pf_assembly_cancel(job: String) -> Result<bool, String> {
    validate_job_id(&job)?;
    if cancel_running_job(&job) {
        return Ok(true);
    }
    if let Some(data_dir) = app_data_dir() {
        remove_job_dir(&data_dir, &job);
    }
    Ok(false)
}

struct JobDirGuard {
    path: PathBuf,
}

impl Drop for JobDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct OutputGuard {
    path: PathBuf,
    keep: bool,
}

impl Drop for OutputGuard {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// 校验输出名并构造 `<data_dir>/exports/<name>`；复核父目录真实路径就是 exports 本身。
fn prepare_output_path(data_dir: &Path, output_name: &str) -> Result<PathBuf, String> {
    let name = normalize_output_name(output_name)?;
    let exports = data_dir.join("exports");
    fs::create_dir_all(&exports).map_err(|e| format!("创建导出目录失败：{e}"))?;
    let exports_real = fs::canonicalize(&exports).map_err(|e| format!("解析导出目录失败：{e}"))?;
    let output = exports.join(&name);
    let parent = output.parent().ok_or_else(|| "输出路径非法".to_string())?;
    let parent_real = fs::canonicalize(parent).map_err(|e| format!("解析导出目录失败：{e}"))?;
    if parent_real != exports_real || output.file_name() != Some(OsStr::new(&name)) {
        return Err("输出路径非法（疑似路径穿越或符号链接）".to_string());
    }
    Ok(output)
}

/// 读取 `clips/` 下合法普通文件（忽略隐藏临时文件/子目录/符号链接），按文件名排序；至少 1 个。
fn list_clips(data_dir: &Path, job: &str) -> Result<(PathBuf, Vec<PathBuf>), String> {
    validate_job_id(job)?;
    let jobs_base = data_dir.join("exports").join("jobs");
    let job_dir = jobs_base.join(job);
    let clips_dir = job_dir.join("clips");
    let jobs_real =
        fs::canonicalize(&jobs_base).map_err(|_| "未找到该任务的片段目录".to_string())?;
    let clips_real =
        fs::canonicalize(&clips_dir).map_err(|_| "未找到该任务的片段目录".to_string())?;
    if clips_real != jobs_real.join(job).join("clips") {
        return Err("片段目录校验失败（疑似路径穿越或符号链接）".to_string());
    }
    let mut entries: Vec<(String, PathBuf)> = Vec::new();
    let rd = fs::read_dir(&clips_dir).map_err(|e| format!("读取片段目录失败：{e}"))?;
    for entry in rd {
        let entry = entry.map_err(|e| format!("读取片段目录失败：{e}"))?;
        let ft = entry
            .file_type()
            .map_err(|e| format!("读取片段类型失败：{e}"))?;
        if !ft.is_file() {
            continue; // 目录与符号链接不参与拼接
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !is_valid_clip_name(name_str) {
            continue;
        }
        entries.push((name_str.to_string(), entry.path()));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let paths: Vec<PathBuf> = entries.into_iter().map(|(_, p)| p).collect();
    if paths.is_empty() {
        return Err("没有可拼接的片段：请先上传至少一个片段".to_string());
    }
    Ok((job_dir, paths))
}

/// 执行拼接（阻塞）。测试用 `ffmpeg_override` 注入假 ffmpeg；生产传 `None` 走 env/PATH 解析。
fn run_assembly_in(
    data_dir: &Path,
    job: &str,
    output_name: &str,
    ffmpeg_override: Option<&Path>,
) -> Result<AssemblyResult, String> {
    validate_job_id(job)?;
    // 与 pf_assembly_upload 共享同一 per-job 互斥锁：上传未完成时拒绝立即开跑，运行中也拒绝并发上传（M-023）
    let busy_arc = job_busy_mutex(job);
    let _job_busy_guard = busy_arc
        .try_lock()
        .map_err(|_| "该任务正在上传片段或正在拼接，请稍后重试".to_string())?;
    let job_guard = register_running_job(job)?;
    // 任何结束路径（成功/失败/取消）都清理任务临时目录；最终输出在 exports 根，不受影响。
    let _job_dir_guard = JobDirGuard {
        path: job_dir_of(data_dir, job),
    };

    let resolved;
    let ffmpeg = match ffmpeg_override {
        Some(p) => p,
        None => {
            resolved = resolve_ffmpeg_from_env()?;
            &resolved
        }
    };

    if job_guard.control.canceled.load(Ordering::SeqCst) {
        return Err(ASSEMBLY_CANCELED_ERR.to_string());
    }
    let output = prepare_output_path(data_dir, output_name)?;
    // M-024：在 remove_file / ffmpeg -y 之前按输出路径占位互斥，不同 job 同 output_name 拒绝并发写同一 MP4
    let _output_path_guard = reserve_output_path(&output)?;
    let (job_dir, clips) = list_clips(data_dir, job)?;
    let concat_text = build_concat_file(&clips)?;
    let concat_path = job_dir.join("concat.txt");
    fs::write(&concat_path, concat_text.as_bytes())
        .map_err(|e| format!("写入 concat 列表失败：{e}"))?;

    if job_guard.control.canceled.load(Ordering::SeqCst) {
        return Err(ASSEMBLY_CANCELED_ERR.to_string());
    }

    let args = build_ffmpeg_args(&concat_path, &output);
    // 清掉旧输出，避免本次失败时把旧产物误当结果；spawn 失败不进入 OutputGuard，旧文件已被移除属预期覆盖。
    let _ = fs::remove_file(&output);
    let started = Instant::now();
    let mut command = Command::new(ffmpeg);
    command
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|e| {
        format!(
            "无法启动 ffmpeg（{}）：{e}。请安装 ffmpeg 并加入 PATH，或设置环境变量 PF_FFMPEG_PATH 指向可执行文件",
            ffmpeg.display()
        )
    })?;
    let mut output_guard = OutputGuard {
        path: output.clone(),
        keep: false,
    };

    // 必须并发读取 stderr，否则日志超过管道缓冲会让 ffmpeg 阻塞；只保留末尾若干 KB。
    let stderr = child.stderr.take();
    let reader = std::thread::spawn(move || match stderr {
        Some(stream) => read_stream_tail(stream, STDERR_TAIL_BYTES),
        None => String::new(),
    });
    {
        let mut slot = lock_unpoisoned(&job_guard.control.child);
        *slot = Some(child);
    }

    let status = loop {
        if job_guard.control.canceled.load(Ordering::SeqCst) {
            kill_job_control(&job_guard.control);
        }
        let waited = {
            let mut slot = lock_unpoisoned(&job_guard.control.child);
            match slot.as_mut() {
                Some(child) => child.try_wait(),
                None => Ok(None),
            }
        };
        match waited {
            Ok(Some(status)) => break status,
            Ok(None) => std::thread::sleep(POLL_INTERVAL),
            Err(e) => {
                kill_job_control(&job_guard.control);
                {
                    let mut slot = lock_unpoisoned(&job_guard.control.child);
                    if let Some(mut child) = slot.take() {
                        let _ = child.wait();
                    }
                }
                let _ = reader.join();
                return Err(format!("等待 ffmpeg 进程失败：{e}"));
            }
        }
    };
    {
        let mut slot = lock_unpoisoned(&job_guard.control.child);
        *slot = None;
    }
    let stderr_tail = reader.join().unwrap_or_default();
    let elapsed_ms = started.elapsed().as_millis() as u64;

    if job_guard.control.canceled.load(Ordering::SeqCst) {
        return Err(ASSEMBLY_CANCELED_ERR.to_string());
    }
    if !status.success() {
        let code = status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "未知".to_string());
        let tail = sanitize_error_tail(&stderr_tail, ERROR_TAIL_LINES, ERROR_TAIL_CHARS);
        return Err(if tail.is_empty() {
            format!("ffmpeg 拼接失败（退出码 {code}）")
        } else {
            format!("ffmpeg 拼接失败（退出码 {code}）：{tail}")
        });
    }
    let bytes = fs::metadata(&output)
        .map_err(|e| format!("ffmpeg 已退出但未找到输出文件：{e}"))?
        .len();
    output_guard.keep = true;
    Ok(AssemblyResult {
        path: output.to_string_lossy().into_owned(),
        bytes,
        elapsed_ms,
    })
}

/// 执行拼接：固定参数数组调用 ffmpeg（不经 shell），完成后清理 `<exports>/jobs/<job>`。
#[tauri::command]
pub async fn pf_assembly_run(job: String, output_name: String) -> Result<AssemblyResult, String> {
    let data_dir = app_data_dir().ok_or_else(|| "无法定位应用数据目录".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        run_assembly_in(&data_dir, &job, &output_name, None)
    })
    .await
    .map_err(|e| format!("拼接任务执行失败：{e}"))?
}

#[cfg(test)]
mod tests {
    #[test]
    fn n87_job_and_output_path_reservations_mutually_exclusive() {
        // M-023：持有 per-job 锁（模拟拼接进行中）时上传侧 try_lock 必须失败，释放后可获取
        let arc = job_busy_mutex("job_n87_reentry_test");
        {
            let _held = lock_unpoisoned(&arc);
            assert!(arc.try_lock().is_err(), "运行期间同 job 重入上传必须被拒");
        }
        assert!(arc.try_lock().is_ok(), "任务结束后锁释放，上传可再次进入");

        // M-024：不同 job 相同规范化输出路径只能一个占位成功，释放后可重入
        let dir = PathBuf::from("pf-asm-out-mutex-test");
        let p1 = dir.join("out.mp4");
        let p2 = dir.join("OUT.mp4"); // 大小写不同也视为同一输出目标
        let g1 = reserve_output_path(&p1).unwrap();
        assert!(
            reserve_output_path(&p2).is_err(),
            "并发同 output_name 第二任务必须拒绝"
        );
        drop(g1);
        let g2 = reserve_output_path(&p2).unwrap();
        drop(g2);
    }

    use super::*;

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn b64(s: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(s.as_bytes())
    }

    fn unique_temp_dir(tag: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pf-assembly-test-{tag}-{}-{seq}",
            std::process::id()
        ));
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

    fn headers_with_meta(json: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            META_HEADER,
            tauri::http::HeaderValue::from_str(&b64(json)).unwrap(),
        );
        h
    }

    #[test]
    fn job_id_whitelist_is_enforced() {
        for ok in [
            "asm-abc12345",
            "abcdefgh",
            "job-2026-12-25-0001",
            "a123456789012345678901234567890123456789",
        ] {
            assert!(validate_job_id(ok).is_ok(), "{ok} 应合法");
        }
        for bad in [
            "",
            "short",
            "ASM-ABC12345",
            "asm_abc12345",
            "asm.abc12345",
            "asm/abc12345",
            "asm\\abc12345",
            "asm abc12345",
            "任务标识123456",
            "a1234567890123456789012345678901234567890",
        ] {
            assert!(validate_job_id(bad).is_err(), "{bad:?} 应被拒绝");
        }
    }

    #[test]
    fn clip_name_whitelist_is_enforced() {
        let longest = "a".repeat(80);
        let too_long = "a".repeat(81);
        for ok in ["shot-001.mp4", "a", "A_b-c.1.final", longest.as_str()] {
            assert!(validate_clip_name(ok).is_ok(), "{ok} 应合法");
        }
        for bad in [
            "",
            ".hidden",
            "..",
            "a..mp4",
            "../a.mp4",
            "a/b.mp4",
            "a\\b.mp4",
            "a b.mp4",
            "片段.mp4",
            "shot-001.mp4:ads",
            too_long.as_str(),
        ] {
            assert!(validate_clip_name(bad).is_err(), "{bad:?} 应被拒绝");
        }
    }

    #[test]
    fn output_name_validation_matches_whitelist() {
        assert_eq!(normalize_output_name("final.mp4").unwrap(), "final.mp4");
        assert_eq!(normalize_output_name("final").unwrap(), "final.mp4");
        assert_eq!(normalize_output_name("  final-1  ").unwrap(), "final-1.mp4");
        assert_eq!(normalize_output_name("FINAL.MP4").unwrap(), "FINAL.MP4");
        assert_eq!(
            normalize_output_name("-.-my-film-.mp4").unwrap(),
            "my-film-.mp4"
        );
        assert_eq!(normalize_output_name("a..b").unwrap(), "a..b.mp4");
        let long = "a".repeat(150);
        let out = normalize_output_name(&long).unwrap();
        assert_eq!(out, format!("{}.mp4", "a".repeat(100)));
        for bad in [
            "",
            "   ",
            ".",
            "..",
            "-.-",
            "../evil.mp4",
            "a/b.mp4",
            "a\\b.mp4",
            "a b.mp4",
            "a\"\nb.mp4",
            "$(touch pwned).mp4",
            "片段.mp4",
            "a;rm -rf.mp4",
        ] {
            assert!(normalize_output_name(bad).is_err(), "{bad:?} 应被拒绝");
        }
    }

    #[test]
    fn concat_file_escapes_single_quotes_and_preserves_order() {
        let paths = vec![
            PathBuf::from("/tmp/a.mp4"),
            PathBuf::from("/tmp/it's.mp4"),
            PathBuf::from("/tmp/z.mp4"),
        ];
        let text = build_concat_file(&paths).unwrap();
        assert_eq!(
            text,
            "file '/tmp/a.mp4'\nfile '/tmp/it'\\''s.mp4'\nfile '/tmp/z.mp4'\n"
        );
        assert!(build_concat_file(&[PathBuf::from("/tmp/bad\nname.mp4")]).is_err());
    }

    #[test]
    fn ffmpeg_args_are_fixed_shell_free_array() {
        let args = build_ffmpeg_args(
            Path::new("/data/exports/jobs/asm-abc12345/concat.txt"),
            Path::new("/data/exports/final.mp4"),
        );
        let got: Vec<String> = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            got,
            vec![
                "-y",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                "/data/exports/jobs/asm-abc12345/concat.txt",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
                "/data/exports/final.mp4",
            ]
        );
    }

    #[test]
    fn error_tail_redacts_secrets_truncates_lines_and_chars() {
        let raw = "line1\npassword=secret123 token=abc999\nhttps://alice:pw@example.com/x\nline4\n";
        let tail = sanitize_error_tail(raw, 2, 500);
        assert!(!tail.contains("secret123"), "{tail}");
        assert!(!tail.contains("abc999"), "{tail}");
        assert!(!tail.contains("alice:pw"), "{tail}");
        assert!(tail.contains("example.com"), "{tail}");
        assert!(tail.contains("line4"), "{tail}");
        assert!(!tail.contains("line1"), "{tail}");

        let long = "x".repeat(300);
        let cut = sanitize_error_tail(&long, 8, 100);
        assert_eq!(cut.chars().count(), 101, "截断保留末尾并加省略号");
        assert!(cut.starts_with('…'));
        assert!(cut.ends_with("xxxx"));
    }

    #[test]
    fn stream_tail_keeps_only_last_bytes() {
        let data = "a".repeat(100) + &"b".repeat(50);
        let tail = read_stream_tail(std::io::Cursor::new(data.into_bytes()), 60);
        assert_eq!(tail.len(), 60);
        assert!(tail.ends_with(&"b".repeat(50)));
        assert!(tail.starts_with(&"a".repeat(10)));
    }

    #[test]
    fn probe_reports_unavailable_for_missing_override_and_empty_path() {
        let missing = std::env::temp_dir().join("pf-ffmpeg-definitely-missing-xyz");
        let info = probe_ffmpeg_with(Some(missing.as_os_str()), Some(OsStr::new("")));
        assert!(!info.available);
        assert!(info.path.is_none());
        assert!(info.version.is_none());
        let reason = info.reason.unwrap_or_default();
        assert!(reason.contains("PF_FFMPEG_PATH"), "{reason}");

        let no_path = probe_ffmpeg_with(None, Some(OsStr::new("")));
        assert!(!no_path.available);
        let reason = no_path.reason.unwrap_or_default();
        assert!(reason.contains("未找到 ffmpeg"), "{reason}");
    }

    #[test]
    fn ffmpeg_resolution_prefers_override_and_scans_path() {
        let dir = TempDir::new("resolve");
        let bin = dir.path().join(ffmpeg_bin_name());
        fs::write(&bin, b"#!/bin/sh\n").unwrap();

        let found = resolve_ffmpeg_executable(None, Some(dir.path().as_os_str())).unwrap();
        assert_eq!(found, bin);

        let override_bin = dir.path().join("custom-ffmpeg");
        fs::write(&override_bin, b"x").unwrap();
        let found =
            resolve_ffmpeg_executable(Some(override_bin.as_os_str()), Some(dir.path().as_os_str()))
                .unwrap();
        assert_eq!(found, override_bin);

        let missing = dir.path().join("missing-ffmpeg");
        let err =
            resolve_ffmpeg_executable(Some(missing.as_os_str()), Some(dir.path().as_os_str()))
                .unwrap_err();
        assert!(err.contains("PF_FFMPEG_PATH"), "{err}");
    }

    #[test]
    fn upload_payload_parses_raw_body_and_rejects_bad_headers() {
        let h = headers_with_meta(r#"{"job":"asm-abc12345","name":"shot-001.mp4"}"#);
        let body = InvokeBody::Raw(vec![1, 2, 3, 0xff]);
        let parsed = parse_upload_payload(&body, &h).unwrap();
        assert_eq!(parsed.meta.job, "asm-abc12345");
        assert_eq!(parsed.meta.name, "shot-001.mp4");
        assert_eq!(parsed.data.as_ref(), &[1, 2, 3, 0xff]);

        // 缺元数据头
        let err = parse_upload_payload(&body, &HeaderMap::new()).unwrap_err();
        assert!(err.contains("x-pf-assembly-meta"), "{err}");

        // 非法 base64 / 非法 JSON / 非法 job / 非法 name
        let mut bad = HeaderMap::new();
        bad.insert(
            META_HEADER,
            tauri::http::HeaderValue::from_static("!!!not-base64!!!"),
        );
        assert!(parse_upload_payload(&body, &bad).is_err());
        assert!(parse_upload_payload(&body, &headers_with_meta("{not json")).is_err());
        let err = parse_upload_payload(
            &body,
            &headers_with_meta(r#"{"job":"../evil-123456","name":"shot-001.mp4"}"#),
        )
        .unwrap_err();
        assert!(err.contains("任务标识非法"), "{err}");
        let err = parse_upload_payload(
            &body,
            &headers_with_meta(r#"{"job":"asm-abc12345","name":"../evil.mp4"}"#),
        )
        .unwrap_err();
        assert!(err.contains("片段文件名非法"), "{err}");

        // 空片段
        let empty = InvokeBody::Raw(Vec::new());
        let err = parse_upload_payload(&empty, &h).unwrap_err();
        assert!(err.contains("为空"), "{err}");
    }

    #[test]
    fn upload_payload_supports_json_fallback_shapes() {
        let h = headers_with_meta(r#"{"job":"asm-abc12345","name":"shot-001.mp4"}"#);
        let body = InvokeBody::Json(serde_json::json!([7, 8, 9]));
        let parsed = parse_upload_payload(&body, &h).unwrap();
        assert_eq!(parsed.data.as_ref(), &[7, 8, 9]);

        let legacy = serde_json::json!({
            "job": "asm-abc12345",
            "name": "shot-001.mp4",
            "body": b64("hello")
        });
        let legacy_body = InvokeBody::Json(legacy);
        let parsed = parse_upload_payload(&legacy_body, &HeaderMap::new()).unwrap();
        assert_eq!(parsed.data.as_ref(), b"hello");

        let para = serde_json::json!({
            "job": "asm-abc12345",
            "name": "shot-001.mp4",
            "data": [1, 2, 3]
        });
        let para_body = InvokeBody::Json(para);
        let parsed = parse_upload_payload(&para_body, &HeaderMap::new()).unwrap();
        assert_eq!(parsed.data.as_ref(), &[1, 2, 3]);

        // 非法字节 / 非数组回退载荷
        let bad_bytes = serde_json::json!([1, 256]);
        assert!(parse_upload_payload(&InvokeBody::Json(bad_bytes), &h).is_err());
        let bad_shape = serde_json::json!({"job":"asm-abc12345","name":"shot-001.mp4"});
        let err = parse_upload_payload(&InvokeBody::Json(bad_shape), &h).unwrap_err();
        assert!(err.contains("不是字节数组"), "{err}");
        let bad_legacy =
            serde_json::json!({"job":"asm-abc12345","name":"shot-001.mp4","body":"@@@"});
        assert!(parse_upload_payload(&InvokeBody::Json(bad_legacy), &HeaderMap::new()).is_err());
    }

    #[test]
    fn clip_size_limit_is_enforced() {
        assert!(ensure_clip_size_with(MAX_CLIP_BYTES, MAX_CLIP_BYTES).is_ok());
        let err = ensure_clip_size_with(MAX_CLIP_BYTES + 1, MAX_CLIP_BYTES).unwrap_err();
        assert!(err.contains("512MB"), "{err}");
    }

    #[test]
    fn upload_writes_clip_into_job_sandbox_and_replaces_safely() {
        let dir = TempDir::new("upload");
        upload_clip_in(dir.path(), "asm-abc12345", "shot-001.mp4", b"first").unwrap();
        let clip = dir
            .path()
            .join("exports")
            .join("jobs")
            .join("asm-abc12345")
            .join("clips")
            .join("shot-001.mp4");
        assert_eq!(fs::read(&clip).unwrap(), b"first");

        // 重名覆盖
        upload_clip_in(dir.path(), "asm-abc12345", "shot-001.mp4", b"second").unwrap();
        assert_eq!(fs::read(&clip).unwrap(), b"second");

        // 无 .part 半成品残留
        let leftovers: Vec<_> = fs::read_dir(clip.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".part"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn upload_rejects_traversal_without_writing_outside_sandbox() {
        let dir = TempDir::new("traversal");
        assert!(upload_clip_in(dir.path(), "../evil-job-123", "shot-001.mp4", b"x").is_err());
        assert!(upload_clip_in(dir.path(), "asm/abc12345", "shot-001.mp4", b"x").is_err());
        assert!(upload_clip_in(dir.path(), "asm-abc12345", "../evil.mp4", b"x").is_err());
        assert!(upload_clip_in(dir.path(), "asm-abc12345", "sub/evil.mp4", b"x").is_err());
        assert!(upload_clip_in(dir.path(), "asm-abc12345", ".hidden.mp4", b"x").is_err());
        // 空内容拒绝
        assert!(upload_clip_in(dir.path(), "asm-abc12345", "shot-001.mp4", b"").is_err());
        assert!(!dir.path().join("exports").join("evil.mp4").exists());
        assert!(!dir.path().join("evil.mp4").exists());
        assert!(!dir.path().join("evil-job-123").exists());
    }

    #[test]
    fn list_clips_sorts_by_name_and_ignores_temp_files_or_dirs() {
        let dir = TempDir::new("list");
        upload_clip_in(dir.path(), "asm-abc12345", "shot-002.mp4", b"2").unwrap();
        upload_clip_in(dir.path(), "asm-abc12345", "shot-001.mp4", b"1").unwrap();
        upload_clip_in(dir.path(), "asm-abc12345", "shot-010.mp4", b"10").unwrap();
        let clips_dir = job_dir_of(dir.path(), "asm-abc12345").join("clips");
        fs::write(clips_dir.join(".upload-1-0.part"), b"tmp").unwrap();
        fs::create_dir(clips_dir.join("nested")).unwrap();
        fs::write(clips_dir.join("bad name.mp4"), b"x").unwrap();

        let (job_dir, clips) = list_clips(dir.path(), "asm-abc12345").unwrap();
        assert_eq!(job_dir, job_dir_of(dir.path(), "asm-abc12345"));
        let names: Vec<String> = clips
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["shot-001.mp4", "shot-002.mp4", "shot-010.mp4"]);
    }

    #[test]
    fn list_clips_errors_when_missing_or_empty() {
        let dir = TempDir::new("list-empty");
        assert!(list_clips(dir.path(), "asm-abc12345").is_err());
        let clips_dir = job_dir_of(dir.path(), "asm-abc12345").join("clips");
        fs::create_dir_all(&clips_dir).unwrap();
        let err = list_clips(dir.path(), "asm-abc12345").unwrap_err();
        assert!(err.contains("没有可拼接的片段"), "{err}");
    }

    #[test]
    fn job_registry_blocks_duplicate_and_releases_on_drop() {
        let guard = register_running_job("asm-registry-test").unwrap();
        let err = register_running_job("asm-registry-test").err().unwrap();
        assert!(err.contains("正在运行"), "{err}");
        // 另一个 job 不受影响
        let other = register_running_job("asm-registry-test2").unwrap();
        drop(other);
        drop(guard);
        // 释放后可再次登记
        let again = register_running_job("asm-registry-test").unwrap();
        drop(again);
    }

    #[test]
    fn run_rejects_invalid_output_name_and_missing_ffmpeg() {
        let dir = TempDir::new("run-reject");
        upload_clip_in(dir.path(), "asm-rej-alpha1", "shot-001.mp4", b"clip").unwrap();
        let fake = dir.path().join("ffmpeg");
        let err = run_assembly_in(
            dir.path(),
            "asm-rej-alpha1",
            "../evil.mp4",
            Some(fake.as_path()),
        )
        .unwrap_err();
        assert!(err.contains("输出文件名非法"), "{err}");
        assert!(!dir.path().join("exports").join("evil.mp4").exists());
        // 任务结束清理临时目录
        assert!(!job_dir_of(dir.path(), "asm-rej-alpha1").exists());
        // exports 根仍存在（不残留输出）
        assert!(!dir.path().join("exports").join("evil.mp4").exists());

        upload_clip_in(dir.path(), "asm-rej-beta01", "shot-001.mp4", b"clip").unwrap();
        let err = run_assembly_in(
            dir.path(),
            "asm-rej-beta01",
            "final.mp4",
            Some(fake.as_path()),
        )
        .unwrap_err();
        assert!(err.contains("无法启动 ffmpeg"), "{err}");
        assert!(!dir.path().join("exports").join("final.mp4").exists());
        assert!(!job_dir_of(dir.path(), "asm-rej-beta01").exists());
    }

    #[test]
    fn run_requires_at_least_one_clip_and_missing_job_errors() {
        let dir = TempDir::new("run-noclips");
        fs::create_dir_all(job_dir_of(dir.path(), "asm-noclips01").join("clips")).unwrap();
        let fake = dir.path().join("ffmpeg");
        let err = run_assembly_in(
            dir.path(),
            "asm-noclips01",
            "final.mp4",
            Some(fake.as_path()),
        )
        .unwrap_err();
        assert!(err.contains("没有可拼接的片段"), "{err}");
        assert!(!job_dir_of(dir.path(), "asm-noclips01").exists());
    }

    #[cfg(unix)]
    fn write_fake_ffmpeg(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("fake-ffmpeg");
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn run_with_fake_ffmpeg_writes_output_and_cleans_job_dir() {
        let dir = TempDir::new("run-ok");
        let fake = write_fake_ffmpeg(
            dir.path(),
            "for a in \"$@\"; do last=\"$a\"; done\nprintf 'fake-mp4-data' > \"$last\"\nexit 0",
        );
        upload_clip_in(dir.path(), "asm-okfake001", "shot-002.mp4", b"2").unwrap();
        upload_clip_in(dir.path(), "asm-okfake001", "shot-001.mp4", b"1").unwrap();
        let result =
            run_assembly_in(dir.path(), "asm-okfake001", "final", Some(fake.as_path())).unwrap();
        let expected = dir.path().join("exports").join("final.mp4");
        assert_eq!(PathBuf::from(&result.path), expected);
        assert_eq!(result.bytes, "fake-mp4-data".len() as u64);
        assert_eq!(fs::read(&expected).unwrap(), b"fake-mp4-data");
        assert!(!job_dir_of(dir.path(), "asm-okfake001").exists());
        assert!(fs::read_dir(dir.path().join("exports")).unwrap().all(|e| {
            let p = e.unwrap().path();
            p == expected || p.file_name().is_some_and(|n| n == "jobs")
        }));
    }

    #[cfg(unix)]
    #[test]
    fn fake_ffmpeg_failure_reports_sanitized_stderr_and_removes_partial_output() {
        let dir = TempDir::new("run-fail");
        let fake = write_fake_ffmpeg(
            dir.path(),
            "for a in \"$@\"; do last=\"$a\"; done\nprintf 'partial' > \"$last\"\necho 'password=supersecret token=abc123' >&2\nexit 1",
        );
        upload_clip_in(dir.path(), "asm-failfake1", "shot-001.mp4", b"1").unwrap();
        let err = run_assembly_in(
            dir.path(),
            "asm-failfake1",
            "final.mp4",
            Some(fake.as_path()),
        )
        .unwrap_err();
        assert!(err.contains("退出码 1"), "{err}");
        assert!(!err.contains("supersecret"), "{err}");
        assert!(!err.contains("abc123"), "{err}");
        assert!(!dir.path().join("exports").join("final.mp4").exists());
        assert!(!job_dir_of(dir.path(), "asm-failfake1").exists());
    }

    #[cfg(unix)]
    #[test]
    fn cancel_kills_running_process_and_run_returns_canceled() {
        let dir = TempDir::new("run-cancel");
        let fake = write_fake_ffmpeg(dir.path(), "exec sleep 30");
        upload_clip_in(dir.path(), "asm-cancel-0001", "shot-001.mp4", b"1").unwrap();
        let data_dir = dir.path().to_path_buf();
        let fake_path = fake.clone();
        let handle = std::thread::spawn(move || {
            run_assembly_in(&data_dir, "asm-cancel-0001", "final.mp4", Some(&fake_path))
        });

        // 等待任务登记进活跃表（取消可能发生在子进程 spawn 之前或之后，两种都应生效）
        let mut found = false;
        for _ in 0..100 {
            if lock_unpoisoned(running_jobs()).contains_key("asm-cancel-0001") {
                found = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(found, "任务应登记到活跃表");
        assert!(cancel_running_job("asm-cancel-0001"));
        let result = handle.join().unwrap();
        assert_eq!(result.unwrap_err(), ASSEMBLY_CANCELED_ERR);
        assert!(!dir.path().join("exports").join("final.mp4").exists());
        assert!(!job_dir_of(dir.path(), "asm-cancel-0001").exists());
        assert!(!lock_unpoisoned(running_jobs()).contains_key("asm-cancel-0001"));
        assert!(!cancel_running_job("asm-cancel-0001"));
    }

    /// 真实 ffmpeg 集成测试（Windows / Linux / macOS 通用）：用真实 ffmpeg 生成两个极小片段，
    /// 经生产上传沙箱与 `run_assembly_in`（固定参数数组、concat 列表）完成拼接，校验输出可解码与清理语义。
    /// 找不到 ffmpeg 时：`PF_REQUIRE_REAL_FFMPEG=1` 直接失败（CI ubuntu job 强制真实运行），否则跳过。
    #[test]
    fn real_ffmpeg_assembles_clips_into_decodable_mp4() {
        let ffmpeg = match resolve_ffmpeg_from_env() {
            Ok(p) => p,
            Err(reason) => {
                if std::env::var("PF_REQUIRE_REAL_FFMPEG").as_deref() == Ok("1") {
                    panic!(
                        "PF_REQUIRE_REAL_FFMPEG=1 但未找到真实 ffmpeg（{reason}）：请安装 ffmpeg（含 libx264 与 aac）并加入 PATH，或设置 PF_FFMPEG_PATH 指向 ffmpeg 可执行文件"
                    );
                }
                eprintln!("跳过 real_ffmpeg 测试：{reason}");
                return;
            }
        };

        let data_dir = TempDir::new("real-ffmpeg-data");
        let src_dir = TempDir::new("real-ffmpeg-src");
        let make_clip = |name: &str, color: &str| -> Vec<u8> {
            let path = src_dir.path().join(name);
            let source = format!("color=c={color}:s=64x64:d=0.5");
            let output = Command::new(&ffmpeg)
                .args(["-y", "-v", "error", "-f", "lavfi", "-i", &source])
                .args(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", "-r", "10"])
                .arg(&path)
                .stdin(Stdio::null())
                .output()
                .expect("启动真实 ffmpeg 生成测试片段失败");
            assert!(
                output.status.success(),
                "真实 ffmpeg 生成测试片段失败（{name}）：{}",
                String::from_utf8_lossy(&output.stderr)
            );
            fs::read(&path).expect("读取生成的测试片段失败")
        };
        let red = make_clip("red.mp4", "red");
        let blue = make_clip("blue.mp4", "blue");
        assert!(
            !red.is_empty() && !blue.is_empty(),
            "生成的测试片段不应为空"
        );

        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let job = format!("asm-realff-{}-{seq}", std::process::id());
        // 走生产上传沙箱路径写入两个片段（按文件名排序即拼接顺序）
        upload_clip_in(data_dir.path(), &job, "shot-001.mp4", &red).unwrap();
        upload_clip_in(data_dir.path(), &job, "shot-002.mp4", &blue).unwrap();

        let result = run_assembly_in(data_dir.path(), &job, "final", Some(ffmpeg.as_path()))
            .expect("真实 ffmpeg 拼接应成功");
        let output = data_dir.path().join("exports").join("final.mp4");
        assert_eq!(PathBuf::from(&result.path), output);
        assert!(result.bytes > 0, "输出字节数应大于 0");
        assert_eq!(fs::metadata(&output).unwrap().len(), result.bytes);

        // MP4 头：offset 4..8 为 'ftyp' box 类型
        let mut header = [0u8; 12];
        {
            let mut f = fs::File::open(&output).unwrap();
            f.read_exact(&mut header).unwrap();
        }
        assert_eq!(&header[4..8], b"ftyp", "输出应为 MP4（offset 4 含 ftyp）");

        // 用真实 ffmpeg 完整解码校验输出可播放（退出码 0 且无错误输出）
        let decoded = Command::new(&ffmpeg)
            .args(["-v", "error", "-i"])
            .arg(&output)
            .args(["-f", "null", "-"])
            .stdin(Stdio::null())
            .output()
            .expect("启动真实 ffmpeg 解码校验失败");
        assert!(
            decoded.status.success() && decoded.stderr.is_empty(),
            "输出无法被真实 ffmpeg 完整解码：status={:?} stderr={}",
            decoded.status,
            String::from_utf8_lossy(&decoded.stderr)
        );

        // 任务临时目录（jobs/<job>）已清理；最终输出保留在 exports 根
        assert!(
            !job_dir_of(data_dir.path(), &job).exists(),
            "任务临时目录应已清理"
        );
        assert!(output.is_file());

        // 临时输出清理后不残留；data_dir/src_dir 由 TempDir Drop 清理
        fs::remove_file(&output).unwrap();
        assert!(!output.exists());
    }
}
