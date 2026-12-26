use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Poll, Waker};
use std::time::Duration;

use crate::net_guard::{
    allowed_host_for, base_http_client, check_target, is_safe_cross_origin_header,
    pinned_http_client, redirect_method,
};
use crate::secret_vault::{build_hop_headers, load_auth_refs, refs_match_url};
use crate::MAX_SYNC_BODY_BYTES;
use tauri::http::HeaderMap;
use tauri::ipc::InvokeBody;

/// 允许的 HTTP 方法：常规 REST + WebDAV 全套
const ALLOWED_METHODS: &[&str] = &[
    "GET",
    "POST",
    "PUT",
    "DELETE",
    "HEAD",
    "OPTIONS",
    "PATCH",
    "PROPFIND",
    "PROPPATCH",
    "MKCOL",
    "COPY",
    "MOVE",
    "LOCK",
    "UNLOCK",
];
pub(crate) const MAX_REDIRECTS: usize = 5;

/// pf_fetch 响应元数据（P-04）：与响应体原始字节一起打包成二进制帧经 IPC 返回。
/// 帧格式：[4 字节大端 u32 meta 长度][meta JSON UTF-8][响应体原始字节]。
/// 前端直接拿到 ArrayBuffer 并切出视图，不再经过 base64（省去 33% 膨胀与多次拷贝）。
#[derive(serde::Serialize)]
pub struct PfFetchMeta {
    status: u16,
    headers: Vec<(String, String)>,
    url: String,
}

/// 构造响应帧前缀（长度 + 元数据 JSON）；调用方随后把响应体字节直接追加在后面，
/// 流式读取时只拷贝一次进最终帧，不再先累积 body 再复制/编码。
pub(crate) fn start_fetch_frame(meta_json: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(4 + meta_json.len());
    frame.extend_from_slice(&(meta_json.len() as u32).to_be_bytes());
    frame.extend_from_slice(meta_json);
    frame
}

/// 前端取消请求时 Rust 侧返回的固定错误前缀（前端映射为 AbortError）
pub(crate) const FETCH_CANCELED_ERR: &str = "PF_FETCH_CANCELED";

/// 进行中请求的取消标记：pf_abort 置位并唤醒等待中的请求 future
#[derive(Default)]
pub(crate) struct CancelFlag {
    canceled: AtomicBool,
    waker: Mutex<Option<Waker>>,
}

impl CancelFlag {
    fn cancel(&self) {
        self.canceled.store(true, Ordering::SeqCst);
        if let Ok(mut slot) = self.waker.lock() {
            if let Some(waker) = slot.take() {
                waker.wake();
            }
        }
    }
    pub(crate) fn is_canceled(&self) -> bool {
        self.canceled.load(Ordering::SeqCst)
    }
    fn set_waker(&self, waker: &Waker) {
        if let Ok(mut slot) = self.waker.lock() {
            let same = slot.as_ref().is_some_and(|w| w.will_wake(waker));
            if !same {
                *slot = Some(waker.clone());
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct CancelState {
    pub(crate) active: HashMap<String, Arc<CancelFlag>>,
    /// pf_abort 先于 pf_fetch 到达时的预取消槽（IPC 乱序兜底）
    pub(crate) pre: Vec<String>,
}

static CANCEL_STATE: OnceLock<Mutex<CancelState>> = OnceLock::new();

pub(crate) fn cancel_state() -> &'static Mutex<CancelState> {
    CANCEL_STATE.get_or_init(|| Mutex::new(CancelState::default()))
}

/// RAII：请求结束（成功/失败/panic）时把取消标记从活跃表移除
pub(crate) struct CancelGuard {
    pub(crate) id: String,
    pub(crate) flag: Arc<CancelFlag>,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = cancel_state().lock() {
            state.active.remove(&self.id);
        }
    }
}

pub(crate) fn register_cancel(request_id: &str) -> CancelGuard {
    let flag = Arc::new(CancelFlag::default());
    if let Ok(mut state) = cancel_state().lock() {
        if let Some(pos) = state.pre.iter().position(|x| x == request_id) {
            state.pre.remove(pos);
            flag.cancel();
        }
        state.active.insert(request_id.to_string(), flag.clone());
    }
    CancelGuard {
        id: request_id.to_string(),
        flag,
    }
}

pub(crate) fn abort_request(request_id: &str) {
    if let Ok(mut state) = cancel_state().lock() {
        if let Some(flag) = state.active.get(request_id) {
            flag.cancel();
            return;
        }
        // 请求尚未注册：记下预取消，注册时立即生效；容量上限防止异常调用无限堆积
        if state.pre.len() < 256 && !state.pre.iter().any(|x| x == request_id) {
            state.pre.push(request_id.to_string());
        }
    }
}

/// 取消请求（前端 AbortSignal 触发）：只置位标记，不阻塞 IPC
#[tauri::command]
pub fn pf_abort(request_id: String) {
    abort_request(&request_id);
}

/// 等待 future 完成；若等待期间收到取消（pf_abort），立即以取消错误返回并丢弃 future。
/// 自行 poll 是为了在无 tokio 直接依赖的情况下也能响应取消唤醒，避免只能等请求超时。
pub(crate) async fn with_cancel<T, F>(flag: &Arc<CancelFlag>, fut: F) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    let mut fut = Box::pin(fut);
    std::future::poll_fn(|cx| {
        flag.set_waker(cx.waker());
        if flag.is_canceled() {
            return Poll::Ready(Err(FETCH_CANCELED_ERR.to_string()));
        }
        match fut.as_mut().poll(cx) {
            Poll::Ready(res) => Poll::Ready(res),
            Poll::Pending => Poll::Pending,
        }
    })
    .await
}

fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .map_err(|e| format!("请求体 base64 解码失败：{e}"))
}

