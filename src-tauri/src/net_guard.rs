use std::collections::HashMap;
use std::net::{IpAddr, ToSocketAddrs};
#[cfg(unix)]
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/* ---------------- 私网放行白名单（Rust 侧唯一事实来源） ----------------
 * 早期实现由前端在每次 pf_fetch 时传 allow_private_host，等于把「能否访问内网」
 * 的裁决权交给了 WebView 里的参数。现在白名单与「用户已批准的主机」都只存 Rust 侧，
 * pf_fetch 不接受任何放行参数。
 *
 * 信任边界（S-01）：仅把名单挪到 Rust 并不构成权限边界——同源脚本仍可调用
 * pf_set_allowed_hosts 整表覆盖。因此新增任何未经本会话用户批准的主机都必须先经过
 * 原生确认对话框（默认按钮「否」），拒绝则保持不放行（fail-closed）；同意仅记入本会话
 * 的批准集合，不落盘。已批准主机在用户关闭开关/移出名单后立即撤销。
 * 这挡住了静默自授内网访问，但用户误点同意或复用已批准主机仍属残余风险。
 */
static ALLOWED_PRIVATE_HOSTS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
/// 本会话内用户通过原生确认框批准过的主机（小写、去重）；进程退出即清空。
static APPROVED_PRIVATE_HOSTS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

fn allowed_hosts() -> &'static Mutex<Vec<String>> {
    ALLOWED_PRIVATE_HOSTS.get_or_init(|| Mutex::new(Vec::new()))
}

fn approved_hosts() -> &'static Mutex<Vec<String>> {
    APPROVED_PRIVATE_HOSTS.get_or_init(|| Mutex::new(Vec::new()))
}

fn normalize_host(h: &str) -> String {
    h.trim().trim_end_matches('.').to_ascii_lowercase()
}

/// 主机名格式校验：只接受普通主机名（字母数字 . -）或方括号 IPv6；
/// 拒绝通配符、端口、路径、userinfo、空白，避免前端任意字符串进入放行名单。
pub(crate) fn sanitize_allowed_host(h: &str) -> Option<String> {
    let h = normalize_host(h);
    if h.is_empty() || h.len() > 253 {
        return None;
    }
    let ok = if h.starts_with('[') && h.ends_with(']') && h.len() > 2 {
        h[1..h.len() - 1]
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
    } else {
        h.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    };
    if ok {
        Some(h)
    } else {
        None
    }
}

/// 覆盖整个白名单（只保留格式合法的非空主机名）
pub(crate) fn set_allowed_private_hosts(hosts: Vec<String>) {
    if let Ok(mut guard) = allowed_hosts().lock() {
        *guard = hosts
            .into_iter()
            .filter_map(|h| sanitize_allowed_host(&h))
            .collect();
    }
}

/// 目标 URL 的主机是否在 Rust 侧白名单内；命中则返回该主机名（供 check_target 放行）
pub(crate) fn allowed_host_for(url: &reqwest::Url) -> Option<String> {
    let host = normalize_host(url.host_str()?);
    let guard = allowed_hosts().lock().ok()?;
    if guard.iter().any(|h| h == &host) {
        Some(host)
    } else {
        None
    }
}

/// 主机名单更新计划（纯函数，便于单测）：返回（待用户批准的新主机, 生效主机）。
/// 生效主机 = 本次请求中已经用户批准过的部分；被拒绝的新主机不会进入生效名单。
pub(crate) fn plan_host_update(
    requested: &[String],
    approved: &[String],
) -> (Vec<String>, Vec<String>) {
    let pending: Vec<String> = requested
        .iter()
        .filter(|h| !approved.contains(h))
        .cloned()
        .collect();
    let effective: Vec<String> = requested
        .iter()
        .filter(|h| approved.contains(h))
        .cloned()
        .collect();
    (pending, effective)
}

