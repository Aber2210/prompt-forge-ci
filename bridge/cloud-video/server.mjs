/**
 * PromptForge ⇄ OpenAI 兼容云端视频异步代理桥接（C2 Phase 3 参考实现）。
 *
 * 职责单一：把 `prompt-forge-generation-request`（仅 kind=clip）翻译成
 * OpenAI 兼容 `POST {PF_CLOUD_VIDEO_BASE_URL}/videos` 异步任务：
 *   - 提交：POST {base}/videos，上游返回 pending → 本桥接创建内存 job 并返回
 *     `{ pending: { statusUrl: '<本桥接>/promptforge/jobs/<jobId>',
 *       cancelUrl: '<本桥接>/promptforge/jobs/<jobId>/cancel', pollMs } }`；
 *     上游已 done → 立即下载内容并返回 `{ ok:true, kind:'asset', asset:{ url, mime }, providerRunId, cost? }`。
 *   - 轮询：GET /promptforge/jobs/:jobId → 按需 GET {base}/videos/{id}；
 *     pending → `{ pending: ... }`；done → 下载 GET {base}/videos/{id}/content 并缓存在内存，
 *     返回 asset.url 指向 `GET /promptforge/assets/:jobId`；上游失败 → 200 `{ ok:false, error }`。
 *   - 取消：POST /promptforge/jobs/:jobId/cancel（Bearer + Origin）→ 尽力 `DELETE {base}/videos/{id}`；
 *     上游 2xx/404 视为成功并标记 job canceled（释放 pending 名额、不保留视频字节）；
 *     上游 5xx/超时/网络失败返回 502/504 且 job 仍为 pending 可重试。
 *   - 资产：GET /promptforge/assets/:jobId 返回内存中的视频字节（不落盘、不暴露内部路径）。
 *
 * 安全模型与 cloud-images / ComfyUI 桥接同口径：
 *   - 默认只监听 127.0.0.1；所有端点（含 /health、jobs、assets）要求 Bearer 口令（PF_TOKEN，
 *     缺省随机生成并仅打印一次）；
 *   - Origin 白名单只放行本机 / Tauri 来源；无 Origin 的非浏览器客户端放行（仍需口令）；
 *   - 上游 API Key 只存在于代理进程环境变量，绝不出现在响应、健康检查或日志里；
 *   - 上游 id 白名单校验；请求体 1MB 上限；任务 TTL / 并发 / 内存上限；客户端断开中止上游请求。
 */

import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CAPABILITIES,
  DEFAULT_ALLOWED_SECONDS,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  MAX_BODY_BYTES,
  MAX_VIDEO_BYTES_HARD_LIMIT,
  bridgeHttpStatusForUpstream,
  buildUpstreamPayload,
  extractUpstreamCost,
  mapUpstreamError,
  mimeFromVideoBytes,
  normalizeBaseUrl,
  parseAllowedSeconds,
  parseUpstreamVideo,
  parseVideoSize,
  sanitizeText,
  validateGenerateRequest,
  videoContentUrl,
  videoStatusUrl,
  videosUrl,
} from './lib.mjs'

const MAX_UPSTREAM_JSON_BYTES = 32 * 1024 * 1024
const MAX_UPSTREAM_ERROR_BYTES = 16 * 1024
const BODY_LIMIT_LABEL = `${Math.round(MAX_BODY_BYTES / 1024 / 1024)}MB`
const VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/ogg'])
const MIN_UPSTREAM_POLL_INTERVAL_CAP_MS = 250
const DEFAULT_MAX_VIDEO_BYTES = 100 * 1024 * 1024
const DEFAULT_MAX_STORED_BYTES = 256 * 1024 * 1024
const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000

