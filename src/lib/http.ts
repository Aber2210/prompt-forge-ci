/**
 * 统一的网络出口。
 *
 * 两种壳的网络能力不一样，这是本文档存在的唯一理由：
 *
 *   - 浏览器：`fetch` 走浏览器网络栈，**受 CORS 约束**。访问坚果云这类不返回 CORS 头的
 *     服务会被拦，只能靠本地转发代理（`npm run webdav-proxy`）或公共代理绕过。
 *   - Tauri 桌面端：请求经自建 `pf_fetch` 命令由 Rust 侧（reqwest）发出，**不经过
 *     WebView**，没有同源策略、没有 CORS，本地转发代理也就不需要了。Rust 侧还会对
 *     目标做环回/私网/链路本地拦截（M-2），并逐跳复检重定向。
 *
 * 所以对外只暴露一个 `httpFetch`，调用方不用关心自己在哪个壳里；
 * 需要同步判断「还要不要代理」时用 `HAS_NATIVE_HTTP`。
 */

// 注意：这里用显式的 .ts 扩展名。原因见 src/lib/importers.ts 的同名注释——
// 带扩展名后 Node 的 --experimental-strip-types 也能解析，脚本测试才能直接 import。
import { IS_TAURI } from './platform.ts'

/** 桌面安全凭据库引用：由 pf_fetch 在 Rust 侧按绑定来源解封并注入请求头（仅 Tauri 分支使用） */
export interface SecretRefInit {
  authRefs?: string[]
  authUsername?: string
}

export type HttpInit = RequestInit & SecretRefInit

export type FetchLike = (input: string | URL | Request, init?: HttpInit) => Promise<Response>

/** 桌面端为 true：请求由 Rust 侧发出，不受 CORS 限制 */
export const HAS_NATIVE_HTTP = IS_TAURI

/**
 * 是否要走本地 CORS 代理。
 *
 * 抽成纯函数是为了能直接断言桌面端行为——`HAS_NATIVE_HTTP` 在浏览器里恒为 false，
 * 没法在浏览器测试里把它翻成 true（platform 模块的探测只在求值时跑一次）。
 */
export function shouldUseProxy(mode: string, native = HAS_NATIVE_HTTP): boolean {
  return mode === 'proxy' && !native
}

/** 云端导入的三选一代理模式：桌面端一律降级为直连 */
export function resolveProxyMode<T extends string>(mode: T, native = HAS_NATIVE_HTTP): T | 'direct' {
  return native ? 'direct' : mode
}

/* ---------------- 桌面端私网目标开关（M-2 进阶） ---------------- */

// 用户开关：是否允许私网 WebDAV（NAS 等局域网）。默认关闭。
// 进阶改动：私网放行不再「全局」，而是「按主机」——只对「WebDAV 请求显式登记过的
// 主机」生效。云端源导入等其它出站请求不登记主机，私网/环回/链路本地仍被 Rust 侧拦截，
// 堵住「共享同步包注入恶意 source URL 驱动 SSRF」的路径。
export interface HostAllowlist {
  /** 登记用户配置的生成服务 URL 主机（独立于私网 WebDAV 开关） */
  allowHostForTrustedEndpoint: (rawUrl: string) => Promise<void>
  /** 设置用户开关：是否允许私网 WebDAV。关闭时清空已登记主机；返回推送落盘 Promise（可 await）。 */
  setAllowPrivate: (v: boolean) => Promise<void>
  getAllowPrivate: () => boolean
  /** 登记一个允许私网访问的主机名（仅 WebDAV 请求在发出前调用；需 await 保证 Rust 侧已落地） */
  allowPrivateForHost: (host: string) => Promise<void>
  /** 目标主机是否已在本次会话登记为受信端点（或开关开启时已放行私网）；只读查询，不弹确认、不登记新主机 */
  isKnownAllowedHost: (rawUrl: string) => boolean
}

/** 默认推送实现：把白名单全量推给 Rust；浏览器端无操作。失败向上抛给队列以便保持 fail-closed。 */
async function pushHostsToRust(hosts: string[]): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('pf_set_allowed_hosts', { hosts })
}

/**
 * 主机放行控制器工厂（T-03 可测性）：把私网放行状态收进实例并可注入推送实现，
 * 测试可创建互不干扰的实例；生产模块使用下方单例并导出同名函数。
 */
