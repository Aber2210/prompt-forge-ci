/**
 * 桌面端大文件流式下载封装（C2 Phase 3 前置能力）。
 *
 * Rust 侧 `pf_fetch_stream` 以 GET 流式把响应写入 `<data>/downloads/`（不进 WebView 内存、
 * 不受 `pf_fetch` 64MB 响应上限约束）；这里负责桌面端判定、目标主机放行、参数校验、
 * `AbortSignal` → `pf_abort(requestId)` 取消传播与结构化结果（不抛未捕获异常）。
 *
 * 主机放行沿用 `http.ts` 的既有规则，不绕过 Rust SSRF 校验：
 * - 已在本次会话登记为受信端点/已放行私网的主机：重新推送白名单（Rust 侧已批准则不再弹确认）；
 * - 私网/环回/链路本地目标：调用 `allowHostForTrustedEndpoint`（由 Rust 原生确认框决定是否放行，
 *   默认「否」；拒绝后 Rust 侧仍会拦截并返回错误）；
 * - 公网 http(s) 目标：不登记、不触发确认框，直接交 Rust 做目标校验。
 */

import type { InvokeArgs } from '@tauri-apps/api/core'
import { allowHostForTrustedEndpoint, isKnownAllowedHost } from './http.ts'
import { IS_TAURI } from './platform.ts'

/** 前端统一使用的取消结果文案（与 Rust PF_FETCH_CANCELED 映射一致） */
export const STREAM_CANCELED_ERROR = '已取消'
const RUST_CANCELED_ERR = 'PF_FETCH_CANCELED'
const MAX_FILE_NAME_LEN = 80
const FALLBACK_FILE_NAME = 'download.bin'
/** 下载文件名白名单错误文案（Rust `validate_download_file_name` 同口径） */
const INVALID_FILE_NAME_ERROR =
  '下载文件名非法（仅允许 1–80 位字母、数字、点、下划线、连字符，且不得以点开头/结尾或包含 ..）'
/** 分块读取单次最大字节数（与 Rust `MAX_READ_CHUNK_BYTES` 一致） */
export const DOWNLOAD_CHUNK_BYTES = 8 * 1024 * 1024

export type StreamHeaderPair = [string, string]

export interface StreamDownloadOptions {
  url: string
  headers?: StreamHeaderPair[] | Record<string, string>
  authRefs?: string[]
  authUsername?: string
  fileName?: string
  requestId?: string
  maxBytes?: number
  signal?: AbortSignal
  /** Rust 侧单次返回无中间进度事件；仅在成功落盘后回调一次总字节数 */
  onProgress?: (bytes: number) => void
}

export type StreamDownloadResult =
  | {
      ok: true
      path: string
      fileName: string
      bytes: number
      contentType?: string
      url: string
    }
  | { ok: false; error: string; canceled?: boolean }

export type StreamInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

export interface StreamDownloadDeps {
  invoke?: StreamInvoke
  /** 测试/非桌面环境覆盖；默认跟随 `IS_TAURI` */
  isTauri?: boolean
}

/* ---------------- 纯逻辑：文件名 / URL / 主机分类 ---------------- */

/** 与 Rust `is_valid_download_file_name` 一致：`[A-Za-z0-9._-]{1,80}`，不以 `.` 开头/结尾、不含 `..` */
export function isValidDownloadName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= MAX_FILE_NAME_LEN &&
    !name.startsWith('.') &&
    !name.endsWith('.') &&
    !name.includes('..') &&
    /^[A-Za-z0-9._-]+$/.test(name)
  )
}

function stripUnsafeNameEdges(input: string): string {
  let s = input
  while (s.startsWith('.')) s = s.slice(1)
  while (s.includes('..')) s = s.replaceAll('..', '.')
  while (s.endsWith('.')) s = s.slice(0, -1)
  return s
}

/** 把任意字符串清洗成合法单段下载文件名；清洗后为空/非法时回退 `download.bin` */
export function sanitizeDownloadFileName(raw: string): string {
  const filtered = [...raw].filter((c) => /[A-Za-z0-9._-]/.test(c)).join('')
  let cleaned = stripUnsafeNameEdges(filtered)
  if (cleaned.length > MAX_FILE_NAME_LEN) {
    cleaned = stripUnsafeNameEdges(cleaned.slice(0, MAX_FILE_NAME_LEN))
  }
  return cleaned && isValidDownloadName(cleaned) ? cleaned : FALLBACK_FILE_NAME
}

/** 从 URL path 最后一段推导默认下载文件名（忽略 query/hash；空路径回退 `download.bin`） */
export function pickFileNameFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    const seg = u.pathname.split('/').pop() ?? ''
    return sanitizeDownloadFileName(seg)
  } catch {
    return FALLBACK_FILE_NAME
  }
}