export function defaultConfig(overrides = {}) {
  const base = {
    host: '127.0.0.1',
    port: 8191,
    baseUrl: DEFAULT_BASE_URL,
    apiKey: '',
    model: DEFAULT_MODEL,
    token: '',
    timeoutMs: 120_000,
    pollMs: 2000,
    maxVideoBytes: DEFAULT_MAX_VIDEO_BYTES,
    jobTtlMs: DEFAULT_JOB_TTL_MS,
    maxJobs: 32,
    maxPending: 8,
    maxStoredBytes: DEFAULT_MAX_STORED_BYTES,
    videoSize: '',
    allowedSeconds: [...DEFAULT_ALLOWED_SECONDS],
  }
  const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined))
  const cfg = { ...base, ...defined }
  const normalized = normalizeBaseUrl(cfg.baseUrl)
  if (!normalized) throw new Error(`上游 base URL 不是合法的 http(s) 地址：${String(cfg.baseUrl).slice(0, 120)}`)
  cfg.baseUrl = normalized
  cfg.apiKey = String(cfg.apiKey || '').trim()
  cfg.token = String(cfg.token || '').trim()
  cfg.model = typeof cfg.model === 'string' && cfg.model.trim() ? cfg.model.trim() : DEFAULT_MODEL
  const portNum = Number(cfg.port)
  cfg.port = Number.isInteger(portNum) && portNum >= 0 && portNum <= 65535 ? portNum : base.port
  cfg.timeoutMs = Math.min(600_000, Math.max(100, Number(cfg.timeoutMs) || base.timeoutMs))
  cfg.pollMs = Math.min(60_000, Math.max(200, Number(cfg.pollMs) || base.pollMs))
  cfg.maxVideoBytes = Math.min(
    MAX_VIDEO_BYTES_HARD_LIMIT,
    Math.max(1, Math.floor(Number(cfg.maxVideoBytes) || base.maxVideoBytes)),
  )
  cfg.jobTtlMs = Math.min(24 * 60 * 60 * 1000, Math.max(100, Math.floor(Number(cfg.jobTtlMs) || base.jobTtlMs)))
  cfg.maxJobs = Math.min(1000, Math.max(1, Math.floor(Number(cfg.maxJobs) || base.maxJobs)))
  cfg.maxPending = Math.min(1000, Math.max(1, Math.floor(Number(cfg.maxPending) || base.maxPending)))
  cfg.maxStoredBytes = Math.min(
    2 * 1024 * 1024 * 1024,
    Math.max(1, Math.floor(Number(cfg.maxStoredBytes) || base.maxStoredBytes)),
  )
  if (cfg.videoSize === '' || cfg.videoSize === undefined || cfg.videoSize === null) {
    cfg.videoSize = ''
  } else {
    const size = parseVideoSize(String(cfg.videoSize))
    if (!size)
      throw new Error(`PF_CLOUD_VIDEO_SIZE 不是合法尺寸（例如 1280x720）：${String(cfg.videoSize).slice(0, 40)}`)
    cfg.videoSize = size
  }
  try {
    cfg.allowedSeconds = parseAllowedSeconds(cfg.allowedSeconds)
  } catch (e) {
    throw new Error(`PF_CLOUD_VIDEO_SECONDS 配置错误：${e instanceof Error ? e.message : String(e)}`)
  }
  return cfg
}

/** 从环境变量读取配置（端口 PF_CLOUD_VIDEO_PORT → PF_PORT → PORT → 8191） */
export function configFromEnv(env = process.env) {
  const num = (v) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined)
  const portRaw = env.PF_CLOUD_VIDEO_PORT ?? env.PF_PORT ?? env.PORT
  return {
    host: env.PF_CLOUD_VIDEO_HOST || undefined,
    port: num(portRaw),
    baseUrl: env.PF_CLOUD_VIDEO_BASE_URL || undefined,
    apiKey: env.PF_CLOUD_VIDEO_API_KEY || '',
    model: env.PF_CLOUD_VIDEO_MODEL || undefined,
    token: env.PF_TOKEN || '',
    timeoutMs: num(env.PF_CLOUD_VIDEO_TIMEOUT_MS),
    pollMs: num(env.PF_CLOUD_VIDEO_POLL_MS),
    maxVideoBytes: num(env.PF_CLOUD_VIDEO_MAX_BYTES),
    jobTtlMs: num(env.PF_CLOUD_VIDEO_JOB_TTL_MS),
    maxJobs: num(env.PF_CLOUD_VIDEO_MAX_JOBS),
    maxPending: num(env.PF_CLOUD_VIDEO_MAX_PENDING),
    maxStoredBytes: num(env.PF_CLOUD_VIDEO_MAX_STORED_BYTES),
    videoSize: env.PF_CLOUD_VIDEO_SIZE || undefined,
    allowedSeconds: env.PF_CLOUD_VIDEO_SECONDS || undefined,
  }
}