/// 新主机放行确认文案（纯函数，供各平台原生对话框与单测共用）。
pub(crate) fn confirm_message(hosts: &[String]) -> String {
    format!(
        "PromptForge 请求放行以下内网/本机地址：\n\n{}\n\n放行后，应用可访问这些主机上的服务（如局域网 WebDAV / NAS、本机生成服务）。\n\n只有在你本人刚刚于设置中开启「允许私网 WebDAV」或配置了对应的本机/局域网服务时才点「是」。\n若非你本人操作，请点「否」（默认按钮）。",
        hosts.join("\n")
    )
}

/// 原生确认对话框（Windows MessageBox，默认按钮为「否」）。
#[cfg(windows)]
fn confirm_new_hosts(hosts: &[String]) -> bool {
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

    let text = confirm_message(hosts);
    let text_w = wide(&text);
    let cap_w = wide("PromptForge 安全确认");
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

/// 非 Windows 原生确认对话框的统一等待上限：用户长时间不操作按拒绝处理（fail-closed），
/// 避免 Tauri 命令线程永久阻塞。
#[cfg(unix)]
const CONFIRM_DIALOG_TIMEOUT: Duration = Duration::from_secs(300);

/// 原生对话框进程结果分类：区分「用户拒绝」与「对话框后端不可用（可回退下一个）」。
#[cfg(all(unix, not(target_os = "macos")))]
#[derive(Debug, PartialEq, Eq)]
enum DialogOutcome {
    Yes,
    No,
    /// 可执行文件不存在 / 启动失败 / 异常退出
    Unavailable,
    /// 超过等待上限，已终止对话框进程（按拒绝处理）
    TimedOut,
}

/// 等待子进程结束；超时或等待出错时终止子进程并返回 None。
#[cfg(unix)]
fn wait_with_timeout(child: &mut Child, timeout: Duration) -> Option<ExitStatus> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// 运行只依赖退出码的确认对话框（zenity / kdialog）：0=是，1=否，其余视为不可用。
#[cfg(all(unix, not(target_os = "macos")))]
fn run_exit_code_dialog(mut command: Command, timeout: Duration) -> DialogOutcome {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let Ok(mut child) = command.spawn() else {
        return DialogOutcome::Unavailable;
    };
    let Some(status) = wait_with_timeout(&mut child, timeout) else {
        return DialogOutcome::TimedOut;
    };
    if status.success() {
        DialogOutcome::Yes
    } else if status.code() == Some(1) {
        DialogOutcome::No
    } else {
        DialogOutcome::Unavailable
    }
}

/// macOS：用 osascript（Standard Additions `display dialog`）弹原生确认框。
/// 消息正文经 argv 传给脚本的 `on run argv`（不拼进 AppleScript 源码，避免引号/反斜杠注入）；
/// 默认按钮与取消按钮均为「否」，仅当脚本明确返回 "yes" 时放行；任何错误/超时返回 false。
#[cfg(target_os = "macos")]
fn confirm_new_hosts(hosts: &[String]) -> bool {
    use std::io::Read as _;

    const SCRIPT: &str = r#"on run argv
set msg to item 1 of argv
try
    set r to display dialog msg with title "PromptForge 安全确认" buttons {"否", "是"} default button "否" cancel button "否" with icon caution
    if button returned of r is "是" then
        return "yes"
    end if
    return "no"
on error
    return "no"
end try
end run"#;

    let message = confirm_message(hosts);
    let mut command = Command::new("osascript");
    command
        .arg("-e")
        .arg(SCRIPT)
        .arg(&message)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = command.spawn() else {
        return false;
    };
    let Some(status) = wait_with_timeout(&mut child, CONFIRM_DIALOG_TIMEOUT) else {
        return false;
    };
    if !status.success() {
        return false;
    }
    let Some(mut stdout) = child.stdout.take() else {
        return false;
    };
    let mut buf = Vec::new();
    if stdout.read_to_end(&mut buf).is_err() {
        return false;
    }
    String::from_utf8_lossy(&buf).trim() == "yes"
}

/// Linux / 其它 Unix（非 macOS）：优先 zenity，启动失败或异常退出时回退 kdialog；
/// 两者都不可用（无桌面环境/未安装）返回 false（fail-closed）。
#[cfg(all(unix, not(target_os = "macos")))]
fn confirm_new_hosts(hosts: &[String]) -> bool {
    let message = confirm_message(hosts);
    let mut zenity = Command::new("zenity");
    zenity
        .arg("--question")
        .arg("--default-cancel")
        .arg("--title=PromptForge 安全确认")
        .arg(format!("--text={message}"));
    match run_exit_code_dialog(zenity, CONFIRM_DIALOG_TIMEOUT) {
        DialogOutcome::Yes => true,
        // 用户明确点「否」或超时：不再弹第二个框
        DialogOutcome::No | DialogOutcome::TimedOut => false,
        DialogOutcome::Unavailable => {
            let mut kdialog = Command::new("kdialog");
            kdialog
                .arg("--warningyesno")
                .arg(&message)
                .arg("--title")
                .arg("PromptForge 安全确认")
                .arg("--default");
            matches!(
                run_exit_code_dialog(kdialog, CONFIRM_DIALOG_TIMEOUT),
                DialogOutcome::Yes
            )
        }
    }
}

/// 既非 Windows 也非 Unix 的平台没有原生确认实现：拒绝新增主机（fail-closed）。
#[cfg(all(not(windows), not(unix)))]
fn confirm_new_hosts(_hosts: &[String]) -> bool {
    false
}

/// 覆盖私网白名单。新增主机必须经用户在原生对话框显式同意；拒绝的新主机不生效并返回错误。
#[tauri::command]
pub fn pf_set_allowed_hosts(hosts: Vec<String>) -> Result<(), String> {
    // 归一化 + 去重（保持稳定顺序）
    let mut requested: Vec<String> = Vec::new();
    for h in hosts {
        if let Some(h) = sanitize_allowed_host(&h) {
            if !requested.contains(&h) {
                requested.push(h);
            }
        }
    }
    let (pending, mut effective) = {
        let approved = approved_hosts()
            .lock()
            .map_err(|_| "白名单状态锁失效".to_string())?;
        plan_host_update(&requested, &approved)
    };
    let mut rejected: Vec<String> = Vec::new();
    if !pending.is_empty() {
        let granted = confirm_new_hosts(&pending);
        // 审计留痕（stderr 进入启动日志，不记录凭据）
        eprintln!(
            "[pf_set_allowed_hosts] 新主机用户{}：{}",
            if granted { "同意" } else { "拒绝" },
            pending.join(", ")
        );
        if granted {
            let mut approved = approved_hosts()
                .lock()
                .map_err(|_| "白名单状态锁失效".to_string())?;
            for h in &pending {
                if !approved.contains(h) {
                    approved.push(h.clone());
                }
            }
            effective = requested.clone();
        } else {
            rejected = pending;
        }
    }
    set_allowed_private_hosts(effective);
    if rejected.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "用户未同意放行新的内网主机：{}",
            rejected.join(", ")
        ))
    }
}

