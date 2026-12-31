/**
 * 单镜生成运行时：请求外部 HTTP 服务，把结果写入 OPFS 与 runs。
 *
 * 明确不做：
 *   - 不在本地跑模型；
 *   - 不内置任何厂商 SDK/密钥；
 *   - 不做多镜编排与自动重试策略（后续由 agent/skill 层决定）。
 *
 * 这一层只保证一件事：一次生成有明确的开始、结果、失败原因，且可追溯。
 */

import { db } from './db.ts'
import type { ProjectAsset, ShotRun } from './types.ts'
import {
  buildGenerationRequest,
  isRetryableStatus,
  parseGenerationReply,
  parseRetryAfterMs,
  splitDataUrl,
  type GenerationKind,
  type GenerationReply,
  type GenerationRequest,
  type StudioProvider,
} from './generation.ts'
import { loadProviderStore, resolveProviders } from './providers.ts'
import { saveProjectAsset, readProjectAsset, MAX_ASSET_BYTES } from './assets.ts'
import { saveProjectAssetFromDownload } from './asset-stream.ts'
import { streamDownloadToDisk, removeDownloadFile } from './download-stream.ts'
import { IS_TAURI } from './platform.ts'
import { updateShot } from './studio.ts'
import { createInFlightRegistry } from './inflight.ts'
import { originOfUrl, providerTokenRef } from './secret-vault.ts'
import {
  allowHostForTrustedEndpoint,
  base64ToBytes as decodeBase64,
  bytesToBase64,
  httpFetch,
  readBlobLimited,
  readBodyLimited,
} from './http.ts'

const inFlight = createInFlightRegistry()

/** 最多尝试 3 次（首次 + 2 次重试） */
export const MAX_ATTEMPTS = 3

export class GenerationError extends Error {
  retryable: boolean
  status?: number
  /** 服务端 429 Retry-After 响应头解析出的等待毫秒（M-075） */
  retryAfterMs?: number

  constructor(message: string, opts: { retryable: boolean; status?: number; retryAfterMs?: number }) {
    super(message)
    this.name = 'GenerationError'
    this.retryable = opts.retryable
    this.status = opts.status
    this.retryAfterMs = opts.retryAfterMs
  }
}

/** 用户主动取消：单独类型，避免被当成失败计入统计或触发重试 */
export class GenerationCanceledError extends Error {
  constructor() {
    super('已取消')
    this.name = 'GenerationCanceledError'
  }
}

export function isCanceled(e: unknown): e is GenerationCanceledError {
  return e instanceof GenerationCanceledError
}

/**
 * 项目累计花费（只算成功 run 的 cost，单位与 provider 返回值一致）
 */
export async function projectSpend(projectId: string): Promise<number> {
  const runs = await db.runs.where('projectId').equals(projectId).toArray()
  return runs.reduce((n, r) => n + (r.status === 'ok' ? (r.cost ?? 0) : 0), 0)
}

/** 按 provider 汇总成功花费，用于多服务成本对比 */
export async function projectSpendByProvider(projectId: string): Promise<Record<string, number>> {
  const runs = await db.runs.where('projectId').equals(projectId).toArray()
  const out: Record<string, number> = {}
  for (const r of runs) {
    if (r.status !== 'ok' || !r.cost) continue
    out[r.provider] = (out[r.provider] ?? 0) + r.cost
  }
  return out
}