/** 粗略判断目标主机是否属于私网/环回/链路本地（决定是否需要走私网放行确认；最终仍由 Rust 校验） */
export function isPrivateOrLocalHost(rawUrl: string): boolean {
  const raw = (rawUrl ?? '').trim()
  if (!raw) return false
  let host: string
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`)
    host = u.hostname
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
  } catch {
    return false
  }
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host.includes(':')) {
    if (host === '::1' || host === '::' || host.startsWith('::ffff:')) return true
    const first = host.split(':')[0]
    const seg0 = first ? parseInt(first, 16) : 0
    // fc00::/7 与 fe80::/10 用首段数值位掩码精确判定（M-096：简写段 fe8 是 0x0fe8 不在 fe80/10）
    if ((seg0 & 0xfe00) === 0xfc00 || (seg0 & 0xffc0) === 0xfe80) return true
    return false
  }
  const octets = host.split('.').map((p) => Number(p))
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = octets
  if (a === 127 || a === 10 || a === 0) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true
  return false
}

function normalizeHeaders(headers: StreamDownloadOptions['headers']): StreamHeaderPair[] {
  if (!headers) return []
  if (Array.isArray(headers)) return headers.map(([k, v]) => [String(k), String(v)])
  return Object.entries(headers).map(([k, v]) => [k, String(v)])
}

function errorMessage(e: unknown): string {
  if (typeof e === 'string') return e
  if (e instanceof Error) return e.message
  if (e && typeof e === 'object' && 'message' in e) {
    const msg = (e as { message?: unknown }).message
    if (typeof msg === 'string') return msg
  }
  return e == null ? '' : String(e)
}

function newStreamRequestId(): string {
  return `pf_stream_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

async function defaultInvoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke(cmd, args as InvokeArgs | undefined)
}

interface StreamApiResult {
  path: string
  fileName: string
  bytes: number
  contentType?: string | null
  url: string
}

/* ---------------- 桌面端流式下载 ---------------- */

/**
 * 把远程 http(s) 文件流式下载到桌面端 `<data>/downloads/`。
 * 仅桌面 Tauri 可用；所有失败/取消都返回结构化结果，不抛未捕获异常，Rust 错误原文保留。
 */
export async function streamDownloadToDisk(
  input: StreamDownloadOptions,
  deps: StreamDownloadDeps = {},
): Promise<StreamDownloadResult> {
  const isTauri = deps.isTauri ?? IS_TAURI
  if (!isTauri) return { ok: false, error: '仅桌面版支持下载到本地' }

  const canceled = (): StreamDownloadResult => ({ ok: false, error: STREAM_CANCELED_ERROR, canceled: true })
  const signal = input.signal
  if (signal?.aborted) return canceled()

  const rawUrl = (input.url ?? '').trim()
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return { ok: false, error: '下载地址无效' }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: '仅支持 http/https 下载地址' }
  }

  if (input.fileName !== undefined && !isValidDownloadName(input.fileName)) {
    return { ok: false, error: INVALID_FILE_NAME_ERROR }
  }
  if (input.maxBytes !== undefined && (!Number.isInteger(input.maxBytes) || input.maxBytes <= 0)) {
    return { ok: false, error: '下载大小上限必须为正整数' }
  }

  const invoke = (deps.invoke ?? defaultInvoke) as StreamInvoke
  const requestId = input.requestId || newStreamRequestId()
  const fileName = input.fileName ?? pickFileNameFromUrl(u.href)

  // 主机放行：已有受信/私网登记的主机重新同步；私网/环回目标走既有原生确认（默认拒绝，最终由 Rust 校验）。
  if (isKnownAllowedHost(u.href) || isPrivateOrLocalHost(u.href)) {
    try {
      await allowHostForTrustedEndpoint(u.href)
    } catch {
      /* 放行失败保持 fail-closed：Rust 侧会拦截并返回错误 */
    }
  }

  if (signal?.aborted) return canceled()
  let settled = false
  const onAbort = () => {
    if (settled) return
    void invoke('pf_abort', { requestId }).catch(() => {
      /* 取消失败不掩盖原始结果 */
    })
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const args: Record<string, unknown> = {
      url: u.href,
      headers: normalizeHeaders(input.headers),
      requestId,
      fileName,
    }
    if (input.authRefs?.length) args.authRefs = input.authRefs
    if (input.authUsername) args.authUsername = input.authUsername
    if (input.maxBytes !== undefined) args.maxBytes = input.maxBytes

    const raw = (await invoke('pf_fetch_stream', { args })) as Partial<StreamApiResult> | null
    if (signal?.aborted) return canceled()
    if (!raw || typeof raw.path !== 'string' || typeof raw.fileName !== 'string' || typeof raw.bytes !== 'number') {
      return { ok: false, error: '下载结果格式非法' }
    }
    const result = {
      ok: true as const,
      path: raw.path,
      fileName: raw.fileName,
      bytes: raw.bytes,
      ...(typeof raw.contentType === 'string' && raw.contentType ? { contentType: raw.contentType } : {}),
      url: typeof raw.url === 'string' ? raw.url : u.href,
    }
    input.onProgress?.(result.bytes)
    return result
  } catch (e) {
    const msg = errorMessage(e)
    if (signal?.aborted || msg.includes(RUST_CANCELED_ERR)) return canceled()
    return { ok: false, error: msg || '下载失败' }
  } finally {
    settled = true
    signal?.removeEventListener('abort', onAbort)
  }
}