// -------------------------------------------------------------------
// 出站请求：目标校验 + 自建 fetch 命令（M-2 进阶）
//
// 原来桌面端 fetch 由 tauri-plugin-http 直出，capabilities 是
// "http(s)://*:*" 全通配——任何前端代码（含 XSS 载荷）都能让
// Rust 侧向 127.0.0.1 / 192.168.* / 169.254.169.254 发请求并读回响应。
// 这里改为自建 pf_fetch 命令：协议白名单 + 环回/私网/链路本地拦截，
// 重定向逐跳复检，跨源跳转丢弃鉴权头。
//
// 注意：本段必须用 // 行注释。块注释里写 "http://*:*" 会产生 "//*"
// 子串，Rust 块注释可嵌套，"/*" 会被当成嵌套注释开头导致注释不闭合。
// -------------------------------------------------------------------

/// SSRF 敏感目标：环回 / 私网 / 链路本地（含云元数据 169.254.169.254）/
/// 共享地址空间 100.64.0.0/10（含阿里云元数据 100.100.100.200）等。
pub(crate) fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || (o[0] == 100 && (o[1] & 0xc0) == 64) // 100.64.0.0/10（阿里云元数据）
                || (o[0] == 198 && (o[1] == 18 || o[1] == 19)) // 198.18.0.0/15 基准测试
                || (o[0] == 192 && o[1] == 0) // 192.0.0.0/24 IETF 协议分配
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_blocked_ip(IpAddr::V4(v4));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // fc00::/7 唯一本地地址
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 链路本地
        }
    }
}