function formatBytes(n) {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${n}B`
}

/** 读取并解析 JSON 请求体；超过 limit 立即拒绝（不再累积），由上层返回 413 */
function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    const fail = (err) => {
      if (settled) return
      settled = true
      chunks.length = 0
      reject(err)
    }
    req.on('data', (c) => {
      if (settled) return
      size += c.length
      if (size > limit) {
        fail(Object.assign(new Error(`请求体超过 ${BODY_LIMIT_LABEL} 上限`), { code: 'too_large' }))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { code: 'bad_json' }))
      }
    })
    req.on('error', (e) => fail(e))
  })
}

/** 流式读取文本并限制字节数；超限抛 code=too_large */
async function readTextLimited(res, limit) {
  if (!res.body) return ''
  const chunks = []
  let size = 0
  for await (const chunk of res.body) {
    const buf = Buffer.from(chunk)
    size += buf.length
    if (size > limit) throw Object.assign(new Error('响应体超过上限'), { code: 'too_large' })
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function safeReadErrorText(res, limit) {
  try {
    return await readTextLimited(res, limit)
  } catch {
    return ''
  }
}

/** 流式读取视频字节并限制大小；超限返回 null（跳出迭代会取消流） */
async function readBytesLimited(res, limit) {
  if (!res.body) return Buffer.alloc(0)
  const chunks = []
  let size = 0
  for await (const chunk of res.body) {
    const buf = Buffer.from(chunk)
    size += buf.length
    if (size > limit) return null
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

export function createCloudVideoServer(overrides = {}) {
  const config = defaultConfig(overrides)
  if (!config.apiKey) throw new Error('缺少 PF_CLOUD_VIDEO_API_KEY（上游视频接口密钥）')
  // 默认必须有口令：空 token 等于把本机代理暴露给任意网页。未配置时生成一次性口令并打印。
  if (!config.token) config.token = crypto.randomBytes(24).toString('base64url')

  /** jobId → job（仅内存，不持久化，TTL 惰性清理） */
  const jobs = new Map()
  /** 幂等键 → jobId（保证相同 key 重试复用已有 job，不重复提交上游） */
  const idempotency = new Map()
  /** 同幂等键正在进行的提交：key → Promise<{ status, body, headers? }> */
  const inflight = new Map()
  /** 正在进行的请求控制器：close() 时统一 abort，避免关闭后仍打上游 */
  const controllers = new Set()
  let storedBytes = 0
  let activeSubmits = 0

  // 轮询节流：同一 job 两次上游状态查询的最小间隔（不超过 pollMs 的一半）
  const pollThrottleMs = Math.min(MIN_UPSTREAM_POLL_INTERVAL_CAP_MS, Math.floor(config.pollMs / 2))

  const tokenEqual = (got) => {
    const a = crypto
      .createHash('sha256')
      .update(String(got || ''))
      .digest()
    const b = crypto.createHash('sha256').update(`Bearer ${config.token}`).digest()
    return crypto.timingSafeEqual(a, b)
  }

  /** 只允许本机/Tauri 源；无 Origin（curl、Node、同源导航）视为非浏览器调用（仍需口令） */
  const originAllowed = (origin) => {
    if (!origin) return true
    try {
      const u = new URL(origin)
      if (u.protocol === 'tauri:') return true
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
      return (
        u.hostname === 'localhost' ||
        u.hostname === '127.0.0.1' ||
        u.hostname === '[::1]' ||
        u.hostname === '::1' ||
        u.hostname === 'tauri.localhost'
      )
    } catch {
      return false
    }
  }

  const corsHeaders = (origin) =>
    origin && originAllowed(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}

  const json = (res, status, body, extra = {}) => {
    if (res.writableEnded || res.destroyed) return
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      ...corsHeaders(res.pfOrigin),
      ...extra,
    })
    res.end(text)
  }

  const server = http.createServer()
  const bridgeOrigin = () => {
    const addr = server.address()
    const port = addr && typeof addr === 'object' ? addr.port : config.port
    let host = config.host
    if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') host = '127.0.0.1'
    if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`
    return `http://${host}:${port}`
  }

  function removeJob(job) {
    if (!job || !jobs.has(job.id)) return
    jobs.delete(job.id)
    if (job.asset) {
      storedBytes = Math.max(0, storedBytes - job.asset.bytes.length)
      job.asset = null
    }
    if (idempotency.get(job.idempotencyKey) === job.id) idempotency.delete(job.idempotencyKey)
  }

  function cleanupExpired(now = Date.now()) {
    for (const job of [...jobs.values()]) {
      if (now - job.updatedAt > config.jobTtlMs) removeJob(job)
    }
  }

  /** 淘汰最旧的已完成/失败/已取消 job（释放内存与幂等映射）；成功淘汰返回 true */
  function evictOldestDone() {
    let oldest = null
    for (const job of jobs.values()) {
      if (job.status !== 'done' && job.status !== 'error' && job.status !== 'canceled') continue
      if (!oldest || job.updatedAt < oldest.updatedAt) oldest = job
    }
    if (!oldest) return false
    removeJob(oldest)
    return true
  }

  function countPending() {
    let n = 0
    for (const job of jobs.values()) if (job.status === 'pending') n++
    return n
  }

  const jobStatusUrl = (job) => `${bridgeOrigin()}/promptforge/jobs/${encodeURIComponent(job.id)}`
  const jobCancelUrl = (job) => `${jobStatusUrl(job)}/cancel`
  const pendingBody = (job) => ({
    pending: { statusUrl: jobStatusUrl(job), cancelUrl: jobCancelUrl(job), pollMs: config.pollMs },
  })

  function assetBody(job) {
    const body = {
      ok: true,
      kind: 'asset',
      asset: {
        url: `${bridgeOrigin()}/promptforge/assets/${encodeURIComponent(job.id)}`,
        mime: job.asset.mime,
      },
      providerRunId: job.upstreamId,
    }
    if (typeof job.cost === 'number' && Number.isFinite(job.cost)) body.cost = job.cost
    return body
  }

  function markJobError(job, error, httpStatus = 502) {
    job.status = 'error'
    job.error = String(error || '上游视频生成失败').slice(0, 400)
    job.errorStatus = httpStatus
    job.updatedAt = Date.now()
  }

  function createJob(key, request, fields = {}) {
    const now = Date.now()
    while (jobs.size >= config.maxJobs) {
      if (!evictOldestDone()) break
    }
    if (jobs.size >= config.maxJobs) return null
    const job = {
      id: crypto.randomUUID(),
      idempotencyKey: key,
      requestId: typeof request?.requestId === 'string' ? request.requestId.slice(0, 200) : '',
      status: 'pending',
      upstreamId: '',
      progress: undefined,
      cost: undefined,
      asset: null,
      error: '',
      errorStatus: 0,
      createdAt: now,
      updatedAt: now,
      lastPolledAt: 0,
      ...fields,
    }
    jobs.set(job.id, job)
    idempotency.set(key, job.id)
    return job
  }

  const errText = (e) => sanitizeText(e instanceof Error ? e.message : String(e), config.apiKey).slice(0, 200)
  const timeoutMessage = (label) => `${label}超时（>${Math.max(1, Math.round(config.timeoutMs / 1000))}s）`

  function requestSignal(clientSignal) {
    const timeoutSignal = AbortSignal.timeout(config.timeoutMs)
    const signal = clientSignal ? AbortSignal.any([timeoutSignal, clientSignal]) : timeoutSignal
    return { timeoutSignal, signal }
  }

  /**
   * 下载上游已完成视频内容到 job 内存资产。
   * 返回：
   *   - { kind: 'done' }：job 置为 done 且 asset 已保存；
   *   - { kind: 'job-error' }：job 已标记 error（超限/空内容/缓存不足等确定性失败）；
   *   - { kind: 'transient', status, error }：暂时性失败（超时/网络/上游 4xx/5xx），job 保持 pending 可重试；
   *   - { kind: 'aborted' }：客户端已断开，不修改 job。
   */
  async function downloadContent(job, clientSignal) {
    const { timeoutSignal, signal } = requestSignal(clientSignal)
    const aborted = () => ({ kind: 'aborted' })
    const timedOut = () => ({ kind: 'transient', status: 504, error: timeoutMessage('下载上游视频') })
    const trans = (status, error) => ({ kind: 'transient', status, error })

    let res
    try {
      res = await fetch(videoContentUrl(config.baseUrl, job.upstreamId), {
        method: 'GET',
        headers: { authorization: `Bearer ${config.apiKey}` },
        redirect: 'error',
        signal,
      })
    } catch (e) {
      if (clientSignal?.aborted) return aborted()
      if (timeoutSignal.aborted) return timedOut()
      return trans(502, `下载上游视频失败：${errText(e)}`)
    }

    if (!res.ok) {
      const text = await safeReadErrorText(res, MAX_UPSTREAM_ERROR_BYTES)
      if (clientSignal?.aborted) return aborted()
      if (timeoutSignal.aborted) return timedOut()
      return trans(
        bridgeHttpStatusForUpstream(res.status),
        `下载上游视频失败：${mapUpstreamError(res.status, text, config.apiKey)}`,
      )
    }

    const declared = Number(res.headers.get('content-length') || 0)
    if (Number.isFinite(declared) && declared > config.maxVideoBytes) {
      try {
        await res.body?.cancel?.()
      } catch {
        /* ignore */
      }
      markJobError(job, `上游视频超过 ${formatBytes(config.maxVideoBytes)} 上限`, 502)
      return { kind: 'job-error' }
    }

    let bytes
    try {
      bytes = await readBytesLimited(res, config.maxVideoBytes)
    } catch (e) {
      if (clientSignal?.aborted) return aborted()
      if (timeoutSignal.aborted) return timedOut()
      return trans(502, `下载上游视频失败：${errText(e)}`)
    }
    if (clientSignal?.aborted) return aborted()
    if (timeoutSignal.aborted) return timedOut()
    if (bytes === null) {
      markJobError(job, `上游视频超过 ${formatBytes(config.maxVideoBytes)} 上限`, 502)
      return { kind: 'job-error' }
    }
    if (!bytes.length) {
      markJobError(job, '上游视频内容为空', 502)
      return { kind: 'job-error' }
    }

    // 总缓存上限：按最旧 done/error 淘汰；仍放不下则标记失败（不把内存打爆）
    while (storedBytes + bytes.length > config.maxStoredBytes) {
      if (!evictOldestDone()) break
    }
    if (storedBytes + bytes.length > config.maxStoredBytes) {
      markJobError(
        job,
        `桥接视频缓存已满（上限 ${formatBytes(config.maxStoredBytes)}），无法保存视频；可调大 PF_CLOUD_VIDEO_MAX_STORED_BYTES`,
        503,
      )
      return { kind: 'job-error' }
    }

    const headerMime = String(res.headers.get('content-type') || '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    const mime = VIDEO_MIMES.has(headerMime) ? headerMime : mimeFromVideoBytes(bytes)
    job.asset = { bytes, mime }
    storedBytes += bytes.length
    job.status = 'done'
    job.error = ''
    job.errorStatus = 0
    job.progress = 100
    job.updatedAt = Date.now()
    return { kind: 'done' }
  }

  /**
   * 查询上游任务状态并按需下载内容。永不抛错（所有失败映射为 { status, body }）。
   * status=499 表示客户端已断开，调用方无需再写响应。
   */
  async function pollJob(job, clientSignal) {
    if (job.status === 'done') return { status: 200, body: assetBody(job) }
    if (job.status === 'canceled') return { status: 200, body: { ok: false, error: '任务已取消' } }
    if (job.status === 'error') return { status: 200, body: { ok: false, error: job.error } }

    const now = Date.now()
    if (now - job.lastPolledAt < pollThrottleMs) {
      return { status: 200, body: pendingBody(job) }
    }
    job.lastPolledAt = now
    const { timeoutSignal, signal } = requestSignal(clientSignal)
    const abortedResult = { status: 499, body: { ok: false, error: '请求已取消' } }
    const timeoutResult = () => ({ status: 504, body: { ok: false, error: timeoutMessage('上游视频接口') } })

    let res
    try {
      res = await fetch(videoStatusUrl(config.baseUrl, job.upstreamId), {
        method: 'GET',
        headers: { authorization: `Bearer ${config.apiKey}`, accept: 'application/json' },
        redirect: 'error',
        signal,
      })
    } catch (e) {
      if (clientSignal?.aborted) return abortedResult
      if (timeoutSignal.aborted) return timeoutResult()
      return { status: 502, body: { ok: false, error: `无法连接上游视频接口：${errText(e)}` } }
    }

    if (!res.ok) {
      const text = await safeReadErrorText(res, MAX_UPSTREAM_ERROR_BYTES)
      if (clientSignal?.aborted) return abortedResult
      if (timeoutSignal.aborted) return timeoutResult()
      if (res.status === 404) {
        markJobError(job, '上游视频任务不存在或已过期（404）', 502)
        return { status: 200, body: { ok: false, error: job.error } }
      }
      return {
        status: bridgeHttpStatusForUpstream(res.status),
        body: { ok: false, error: mapUpstreamError(res.status, text, config.apiKey) },
      }
    }

    let text
    try {
      text = await readTextLimited(res, MAX_UPSTREAM_JSON_BYTES)
    } catch (e) {
      if (clientSignal?.aborted) return abortedResult
      if (timeoutSignal.aborted) return timeoutResult()
      if (e?.code === 'too_large') {
        markJobError(job, '上游视频状态响应超过 32MB 上限', 502)
        return { status: 200, body: { ok: false, error: job.error } }
      }
      return { status: 502, body: { ok: false, error: `读取上游响应失败：${errText(e)}` } }
    }
    if (clientSignal?.aborted) return abortedResult
    if (timeoutSignal.aborted) return timeoutResult()

    let parsedJson
    try {
      parsedJson = JSON.parse(text)
    } catch {
      markJobError(job, '上游视频状态响应不是合法 JSON', 502)
      return { status: 200, body: { ok: false, error: job.error } }
    }
    const parsed = parseUpstreamVideo(parsedJson, config.apiKey)
    const cost = extractUpstreamCost(parsedJson)
    if (typeof cost === 'number') job.cost = cost
    job.updatedAt = Date.now()

    if (parsed.status === 'error') {
      markJobError(job, parsed.error || '上游视频生成失败', 502)
      return { status: 200, body: { ok: false, error: job.error } }
    }
    if (parsed.status === 'pending') {
      if (typeof parsed.progress === 'number') job.progress = parsed.progress
      return { status: 200, body: pendingBody(job) }
    }

    // done：下载内容到内存；只有保存成功后才返回 asset
    job.progress = 100
    const dl = await downloadContent(job, clientSignal)
    if (dl.kind === 'aborted') return abortedResult
    if (dl.kind === 'transient') return { status: dl.status, body: { ok: false, error: dl.error } }
    if (dl.kind === 'done') return { status: 200, body: assetBody(job) }
    // 状态端点对任务失败统一返回 200 { ok:false, error }，让前端按非重试错误结束轮询
    return { status: 200, body: { ok: false, error: job.error } }
  }

  /** 提交上游视频任务（POST {base}/videos）并处理结果；永不抛错。 */
  async function runGenerate(request, key, clientSignal) {
    const fail = (status, error, headers) => ({ status, body: { ok: false, error }, ...(headers ? { headers } : {}) })
    const abortedResult = { status: 499, body: { ok: false, error: '请求已取消' } }
    const timeoutResult = () => ({
      status: 504,
      body: { ok: false, error: timeoutMessage('上游视频接口') },
    })

    // 活跃/总数上限：新请求占位前先检查；done/error 可被淘汰腾位
    if (countPending() + activeSubmits >= config.maxPending) {
      return fail(429, `进行中的视频任务已满（${config.maxPending}），请稍后重试`, { 'retry-after': '2' })
    }
    while (jobs.size >= config.maxJobs) {
      if (!evictOldestDone()) break
    }
    if (jobs.size >= config.maxJobs) {
      return fail(429, `视频任务数已满（${config.maxJobs}），请稍后重试`, { 'retry-after': '2' })
    }

    activeSubmits++
    try {
      const { timeoutSignal, signal } = requestSignal(clientSignal)
      const payload = buildUpstreamPayload(request, {
        model: config.model,
        size: config.videoSize,
        allowedSeconds: config.allowedSeconds,
      })
      let upstreamRes
      try {
        upstreamRes = await fetch(videosUrl(config.baseUrl), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.apiKey}`,
            accept: 'application/json',
          },
          body: JSON.stringify(payload),
          signal,
        })
      } catch (e) {
        if (clientSignal?.aborted) return abortedResult
        if (timeoutSignal.aborted) return timeoutResult()
        return fail(502, `无法连接上游视频接口：${errText(e)}`)
      }

      if (!upstreamRes.ok) {
        const text = await safeReadErrorText(upstreamRes, MAX_UPSTREAM_ERROR_BYTES)
        if (clientSignal?.aborted) return abortedResult
        if (timeoutSignal.aborted) return timeoutResult()
        return fail(
          bridgeHttpStatusForUpstream(upstreamRes.status),
          mapUpstreamError(upstreamRes.status, text, config.apiKey),
        )
      }

      let text
      try {
        text = await readTextLimited(upstreamRes, MAX_UPSTREAM_JSON_BYTES)
      } catch (e) {
        if (clientSignal?.aborted) return abortedResult
        if (timeoutSignal.aborted) return timeoutResult()
        if (e?.code === 'too_large') return fail(502, '上游视频接口响应超过 32MB 上限')
        return fail(502, `读取上游响应失败：${errText(e)}`)
      }
      if (clientSignal?.aborted) return abortedResult
      if (timeoutSignal.aborted) return timeoutResult()

      let parsedJson
      try {
        parsedJson = JSON.parse(text)
      } catch {
        // 2xx 但非 JSON：绑定一个 error job，避免相同幂等键重试时重复提交上游
        const error = '上游视频接口返回的不是合法 JSON'
        const job = createJob(key, request, { status: 'error', error, errorStatus: 502 })
        if (job) return fail(502, error)
        return fail(429, `视频任务数已满（${config.maxJobs}），请稍后重试`, { 'retry-after': '2' })
      }

      const parsed = parseUpstreamVideo(parsedJson, config.apiKey)
      const cost = extractUpstreamCost(parsedJson)

      if (parsed.status === 'error') {
        const error = parsed.error || '上游视频生成失败'
        const job = createJob(key, request, {
          status: 'error',
          upstreamId: parsed.upstreamId || '',
          error,
          errorStatus: 400,
        })
        if (job) return { status: 400, body: { ok: false, error } }
        return fail(429, `视频任务数已满（${config.maxJobs}），请稍后重试`, { 'retry-after': '2' })
      }

      if (!parsed.upstreamId) {
        const error = '上游视频响应缺少合法的任务 id'
        const job = createJob(key, request, { status: 'error', error, errorStatus: 502 })
        if (job) return fail(502, error)
        return fail(429, `视频任务数已满（${config.maxJobs}），请稍后重试`, { 'retry-after': '2' })
      }

      const job = createJob(key, request, {
        upstreamId: parsed.upstreamId,
        progress: parsed.progress,
        cost,
      })
      if (!job) {
        return fail(429, `视频任务数已满（${config.maxJobs}），请稍后重试`, { 'retry-after': '2' })
      }

      if (parsed.status === 'pending') {
        return { status: 200, body: pendingBody(job) }
      }

      // 提交响应已是 done：直接下载内容；暂时性下载失败则保持 pending 交给后续轮询重试
      job.progress = 100
      const dl = await downloadContent(job, clientSignal)
      if (dl.kind === 'aborted') return abortedResult
      if (dl.kind === 'transient') return { status: 200, body: pendingBody(job) }
      if (dl.kind === 'done') return { status: 200, body: assetBody(job) }
      return { status: job.errorStatus || 502, body: { ok: false, error: job.error } }
    } finally {
      activeSubmits--
    }
  }

  function replayExisting(job) {
    if (job.status === 'done') return { status: 200, body: assetBody(job) }
    if (job.status === 'canceled') return { status: 200, body: { ok: false, error: '任务已取消' } }
    if (job.status === 'error') return { status: job.errorStatus || 502, body: { ok: false, error: job.error } }
    return { status: 200, body: pendingBody(job) }
  }

  /**
   * 调用上游取消接口 `DELETE {base}/videos/{id}`（带上游 Bearer）：
   *   - 2xx 或 404（上游任务已不存在）→ { kind:'ok' }；
   *   - 客户端断开 → { kind:'aborted' }；
   *   - 网络/超时/非 2xx → { kind:'error', status, error }（错误文本脱敏，不改变 job 状态）。
   */
  async function cancelUpstream(job, clientSignal) {
    const { timeoutSignal, signal } = requestSignal(clientSignal)
    const aborted = () => ({ kind: 'aborted' })
    const timedOut = () => ({ kind: 'error', status: 504, error: timeoutMessage('上游取消接口') })

    let res
    try {
      res = await fetch(videoStatusUrl(config.baseUrl, job.upstreamId), {
        method: 'DELETE',
        headers: { authorization: `Bearer ${config.apiKey}`, accept: 'application/json' },
        redirect: 'error',
        signal,
      })
    } catch (e) {
      if (clientSignal?.aborted) return aborted()
      if (timeoutSignal.aborted) return timedOut()
      return { kind: 'error', status: 502, error: `无法连接上游视频接口：${errText(e)}` }
    }

    // 2xx 或 404（任务已不存在/已过期）均按已取消处理；不读取/保留响应体
    if (res.ok || res.status === 404) {
      try {
        await res.body?.cancel?.()
      } catch {
        /* ignore */
      }
      if (clientSignal?.aborted) return aborted()
      return { kind: 'ok' }
    }

    const text = await safeReadErrorText(res, MAX_UPSTREAM_ERROR_BYTES)
    if (clientSignal?.aborted) return aborted()
    if (timeoutSignal.aborted) return timedOut()
    return {
      kind: 'error',
      status: bridgeHttpStatusForUpstream(res.status),
      error: `取消上游视频任务失败：${mapUpstreamError(res.status, text, config.apiKey)}`,
    }
  }

  /**
   * 取消 job：
   *   - done → 200 { ok:true, canceled:false, status:'completed' }（不删除已有资产）；
   *   - canceled → 200 { ok:true, canceled:true }（幂等）；
   *   - error → 200 { ok:true, canceled:false, status:'error' }；
   *   - pending → DELETE 上游；成功（含上游 404）后标记 canceled 并清空资产字节；
   *     上游取消失败返回对应状态且 job 保持 pending 可重试。
   */
  async function cancelJob(job, clientSignal) {
    if (job.status === 'done') return { status: 200, body: { ok: true, canceled: false, status: 'completed' } }
    if (job.status === 'canceled') return { status: 200, body: { ok: true, canceled: true } }
    if (job.status === 'error') return { status: 200, body: { ok: true, canceled: false, status: 'error' } }

    if (job.upstreamId) {
      const result = await cancelUpstream(job, clientSignal)
      if (result.kind === 'aborted') return { status: 499, body: { ok: false, error: '请求已取消' } }
      if (result.kind === 'error') return { status: result.status, body: { ok: false, error: result.error } }
    }

    if (job.asset) {
      storedBytes = Math.max(0, storedBytes - job.asset.bytes.length)
      job.asset = null
    }
    job.status = 'canceled'
    job.error = ''
    job.errorStatus = 0
    job.updatedAt = Date.now()
    return { status: 200, body: { ok: true, canceled: true } }
  }

  function newClientAbort(res) {
    const ac = new AbortController()
    controllers.add(ac)
    res.on('close', () => {
      if (!res.writableEnded) ac.abort()
    })
    return { ac, release: () => controllers.delete(ac) }
  }

  const decodeSegment = (seg) => {
    try {
      return decodeURIComponent(seg)
    } catch {
      return ''
    }
  }

  server.on('request', async (req, res) => {
    const started = Date.now()
    const origin = req.headers.origin
    res.pfOrigin = origin
    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname
    } catch {
      /* 保持 '/' */
    }
    try {
      if (req.method === 'OPTIONS') {
        if (!originAllowed(origin)) {
          json(res, 403, { ok: false, error: 'origin not allowed' })
          return
        }
        res.writeHead(204, {
          ...corsHeaders(origin),
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': 'content-type,authorization,idempotency-key',
          'access-control-max-age': '600',
          vary: 'Origin',
        })
        res.end()
        return
      }

      // 跨源白名单先于鉴权：恶意页面不应通过 401/200 的差异探测本机服务
      if (!originAllowed(origin)) {
        json(res, 403, { ok: false, error: 'origin not allowed' })
        return
      }
      // 所有端点（含 /health、jobs、assets）一律要求口令
      if (!tokenEqual(req.headers.authorization)) {
        json(res, 401, { ok: false, error: 'unauthorized' })
        return
      }

      const methodNotAllowed = (allow) => json(res, 405, { ok: false, error: 'method not allowed' }, { allow })

      if (pathname === '/health') {
        if (req.method !== 'GET') return methodNotAllowed('GET')
        // 不回显 token / API key / 上游配置细节
        json(res, 200, {
          ok: true,
          service: 'promptforge-cloud-video',
          capabilities: [...CAPABILITIES],
          model: config.model,
        })
        return
      }

      if (pathname === '/promptforge/generate') {
        if (req.method !== 'POST') return methodNotAllowed('POST')
        // 先看声明的长度，别把超大请求体读进内存
        const declared = Number(req.headers['content-length'] || 0)
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          json(res, 413, { ok: false, error: `请求体超过 ${BODY_LIMIT_LABEL} 上限` })
          req.resume()
          return
        }
        let body
        try {
          body = await readJson(req, MAX_BODY_BYTES)
        } catch (e) {
          if (e?.code === 'too_large') {
            json(res, 413, { ok: false, error: `请求体超过 ${BODY_LIMIT_LABEL} 上限` })
          } else {
            json(res, 400, { ok: false, error: e instanceof Error ? e.message : '请求体不是合法 JSON' })
          }
          return
        }

        const invalid = validateGenerateRequest(body)
        if (invalid) {
          json(res, 400, { ok: false, error: invalid })
          return
        }

        const rawKey = req.headers['idempotency-key'] ?? body.requestId
        const key = typeof rawKey === 'string' && rawKey.trim() ? rawKey.trim().slice(0, 200) : crypto.randomUUID()

        cleanupExpired()
        const existingId = idempotency.get(key)
        if (existingId) {
          const existing = jobs.get(existingId)
          if (existing) {
            const replay = replayExisting(existing)
            json(res, replay.status, replay.body, { 'x-idempotent-replay': '1' })
            return
          }
          idempotency.delete(key)
        }

        let task = inflight.get(key)
        if (!task) {
          const { ac, release } = newClientAbort(res)
          task = (async () => {
            try {
              return await runGenerate(body, key, ac.signal)
            } finally {
              release()
            }
          })()
          inflight.set(key, task)
          task
            .finally(() => {
              if (inflight.get(key) === task) inflight.delete(key)
            })
            .catch(() => {})
        }

        const result = await task
        if (res.writableEnded || res.destroyed || result.status === 499) return
        json(res, result.status, result.body, result.headers || {})
        return
      }

      const cancelMatch = pathname.match(/^\/promptforge\/jobs\/([^/]+)\/cancel$/)
      if (cancelMatch) {
        if (req.method !== 'POST') return methodNotAllowed('POST')
        // 取消不需要请求体：小 JSON/空体一律忽略并排空，避免连接挂起
        req.resume()
        cleanupExpired()
        const job = jobs.get(decodeSegment(cancelMatch[1]))
        if (!job) {
          json(res, 404, { ok: false, error: '任务不存在或已过期' })
          return
        }
        const { ac, release } = newClientAbort(res)
        try {
          const result = await cancelJob(job, ac.signal)
          if (res.writableEnded || res.destroyed || result.status === 499) return
          json(res, result.status, result.body, result.headers || {})
        } finally {
          release()
        }
        return
      }

      const jobMatch = pathname.match(/^\/promptforge\/jobs\/([^/]+)$/)
      if (jobMatch) {
        if (req.method !== 'GET') return methodNotAllowed('GET')
        cleanupExpired()
        const job = jobs.get(decodeSegment(jobMatch[1]))
        if (!job) {
          json(res, 404, { ok: false, error: '任务不存在或已过期' })
          return
        }
        const { ac, release } = newClientAbort(res)
        try {
          const result = await pollJob(job, ac.signal)
          if (res.writableEnded || res.destroyed || result.status === 499) return
          json(res, result.status, result.body, result.headers || {})
        } finally {
          release()
        }
        return
      }

      const assetMatch = pathname.match(/^\/promptforge\/assets\/([^/]+)$/)
      if (assetMatch) {
        if (req.method !== 'GET') return methodNotAllowed('GET')
        cleanupExpired()
        const job = jobs.get(decodeSegment(assetMatch[1]))
        if (!job || job.status !== 'done' || !job.asset) {
          json(res, 404, { ok: false, error: '资产不存在或尚未完成' })
          return
        }
        const { bytes, mime } = job.asset
        res.writeHead(200, {
          'content-type': mime,
          'content-length': bytes.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...corsHeaders(origin),
        })
        res.end(bytes)
        return
      }

      json(res, 404, { ok: false, error: 'not found' })
    } catch (e) {
      if (!res.headersSent) {
        json(res, 500, {
          ok: false,
          error: sanitizeText(e instanceof Error ? e.message : String(e), config.apiKey).slice(0, 300),
        })
      } else {
        try {
          res.end()
        } catch {
          /* ignore */
        }
      }
    } finally {
      // 只记录方法/路径/状态/耗时，绝不记录 prompt 全文、Authorization、API key 或 token
      console.log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`)
    }
  })

  return {
    server,
    config,
    async listen(port = config.port) {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, config.host, resolve)
      })
      return server.address().port
    },
    async close() {
      for (const ac of controllers) ac.abort()
      controllers.clear()
      await new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections?.()
      })
      jobs.clear()
      idempotency.clear()
      storedBytes = 0
    },
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const checkOnly = process.argv.includes('--check')
  let cfg
  try {
    cfg = defaultConfig(configFromEnv(process.env))
  } catch (e) {
    console.error(`配置错误：${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
  if (!cfg.apiKey) {
    console.error('缺少 PF_CLOUD_VIDEO_API_KEY：请先设置上游视频接口密钥（例如 PF_CLOUD_VIDEO_API_KEY=sk-...）后重试。')
    console.error('密钥只保存在本代理进程的环境变量中，不会下发给浏览器。')
    process.exit(1)
  }
  if (checkOnly) {
    console.log('PromptForge 云端视频代理配置检查通过')
    console.log(`监听：http://${cfg.host}:${cfg.port}`)
    console.log(`上游：${videosUrl(cfg.baseUrl)}`)
    console.log(`模型：${cfg.model}`)
    console.log(`能力：${CAPABILITIES.join(',')}（仅片段，不支持关键帧）`)
    console.log(`API Key：已配置（长度 ${cfg.apiKey.length}，不回显）`)
    console.log(
      `超时：${cfg.timeoutMs}ms；轮询间隔：${cfg.pollMs}ms；最大视频：${cfg.maxVideoBytes} 字节；任务 TTL：${cfg.jobTtlMs}ms`,
    )
    console.log(
      `上限：并发任务 ${cfg.maxPending} / 任务总数 ${cfg.maxJobs} / 内存缓存 ${cfg.maxStoredBytes} 字节；尺寸覆盖：${cfg.videoSize || '按画幅自动'}；允许秒数：${cfg.allowedSeconds.join(',')}`,
    )
    console.log(`桥接口令：${cfg.token ? '已通过 PF_TOKEN 配置' : '未配置（启动时随机生成并打印）'}`)
    process.exit(0)
  }
  const bridge = createCloudVideoServer(cfg)
  const port = await bridge.listen()
  console.log(`PromptForge 云端视频代理: http://${bridge.config.host}:${port}/promptforge/generate`)
  console.log(`上游：${videosUrl(bridge.config.baseUrl)}`)
  console.log(`模型：${bridge.config.model}`)
  console.log(`能力：${CAPABILITIES.join(',')}（仅片段，不支持关键帧）`)
  console.log(`Token: ${bridge.config.token}`)
  console.log('调用时请带 Authorization: Bearer <Token>；未配置 PF_TOKEN 时每次启动生成新口令。')
  console.log('上游 API Key 仅保存在本进程环境变量（PF_CLOUD_VIDEO_API_KEY），不会出现在响应或日志中。')
}