export function createHostAllowlist(
  push: (hosts: string[]) => Promise<void> = pushHostsToRust,
  isTauri: boolean = IS_TAURI,
): HostAllowlist {
  let allowPrivateGlobal = false
  const allowedPrivateHosts = new Set<string>()
  // 用户显式配置的生成服务（本地 ComfyUI 桥接 / 自建服务）主机：独立于「允许私网 WebDAV」开关
  const trustedEndpointHosts = new Set<string>()
  // Rust 侧最近一次成功确认生效的主机集合（用于 isKnownAllowedHost，避免把被拒主机当成可用）
  let confirmedHosts = new Set<string>()
  // 串行推送队列：空闲时同步立即启动 push（保持非重叠调用即时可观测），在途期间后续推送严格按序排队
  let pendingCount = 0
  let tail: Promise<void> = Promise.resolve()

  const schedulePush = (): Promise<void> => {
    if (!isTauri) return Promise.resolve()
    const snapshot = [...(allowPrivateGlobal ? [...allowedPrivateHosts] : []), ...trustedEndpointHosts]
    const run = async () => {
      try {
        await push(snapshot)
        confirmedHosts = new Set(snapshot)
      } catch {
        // 推送被拒/失败：保持 confirmedHosts 为上次成功集合（fail-closed），JS 查询不会误判被拒主机可用
      }
    }
    const onSettled = () => {
      pendingCount--
    }
    if (pendingCount === 0) {
      pendingCount = 1
      const p = run()
      tail = p.then(onSettled, onSettled)
      return p
    }
    pendingCount++
    const p = tail.then(run)
    tail = p.then(onSettled, onSettled)
    return p
  }

  // DEV-05：白名单键统一为规范 host:port（含显式端口与默认 80/443，IPv6 保留方括号），
  // 不再按纯主机名放行，避免批准 8189 后同主机其它端口也被当作已放行。
  const authorityOf = (rawInput: string): string => {
    const raw = (rawInput ?? '').trim()
    if (!raw || raw.includes(' ') || raw.includes('@')) return ''
    try {
      const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
      const u = new URL(hasScheme ? raw : `http://${raw}`)
      if (!u.hostname) return ''
      const host = u.hostname.trim().toLowerCase().replace(/\.$/, '')
      const port = u.port || (u.protocol === 'https:' ? '443' : '80')
      return `${host}:${port}`
    } catch {
      return ''
    }
  }

  return {
    allowHostForTrustedEndpoint: async (rawUrl) => {
      if (!isTauri) return
      const h = authorityOf(rawUrl)
      if (!h) return
      trustedEndpointHosts.add(h)
      await schedulePush()
    },
    setAllowPrivate: async (v) => {
      allowPrivateGlobal = v
      if (!v) allowedPrivateHosts.clear()
      await schedulePush()
    },
    getAllowPrivate: () => allowPrivateGlobal,
    allowPrivateForHost: async (host) => {
      // host 参数支持 host:port 或完整 URL（推荐由 URL 携带显式/默认端口）
      const h = authorityOf(host)
      if (!h) return
      allowedPrivateHosts.add(h)
      await schedulePush()
    },
    isKnownAllowedHost: (rawUrl) => {
      if (!isTauri) return false
      const h = authorityOf(rawUrl)
      if (!h) return false
      return confirmedHosts.has(h)
    },
  }
}

const hostAllowlist = createHostAllowlist()

/**
 * 登记用户配置的生成服务 URL 主机（桌面端经 Rust 统一出口时放行该主机的私网/环回目标）。
 * Rust 侧仍拒绝云元数据等敏感地址；仅当用户显式配置了该 provider 才会调用。
 */
export const allowHostForTrustedEndpoint = hostAllowlist.allowHostForTrustedEndpoint

/** 设置用户开关：是否允许私网 WebDAV。关闭时清空已登记主机，避免历史登记残留。 */
export const setAllowPrivate = hostAllowlist.setAllowPrivate

export const getAllowPrivate = hostAllowlist.getAllowPrivate

/** 确保白名单在 Rust 侧的更新语义（S-01：新增主机会弹原生确认框，拒绝则不放行） */
export const allowPrivateForHost = hostAllowlist.allowPrivateForHost

/** 只读查询主机是否已在本次会话的受信端点/已放行私网集合中（不触发确认框、不登记新主机） */
export const isKnownAllowedHost = hostAllowlist.isKnownAllowedHost

/* ---------------- 桌面端 pf_fetch 桥 ---------------- */

/** pf_fetch 响应帧元数据（P-04：响应体以原始字节随帧返回，不再 base64 编码） */
type PfFetchMeta = {
  status: number
  headers: [string, string][]
  url: string
}

