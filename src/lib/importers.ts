import type { RawPrompt, SourceFormat } from './types.ts'
// 显式写 .ts：本文件被 scripts/check-importers.mjs 在 Node 里直接 import，
// 而 Node 的 ESM 不会把 './http' 补成 './http.ts'。（tsconfig 开了 allowImportingTsExtensions，Vite 也认）
import { httpFetch, readBodyLimited, resolveProxyMode } from './http.ts'
import { parsePromptsDetailedCore, type FieldMapping } from './import-parsers.ts'
export { detectFormat, fromUnknown } from './import-parsers.ts'
export type { FieldMapping }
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

/** 只接受合法 HTTP 头名/字符串值，顺带挡住 __proto__ 等原型污染键 */
function sanitizeHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('自定义请求头不是合法 JSON 对象')
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k)) continue
    // 显式拒绝原型污染键（大小写不敏感），不只依赖「值必须是 string/number/boolean」兜底
    if (/^(__proto__|constructor|prototype)$/i.test(k)) continue
    if (typeof v === 'string') out[k] = v
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v)
  }
  return out
}

export interface FetchTextAuth {
  /** Tauri 安全凭据库引用：由 Rust pf_fetch 按绑定来源注入，前端不接触明文 */
  authRefs?: string[]
}

export async function fetchText(url: string, headersRaw?: string, proxy: ProxyMode = 'direct', auth?: FetchTextAuth) {
  const headers: Record<string, string> = { Accept: '*/*' }
  if (headersRaw?.trim()) {
    let parsed: unknown
    try {
      parsed = JSON.parse(headersRaw)
    } catch {
      throw new Error('自定义请求头不是合法 JSON')
    }
    Object.assign(headers, sanitizeHeaders(parsed))
  }
  const authRefs = auth?.authRefs?.filter(Boolean) ?? []
  const mode = resolveProxyMode(proxy)
  // 带认证头的请求绝不走公共代理：AllOrigins / CodeTabs 会把 Authorization
  // 明文经第三方服务器转发，等于把 Token 送给陌生人
  const hasCustomHeaders = Object.keys(headers).some((k) => k.toLowerCase() !== 'accept') || authRefs.length > 0
  if (hasCustomHeaders && (mode === 'allorigins' || mode === 'codetabs')) {
    throw new Error(
      '带自定义请求头（如 Authorization）的请求不能走公共代理，凭据会被发送给第三方。请改用直连或本地代理。',
    )
  }
  // 桌面端请求由 Rust 侧发出，不受 CORS 限制，公共代理自然就用不上了
  const target = withProxy(normalizeUrl(url), mode)
  let res: Response
  try {
    res = await httpFetch(target, {
      headers,
      mode: 'cors',
      signal: AbortSignal.timeout(60_000),
      ...(authRefs.length ? { authRefs } : {}),
    })
  } catch (e) {
    if ((e as Error).name === 'TimeoutError') throw new Error('请求超时（60s）：请检查网络或稍后重试', { cause: e })
    throw e
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
  // 20MB 上限：挡掉恶意/异常链接返回超大响应把渲染进程 OOM。
  // 先看 content-length 预判，无该头则流式读取累计计数——把检查提到 OOM 风险点之前。
  const MAX_TEXT = 20 * 1024 * 1024
  const len = res.headers.get('content-length')
  if (len && Number(len) > MAX_TEXT) throw new Error('响应体超过 20MB，已拒绝解析')
  return await readBodyLimited(res, MAX_TEXT, () => new Error('响应体超过 20MB，已拒绝解析'))
}

/* ---------------- 解析 Worker（P-02） ---------------- */

// 20MB 级 JSON/YAML/CSV/Markdown 解析在 Worker 中进行，避免主线程长时间冻结；
// 仅 Worker 基础设施不可用（Node 脚本/旧环境）时回退主线程的同一解析实现。
class ParseWorkerUnavailable extends Error {}

interface ParsedImport {
  prompts: RawPrompt[]
  mapping: FieldMapping
}
type WorkerReply = { id: number; ok: true; result: ParsedImport } | { id: number; ok: false; error: string }

let parseWorker: Worker | null = null
let workerSeq = 0
const workerPending = new Map<number, { resolve: (r: ParsedImport) => void; reject: (e: Error) => void }>()

function failParseWorker(err: Error): void {
  const w = parseWorker
  parseWorker = null
  if (w) {
    try {
      w.terminate()
    } catch {
      /* noop */
    }
  }
  const pending = [...workerPending.values()]
  workerPending.clear()
  for (const p of pending) p.reject(err)
}

function getParseWorker(): Worker {
  if (parseWorker) return parseWorker
  if (typeof Worker === 'undefined') throw new ParseWorkerUnavailable('当前环境不支持 Web Worker')
  const w = new Worker(new URL('./import-worker.ts', import.meta.url), { type: 'module', name: 'pf-import-parse' })
  w.onmessage = (e: MessageEvent<WorkerReply>) => {
    const msg = e.data
    const p = workerPending.get(msg.id)
    if (!p) return
    workerPending.delete(msg.id)
    if (msg.ok) p.resolve(msg.result)
    else p.reject(new Error(msg.error))
  }
  w.onerror = (e) => {
    e.preventDefault()
    failParseWorker(new ParseWorkerUnavailable(e.message || '导入解析 Worker 异常退出'))
  }
  w.onmessageerror = () => failParseWorker(new ParseWorkerUnavailable('导入解析 Worker 消息无法反序列化'))
  parseWorker = w
  return w
}

function parseInWorker(text: string, format: SourceFormat, fallbackName?: string): Promise<ParsedImport> {
  return new Promise((resolve, reject) => {
    let w: Worker
    try {
      w = getParseWorker()
    } catch (e) {
      reject(e instanceof ParseWorkerUnavailable ? e : new ParseWorkerUnavailable('Worker 初始化失败'))
      return
    }
    const id = ++workerSeq
    workerPending.set(id, { resolve, reject })
    try {
      w.postMessage({ id, text, format, fallbackName })
    } catch (e) {
      workerPending.delete(id)
      reject(new ParseWorkerUnavailable((e as Error)?.message || 'Worker 消息发送失败'))
    }
  })
}

/** 浏览器环境优先走 Worker；Worker 基础设施不可用才回退主线程；真正的解析错误原样抛出不重试 */
async function runParse(text: string, format: SourceFormat, fallbackName?: string): Promise<ParsedImport> {
  if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
    try {
      return await parseInWorker(text, format, fallbackName)
    } catch (e) {
      if (!(e instanceof ParseWorkerUnavailable)) throw e
    }
  }
  return parsePromptsDetailedCore(text, format, fallbackName)
}

export async function parsePromptsDetailed(
  text: string,
  format: SourceFormat,
  fallbackName?: string,
): Promise<{ prompts: RawPrompt[]; mapping: FieldMapping }> {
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