/// 是否为可放行的私网/链路本地地址（NAS 局域网场景）。
/// 环回也放行——localhost/127.0.0.1 是合法的本机 WebDAV 目标（用户显式配置），
/// 且环回无法被 DNS 重绑定到云元数据地址。显式排除云元数据地址：
/// 169.254.169.254 落在 link_local(169.254/16) 内、必须单独排除；
/// 100.100.100.200（阿里云元数据）落在 100.64/10，不在 private/link_local 内、天然排除。
fn is_private_or_link_local(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if v4.octets() == [169, 254, 169, 254] {
                return false;
            }
            v4.is_loopback() || v4.is_private() || v4.is_link_local()
        }
        IpAddr::V6(v6) => {
            // 与 std 的 is_unique_local / is_unicast_link_local 等价，
            // 手写位判断以兼容 Cargo.toml 声明的 MSRV（这两个方法 1.84 才稳定）
            let first = v6.segments()[0];
            v6.is_loopback() || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
        }
    }
}

/// 校验请求目标并返回解析出的 IP（供连接层 pin，防 DNS 重绑定）：协议仅 http/https；
/// 默认拒绝环回/私网/链路本地地址。
/// `allow_private_host` 是用户显式放行的 WebDAV 主机（NAS 等局域网场景），
/// **仅当目标主机等于该主机时**才放行私网——重定向到其它主机仍走完整拦截，
/// 堵住「配置的 WebDAV 主机被劫持 / 开放重定向后 302 到任意私网 / 元数据地址」的链式 SSRF。
///
/// 域名会解析并逐地址校验，且把解析结果返回给调用方，由调用方经 reqwest 的
/// `resolve_to_addrs` 锁定到连接层——校验与连接之间 DNS 再翻转也无法改变实际连接目标，
/// 彻底消除 DNS 重绑定窗口。
/// 放行主机（用户显式配置的 WebDAV）解析出的单个地址是否允许：
/// 公网地址按正常目标放行；私网/环回/链路本地因已显式放行也允许；
/// 其余被拦截类别（云元数据 169.254.169.254、100.64/10、198.18/15、0/8、组播/广播等）仍拒绝。
pub(crate) fn is_allowed_for_whitelisted_host(ip: &IpAddr) -> bool {
    !is_blocked_ip(*ip) || is_private_or_link_local(ip)
}

pub(crate) fn check_target(
    url: &reqwest::Url,
    allow_private_host: Option<&str>,
) -> Result<Vec<IpAddr>, String> {
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(format!("协议被拒绝（仅允许 http/https）：{}", url.scheme()));
    }
    // 只有「目标主机等于用户放行的 WebDAV 主机」才跳过私网拦截
    if let Some(host) = allow_private_host {
        if url.host_str().is_some_and(|h| h.eq_ignore_ascii_case(host)) {
            // 命中放行主机仍解析并逐地址校验：既允许局域网私网/环回，
            // 也允许该主机解析到公网地址（坚果云等公网 WebDAV）；
            // 但云元数据/共享地址空间等敏感地址仍拒绝（DNS 重绑定收敛）。
            let addrs: Vec<IpAddr> = (host, 0u16)
                .to_socket_addrs()
                .map_err(|e| format!("放行主机解析失败：{host}（{e}）"))?
                .map(|a| a.ip())
                .collect();
            if addrs.is_empty() {
                return Err(format!("放行主机解析为空：{host}"));
            }
            for ip in &addrs {
                if !is_allowed_for_whitelisted_host(ip) {
                    return Err(format!("放行主机解析到被禁止地址：{host} → {ip}"));
                }
            }
            return Ok(addrs);
        }
    }
    match url.host() {
        None => Err("URL 缺少主机名".to_string()),
        Some(url::Host::Ipv4(v4)) => {
            if is_blocked_ip(IpAddr::V4(v4)) {
                Err(format!("目标地址被拦截（环回/私网/链路本地）：{v4}"))
            } else {
                Ok(vec![IpAddr::V4(v4)])
            }
        }
        Some(url::Host::Ipv6(v6)) => {
            if is_blocked_ip(IpAddr::V6(v6)) {
                Err(format!("目标地址被拦截（环回/私网/链路本地）：{v6}"))
            } else {
                Ok(vec![IpAddr::V6(v6)])
            }
        }
        Some(url::Host::Domain(d)) => {
            // localhost 与 *.localhost（RFC 6761）按环回处理，不依赖 DNS
            let d = d.trim_end_matches('.').to_ascii_lowercase();
            if d == "localhost" || d.ends_with(".localhost") {
                return Err("目标地址被拦截（环回）：localhost".to_string());
            }
            let addrs: Vec<IpAddr> = (d.as_str(), 0u16)
                .to_socket_addrs()
                .map_err(|e| format!("域名解析失败：{d}（{e}）"))?
                .map(|a| a.ip())
                .collect();
            if addrs.is_empty() {
                return Err(format!("域名解析为空：{d}"));
            }
            for ip in &addrs {
                if is_blocked_ip(*ip) {
                    return Err(format!(
                        "目标地址被拦截（解析到环回/私网/链路本地）：{d} → {ip}"
                    ));
                }
            }
            Ok(addrs)
        }
    }
}