/** 兼容旧调用：取配置里的第一个服务（单 provider 场景） */
export async function loadProvider(): Promise<StudioProvider | null> {
  return (await loadProviderStore()).providers[0] ?? null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 参考图内联上限：单张 5MB、合计 8MB。外部服务读不到浏览器 OPFS，必须内联 */
const MAX_INLINE_ASSET = 5 * 1024 * 1024
const MAX_INLINE_TOTAL = 8 * 1024 * 1024

/** 生成回复/轮询响应体上限，防止异常或恶意端点把整块 body 读进内存 */
const MAX_REPLY_BYTES = 16 * 1024 * 1024
function readReplyText(res: Response): Promise<string> {
  return readBodyLimited(res, MAX_REPLY_BYTES, () => new Error('生成服务响应超过 16MB 上限'))
}

async function blobToDataUrl(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  return `data:${file.type || 'application/octet-stream'};base64,${bytesToBase64(bytes)}`
}

async function inlineRefs(assets: ProjectAsset[], kind: GenerationKind): Promise<GenerationRequest['assets']> {
  const wanted = assets.filter((a) =>
    kind === 'clip' ? a.kind === 'keyframe' || a.kind === 'reference' : a.kind === 'reference',
  )
  const out: GenerationRequest['assets'] = []
  let total = 0
  for (const a of wanted) {
    const entry: GenerationRequest['assets'][number] = {
      kind: a.kind,
      uri: a.uri,
      mime: a.mime,
    }
    if (a.uri.startsWith('opfs:/') && total < MAX_INLINE_TOTAL) {
      const file = await readProjectAsset(a.uri)
      if (file && file.size <= MAX_INLINE_ASSET && total + file.size <= MAX_INLINE_TOTAL) {
        entry.dataUrl = await blobToDataUrl(file)
        total += file.size
      }
    }
    out.push(entry)
  }
  return out
}

async function postJson(cfg: StudioProvider, req: GenerationRequest, signal: AbortSignal): Promise<GenerationReply> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    // 重试时服务端可据此去重，避免"超时但实际已生成"被重复计费
    'idempotency-key': req.requestId,
  }
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`
  const res = await httpFetch(cfg.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(req),
    signal,
    // Tauri + Windows：token 在 Rust 凭据库，由 pf_fetch 按 endpoint 来源注入
    ...(cfg.hasToken && !cfg.token ? { authRefs: [providerTokenRef(cfg.id)] } : {}),
  })
  let text: string
  try {
    text = await readReplyText(res)
  } catch (e) {
    throw new GenerationError(e instanceof Error ? e.message : String(e), { retryable: false })
  }
  if (!res.ok) {
    const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers.get('retry-after')) : undefined
    // LR-19 / DEV-04：504 网关超时说明上次 POST 可能已在上游提交并计费，绝不自动整请求重发（502/429 保持原重试契约）
    const retryable = res.status === 504 ? false : isRetryableStatus(res.status)
    throw new GenerationError(`生成服务返回 ${res.status}：${text.slice(0, 300)}`, {
      retryable,
      status: res.status,
      retryAfterMs,
    })
  }
  try {
    return parseGenerationReply(JSON.parse(text))
  } catch {
    throw new GenerationError('生成服务返回的不是合法 JSON', { retryable: false })
  }
}

/**
 * 桥接 token 只发给与生成端点同源的 URL。
 * 轮询/资产地址由服务端返回；云端服务可能把资产放到第三方域名，
 * 无条件带 Authorization 会把本地桥接 token 泄露给外部主机。
 */
function normalizeHost(hostname: string): string {
  const h = hostname.toLowerCase()
  // 回环别名：浏览器/Node 对 localhost 的解析可能是 127.0.0.1 或 [::1]，
  // 三者指向同一台本机；不归一化会让同源判断误判，token 不发导致 401。
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1') return 'loopback'
  return h
}

function sameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.port === b.port && normalizeHost(a.hostname) === normalizeHost(b.hostname)
}

type ProviderAuthInit = { headers?: Record<string, string>; authRefs?: string[] }

/**
 * 生成结果的轮询/资产下载鉴权：
 * - Tauri 凭据库（hasToken）：仅当 URL 与 endpoint 的精确来源（scheme+host+port）一致时
 *   才携带 vault 引用，由 Rust 注入 Bearer；跨源不传，且绝不把令牌拼进前端头。
 * - 浏览器/非 Windows：保持原有 sameOrigin（含环回别名归一）判断并附明文 Authorization。
 */
function authFor(cfg: StudioProvider, url: string): ProviderAuthInit {
  if (!cfg.token && !cfg.hasToken) return {}
  if (cfg.hasToken && !cfg.token) {
    const targetOrigin = originOfUrl(url)
    const endpointOrigin = originOfUrl(cfg.endpoint)
    if (!targetOrigin || !endpointOrigin || targetOrigin !== endpointOrigin) return {}
    return { authRefs: [providerTokenRef(cfg.id)] }
  }
  try {
    const target = new URL(url, cfg.endpoint)
    const base = new URL(cfg.endpoint)
    if (!sameOrigin(target, base)) return {}
  } catch {
    return {}
  }
  return { headers: { authorization: `Bearer ${cfg.token}` } }
}

/** 取消端点单次请求上限：取消是尽力而为，不能阻塞已取消的流程过久 */
const CANCEL_TIMEOUT_MS = 5_000
/** 轮询遇到 429 + 合法 Retry-After 时最多连续重试次数，超过按可重试错误抛出 */
const MAX_POLL_429_RETRIES = 5

/** 等待指定毫秒；signal 中止时立即以 AbortError 结束（调用方据此区分取消与超时） */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let settled = false
    const state: { timer?: ReturnType<typeof setTimeout> } = {}
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      if (state.timer !== undefined) clearTimeout(state.timer)
      signal.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve()
    }
    const onAbort = () => finish(new DOMException('The operation was aborted.', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    state.timer = setTimeout(() => finish(), ms)
  })
}

/**
 * 尽力通知服务端取消 pending 任务：POST cancelUrl（无请求体，独立短超时，不受已中止的父 signal 影响）。
 * 失败/非 2xx/超时一律静默忽略（不改变 GenerationCanceledError 结果，也不向日志输出 token）。
 */
async function cancelPending(cfg: StudioProvider, cancelUrl: string): Promise<void> {
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      ctrl.abort()
      resolve()
    }, CANCEL_TIMEOUT_MS)
  })
  try {
    await Promise.race([
      (async () => {
        const res = await httpFetch(cancelUrl, {
          method: 'POST',
          ...authFor(cfg, cancelUrl),
          signal: ctrl.signal,
        })
        try {
          await res.body?.cancel?.()
        } catch {
          /* 释放响应体失败不影响取消结果 */
        }
      })(),
      timeout,
    ])
  } catch {
    /* 取消失败/超时静默忽略 */
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 同步响应 + 异步轮询；总时长受 cfg.timeoutMs 约束，外部 signal 可随时取消（尽力调用 cancelUrl） */
export async function callProvider(
  cfg: StudioProvider,
  req: GenerationRequest,
  signal?: AbortSignal,
): Promise<GenerationReply> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs)
  const onAbort = () => ctrl.abort()
  let pendingCancelUrl: string | undefined
  let cancelNotified = false
  const canceled = async (): Promise<GenerationCanceledError> => {
    if (!cancelNotified) {
      cancelNotified = true
      if (pendingCancelUrl) await cancelPending(cfg, pendingCancelUrl)
    }
    return new GenerationCanceledError()
  }
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer)
      throw new GenerationCanceledError()
    }
    signal.addEventListener('abort', onAbort)
  }
  try {
    // 生成服务是用户显式配置的出口：桌面端登记其主机后走统一 httpFetch（Rust SSRF 校验/豁免 CORS/可取消）
    await allowHostForTrustedEndpoint(cfg.endpoint)
    let reply = await postJson(cfg, req, ctrl.signal)
    const deadline = Date.now() + cfg.timeoutMs
    while (reply.kind === 'pending') {
      // 记住最近一次 pending 的取消端点（仅 http(s)，已由 parseGenerationReply 校验）
      pendingCancelUrl = reply.cancelUrl
      const statusUrl = reply.statusUrl
      if (Date.now() > deadline)
        throw new GenerationError('生成超时（排队未完成），任务可能已提交上游，请确认后手动重试', {
          retryable: false,
          status: 504,
        })
      let waitMs = reply.pollMs
      let retryAfterCount = 0
      for (;;) {
        await sleepAbortable(waitMs, ctrl.signal)
        if (signal?.aborted) throw new GenerationCanceledError()
        const res = await httpFetch(statusUrl, {
          ...authFor(cfg, statusUrl),
          signal: ctrl.signal,
        })
        let text: string
        try {
          text = await readReplyText(res)
        } catch (e) {
          throw new GenerationError(e instanceof Error ? e.message : String(e), { retryable: false })
        }
        if (res.status === 429) {
          const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'))
          if (retryAfterMs !== undefined) {
            retryAfterCount++
            if (retryAfterCount > MAX_POLL_429_RETRIES) {
              throw new GenerationError(`轮询失败 429：${text.slice(0, 300)}`, {
                retryable: true,
                status: 429,
              })
            }
            if (Date.now() + retryAfterMs > deadline) {
              throw new GenerationError('轮询 429 重试等待超过总超时（排队未完成）', {
                retryable: true,
                status: 429,
              })
            }
            waitMs = retryAfterMs
            continue
          }
        }
        if (!res.ok) {
          throw new GenerationError(`轮询失败 ${res.status}：${text.slice(0, 300)}`, {
            retryable: isRetryableStatus(res.status),
            status: res.status,
          })
        }
        try {
          reply = parseGenerationReply(JSON.parse(text))
        } catch {
          throw new GenerationError('轮询返回的不是合法 JSON', { retryable: false })
        }
        break
      }
    }
    if (signal?.aborted) throw await canceled()
    return reply
  } catch (e) {
    if (signal?.aborted || e instanceof GenerationCanceledError) throw await canceled()
    if (e instanceof GenerationError) throw e
    if ((e as Error)?.name === 'AbortError') {
      // LR-19 / DEV-04：计时器超时中止时任务可能已在上游执行/计费，默认不自动整请求重发 POST
      throw new GenerationError(
        `生成超时（>${Math.round(cfg.timeoutMs / 1000)}s），任务可能已提交上游计费，请确认后手动重试`,
        { retryable: false, status: 504 },
      )
    }
    throw new GenerationError(`网络请求失败：${(e as Error).message}`, { retryable: true })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const clean = b64.replace(/\s+/g, '')
  if (Math.ceil((clean.length * 3) / 4) > MAX_ASSET_BYTES) throw new Error('生成结果超过 200MB 上限')
  return decodeBase64(clean)
}

async function replyToBlob(
  cfg: StudioProvider,
  reply: Extract<GenerationReply, { kind: 'asset' }>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Blob> {
  if (reply.dataUrl) {
    const parsed = splitDataUrl(reply.dataUrl)
    if (!parsed) throw new Error('dataUrl 不是 base64 格式')
    return new Blob([base64ToBytes(parsed.base64)], { type: reply.mime || parsed.mime || 'application/octet-stream' })
  }
  if (reply.base64) {
    return new Blob([base64ToBytes(reply.base64)], { type: reply.mime || 'application/octet-stream' })
  }
  if (!reply.url) throw new Error('生成结果没有可下载的资产')
  const timeout = AbortSignal.timeout(timeoutMs)
  const sig = signal ? AbortSignal.any([timeout, signal]) : timeout
  await allowHostForTrustedEndpoint(cfg.endpoint)
  const res = await httpFetch(reply.url, { ...authFor(cfg, reply.url), signal: sig })
  if (!res.ok) throw new Error(`下载生成结果失败 ${res.status}`)
  const len = Number(res.headers.get('content-length') ?? 0)
  if (len > MAX_ASSET_BYTES) throw new Error('生成结果超过 200MB 上限')
  // 流式累计字节数并在超限时中断，避免 chunked/伪造长度先整块读入内存再判大小
  const blob = await readBlobLimited(res, MAX_ASSET_BYTES, () => new Error('生成结果超过 200MB 上限'))
  return reply.mime ? new Blob([blob], { type: reply.mime }) : blob
}

/** 桌面端 `reply.url` 生成资产：先 `pf_fetch_stream` 落盘 `<data>/downloads/`，再分块写入 OPFS。 */
async function streamReplyToAsset(
  cfg: StudioProvider,
  reply: Extract<GenerationReply, { kind: 'asset' }> & { url: string },
  meta: { projectId: string; shotId: string; kind: GenerationKind; runId: string },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProjectAsset> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const sig = signal ? AbortSignal.any([timeout, signal]) : timeout
  await allowHostForTrustedEndpoint(cfg.endpoint)
  const auth = authFor(cfg, reply.url)
  const seed = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const fileName = `gen-${meta.runId}-${meta.kind}-${seed}`
  const downloaded = await streamDownloadToDisk({
    url: reply.url,
    ...(auth.headers ? { headers: auth.headers } : {}),
    ...(auth.authRefs?.length ? { authRefs: auth.authRefs } : {}),
    fileName,
    maxBytes: MAX_ASSET_BYTES,
    signal: sig,
  })
  if (!downloaded.ok) {
    if (signal?.aborted) throw new GenerationCanceledError()
    if (downloaded.canceled || timeout.aborted) throw new Error('下载生成结果超时')
    throw new Error(downloaded.error || '下载生成结果失败')
  }
  // 已落盘临时文件一旦未移交 saveProjectAssetFromDownload（其 finally 会删临时文件），由本层 finally 兜底删除，防孤儿残留（M-049）
  let handedOff = false
  try {
    if (signal?.aborted || sig.aborted) throw new GenerationCanceledError()
    handedOff = true
    return await saveProjectAssetFromDownload({
      projectId: meta.projectId,
      shotId: meta.shotId,
      kind: meta.kind,
      downloadName: downloaded.fileName,
      mime: reply.mime,
      name: `${meta.shotId}-${meta.kind}`,
      signal: sig,
    })
  } catch (e) {
    if (signal?.aborted) throw new GenerationCanceledError()
    if (timeout.aborted || (e instanceof Error && e.name === 'AbortError')) {
      throw new Error('下载生成结果超时', { cause: e })
    }
    throw e
  } finally {
    if (!handedOff) {
      try {
        await removeDownloadFile(downloaded.fileName)
      } catch {
        /* 临时文件清理失败不掩盖取消或原始错误 */
      }
    }
  }
}

/** 生成资产统一入口：桌面 Tauri + 远程 `url` 走流式落盘分块写入，其余保持 `replyToBlob` + `saveProjectAsset` */
async function saveReplyAsAsset(
  cfg: StudioProvider,
  reply: Extract<GenerationReply, { kind: 'asset' }>,
  meta: { projectId: string; shotId: string; kind: GenerationKind; runId: string },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProjectAsset> {
  if (reply.url && !reply.dataUrl && !reply.base64 && IS_TAURI) {
    return streamReplyToAsset(cfg, { ...reply, url: reply.url }, meta, timeoutMs, signal)
  }
  const blob = await replyToBlob(cfg, reply, timeoutMs, signal)
  if (signal?.aborted) throw new GenerationCanceledError()
  return saveProjectAsset({
    projectId: meta.projectId,
    shotId: meta.shotId,
    kind: meta.kind,
    file: blob,
    name: `${meta.shotId}-${meta.kind}`,
  })
}

/**
 * 生成单个镜头。成功返回 ok 的 run；失败会写入 failed run 后抛出。
 * 调用方负责 toast / 刷新；这里不做 UI 副作用。
 */
/** 单个服务内重试：429/5xx/网络错误退避重试，4xx 与内容拒绝立即抛出 */
async function callWithRetry(
  cfg: StudioProvider,
  req: GenerationRequest,
  signal: AbortSignal | undefined,
  onAttempt: (n: number) => void,
): Promise<Extract<GenerationReply, { kind: 'asset' }>> {
  let attempts = 0
  let lastError: Error | null = null
  while (attempts < MAX_ATTEMPTS) {
    if (signal?.aborted) throw new GenerationCanceledError()
    attempts++
    onAttempt(attempts)
    try {
      const reply = await callProvider(cfg, req, signal)
      if (reply.kind === 'error') throw new GenerationError(reply.error, { retryable: false })
      if (reply.kind === 'pending') throw new GenerationError('生成服务持续返回排队状态', { retryable: true })
      if (reply.kind !== 'asset') throw new GenerationError('生成服务未返回资产', { retryable: false })
      return reply
    } catch (e) {
      if (isCanceled(e) || signal?.aborted) throw new GenerationCanceledError()
      lastError = e instanceof Error ? e : new Error(String(e))
      const retryable = e instanceof GenerationError ? e.retryable : false
      if (!retryable || attempts >= MAX_ATTEMPTS) throw lastError
      // 指数退避 + 抖动（1s / 2s）；429 带 Retry-After 时取较大值，确保限流窗口未满不提前耗尽重试（M-075/F-24）。
      // 退避用 sleepAbortable：外部 signal abort 立即中止等待抛 GenerationCanceledError，不再睡满退避。
      const backoff = 1000 * 2 ** (attempts - 1) + Math.floor(Math.random() * 300)
      const retryAfter = e instanceof GenerationError ? e.retryAfterMs : undefined
      const waitMs = retryAfter !== undefined ? Math.max(backoff, retryAfter) : backoff
      try {
        if (signal) await sleepAbortable(waitMs, signal)
        else await sleep(waitMs)
      } catch (sleepErr) {
        if (signal?.aborted || (sleepErr instanceof Error && sleepErr.name === 'AbortError')) {
          throw new GenerationCanceledError()
        }
        throw sleepErr
      }
      if (signal?.aborted) throw new GenerationCanceledError()
    }
  }
  throw lastError ?? new Error('生成失败')
}

export async function runShot(
  projectId: string,
  shotId: string,
  kind: GenerationKind,
  opts: { signal?: AbortSignal; providerId?: string } = {},
): Promise<ShotRun> {
  if (opts.signal?.aborted) throw new GenerationCanceledError()
  const key = `${shotId}:${kind}`
  // 同步占位必须在任何 await 之前完成：旧实现先检查、await 三个 DB 后才 add，
  // 并发两次都能通过检查，导致同镜双跑双计费。
  const release = inFlight.acquire(key)
  const { project, shot, candidates } = await (async () => {
    const [project, shot, store] = await Promise.all([
      db.projects.get(projectId),
      db.shots.get(shotId),
      loadProviderStore(),
    ])
    if (!project || !shot) throw new Error('项目或镜头不存在')
    const candidates = resolveProviders(store, kind, opts.providerId)
    if (!candidates.length) {
      throw new Error(`没有支持${kind === 'keyframe' ? '关键帧' : '片段'}的生成服务，请先在工作室设置里配置`)
    }
    if (project.budget && project.budget > 0) {
      const spent = await projectSpend(projectId)
      if (spent >= project.budget) {
        throw new Error(`项目预算已用尽（$${spent.toFixed(2)} / $${project.budget.toFixed(2)}）`)
      }
    }
    return { project, shot, candidates }
  })().catch((e: unknown) => {
    release()
    throw e
  })

  const startedAt = Date.now()
  const run: ShotRun = {
    // 完整 UUID 去连字符（32 位十六进制，满熵）：避免 8 位截断生日碰撞覆盖历史 run 或串到桥接幂等缓存（M-076）
    id: `run_${crypto.randomUUID().replace(/-/g, '')}`,
    projectId,
    shotId,
    kind,
    provider: candidates[0].name,
    status: 'running',
    startedAt,
  }

  let attempts = 0
  let currentProvider = candidates[0].name
  try {
    // 首次落库必须放在 try...finally 内：put 抛错（quota/事务失败）也要走 finally release()，释放 inFlight 占位（M-077/F-25）
    await db.runs.put(run)
    const [shots, assets] = await Promise.all([
      db.shots.where('projectId').equals(projectId).sortBy('order'),
      db.assets.where('shotId').equals(shotId).toArray(),
    ])
    const refs = await inlineRefs(assets, kind)
    const req = buildGenerationRequest({ project, shot, shots, assets: refs, kind, requestId: run.id })

    const failures: string[] = []
    for (const cfg of candidates) {
      currentProvider = cfg.name
      try {
        const reply = await callWithRetry(cfg, req, opts.signal, (n) => {
          attempts = n
        })
        if (opts.signal?.aborted) throw new GenerationCanceledError()

        const asset = await saveReplyAsAsset(
          cfg,
          reply,
          { projectId, shotId, kind, runId: run.id },
          cfg.timeoutMs,
          opts.signal,
        )
        if (opts.signal?.aborted) throw new GenerationCanceledError()

        const finishedAt = Date.now()
        const ok: ShotRun = {
          ...run,
          provider: cfg.name,
          status: 'ok',
          attempts,
          outputAssetId: asset.id,
          cost: reply.cost,
          finishedAt,
        }
        await db.runs.put(ok)

        // 状态推进：关键帧只从草稿前进；片段不把"已通过"降级
        const nextStatus =
          kind === 'keyframe'
            ? shot.status === 'draft'
              ? 'keyframe'
              : shot.status
            : shot.status === 'approved'
              ? 'approved'
              : 'clip'
        if (nextStatus !== shot.status) await updateShot(shotId, { status: nextStatus })
        return ok
      } catch (e) {
        if (isCanceled(e) || opts.signal?.aborted) throw new GenerationCanceledError()
        const err = e instanceof Error ? e : new Error(String(e))
        // 非重试错误（4xx、内容拒绝、非法 JSON）换服务也不会变好，直接失败
        if (e instanceof GenerationError && !e.retryable) throw err
        failures.push(`${cfg.name}: ${err.message}`)
      }
    }
    throw new Error(`所有生成服务均失败：${failures.join('；')}`)
  } catch (e) {
    const canceled = isCanceled(e) || opts.signal?.aborted
    const message = canceled ? '已取消' : e instanceof Error ? e.message : String(e)
    await db.runs.update(run.id, {
      provider: currentProvider,
      status: canceled ? 'canceled' : 'failed',
      error: canceled ? undefined : message,
      attempts,
      finishedAt: Date.now(),
    })
    if (canceled) throw new GenerationCanceledError()
    throw new Error(message, { cause: e })
  } finally {
    release()
  }
}