/// 域名目标：把校验后的解析结果锁定到连接层（`resolve_to_addrs` 只锁 IP，保留域名做 TLS SNI/证书校验）。
/// `pf_fetch` 与 `pf_fetch_stream` 共用，保证两条出站路径的 DNS pin 语义一致。
pub(crate) fn hop_client_for_url(
    cur_url: &reqwest::Url,
    ips: &[std::net::IpAddr],
    base_client: &reqwest::Client,
) -> Result<reqwest::Client, String> {
    match cur_url.host() {
        Some(url::Host::Domain(d)) => {
            let d = d.trim_end_matches('.').to_ascii_lowercase();
            let port = cur_url.port_or_known_default().unwrap_or(80);
            let mut ip_strings: Vec<String> = ips.iter().map(|ip| ip.to_string()).collect();
            ip_strings.sort();
            let key = format!("{d}:{port}|{}", ip_strings.join(","));
            let addrs: Vec<std::net::SocketAddr> = ips
                .iter()
                .map(|ip| std::net::SocketAddr::new(*ip, port))
                .collect();
            pinned_http_client(&key, &d, &addrs)
        }
        _ => Ok(base_client.clone()),
    }
}

/// 跨源重定向后剥离不在安全白名单内的请求头（`pf_fetch` 与 `pf_fetch_stream` 共用）。
pub(crate) fn strip_unsafe_cross_origin_headers(headers: &mut reqwest::header::HeaderMap) {
    let to_remove: Vec<reqwest::header::HeaderName> = headers
        .keys()
        .filter(|name| !is_safe_cross_origin_header(name.as_str()))
        .cloned()
        .collect();
    for name in to_remove {
        headers.remove(name);
    }
}

/* ---------------- pf_fetch 请求载荷解析（P-04 残余：原始字节请求体 IPC） ---------------- */

/// 原始字节形态下携带元数据 JSON（base64）的 IPC 请求头名。
/// 前端 `invoke('pf_fetch', rawBytes, { headers: { 'x-pf-fetch-meta': base64(JSON) } })`
/// 经 Tauri custom protocol 发出；Rust 侧由 `tauri::ipc::Request` 同时拿到 body 与 headers。
const FETCH_META_HEADER: &str = "x-pf-fetch-meta";

/// 元数据头解码后的 JSON 字节上限（正常请求的 URL + 请求头远小于此值）。
/// 前端超过更小的阈值（16KB）会回退旧 JSON 形态，这里留余量并防御异常调用。
const MAX_FETCH_META_BYTES: usize = 64 * 1024;

