/**
 * 桥接层共享模块（M-005 / M-006 / M-014）：供 cloud-images、cloud-video、comfyui 三桥接复用。
 *
 * 只依赖 Node 内置模块，不含任何桥接业务状态；各 server 自己的 config/token 通过参数传入。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 常量时间 Bearer 口令比较：定长 SHA-256 哈希后 timingSafeEqual，避免长度侧信道与早退。 */
export function tokenEqual(got, expectedToken) {
  const a = crypto
    .createHash('sha256')
    .update(String(got || ''))
    .digest()
  const b = crypto.createHash('sha256').update(`Bearer ${expectedToken}`).digest()
  return crypto.timingSafeEqual(a, b)
}

/** 只允许本机 / Tauri 源；无 Origin（curl、Node、同源导航）视为非浏览器调用（仍需口令）。 */
export function originAllowed(origin) {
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

export function corsHeaders(origin) {
  return origin && originAllowed(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}
}

/** 写 JSON 响应：已结束/已销毁连接直接跳过（绝不向悬挂或关闭 socket 写未结束响应）。 */
export function sendJsonBody(res, status, body, extra = {}) {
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

/**
 * 共享 readJson：限制字节、提前 content-length 拒绝、连接中止处理、统一错误 code。
 * 超限时绝不 req.destroy() 破坏 TCP（那会让客户端收到 ECONNRESET 拿不到 413），
 * 而是立即 reject 并依靠保留的 data 监听排空后续字节（已 settled 直接丢弃不缓冲）。
 */
export function readJsonBody(req, limit, label) {
  const limitLabel = label || `${Math.round(limit / 1024 / 1024)}MB`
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
    const declared = Number(req.headers?.['content-length'] || 0)
    if (Number.isFinite(declared) && declared > limit) {
      fail(Object.assign(new Error(`请求体超过 ${limitLabel} 上限`), { code: 'too_large' }))
      return
    }
    req.on('data', (c) => {
      if (settled) return
      size += c.length
      if (size > limit) {
        fail(Object.assign(new Error(`请求体超过 ${limitLabel} 上限`), { code: 'too_large' }))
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
    req.on('aborted', () => fail(Object.assign(new Error('客户端已中止请求上传'), { code: 'aborted' })))
    req.on('error', (e) => fail(e))
  })
}

/**
 * 上游 HTTP 状态 → 桥接 HTTP 状态（前端 runner 用 isRetryableStatus = 408/425/429/>=500 判定重试）：
 * - 408/429/5xx 等可重试上游错误统一映射 502（前端可重试）；
 * - 其余非重试型 4xx（400/401/403/404/422 等）映射 400，避免非重试错误被当 502 触发 3 次无效重试（M-006）。
 */
export function bridgeHttpStatusForUpstream(status) {
  const code = Number(status)
  if (code === 408 || code === 429 || code >= 500) return 502
  return 400
}

/** 脱敏上游错误文本：去掉密钥原文、Bearer 头与 sk- 形态，压缩空白。 */
export function sanitizeText(value, secret = '') {
  let s = String(value ?? '')
  if (secret && secret.length >= 4) s = s.split(secret).join('***')
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
  s = s.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
  return s.replace(/\s+/g, ' ').trim()
}

/** 上游非 2xx 映射为可读中文错误（serviceLabel='上游图像接口' / '上游视频接口'，envKey 为配置项名）。 */
export function mapUpstreamErrorShared(status, bodyText, apiKey, serviceLabel, envKeyName) {
  let detail = ''
  try {
    const parsed = JSON.parse(bodyText)
    const raw = parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? ''
    detail = typeof raw === 'string' ? raw : JSON.stringify(raw)
  } catch {
    detail = String(bodyText || '')
  }
  detail = sanitizeText(detail, apiKey).slice(0, 300)
  const code = Number(status)
  const label = Number.isFinite(code) ? String(code) : String(status || '').slice(0, 20)
  if (code === 401 || code === 403) return `${serviceLabel}鉴权失败（${label}），请检查 ${envKeyName}`
  if (code === 429) return `${serviceLabel}限流（429），请稍后重试`
  return `${serviceLabel}返回 ${label}${detail ? `：${detail}` : ''}`
}

/** 归一化上游 base URL：仅 http(s)、无内嵌凭据/查询/片段、去尾斜杠；不合法返回 null。 */
export function normalizeBaseUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let u
  try {
    u = new URL(trimmed)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.username || u.password) return null
  if (u.search || u.hash) return null
  const pathname = u.pathname.replace(/\/+$/, '')
  return `${u.origin}${pathname}`
}

/** 解析 "16:9" / "4/3" 等宽高比；无法解析返回 null。 */
export function parseAspectRatio(aspect) {
  if (typeof aspect !== 'string') return null
  const m = aspect.trim().match(/^(\d+(?:\.\d+)?)\s*[:xX/]\s*(\d+(?:\.\d+)?)$/)
  if (!m) return null
  const a = Number(m[1])
  const b = Number(m[2])
  if (!(a > 0) || !(b > 0)) return null
  return a / b
}

function promptParts(request) {
  const project = request?.project && typeof request.project === 'object' ? request.project : {}
  const shot = request?.shot && typeof request.shot === 'object' ? request.shot : {}
  const style = typeof project.style === 'string' ? project.style.trim() : ''
  // prompt 为空白串时回退 action（M-005：消除 cloud-images 把空白 prompt 判为有值导致 action 丢失的分叉）
  const promptStr = typeof shot.prompt === 'string' ? shot.prompt.trim() : ''
  const actionStr = typeof shot.action === 'string' ? shot.action.trim() : ''
  const body = promptStr || actionStr
  const negative = typeof shot.negative === 'string' ? shot.negative.trim() : ''
  return { style, body, negative }
}

/** 风格前缀 + 镜头正文（body 为空时不拼孤立的 `style. ` 尾巴）。供 ComfyUI __PROMPT__ 与云端共用。 */
export function stylePrefixedPrompt(request) {
  const { style, body } = promptParts(request)
  return style && body && !body.startsWith(style) ? `${style}. ${body}` : body
}

/** 云端接口单文本 prompt（风格前缀 + 正文 + Negative prompt 段），cloud-images 与 cloud-video 完全一致。 */
export function buildCloudPrompt(request) {
  const { negative } = promptParts(request)
  const withStyle = stylePrefixedPrompt(request)
  return negative ? `${withStyle}\n\nNegative prompt: ${negative}` : withStyle
}

/**
 * 同 key 共享上游任务 + 按订阅者引用计数解耦各客户端断开（M-009 / M-013）：
 * - factory 只收到任务级 signal：仅当「最后一个等待客户端断开」或「服务 close / abortAll」时才 abort；
 * - 某个客户端断开只减少自己的计数，不取消其他仍在等待客户端的任务；
 * - 任务条目通过 meta 绑定调用方元信息（如请求指纹），供调用方 peek 做幂等键冲突判定。
 */
export function createSharedTaskGroup() {
  const tasks = new Map() // key -> { ac, promise, settled, waiters, meta }

  function peek(key) {
    return tasks.get(key)
  }

  async function run(key, res, factory, meta) {
    let entry = tasks.get(key)
    if (!entry) {
      const e = { ac: new AbortController(), promise: null, settled: false, waiters: 0, meta }
      e.promise = Promise.resolve()
        .then(() => factory(e.ac.signal))
        .finally(() => {
          e.settled = true
          if (tasks.get(key) === e) tasks.delete(key)
        })
      // 防未订阅拒绝分支成为 unhandledRejection（调用方 await 原 promise 仍能拿到 reject）
      e.promise.catch(() => {})
      tasks.set(key, e)
      entry = e
    }

    let released = false
    entry.waiters++
    const releaseOne = () => {
      if (released) return
      released = true
      entry.waiters--
      if (entry.waiters <= 0 && !entry.settled) entry.ac.abort()
    }
    const onClose = () => {
      if (!res.writableEnded) releaseOne()
    }
    res.on('close', onClose)
    try {
      return await entry.promise
    } finally {
      res.off('close', onClose)
      releaseOne()
    }
  }

  function abortAll() {
    for (const e of tasks.values()) {
      e.settled = true
      e.ac.abort()
    }
    tasks.clear()
  }

  return { peek, run, abortAll, size: () => tasks.size }
}

/* ---------------- DEV-11 / QA-12 幂等指纹与重启持久化工具 ---------------- */

/** SHA-256 hex 摘要（Buffer 或字符串） */
export function sha256Hex(value) {
  return crypto
    .createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : String(value))
    .digest('hex')
}

/** 键排序的确定性 JSON 序列化（忽略 undefined 字段），避免对象键序差异造成假指纹不一致 */
export function stableJson(value) {
  const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm)
    if (v && typeof v === 'object') {
      const out = {}
      for (const k of Object.keys(v).sort()) {
        if (v[k] !== undefined) out[k] = norm(v[k])
      }
      return out
    }
    return v
  }
  return JSON.stringify(norm(value))
}

