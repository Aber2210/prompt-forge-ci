import {
  bridgeHttpStatusForUpstream,
  createSharedTaskGroup,
  corsHeaders as sharedCorsHeaders,
  originAllowed as sharedOriginAllowed,
  readBridgeStateSync,
  readJsonBody,
  resolveBridgeStateFile,
  sendJsonBody,
  tokenEqual as sharedTokenEqual,
  writeBridgeStateSync,
} from '../shared.mjs'
/**
 * PromptForge ⇄ OpenAI 兼容图像云代理桥接（C2 Phase 2 最小垂直闭环）。
 *
 * 职责单一：把 `prompt-forge-generation-request`（仅 kind=keyframe）翻译成
 * OpenAI 兼容 `POST {PF_CLOUD_BASE_URL}/images/generations`，同步拿到 b64_json
 * 或同上游主机的 url 并下载，再按生成契约返回 asset / error。
 *
 * 安全模型与 ComfyUI 桥接同口径：
 *   - 默认只监听 127.0.0.1；所有端点（含 /health）要求 Bearer 口令（PF_TOKEN，缺省随机生成）；
 *   - Origin 白名单只放行本机 / Tauri 来源；无 Origin 的非浏览器客户端放行（需口令）；
 *   - 上游 API Key 只存在于代理进程环境变量，绝不出现在响应、健康检查或日志里；
 *   - 请求体上限 1MB；幂等键复用结果缓存；上游超时与客户端断开都会中止上游请求。
 */

import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CAPABILITIES,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  MAX_BODY_BYTES,
  buildUpstreamPayload,
  extractImageResult,
  imagesGenerationsUrl,
  isAllowedDownloadUrl,
  mapUpstreamError,
  mimeFromBytes,
  normalizeBaseUrl,
  normalizeDownloadHosts,
  sanitizeText,
  validateGenerateRequest,
} from './lib.mjs'

const MAX_UPSTREAM_JSON_BYTES = 32 * 1024 * 1024
const MAX_UPSTREAM_ERROR_BYTES = 16 * 1024
const BODY_LIMIT_LABEL = `${Math.round(MAX_BODY_BYTES / 1024 / 1024)}MB`
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function defaultConfig(overrides = {}) {
  const base = {
    host: '127.0.0.1',
    port: 8190,
    baseUrl: DEFAULT_BASE_URL,
    apiKey: '',
    model: DEFAULT_MODEL,
    token: '',
    timeoutMs: 120_000,
    maxImageBytes: 25 * 1024 * 1024,
    maxConcurrent: 4,
    cacheTtlMs: 10 * 60 * 1000,
    cacheMaxEntries: 32,
    cacheMaxBytes: 64 * 1024 * 1024,
    downloadHosts: [],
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
  cfg.maxImageBytes = Math.max(1, Math.floor(Number(cfg.maxImageBytes) || base.maxImageBytes))
  cfg.maxConcurrent = Math.max(1, Math.floor(Number(cfg.maxConcurrent) || base.maxConcurrent))
  cfg.cacheTtlMs = Math.max(1000, Number(cfg.cacheTtlMs) || base.cacheTtlMs)
  cfg.cacheMaxEntries = Math.max(1, Math.floor(Number(cfg.cacheMaxEntries) || base.cacheMaxEntries))
  cfg.cacheMaxBytes = Math.max(1024, Number(cfg.cacheMaxBytes) || base.cacheMaxBytes)
  cfg.downloadHosts = normalizeDownloadHosts(cfg.downloadHosts)
  return cfg
}

/** 从环境变量读取配置（PF_CLOUD_PORT → PF_PORT → PORT → 8190） */
export function configFromEnv(env = process.env) {
  const num = (v) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined)
  const portRaw = env.PF_CLOUD_PORT ?? env.PF_PORT ?? env.PORT
  return {
    host: env.PF_CLOUD_HOST || undefined,
    port: num(portRaw),
    baseUrl: env.PF_CLOUD_BASE_URL || undefined,
    apiKey: env.PF_CLOUD_API_KEY || '',
    model: env.PF_CLOUD_MODEL || undefined,
    token: env.PF_TOKEN || '',
    timeoutMs: num(env.PF_CLOUD_TIMEOUT_MS),
    maxImageBytes: num(env.PF_CLOUD_MAX_IMAGE_BYTES),
    maxConcurrent: num(env.PF_CLOUD_MAX_CONCURRENT),
    downloadHosts: env.PF_CLOUD_DOWNLOAD_HOSTS || undefined,
  }
}