/// 请求元数据（两种载荷形态共用；字段名与前端 camelCase 对齐）。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PfFetchArgs {
    method: String,
    url: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    timeout_ms: Option<u64>,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    auth_refs: Option<Vec<String>>,
    #[serde(default)]
    auth_username: Option<String>,
}

fn ensure_body_limit(len: usize) -> Result<(), String> {
    if len > MAX_SYNC_BODY_BYTES {
        Err("请求体超过 64MB 上限".to_string())
    } else {
        Ok(())
    }
}

fn decode_meta_header(value: &str) -> Result<PfFetchArgs, String> {
    // base64 长度上限先行判断：超限时不分配解码缓冲
    if value.len() > MAX_FETCH_META_BYTES.div_ceil(3) * 4 {
        return Err("pf_fetch 元数据过大".to_string());
    }
    let bytes = base64_decode(value).map_err(|e| format!("pf_fetch 元数据头无效：{e}"))?;
    if bytes.len() > MAX_FETCH_META_BYTES {
        return Err("pf_fetch 元数据过大".to_string());
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("pf_fetch 元数据不是合法 JSON：{e}"))
}

/// postMessage 回退路径：Tauri 会把 raw payload 序列化成 JSON 数字数组再传过来。
fn parse_json_bytes_array(v: &serde_json::Value) -> Result<Vec<u8>, String> {
    let arr = v
        .as_array()
        .ok_or_else(|| "pf_fetch 回退载荷不是字节数组".to_string())?;
    ensure_body_limit(arr.len())?;
    let mut bytes = Vec::with_capacity(arr.len());
    for item in arr {
        let b = item
            .as_u64()
            .and_then(|n| u8::try_from(n).ok())
            .ok_or_else(|| "pf_fetch 回退载荷含非法字节".to_string())?;
        bytes.push(b);
    }
    Ok(bytes)
}

/// 旧 JSON 形态（兼容既有调用/烟测/超长元数据回退）：`{ method, url, headers, body: base64|null, ... }`。
fn parse_legacy_json(v: &serde_json::Value) -> Result<(PfFetchArgs, Vec<u8>), String> {
    let obj = v
        .as_object()
        .ok_or_else(|| "pf_fetch 参数非法：应为 JSON 对象".to_string())?;
    // body 可能是大 base64 字符串：先摘出再反序列化元数据，避免整串多复制一次
    let body_b64 = match obj.get("body") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(s)) => Some(s.as_str()),
        Some(_) => return Err("pf_fetch 参数非法：body 应为 base64 字符串或 null".to_string()),
    };
    let meta_obj: serde_json::Map<String, serde_json::Value> = obj
        .iter()
        .filter(|(k, _)| k.as_str() != "body")
        .map(|(k, val)| (k.clone(), val.clone()))
        .collect();
    let meta: PfFetchArgs = serde_json::from_value(serde_json::Value::Object(meta_obj))
        .map_err(|e| format!("pf_fetch 参数非法：{e}"))?;
    let bytes = match body_b64 {
        Some(b64) => base64_decode(b64)?,
        None => Vec::new(),
    };
    ensure_body_limit(bytes.len())?;
    Ok((meta, bytes))
}

/// 从 `tauri::ipc::Request` 的 body + headers 解析出元数据与请求体原始字节。
/// - `Raw`：元数据来自 `x-pf-fetch-meta` 头，请求体即 payload（新路径，无 base64）；
/// - `Json` + 元数据头：custom protocol 不可用时的 postMessage 回退（payload 为数字数组）；
/// - `Json` 且无元数据头：旧 JSON 参数形态（body 为 base64 或 null）。
fn parse_fetch_payload(
    body: &InvokeBody,
    headers: &HeaderMap,
) -> Result<(PfFetchArgs, Vec<u8>), String> {
    let meta_header = headers.get(FETCH_META_HEADER);
    match body {
        InvokeBody::Raw(bytes) => {
            let raw = meta_header
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "pf_fetch 原始请求体缺少元数据头 x-pf-fetch-meta".to_string())?;
            let meta = decode_meta_header(raw)?;
            ensure_body_limit(bytes.len())?;
            Ok((meta, bytes.clone()))
        }
        InvokeBody::Json(v) => match meta_header {
            Some(hv) => {
                let raw = hv
                    .to_str()
                    .map_err(|_| "pf_fetch 元数据头不是合法 ASCII".to_string())?;
                let meta = decode_meta_header(raw)?;
                Ok((meta, parse_json_bytes_array(v)?))
            }
            None => parse_legacy_json(v),
        },
    }
}