export const IDEMPOTENCY_CONFLICT_BODY = {
  ok: false,
  error: '相同幂等键对应了不同的请求内容，请更换 idempotency-key',
}

/**
 * 解析桥接状态文件路径：
 * - overrides.persist === false 或环境变量 PF_BRIDGE_PERSIST=0 时不落盘；
 * - overrides.stateFile / PF_BRIDGE_STATE_FILE 显式指定路径；
 * - 否则写入 OS 临时目录 promptforge-bridge-state/<kind>-<实际监听端口>.json（绝不写进 git 仓库目录）。
 */
export function resolveBridgeStateFile(kind, actualPort, overrides = {}) {
  if (overrides.persist === false || process.env.PF_BRIDGE_PERSIST === '0') return null
  const explicit = overrides.stateFile || process.env.PF_BRIDGE_STATE_FILE
  if (explicit) return path.resolve(String(explicit))
  const dir =
    overrides.stateDir || process.env.PF_BRIDGE_STATE_DIR || path.join(os.tmpdir(), 'promptforge-bridge-state')
  const portNum = Number(actualPort)
  const portTag = Number.isInteger(portNum) && portNum > 0 ? String(portNum) : String(overrides.port || 'default')
  return path.join(String(dir), `${kind}-${portTag}.json`)
}

