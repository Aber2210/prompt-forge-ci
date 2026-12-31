import type { RawPrompt, SourceFormat } from './types.ts'
// 显式写 .ts：本文件被 scripts/check-importers.mjs 在 Node 里直接 import，
// 而 Node 的 ESM 不会把 './http' 补成 './http.ts'。（tsconfig 开了 allowImportingTsExtensions，Vite 也认）
import { httpFetch, readBodyLimited, resolveProxyMode } from './http.ts'
import { parseCustomHeaders } from './headers.ts'
import { parsePromptsDetailedCore, type FieldMapping, type JsonlParseErrors } from './import-parsers.ts'
import { runWorkerTask, WorkerUnavailableError } from './worker-client.ts'
import type { ParsedImportData } from './worker-tasks.ts'
export { detectFormat, fromUnknown } from './import-parsers.ts'
export type { FieldMapping, JsonlParseErrors }
export { csvUnescape } from './importer-fields.ts'

/* papaparse(18KB) 与 js-yaml(102KB) 只在真正解析 csv / yaml / markdown 前置元数据时才需要，
   改成按需动态 import，不占首屏主包（动态 import 位于 import-parsers.ts）。 */

/* ---------------- URL 归一化 ---------------- */

export function normalizeUrl(input: string): string {
  let u = input.trim()
  if (!u) return u
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`

  // GitHub blob -> raw
  u = u.replace(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.*)$/i,
    'https://raw.githubusercontent.com/$1/$2/$3/$4',
  )
  // GitHub 仓库根 -> 尝试常见数据文件
  // Gist -> raw
  u = u.replace(/^https:\/\/gist\.github\.com\/([^/]+)\/([^/]+)$/i, 'https://gist.githubusercontent.com/$1/$2/raw')
  return u
}

export type ProxyMode = 'direct' | 'allorigins' | 'codetabs'

export function withProxy(url: string, mode: ProxyMode): string {
  if (mode === 'direct') return url
  if (mode === 'allorigins') return `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`
  return `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`
}

export interface FetchTextAuth {
  /** Tauri 安全凭据库引用：由 Rust pf_fetch 按绑定来源注入，前端不接触明文 */
  authRefs?: string[]
  /** 外部取消信号：与单次 60s 超时合并，在 429 退避等待期间同样立即响应取消 */
  signal?: AbortSignal
  /** HTTP 429 最大重试次数（默认 2，即最多 3 次尝试；传 0 可关闭重试），硬上限 5 */
  maxRetries?: number
  /** 单次 429 等待上限 ms（默认 15_000）：防服务端给超大 Retry-After 把同步挂住几十分钟 */
  retryMaxWaitMs?: number
}

/** 解析 Retry-After 头（非负秒数或 HTTP-date）为非负毫秒；缺失/非法返回 null */
export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | null {
  if (typeof header !== 'string') return null
  const s = header.trim()
  if (!s) return null
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const ms = Math.round(Number(s) * 1000)
    return Number.isFinite(ms) && ms >= 0 ? ms : null
  }
  const ts = Date.parse(s)
  if (!Number.isFinite(ts)) return null
  return Math.max(0, ts - now)
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(
      () => {
        cleanup()
        resolve()
      },
      Math.max(0, ms),
    )
    const onAbort = () => {
      cleanup()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function fetchText(url: string, headersRaw?: string, proxy: ProxyMode = 'direct', auth?: FetchTextAuth) {
  const headers: Record<string, string> = { Accept: '*/*' }
  if (headersRaw?.trim()) {
    Object.assign(headers, parseCustomHeaders(headersRaw))
  }
  const authRefs = auth?.authRefs?.filter(Boolean) ?? []
  const mode = resolveProxyMode(proxy)
  // 带认证头的请求绝不走公共代理：AllOrigins / CodeTabs 会把 Authorization
  // 明文经第三方服务器转发，等于把 Token 送给陌生人
  const hasCustomHeaders = Object.keys(headers).some((k) => k.toLowerCase() !== 'accept') || authRefs.length > 0
  if (hasCustomHeaders && (mode === 'allorigins' || mode === 'codetabs')) {
    throw new Error(
      '带自定义请求头（如 Authorization）的请求不能走公共代理，凭据会被发送给第三方。请改用直连（浏览器直连需服务端支持 CORS，桌面端直接支持）。',
    )
  }
  // 桌面端请求由 Rust 侧发出，不受 CORS 限制，公共代理自然就用不上了
  const target = withProxy(normalizeUrl(url), mode)
  const maxRetries = Math.max(0, Math.min(5, Math.floor(auth?.maxRetries ?? 2)))
  const maxWaitMs = Math.max(0, auth?.retryMaxWaitMs ?? 15_000)

  for (let attempt = 0; ; attempt++) {
    if (auth?.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    let res: Response
    try {
      const timeoutSignal = AbortSignal.timeout(60_000)
      const signal = auth?.signal ? AbortSignal.any([timeoutSignal, auth.signal]) : timeoutSignal
      res = await httpFetch(target, {
        headers,
        mode: 'cors',
        signal,
        ...(authRefs.length ? { authRefs } : {}),
      })
    } catch (e) {
      if ((e as Error)?.name === 'TimeoutError') throw new Error('请求超时（60s）：请检查网络或稍后重试', { cause: e })
      throw e
    }
    if (res.ok) {
      // 20MB 上限：挡掉恶意/异常链接返回超大响应把渲染进程 OOM。
      // 先看 content-length 预判，无该头则流式读取累计计数——把检查提到 OOM 风险点之前。
      const MAX_TEXT = 20 * 1024 * 1024
      const len = res.headers.get('content-length')
      if (len && Number(len) > MAX_TEXT) throw new Error('响应体超过 20MB，已拒绝解析')
      return await readBodyLimited(res, MAX_TEXT, () => new Error('响应体超过 20MB，已拒绝解析'))
    }
    // PM-23：仅对 429 做有界退避重试（优先 Retry-After，缺省指数退避；单次等待受 maxWaitMs 封顶，外部取消立即中止）
    if (res.status === 429 && attempt < maxRetries) {
      try {
        if (res.body) await res.body.cancel()
      } catch {
        /* 释放响应体失败不影响重试 */
      }
      const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'))
      const backoff = retryAfter ?? 500 * Math.pow(2, attempt)
      const waitMs = Math.max(0, Math.min(backoff, maxWaitMs))
      await sleepWithAbort(waitMs, auth?.signal)
      continue
    }
    throw new Error(`HTTP ${res.status} ${res.statusText}`)
  }
}

/* ---------------- 解析 Worker（P-02 / DEV-14） ---------------- */

// 20MB 级 JSON/YAML/CSV/Markdown 解析在 Worker 中进行，避免主线程长时间冻结；
// 与备份包解析/导出序列化共用 worker-client.ts 的单例 Worker；仅 Worker 基础设施不可用时回退主线程同一实现。
type ParsedImport = ParsedImportData

/** 浏览器环境优先走 Worker；Worker 基础设施不可用才回退主线程；真正的解析错误原样抛出不重试 */
async function runParse(text: string, format: SourceFormat, fallbackName?: string): Promise<ParsedImport> {
  if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
    try {
      return await runWorkerTask<ParsedImport>({ kind: 'import', text, format, fallbackName })
    } catch (e) {
      if (!(e instanceof WorkerUnavailableError)) throw e
    }
  }
  return parsePromptsDetailedCore(text, format, fallbackName)
}

export async function parsePromptsDetailed(
  text: string,
  format: SourceFormat,
  fallbackName?: string,
): Promise<{ prompts: RawPrompt[]; mapping: FieldMapping; parseErrors?: JsonlParseErrors }> {
  // 空输入直接返回空，避免 json 分支 JSON.parse('') 抛错打断整个导入流程
  if (!text.trim()) return { prompts: [], mapping: [] }
  return runParse(text, format, fallbackName)
}

export function parsePrompts(text: string, format: SourceFormat, fallbackName?: string): Promise<RawPrompt[]> {
  return parsePromptsDetailed(text, format, fallbackName).then((r) => r.prompts)
}

/** 本地文件读取上限（字节），对齐网络导入的 20MB 并留裕量，防超大文件让渲染进程 OOM */
const MAX_FILE_BYTES = 50 * 1024 * 1024

/** 从文件读取文本 */
export function readFileText(file: File): Promise<string> {
  if (file.size > MAX_FILE_BYTES) {
    return Promise.reject(
      new Error(`文件过大（${(file.size / 1024 / 1024).toFixed(1)}MB），超过 ${MAX_FILE_BYTES / 1024 / 1024}MB 上限`),
    )
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取失败'))
    reader.readAsText(file, 'utf-8')
  })
}