/// 重定向后的方法重写规则（与常见 HTTP 客户端一致）：
/// 303 一律转 GET 并丢体；301/302 仅对 POST 转 GET（其余方法保持）。
/// 返回 `Some(新方法)` 或 `None`（方法不变）。
pub(crate) fn redirect_method(status: u16, method: &str) -> Option<&'static str> {
    if status == 303 || ((status == 301 || status == 302) && method == "POST") {
        Some("GET")
    } else {
        None
    }
}

/// 跨源重定向后允许保留的安全请求头白名单。
/// 旧实现只剥离 authorization/cookie/proxy-authorization 三个标准头，
/// 自定义令牌头（X-API-Key / X-Auth-Token 等，webdav 自定义 headers 支持）会随 302 外泄；
/// 改为白名单：不在名单内的头一律移除（GET/HEAD 跨源跳转仍保留这些语义无关头）。
pub(crate) fn is_safe_cross_origin_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "accept"
            | "accept-language"
            | "user-agent"
            | "cache-control"
            | "if-none-match"
            | "if-modified-since"
            | "range"
    )
}

/// 进程级共享 reqwest Client：复用连接池/DNS 缓存（per-request 超时在 RequestBuilder 上设置）。
/// 旧实现每次 pf_fetch 都新建 Client，WebDAV 多请求同步无法复用连接。
pub(crate) fn base_http_client() -> Result<reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(10))
                .build()
                .map_err(|e| format!("HTTP 客户端初始化失败：{e}"))
        })
        .clone()
}

/// 带 DNS pin 的域名 Client 全局缓存：key 含 host:port 与已校验 IP 列表，
/// check_target 每跳仍重新校验，只有校验结果一致才复用，安全语义不变。
pub(crate) fn pinned_http_client(
    key: &str,
    host: &str,
    addrs: &[std::net::SocketAddr],
) -> Result<reqwest::Client, String> {
    static PINNED: OnceLock<Mutex<HashMap<String, reqwest::Client>>> = OnceLock::new();
    let cache = PINNED.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(map) = cache.lock() {
        if let Some(c) = map.get(key) {
            return Ok(c.clone());
        }
    }
    let c = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .resolve_to_addrs(host, addrs)
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败：{e}"))?;
    if let Ok(mut map) = cache.lock() {
        if map.len() >= 64 {
            map.clear();
        }
        map.insert(key.to_string(), c.clone());
    }
    Ok(c)
}

/// 测试期互斥：`ALLOWED_PRIVATE_HOSTS` 是进程级全局状态，涉及放行主机的测试
/// （既有 `global_allowlist_is_the_only_source_of_private_permission` 与 `stream_fetch` 的本地 HTTP 测试）
/// 必须串行并各自恢复为空，避免并行执行时互相清空白名单造成偶发失败。
#[cfg(test)]
pub(crate) fn allowlist_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}