/**
 * 解出 Rust `pf_fetch` 的二进制帧：[4 字节大端 u32 元数据长度][元数据 JSON UTF-8][响应体原始字节]。
 * 响应体直接作为原 ArrayBuffer 上的视图返回（零拷贝）；空响应体返回 null。
 */
export function decodePfFetchFrame(frame: ArrayBuffer): { meta: PfFetchMeta; body: Uint8Array<ArrayBuffer> | null } {
  if (frame.byteLength < 4) throw new Error('pf_fetch 响应帧不完整')
  const metaLen = new DataView(frame).getUint32(0, false)
  if (metaLen > frame.byteLength - 4) throw new Error('pf_fetch 响应帧元数据长度非法')
  let meta: PfFetchMeta
  try {
    meta = JSON.parse(new TextDecoder().decode(new Uint8Array(frame, 4, metaLen))) as PfFetchMeta
  } catch (e) {
    throw new Error('pf_fetch 响应帧元数据不是合法 JSON', { cause: e })
  }
  const bodyStart = 4 + metaLen
  return { meta, body: bodyStart === frame.byteLength ? null : new Uint8Array(frame, bodyStart) }
}

// 共享 base64 编解码单一实现（M-047：消除与 bundle-crypto/syncauth 的重复实现）；此处保留原名导出兼容既有调用方
import { bytesToBase64, base64ToBytes } from './base64.ts'
export { bytesToBase64, base64ToBytes }

/** 把 RequestInit 的 headers 归一成 Rust 命令吃的键值对数组 */
function normalizeHeaders(h: HeadersInit | undefined): [string, string][] {
  if (!h) return []
  if (h instanceof Headers) return [...h.entries()]
  if (Array.isArray(h)) return h.map(([k, v]) => [String(k), String(v)])
  return Object.entries(h).map(([k, v]) => [k, String(v)])
}

/**
 * 原始字节请求体 IPC（P-04 残余）：元数据 JSON 以 base64 放此 IPC 请求头，
 * 请求体直接作为 invoke 的 raw payload（Uint8Array）发送，Rust 侧由 `tauri::ipc::Request`
 * 同时读取 body 与 headers（配对原子性由同一次 IPC 请求保证，无需临时缓冲/额外命令）。
 */
const PF_META_HEADER = 'x-pf-fetch-meta'

/**
 * 元数据走 IPC 请求头时的 JSON 字节上限（留出 header 余量；Rust 侧解码后上限 64KB）。
 * 超过时回退旧的 JSON 参数 + base64 请求体形态，行为不变。
 */
const PF_RAW_META_LIMIT = 16 * 1024

/**
 * 按运行环境选出真正发请求的函数。
 *
 * 抽成独立函数（而不是在 httpFetch 里直接分支）是为了可测：
 * 桌面分支没法在浏览器里靠模块查询串模拟（子模块的 import 拿不到 query），
 * 所以把环境作为入参传进来，测试可以直接 `resolveFetch(true)` 断言它选到了
 * 非浏览器 fetch 的实现。
 */