/* ---------------- 已落盘下载文件的分块读取 / 清理（生成资产管线） ---------------- */

export interface DownloadFileInfo {
  name: string
  bytes: number
}

/**
 * 把 `pf_read_download_chunk` 的原始响应归一化为独立 `Uint8Array`（可安全作为 OPFS 写入块）。
 * 兼容 ArrayBuffer / ArrayBufferView（Uint8Array、Node Buffer 等）/ number[]；其它形态报错。
 */
export function normalizeDownloadChunk(raw: unknown): Uint8Array<ArrayBuffer> {
  if (raw instanceof ArrayBuffer) {
    const out = new Uint8Array(raw.byteLength)
    out.set(new Uint8Array(raw))
    return out
  }
  if (ArrayBuffer.isView(raw)) {
    const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    const out = new Uint8Array(view.byteLength)
    out.set(view)
    return out
  }
  if (Array.isArray(raw) && raw.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255)) {
    return Uint8Array.from(raw as number[])
  }
  throw new Error('下载分块返回格式非法')
}

async function callDownloadInvoke(invoke: StreamInvoke, cmd: string, args: Record<string, unknown>): Promise<unknown> {
  try {
    return await invoke(cmd, args)
  } catch (e) {
    throw new Error(errorMessage(e) || '下载操作失败', { cause: e })
  }
}

function resolveDownloadInvoke(deps: StreamDownloadDeps): StreamInvoke {
  const isTauri = deps.isTauri ?? IS_TAURI
  if (!isTauri) throw new Error('仅桌面版支持下载到本地')
  return (deps.invoke ?? defaultInvoke) as StreamInvoke
}

/** 查询 `<data>/downloads/` 中临时下载文件的名称与字节数（仅桌面 Tauri；错误保留 Rust 原文） */
export async function downloadFileInfo(fileName: string, deps: StreamDownloadDeps = {}): Promise<DownloadFileInfo> {
  const invoke = resolveDownloadInvoke(deps)
  if (!isValidDownloadName(fileName)) throw new Error(INVALID_FILE_NAME_ERROR)
  const raw = await callDownloadInvoke(invoke, 'pf_download_info', { fileName })
  if (!raw || typeof raw !== 'object') throw new Error('下载信息返回格式非法')
  const info = raw as { name?: unknown; bytes?: unknown }
  if (
    typeof info.name !== 'string' ||
    info.name !== fileName ||
    typeof info.bytes !== 'number' ||
    !Number.isInteger(info.bytes) ||
    info.bytes < 0
  ) {
    throw new Error('下载信息返回格式非法')
  }
  return { name: info.name, bytes: info.bytes }
}

/**
 * 分块读取 `<data>/downloads/<fileName>`（`offset` 起最多 `len` 字节，`len` 默认 8MB 且不得超过）。
 * 返回空字节表示 EOF；仅桌面 Tauri；错误保留 Rust 原文。
 */
export async function readDownloadChunk(
  fileName: string,
  offset: number,
  len: number = DOWNLOAD_CHUNK_BYTES,
  deps: StreamDownloadDeps = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const invoke = resolveDownloadInvoke(deps)
  if (!isValidDownloadName(fileName)) throw new Error(INVALID_FILE_NAME_ERROR)
  if (!Number.isInteger(offset) || offset < 0) throw new Error('下载读取偏移必须为非负整数')
  if (!Number.isInteger(len) || len < 0 || len > DOWNLOAD_CHUNK_BYTES) {
    throw new Error(`单次读取长度必须为 0–${DOWNLOAD_CHUNK_BYTES} 的整数`)
  }
  const raw = await callDownloadInvoke(invoke, 'pf_read_download_chunk', { fileName, offset, len })
  try {
    return normalizeDownloadChunk(raw)
  } catch (e) {
    throw new Error(errorMessage(e) || '下载分块返回格式非法', { cause: e })
  }
}

/** 删除 `<data>/downloads/<fileName>`（不存在返回 false；仅桌面 Tauri；错误保留 Rust 原文） */
export async function removeDownloadFile(fileName: string, deps: StreamDownloadDeps = {}): Promise<boolean> {
  const invoke = resolveDownloadInvoke(deps)
  if (!isValidDownloadName(fileName)) throw new Error(INVALID_FILE_NAME_ERROR)
  const raw = await callDownloadInvoke(invoke, 'pf_remove_download', { fileName })
  if (typeof raw !== 'boolean') throw new Error('删除下载文件返回格式非法')
  return raw
}