// 注意：命令落在子模块中必须 `pub`，handler 以 `http_fetch::pf_fetch` 路径引用。
// 原实现位于 main.rs（crate 根）时不能写 `pub async fn`：tauri::command 对 pub 函数会生成
// `#[macro_export]` 的 `__cmd__pf_fetch` 宏再 `use` 回本模块，而 main.rs
// 就是 crate 根，宏定义与 reimport 落在同一命名空间会报 E0255。
// 私有 fn 走纯 textual macro_rules + use，无此冲突。
//
// P-04 残余：改用 `tauri::ipc::Request<'_>` 接收 IPC 载荷（handler 路径不变，无需改 main.rs）。
// 前端有大请求体时以 Uint8Array 作为 invoke 的 raw body、元数据放 `x-pf-fetch-meta` 头，
// Rust 侧直接拿到原始字节，不再 base64 解码大字符串；无请求体/旧调用/超长元数据回退仍走
// 原有的 JSON 参数形态（body: Option<String> base64），语义与安全策略完全不变。
#[tauri::command]
pub async fn pf_fetch(request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let (args, body_vec) = parse_fetch_payload(request.body(), request.headers())?;
    let PfFetchArgs {
        method,
        url,
        headers,
        timeout_ms,
        request_id,
        auth_refs,
        auth_username,
    } = args;
    let cancel_guard = request_id.as_deref().map(register_cancel);
    let cancel_flag = cancel_guard
        .as_ref()
        .map(|g| g.flag.clone())
        .unwrap_or_else(|| Arc::new(CancelFlag::default()));
    // 建连超时 10s；总超时默认 300s（64MB 同步包在慢上行也够用），调用方可传 5s–600s 收窄/放宽
    let req_timeout = Duration::from_millis(timeout_ms.unwrap_or(300_000).clamp(5_000, 600_000));
    let method_up = method.to_ascii_uppercase();
    if !ALLOWED_METHODS.contains(&method_up.as_str()) {
        return Err(format!("HTTP 方法被拒绝：{method}"));
    }
    let mut cur_url = reqwest::Url::parse(&url).map_err(|e| format!("URL 无效：{e}"))?;

    // 凭据引用：从 Rust 安全凭据库解封（明文只存在于本次请求栈帧），并校验首跳绑定来源。
    // 不在前端暴露授权头；缺失/解密失败/来源不匹配都在发出任何网络请求前失败关闭。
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

    let mut cur_body = if body_vec.is_empty() {
        None
    } else {
        Some(body_vec)
    };
    let mut cur_method = method_up;

    // 关掉 reqwest 自动跟跳：重定向每一跳都要重新过目标校验，跨源跳转还要丢鉴权头。
    // base client 全局共享复用连接池；超时按请求链设置（retry 不重置整体超时语义）。
    let base_client = base_http_client()?;

    for hop in 0..=MAX_REDIRECTS {
        // 逐跳重新查白名单：重定向到未登记的主机时，私网拦截立即恢复。
        // check_target 内的 DNS 解析是同步阻塞调用，放进 blocking 线程池，避免卡住 async 运行时。
        let allow_host = allowed_host_for(&cur_url);
        let check_url = cur_url.clone();
        let ips = tauri::async_runtime::spawn_blocking(move || {
            check_target(&check_url, allow_host.as_deref())
        })
        .await
        .map_err(|e| format!("目标校验任务失败：{e}"))??;
        if cancel_flag.is_canceled() {
            return Err(FETCH_CANCELED_ERR.to_string());
        }
        let method = reqwest::Method::from_bytes(cur_method.as_bytes())
            .map_err(|e| format!("非法 HTTP 方法：{e}"))?;
        // 域名目标：把解析结果锁定到连接层（resolve_to_addrs 只锁 IP，保留域名做 TLS SNI/证书校验）
        let client = hop_client_for_url(&cur_url, &ips, &base_client)?;
        let mut rb = client.request(method, cur_url.clone());
        rb = rb.timeout(req_timeout);
        // 每一跳重新按来源注入凭据：只有目标 origin 与绑定完全一致才附加 Authorization /
        // 自定义头；跨源重定向后 cur_headers 已剥离敏感头，这里也不会再注入。
        let hop_headers = build_hop_headers(
            &cur_headers,
            &cur_url,
            &auth_secrets,
            auth_username.as_deref(),
        )?;
        rb = rb.headers(hop_headers);
        if let Some(b) = &cur_body {
            rb = rb.body(b.clone());
        }
        let mut resp = with_cancel(&cancel_flag, async {
            rb.send().await.map_err(|e| format!("请求失败：{e}"))
        })
        .await?;

        let status = resp.status();
        if !status.is_redirection() {
            if let Some(len) = resp.content_length() {
                if len > MAX_SYNC_BODY_BYTES as u64 {
                    return Err("响应体超过 64MB 上限".to_string());
                }
            }
            let final_url = resp.url().to_string();
            let hdrs: Vec<(String, String)> = resp
                .headers()
                .iter()
                .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.to_string(), v.to_string())))
                .collect();
            let meta = PfFetchMeta {
                status: status.as_u16(),
                headers: hdrs,
                url: final_url,
            };
            let meta_json =
                serde_json::to_vec(&meta).map_err(|e| format!("响应元数据序列化失败：{e}"))?;
            let mut frame = start_fetch_frame(&meta_json);
            let body_start = frame.len();
            // 流式累计读：无 content-length（chunked）时也超限即断，直接追加进帧（唯一一次拷贝）
            loop {
                let next = with_cancel(&cancel_flag, async {
                    resp.chunk().await.map_err(|e| format!("读取响应失败：{e}"))
                })
                .await?;
                let Some(chunk) = next else { break };
                if (frame.len() - body_start) + chunk.len() > MAX_SYNC_BODY_BYTES {
                    return Err("响应体超过 64MB 上限".to_string());
                }
                frame.extend_from_slice(&chunk);
            }
            return Ok(tauri::ipc::Response::new(frame));
        }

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
        // 跨源重定向：非 GET/HEAD 直接拒绝。
        // 307/308 会原样重发请求体，而请求体可能是整库 JSON（同步包 / 备份 / 导入内容）；
        // 只剥 Authorization 而保留 body，等于把全部提示词送到重定向目标。
        if next.origin() != cur_url.origin() {
            if cur_method != "GET" && cur_method != "HEAD" {
                return Err(
                    "跨源重定向被拒绝（非 GET/HEAD 请求不跟随，防止请求体外泄）".to_string()
                );
            }
            strip_unsafe_cross_origin_headers(&mut cur_headers);
        }
        // 303 一律转 GET 并丢体；301/302 仅对 POST 这样做（与其他客户端一致）
        if let Some(new_method) = redirect_method(status.as_u16(), &cur_method) {
            cur_method = new_method.to_string();
            cur_body = None;
        }
        cur_url = next;
    }
    Err("重定向次数过多".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;

    fn b64(s: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(s.as_bytes())
    }

    fn headers_with_meta(json: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            FETCH_META_HEADER,
            tauri::http::HeaderValue::from_str(&b64(json)).unwrap(),
        );
        h
    }

    fn raw_body(bytes: Vec<u8>) -> InvokeBody {
        InvokeBody::Raw(bytes)
    }

    #[test]
    fn raw_payload_with_meta_header_parses_metadata_and_bytes() {
        let meta = r#"{
            "method": "POST",
            "url": "https://example.com/upload",
            "headers": [["content-type", "application/octet-stream"]],
            "timeoutMs": 15000,
            "requestId": "req_raw_1",
            "authRefs": ["ref-a"],
            "authUsername": "alice"
        }"#;
        let h = headers_with_meta(meta);
        let body = raw_body(vec![0, 1, 2, 0xff]);
        let (args, bytes) = parse_fetch_payload(&body, &h).unwrap();
        assert_eq!(args.method, "POST");
        assert_eq!(args.url, "https://example.com/upload");
        assert_eq!(
            args.headers,
            vec![(
                "content-type".to_string(),
                "application/octet-stream".to_string()
            )]
        );
        assert_eq!(args.timeout_ms, Some(15000));
        assert_eq!(args.request_id.as_deref(), Some("req_raw_1"));
        assert_eq!(args.auth_refs, Some(vec!["ref-a".to_string()]));
        assert_eq!(args.auth_username.as_deref(), Some("alice"));
        assert_eq!(bytes, vec![0, 1, 2, 0xff]);
    }

    #[test]
    fn raw_payload_without_meta_header_is_rejected() {
        let err = parse_fetch_payload(&raw_body(vec![1, 2, 3]), &HeaderMap::new()).unwrap_err();
        assert!(err.contains("x-pf-fetch-meta"), "err={err}");
    }

    #[test]
    fn invalid_meta_base64_and_json_are_rejected() {
        let mut h = HeaderMap::new();
        h.insert(
            FETCH_META_HEADER,
            tauri::http::HeaderValue::from_static("!!!not-base64!!!"),
        );
        let err = parse_fetch_payload(&raw_body(vec![1]), &h).unwrap_err();
        assert!(err.contains("元数据头无效"), "err={err}");

        let h = headers_with_meta("{not json");
        let err = parse_fetch_payload(&raw_body(vec![1]), &h).unwrap_err();
        assert!(err.contains("不是合法 JSON"), "err={err}");

        let h = headers_with_meta(r#"{"method":"GET"}"#);
        let err = parse_fetch_payload(&raw_body(vec![1]), &h).unwrap_err();
        assert!(
            err.contains("参数非法") || err.contains("missing field"),
            "err={err}"
        );
    }

    #[test]
    fn meta_header_size_is_capped() {
        let huge = format!(
            r#"{{"method":"GET","url":"https://example.com/","headers":[["x-pad","{}"]]}}"#,
            "a".repeat(MAX_FETCH_META_BYTES + 16)
        );
        let h = headers_with_meta(&huge);
        let err = parse_fetch_payload(&raw_body(vec![]), &h).unwrap_err();
        assert_eq!(err, "pf_fetch 元数据过大");
    }

    #[test]
    fn raw_body_over_64mb_limit_is_rejected() {
        let h = headers_with_meta(r#"{"method":"POST","url":"https://example.com/","headers":[]}"#);
        let body = raw_body(vec![0u8; MAX_SYNC_BODY_BYTES + 1]);
        let err = parse_fetch_payload(&body, &h).unwrap_err();
        assert_eq!(err, "请求体超过 64MB 上限");
        assert!(ensure_body_limit(MAX_SYNC_BODY_BYTES).is_ok());
    }

    #[test]
    fn raw_body_wins_over_body_field_in_meta() {
        // 原始字节形态只认 IPC payload；元数据里遗留的 body(base64) 字段必须被忽略
        let h = headers_with_meta(
            r#"{"method":"PUT","url":"https://example.com/","headers":[],"body":"aGVsbG8="}"#,
        );
        let (args, bytes) = parse_fetch_payload(&raw_body(vec![7, 8]), &h).unwrap();
        assert_eq!(args.method, "PUT");
        assert_eq!(bytes, vec![7, 8]);
    }

    #[test]
    fn legacy_json_payload_decodes_base64_body() {
        let v = serde_json::json!({
            "method": "PUT",
            "url": "https://example.com/x",
            "headers": [["x-a", "b"]],
            "body": b64("hello"),
            "requestId": "req_legacy",
            "authRefs": ["ref-b"],
            "authUsername": "bob",
            "timeoutMs": 6000
        });
        let (args, bytes) = parse_fetch_payload(&InvokeBody::Json(v), &HeaderMap::new()).unwrap();
        assert_eq!(args.method, "PUT");
        assert_eq!(args.url, "https://example.com/x");
        assert_eq!(args.request_id.as_deref(), Some("req_legacy"));
        assert_eq!(args.auth_refs, Some(vec!["ref-b".to_string()]));
        assert_eq!(args.auth_username.as_deref(), Some("bob"));
        assert_eq!(args.timeout_ms, Some(6000));
        assert_eq!(bytes, b"hello");
    }

    #[test]
    fn legacy_json_payload_without_body_or_null_is_empty() {
        for body_val in [
            serde_json::Value::Null,
            serde_json::Value::String(String::new()),
        ] {
            let v = serde_json::json!({
                "method": "GET",
                "url": "https://example.com/",
                "headers": [],
                "body": body_val,
                "requestId": "req_empty"
            });
            let (_, bytes) = parse_fetch_payload(&InvokeBody::Json(v), &HeaderMap::new()).unwrap();
            assert!(bytes.is_empty());
        }
        let v = serde_json::json!({"method": "GET", "url": "https://example.com/", "headers": []});
        let (_, bytes) = parse_fetch_payload(&InvokeBody::Json(v), &HeaderMap::new()).unwrap();
        assert!(bytes.is_empty());
    }

    #[test]
    fn legacy_json_invalid_body_is_rejected() {
        let v = serde_json::json!({
            "method": "POST",
            "url": "https://example.com/",
            "headers": [],
            "body": "!!!!"
        });
        let err = parse_fetch_payload(&InvokeBody::Json(v), &HeaderMap::new()).unwrap_err();
        assert!(err.contains("请求体 base64 解码失败"), "err={err}");

        let v = serde_json::json!({
            "method": "POST",
            "url": "https://example.com/",
            "headers": [],
            "body": 123
        });
        let err = parse_fetch_payload(&InvokeBody::Json(v), &HeaderMap::new()).unwrap_err();
        assert!(err.contains("body 应为 base64 字符串"), "err={err}");
    }

    #[test]
    fn postmessage_fallback_array_payload_with_meta_header() {
        let h = headers_with_meta(
            r#"{"method":"POST","url":"https://example.com/fb","headers":[],"requestId":"req_fb"}"#,
        );
        let v = serde_json::json!([104, 105, 0, 255]);
        let (args, bytes) = parse_fetch_payload(&InvokeBody::Json(v), &h).unwrap();
        assert_eq!(args.url, "https://example.com/fb");
        assert_eq!(bytes, vec![104, 105, 0, 255]);

        // 有元数据头但 JSON 不是字节数组 → 拒绝（不能把对象误当旧形态）
        let err = parse_fetch_payload(
            &InvokeBody::Json(serde_json::json!({"method":"GET","url":"https://example.com/"})),
            &h,
        )
        .unwrap_err();
        assert!(err.contains("不是字节数组"), "err={err}");

        // 数组含越界/非数字元素 → 拒绝
        for bad in [
            serde_json::json!([1, 256]),
            serde_json::json!([1, -1]),
            serde_json::json!([1, "2"]),
        ] {
            let err = parse_fetch_payload(&InvokeBody::Json(bad), &h).unwrap_err();
            assert!(err.contains("非法字节"), "err={err}");
        }
    }

    #[test]
    fn json_array_without_meta_header_is_rejected() {
        let err = parse_fetch_payload(
            &InvokeBody::Json(serde_json::json!([1, 2, 3])),
            &HeaderMap::new(),
        )
        .unwrap_err();
        assert!(err.contains("应为 JSON 对象"), "err={err}");
    }

    #[test]
    fn fallback_array_over_64mb_limit_is_rejected_without_byte_copy() {
        let h = headers_with_meta(r#"{"method":"POST","url":"https://example.com/","headers":[]}"#);
        let v =
            serde_json::Value::Array(vec![serde_json::Value::from(0u8); MAX_SYNC_BODY_BYTES + 1]);
        let err = parse_fetch_payload(&InvokeBody::Json(v), &h).unwrap_err();
        assert_eq!(err, "请求体超过 64MB 上限");
    }
}