export async function resolveFetch(isTauri: boolean): Promise<FetchLike> {
  if (!isTauri) {
    // 延迟到调用时才取全局 fetch：这样测试里 monkey-patch window.fetch 能生效。
    // 去掉 Rust 凭据引用字段，浏览器 fetch 不认识它们。
    return (input, init) => {
      if (!init) return fetch(input)
      const { authRefs: _authRefs, authUsername: _authUsername, ...rest } = init
      void _authRefs
      void _authUsername
      return fetch(input, rest)
    }
  }
  // 动态 import：浏览器端永远不会加载这个模块，也就不会把 tauri 的 IPC 依赖打进主包
  const { invoke } = await import('@tauri-apps/api/core')
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    const headers = normalizeHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    let rawBody: Uint8Array | null = null
    const raw = init?.body
    if (typeof raw === 'string') {
      rawBody = new TextEncoder().encode(raw)
    } else if (raw instanceof Uint8Array) {
      rawBody = raw
    } else if (raw instanceof ArrayBuffer) {
      rawBody = new Uint8Array(raw)
    } else if (raw != null) {
      throw new Error('暂不支持该请求体类型（请传 string / Uint8Array / ArrayBuffer）')
    }
    // AbortSignal → Rust 取消表：pf_abort 置位标记并唤醒等待中的 pf_fetch future
    const signal = init?.signal ?? null
    if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
    const requestId = `pf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
    let settled = false
    const onAbort = () => {
      if (settled) return
      void invoke('pf_abort', { requestId }).catch(() => {
        /* 取消失败不掩盖原始请求结果 */
      })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      // 不再传「放行主机」：白名单只在 Rust 侧保存，前端参数无法自授内网访问。
      // Rust 返回原始字节帧（ArrayBuffer）：省去 base64 的 33% 膨胀与逐字节解码拷贝（P-04）。
      // authRefs / authUsername 只在 Rust 侧用于按主机注入已保存凭据，前端不接触明文。
      let frame: ArrayBuffer
      if (rawBody && rawBody.byteLength > 0) {
        const meta: Record<string, unknown> = { method, url, headers, requestId }
        if (init?.authRefs?.length) meta.authRefs = init.authRefs
        if (init?.authUsername) meta.authUsername = init.authUsername
        const metaJson = new TextEncoder().encode(JSON.stringify(meta))
        if (metaJson.byteLength <= PF_RAW_META_LIMIT) {
          // 原始字节路径：大请求体不再 base64 膨胀 33%，Rust 侧也不再解码大字符串。
          // 方法/URL/请求头/取消 id/凭据引用等元数据放请求头，与请求体在同一次 IPC 请求内严格配对。
          frame = await invoke<ArrayBuffer>('pf_fetch', rawBody, {
            headers: { [PF_META_HEADER]: bytesToBase64(metaJson) },
          })
        } else {
          // 元数据超出请求头预算（极罕见）：回退旧 JSON 形态（请求体 base64），行为不变
          const args: Record<string, unknown> = {
            method,
            url,
            headers,
            body: bytesToBase64(rawBody),
            requestId,
          }
          if (init?.authRefs?.length) args.authRefs = init.authRefs
          if (init?.authUsername) args.authUsername = init.authUsername
          frame = await invoke<ArrayBuffer>('pf_fetch', args)
        }
      } else {
        // 无请求体：保持旧 JSON 参数形态（body: null），兼容既有调用与烟测
        const args: Record<string, unknown> = { method, url, headers, body: null, requestId }
        if (init?.authRefs?.length) args.authRefs = init.authRefs
        if (init?.authUsername) args.authUsername = init.authUsername
        frame = await invoke<ArrayBuffer>('pf_fetch', args)
      }
      if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
      const { meta, body: bytes } = decodePfFetchFrame(frame)
      return new Response(bytes, { status: meta.status, headers: meta.headers })
    } catch (e) {
      if (signal?.aborted || (typeof e === 'string' && e.includes('PF_FETCH_CANCELED'))) {
        throw new DOMException('The operation was aborted.', 'AbortError')
      }
      throw e
    } finally {
      settled = true
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

/** 统一出口：用法与全局 fetch 一致（桌面凭据引用字段仅 Tauri 分支使用） */
export async function httpFetch(input: string | URL | Request, init?: HttpInit): Promise<Response> {
  const fn = await resolveFetch(HAS_NATIVE_HTTP)
  return fn(input, init)
}

/**
 * 流式读取响应体并在超限时中断（共享给 importers.fetchText 与 webdav.download）。
 * 把上限检查提到 `res.text()` 整块缓冲之前，避免超大响应先被读进内存 OOM。
 * @param res 目标响应
 * @param max 字节上限
 * @param errorFactory 超限时构造的异常（调用方决定抛 Error 还是 WebdavError 等子类，保持类型一致）
 */
export async function readBodyLimited(res: Response, max: number, errorFactory: () => Error): Promise<string> {
  if (!res.body) {
    const text = await res.text()
    if (text.length > max) throw errorFactory()
    return text
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > max) {
      await reader.cancel()
      throw errorFactory()
    }
    chunks.push(value)
  }
  const all = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    all.set(c, off)
    off += c.length
  }
  return new TextDecoder().decode(all)
}

/**
 * 流式读取二进制响应体并在超限时中断（用于生成资产下载）。
 * 旧实现先用 res.blob() 全量进内存再判 200MB 上限，分块/伪造长度可致 OOM。
 */
export async function readBlobLimited(res: Response, max: number, errorFactory: () => Error): Promise<Blob> {
  if (!res.body) {
    const blob = await res.blob()
    if (blob.size > max) throw errorFactory()
    return blob
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > max) {
      await reader.cancel()
      throw errorFactory()
    }
    chunks.push(value)
  }
  return new Blob(chunks as BlobPart[], { type: res.headers.get('content-type') ?? '' })
}