export function readBridgeStateSync(file) {
  if (!file) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 同步原子写 JSON（同目录 .tmp 写完后 rename）：客户端拿到 200 前已落盘，SIGKILL 后不丢最后一条记录 */
export function writeBridgeStateSync(file, data, maxJsonBytes = 8 * 1024 * 1024) {
  if (!file) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const text = JSON.stringify(data)
    if (Buffer.byteLength(text, 'utf8') > maxJsonBytes) return false
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      fs.writeFileSync(tmp, text, 'utf8')
      fs.renameSync(tmp, file)
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {
        /* noop */
      }
    }
    return true
  } catch {
    return false
  }
}

/** 原子写二进制资产（已存在且大小一致时跳过重写）；失败返回 null */
export function writeBridgeAssetSync(assetsDir, name, bytes) {
  if (!assetsDir || !bytes) return null
  try {
    fs.mkdirSync(assetsDir, { recursive: true })
    const target = path.join(assetsDir, name)
    const size = Buffer.byteLength(bytes)
    if (fs.existsSync(target) && fs.statSync(target).size === size) return target
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      fs.writeFileSync(tmp, bytes)
      fs.renameSync(tmp, target)
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {
        /* noop */
      }
    }
    return target
  } catch {
    return null
  }
}

/** 清理资产目录中不在 keepNames 内的旧 .bin 文件（配合任务 TTL/淘汰回收磁盘） */
export function pruneBridgeAssetDirSync(assetsDir, keepNames) {
  if (!assetsDir) return
  try {
    if (!fs.existsSync(assetsDir)) return
    for (const f of fs.readdirSync(assetsDir)) {
      if (!f.endsWith('.bin') || keepNames.has(f)) continue
      try {
        fs.unlinkSync(path.join(assetsDir, f))
      } catch {
        /* noop */
      }
    }
  } catch {
    /* noop */
  }
}