function formatBytes(n) {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${n}B`
}

/** 读取并解析 JSON 请求体；超过 limit 立即拒绝（不再累积），由上层返回 413 */
function readJson(req, limit) {
  return readJsonBody(req, limit, BODY_LIMIT_LABEL)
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

/** 流式读取图片字节并限制大小；超限返回 null（跳出迭代会取消流） */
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

export function createCloudBridgeServer(overrides = {}) {
  const config = defaultConfig(overrides)
  if (!config.apiKey) throw new Error('缺少 PF_CLOUD_API_KEY（上游图像接口密钥）')
  // 默认必须有口令：空 token 等于把本机代理暴露给任意网页。未配置时生成一次性口令并打印。
  if (!config.token) config.token = crypto.randomBytes(24).toString('base64url')

  /** 幂等结果缓存：key → { body, bytes, storedAt, fp }（fp 绑定请求内容指纹；已完成结果持久化到本地 JSON） */
  const cache = new Map()
  /** LR-19 / DEV-04：504 超时冷却守卫（仅内存 key → { fp, until }）：防止超时刚结束就被客户端自动重试重复打上游 */
  const timeoutGuards = new Map()
  let cacheBytes = 0
  let stateFile = null
  let closed = false
  /** 同幂等键共享任务组：按订阅者引用计数解耦各客户端断开（M-008/M-009） */
  const sharedTasks = createSharedTaskGroup()
  let active = 0

  const tokenEqual = (got) => sharedTokenEqual(got, config.token)
  const originAllowed = (origin) => sharedOriginAllowed(origin)
  const corsHeaders = (origin) => sharedCorsHeaders(origin)
  const json = sendJsonBody

  function persistCache() {
    if (!stateFile || closed) return
    try {
      const now = Date.now()
      const entries = []
      let approxBytes = 64
      const MAX_CACHE_STATE_BYTES = 6 * 1024 * 1024
      const sorted = [...cache.entries()]
        .filter(([, e]) => now - e.storedAt <= config.cacheTtlMs)
        .sort((a, b) => b[1].storedAt - a[1].storedAt)
      for (const [key, e] of sorted) {
        const size = Buffer.byteLength(JSON.stringify(e.body)) + Buffer.byteLength(key) + 120
        if (approxBytes + size > MAX_CACHE_STATE_BYTES) break
        approxBytes += size
        entries.push({ key, body: e.body, storedAt: e.storedAt, fp: e.fp })
      }
      writeBridgeStateSync(stateFile, { version: 1, kind: 'cloud-images', savedAt: now, entries }, 7 * 1024 * 1024)
    } catch {
      /* 持久化失败不影响请求 */
    }
  }

  function loadCacheAfterListen(actualPort) {
    stateFile = resolveBridgeStateFile('cloud-images', actualPort, config)
    if (!stateFile) return
    try {
      const saved = readBridgeStateSync(stateFile)
      if (saved && saved.kind === 'cloud-images' && Array.isArray(saved.entries)) {
        const now = Date.now()
        for (const row of saved.entries) {
          if (!row || typeof row.key !== 'string' || typeof row.fp !== 'string' || !row.fp) continue
          const storedAt = Number(row.storedAt) || 0
          if (now - storedAt > config.cacheTtlMs || !row.body) continue
          cacheSet(row.key, row.body, row.fp)
        }
      }
      persistCache()
    } catch {
      /* 忽略坏状态文件 */
    }
  }

  function cacheGet(key) {
    const entry = cache.get(key)
    if (!entry) return null
    if (Date.now() - entry.storedAt > config.cacheTtlMs) {
      cache.delete(key)
      cacheBytes -= entry.bytes
      return null
    }
    return entry
  }

  function cacheSet(key, body, fp) {
    const bytes = Buffer.byteLength(JSON.stringify(body))
    if (bytes > config.cacheMaxBytes) return
    const prev = cache.get(key)
    if (prev) {
      cache.delete(key)
      cacheBytes -= prev.bytes
    }
    cache.set(key, { body, bytes, storedAt: Date.now(), fp })
    cacheBytes += bytes
    while (cache.size > config.cacheMaxEntries || cacheBytes > config.cacheMaxBytes) {
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined) break
      const old = cache.get(oldestKey)
      cache.delete(oldestKey)
      if (old) cacheBytes -= old.bytes
    }
  }

  const assetResult = (bytes, mime) => ({
    status: 200,
    body: {
      ok: true,
      kind: 'asset',
      asset: { dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, mime },
      providerRunId: `cloud_${crypto.randomUUID().slice(0, 8)}`,
      cost: 0,
    },
  })

  /**
   * 调用上游并产出契约结果。永不抛出：所有失败都映射为 { status, body }。
   * 返回 status=499 表示客户端已断开，调用方无需再写响应。
   */
  async function generateUpstream(request, clientSignal, idempotencyKey) {
    const timeoutSignal = AbortSignal.timeout(config.timeoutMs)
    const signal = clientSignal ? AbortSignal.any([timeoutSignal, clientSignal]) : timeoutSignal
    const abortedResult = { status: 499, body: { ok: false, error: '请求已取消' } }
    const timeoutResult = () => ({
      status: 504,
      body: { ok: false, error: `上游图像接口超时（>${Math.round(config.timeoutMs / 1000)}s）` },
    })
    const fail = (status, error) => ({ status, body: { ok: false, error } })
    const errText = (e) => sanitizeText(e instanceof Error ? e.message : String(e), config.apiKey).slice(0, 200)

    // LR-19 / DEV-04：向支持幂等的上游透传由桥接幂等键派生的稳定 ASCII 幂等键（同一桥接 key 恒定不变）
    const upstreamIdemKey = idempotencyKey
      ? `pf-img-${crypto.createHash('sha256').update(String(idempotencyKey)).digest('hex')}`
      : undefined

    const payload = buildUpstreamPayload(request, { model: config.model })
    let upstreamRes
    try {
      upstreamRes = await fetch(imagesGenerationsUrl(config.baseUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.apiKey}`,
          ...(upstreamIdemKey ? { 'idempotency-key': upstreamIdemKey } : {}),
        },
        body: JSON.stringify(payload),
        signal,
      })
    } catch (e) {
      if (clientSignal?.aborted) return abortedResult
      if (timeoutSignal.aborted) return timeoutResult()
      return fail(502, `无法连接上游图像接口：${errText(e)}`)
    }

    if (!upstreamRes.ok) {
      const text = await safeReadErrorText(upstreamRes, MAX_UPSTREAM_ERROR_BYTES)
      if (clientSignal?.aborted) return abortedResult
      // 非重试型上游 4xx 映射为非重试 400（与 cloud-video/shared 同口径），不再统一 502 触发前端重试（M-006）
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
      if (e?.code === 'too_large') return fail(502, '上游图像接口响应超过 32MB 上限')
      return fail(502, `读取上游响应失败：${errText(e)}`)
    }
    if (clientSignal?.aborted) return abortedResult
    if (timeoutSignal.aborted) return timeoutResult()

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return fail(502, '上游图像接口返回的不是合法 JSON')
    }
    const extracted = extractImageResult(parsed)
    if (!extracted) return fail(502, '上游响应缺少 data[0].b64_json 或 data[0].url')

    if (extracted.kind === 'b64') {
      const clean = extracted.b64.replace(/^data:[^;]+;base64,/i, '')
      const bytes = Buffer.from(clean, 'base64')
      if (!bytes.length) return fail(502, '上游返回的 b64_json 不是有效图片数据')
      if (bytes.length > config.maxImageBytes) {
        return fail(502, `上游图片超过 ${formatBytes(config.maxImageBytes)} 上限`)
      }
      return assetResult(bytes, mimeFromBytes(bytes))
    }

    // url 分支：默认只允许同上游主机（可用 downloadHosts 配置额外可信 host / host:port）；不跟随重定向（redirect: 'error'）；不带 Authorization 头
    if (!isAllowedDownloadUrl(extracted.url, config.baseUrl, config.downloadHosts)) {
      return fail(
        502,
        '上游图片 URL 主机不在允许范围（默认仅允许同上游主机，可用 PF_CLOUD_DOWNLOAD_HOSTS 配置可信 host）',
      )
    }
    let downloadRes
    try {
      downloadRes = await fetch(extracted.url, { redirect: 'error', signal })
    } catch (e) {
      if (clientSignal?.aborted) return abortedResult
      if (timeoutSignal.aborted) return timeoutResult()
      return fail(502, `下载上游图片失败：${errText(e)}`)
    }
    if (!downloadRes.ok) {
      try {
        await downloadRes.body?.cancel?.()
      } catch {
        /* ignore */
      }
      return fail(502, `下载上游图片失败（HTTP ${downloadRes.status}）`)
    }
    const declared = Number(downloadRes.headers.get('content-length') || 0)
    if (Number.isFinite(declared) && declared > config.maxImageBytes) {
      try {
        await downloadRes.body?.cancel?.()
      } catch {
        /* ignore */
      }
      return fail(502, `上游图片超过 ${formatBytes(config.maxImageBytes)} 上限`)
    }
    let bytes
    try {
      bytes = await readBytesLimited(downloadRes, config.maxImageBytes)
    } catch (e) {
      if (clientSignal?.aborted) return abortedResult
      if (timeoutSignal.aborted) return timeoutResult()
      return fail(502, `下载上游图片失败：${errText(e)}`)
    }
    if (bytes === null) return fail(502, `上游图片超过 ${formatBytes(config.maxImageBytes)} 上限`)
    if (!bytes.length) return fail(502, '上游图片内容为空')
    const headerMime = String(downloadRes.headers.get('content-type') || '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    const mime = IMAGE_MIMES.has(headerMime) ? headerMime : mimeFromBytes(bytes)
    return assetResult(bytes, mime)
  }

  const server = http.createServer(async (req, res) => {
    const started = Date.now()
    const origin = req.headers.origin
    res.pfOrigin = origin
    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname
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
      // 所有端点（含 /health）一律要求口令；空 token 已在启动时生成，不再等于关闭鉴权
      if (!tokenEqual(req.headers.authorization)) {
        json(res, 401, { ok: false, error: 'unauthorized' })
        return
      }

      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)

      if (req.method === 'GET' && url.pathname === '/health') {
        // 不回显 token / API key / 上游密钥配置细节
        json(res, 200, {
          ok: true,
          service: 'promptforge-cloud-images',
          capabilities: [...CAPABILITIES],
          model: config.model,
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/promptforge/generate') {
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
        // 幂等键绑定上游请求内容指纹（prompt/size/model）：同键不同内容返回 409，绝不串用旧图（M-007）
        const fp = crypto
          .createHash('sha256')
          .update(JSON.stringify(buildUpstreamPayload(body, { model: config.model })))
          .digest('hex')
        const conflictBody = { ok: false, error: '相同幂等键对应了不同的请求内容，请更换 idempotency-key' }

        const cached = cacheGet(key)
        if (cached) {
          if (cached.fp !== fp) {
            json(res, 409, conflictBody)
            return
          }
          json(res, 200, cached.body, { 'x-idempotent-replay': '1' })
          return
        }

        const existingShared = sharedTasks.peek(key)
        if (existingShared && existingShared.meta !== fp) {
          json(res, 409, conflictBody)
          return
        }
        // LR-19 / DEV-04：刚发生 504 超时的幂等键在冷却期（≥max(30s, timeoutMs)）内拒绝同键重发新上游 POST，
        // 返回非重试 409 避免「上一次可能已在上游计费生成」被盲重试放大成多笔订单；过期守卫顺手清理
        const guard = timeoutGuards.get(key)
        if (guard && Date.now() >= guard.until) {
          timeoutGuards.delete(key)
        } else if (guard) {
          if (guard.fp !== fp) {
            json(res, 409, conflictBody)
          } else {
            json(
              res,
              409,
              {
                ok: false,
                error:
                  '该幂等键的上一次生成刚在桥接超时中止，上游可能仍在生成或计费；为防止重复扣费已拦截短时间重发，请稍后确认再手动重试',
              },
              { 'retry-after': String(Math.max(1, Math.ceil((guard.until - Date.now()) / 1000))) },
            )
          }
          return
        }
        // 在创建任务/控制器前快速检查容量：429 早退不登记任何控制器或监听器，零泄漏（M-008）；
        // 已在等待同 key 任务的请求复用既有任务不占新并发槽。
        if (!existingShared && active >= config.maxConcurrent) {
          json(
            res,
            429,
            { ok: false, error: `并发请求已满（${config.maxConcurrent}），请稍后重试` },
            { 'retry-after': '2' },
          )
          return
        }

        const runTask = async (taskSignal) => {
          if (active >= config.maxConcurrent) {
            return {
              status: 429,
              body: { ok: false, error: `并发请求已满（${config.maxConcurrent}），请稍后重试` },
              headers: { 'retry-after': '2' },
            }
          }
          active++
          try {
            const r = await generateUpstream(body, taskSignal, key)
            // 在结果落定前同步登记守卫，保证客户端收到 504 时守卫已生效（无并发缝隙）
            if (r.status === 504) {
              timeoutGuards.set(key, { fp, until: Date.now() + Math.max(30_000, config.timeoutMs) })
            }
            return r
          } finally {
            active--
          }
        }

        const result = await sharedTasks.run(key, res, runTask, fp)
        if (res.writableEnded || res.destroyed) return
        if (result.status === 200) {
          cacheSet(key, result.body, fp)
          persistCache() // 同步落盘后再返回响应：进程被强杀后同 key 仍命中幂等缓存
        }
        if (result.status === 499) {
          // 仍打开的响应 socket 绝不裸 499 return 悬挂：返回可重试 503 JSON 并 end
          json(res, 503, { ok: false, error: '生成任务已被中止，请稍后重试' }, { 'retry-after': '1' })
          return
        }
        json(res, result.status, result.body, result.headers || {})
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
      // 只记录方法/路径/状态/耗时，绝不记录 prompt 全文、Authorization 或 API key
      console.log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`)
    }
  })

  const cleanup = setInterval(() => {
    const now = Date.now()
    let removed = false
    for (const [key, entry] of cache) {
      if (now - entry.storedAt > config.cacheTtlMs) {
        cache.delete(key)
        cacheBytes -= entry.bytes
        removed = true
      }
    }
    for (const [key, guard] of timeoutGuards) {
      if (now >= guard.until) timeoutGuards.delete(key)
    }
    if (removed) persistCache()
  }, 60_000)
  cleanup.unref?.()

  return {
    server,
    config,
    async listen(port = config.port) {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, config.host, resolve)
      })
      loadCacheAfterListen(server.address().port)
      return server.address().port
    },
    async close() {
      persistCache()
      closed = true
      clearInterval(cleanup)
      sharedTasks.abortAll()
      await new Promise((resolve) => server.close(resolve))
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
    console.error('缺少 PF_CLOUD_API_KEY：请先设置上游图像接口密钥（例如 PF_CLOUD_API_KEY=sk-...）后重试。')
    console.error('密钥只保存在本代理进程的环境变量中，不会下发给浏览器。')
    process.exit(1)
  }
  if (checkOnly) {
    console.log('PromptForge 云端图像代理配置检查通过')
    console.log(`监听：http://${cfg.host}:${cfg.port}`)
    console.log(`上游：${imagesGenerationsUrl(cfg.baseUrl)}`)
    console.log(`模型：${cfg.model}`)
    console.log(`能力：${CAPABILITIES.join(',')}（仅关键帧，不支持片段）`)
    console.log(`API Key：已配置（长度 ${cfg.apiKey.length}，不回显）`)
    console.log(`超时：${cfg.timeoutMs}ms；最大图片：${cfg.maxImageBytes} 字节；并发上限：${cfg.maxConcurrent}`)
    console.log(`桥接口令：${cfg.token ? '已通过 PF_TOKEN 配置' : '未配置（启动时随机生成并打印）'}`)
    process.exit(0)
  }
  const bridge = createCloudBridgeServer(cfg)
  const port = await bridge.listen()
  console.log(`PromptForge 云端图像代理: http://${bridge.config.host}:${port}/promptforge/generate`)
  console.log(`上游：${imagesGenerationsUrl(bridge.config.baseUrl)}`)
  console.log(`模型：${bridge.config.model}`)
  console.log(`能力：${CAPABILITIES.join(',')}（仅关键帧，不支持片段）`)
  console.log(`Token: ${bridge.config.token}`)
  console.log('调用时请带 Authorization: Bearer <Token>；未配置 PF_TOKEN 时每次启动生成新口令。')
  console.log('上游 API Key 仅保存在本进程环境变量（PF_CLOUD_API_KEY），不会出现在响应或日志中。')
}
