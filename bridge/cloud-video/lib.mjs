/**
 * 云端视频异步代理桥接的纯逻辑：契约请求 → OpenAI 兼容 /videos 载荷，
 * 以及上游响应解析、错误脱敏、参考尺寸/秒数映射、MIME 魔数。
 *
 * 不含网络/文件，便于直接断言。真正提交、轮询、下载与内存缓存在 server.mjs。
 * 说明：尺寸（1280x720 / 720x1280 / 720x720）与秒数（4|8|12）是参考适配值，
 * 不同账户/厂商的实际可用集合可能不同，可用 PF_CLOUD_VIDEO_SIZE / PF_CLOUD_VIDEO_SECONDS 覆盖。
 */

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_MODEL = 'sora-2'
export const DEFAULT_SECONDS = '8'
export const DEFAULT_ALLOWED_SECONDS = ['4', '8', '12']
export const MAX_PROMPT_CHARS = 4000
/** 生成契约请求体上限（1MB）；桥接不读取片段参考图，仅取 prompt/aspect/durationSec 等字段 */
export const MAX_BODY_BYTES = 1024 * 1024
/** 仅支持片段；关键帧由 server 明确拒绝 */
export const CAPABILITIES = ['clip']
/**
 * 单视频字节硬上限：与前端 OPFS 单资产上限（MAX_ASSET_BYTES=200MB）一致。
 * 桌面端 runner 经 `pf_fetch_stream` 流式落盘到 `<data>/downloads/` 后再分块写入 OPFS（不受 64MB 单响应限制）；
 * 浏览器端仍经 fetch 读入内存，同样受 200MB 上限约束。
 */
export const MAX_VIDEO_BYTES_HARD_LIMIT = 200 * 1024 * 1024
/** 宽高比 → 上游 size 的参考值（实际可用值以账户/厂商为准） */
export const VIDEO_SIZES = Object.freeze({
  landscape: '1280x720',
  portrait: '720x1280',
  square: '720x720',
})
export const DEFAULT_VIDEO_SIZE = VIDEO_SIZES.landscape

/** 归一化上游 base URL：仅 http(s)、无内嵌凭据/查询/片段、去尾斜杠；不合法返回 null */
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

/** 拼接 {base}/videos；base 已带 /videos 后缀时不重复拼接 */
export function videosUrl(baseUrl) {
  const base = normalizeBaseUrl(baseUrl)
  if (!base) throw new Error('上游 base URL 不是合法 http(s) 地址')
  return base.endsWith('/videos') ? base : `${base}/videos`
}

/** 上游视频任务 id 仅允许安全字符（防止拼进 URL 路径时注入/穿越） */
export function isSafeUpstreamId(id) {
  if (typeof id !== 'string') return false
  if (id !== id.trim()) return false
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) return false
  return id !== '.' && id !== '..'
}

function requireSafeUpstreamId(id) {
  if (typeof id === 'string') {
    const trimmed = id.trim()
    if (isSafeUpstreamId(trimmed)) return trimmed
  }
  throw new Error('上游视频 id 不合法（仅允许字母、数字、点、下划线与连字符）')
}

/** {base}/videos/{encodeURIComponent(id)} */
export function videoStatusUrl(baseUrl, id) {
  return `${videosUrl(baseUrl)}/${encodeURIComponent(requireSafeUpstreamId(id))}`
}

/** {base}/videos/{encodeURIComponent(id)}/content */
export function videoContentUrl(baseUrl, id) {
  return `${videoStatusUrl(baseUrl, id)}/content`
}

/** 解析 "16:9" / "4/3" 等宽高比；无法解析返回 null */
export function parseAspectRatio(aspect) {
  if (typeof aspect !== 'string') return null
  const m = aspect.trim().match(/^(\d+(?:\.\d+)?)\s*[:xX/]\s*(\d+(?:\.\d+)?)$/)
  if (!m) return null
  const a = Number(m[1])
  const b = Number(m[2])
  if (!(a > 0) || !(b > 0)) return null
  return a / b
}

/** 校验并归一化视频尺寸 "1280x720"；不合法返回 null */
export function parseVideoSize(raw) {
  if (typeof raw !== 'string') return null
  const m = raw.trim().match(/^(\d{2,5})x(\d{2,5})$/)
  if (!m) return null
  const w = Number(m[1])
  const h = Number(m[2])
  if (!(w > 0 && h > 0 && w <= 8192 && h <= 8192)) return null
  return `${w}x${h}`
}

/**
 * 按宽高比选择上游参考 size：
 *   - 优先显式 params.width / height（均为正数时算宽高比），其次 aspect；
 *   - 横向 → 1280x720，纵向 → 720x1280，接近方形 → 720x720，未知 → 1280x720。
 */
export function aspectToVideoSize(aspect, params) {
  const w = Number(params?.width)
  const h = Number(params?.height)
  let ratio = null
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) ratio = w / h
  else ratio = parseAspectRatio(aspect)
  if (ratio === null) return VIDEO_SIZES.landscape
  if (ratio >= 1.15) return VIDEO_SIZES.landscape
  if (ratio <= 1 / 1.15) return VIDEO_SIZES.portrait
  return VIDEO_SIZES.square
}

/** 解析允许秒数列表（PF_CLOUD_VIDEO_SECONDS）；缺省 4|8|12，非法抛错 */
export function parseAllowedSeconds(raw) {
  if (raw === undefined || raw === null || raw === '') return [...DEFAULT_ALLOWED_SECONDS]
  let parts
  if (Array.isArray(raw)) parts = raw
  else if (typeof raw === 'string' || typeof raw === 'number') parts = String(raw).split(/[,\s]+/)
  else throw new Error('允许时长配置格式不合法')
  const out = []
  for (const p of parts) {
    const s = String(p).trim()
    if (!s) continue
    if (!/^\d{1,3}$/.test(s)) throw new Error(`允许时长「${s}」不是整数秒`)
    const n = Number(s)
    if (!Number.isInteger(n) || n < 1 || n > 120) throw new Error(`允许时长「${s}」超出 1–120 秒范围`)
    const label = String(n)
    if (!out.includes(label)) out.push(label)
  }
  if (!out.length) throw new Error('允许时长列表不能为空')
  out.sort((a, b) => Number(a) - Number(b))
  return out
}

function nearestAllowed(allowed, target) {
  let best = allowed[0]
  let bestDiff = Math.abs(Number(best) - target)
  for (let i = 1; i < allowed.length; i++) {
    const diff = Math.abs(Number(allowed[i]) - target)
    // 距离相同时保留较小秒数（列表已升序，仅严格小于才替换）
    if (diff < bestDiff) {
      best = allowed[i]
      bestDiff = diff
    }
  }
  return best
}

/**
 * 请求时长 → 上游允许秒数（字符串，如 '4'|'8'|'12'）：
 *   - 优先 shot.durationSec，其次 shot.params.seconds；
 *   - 取最近允许值（等距取较小值）；缺省/非法回退 8（或允许列表中最接近 8 的值）。
 */
export function pickVideoSeconds(request, opts = {}) {
  const allowed =
    opts.allowedSeconds !== undefined ? parseAllowedSeconds(opts.allowedSeconds) : [...DEFAULT_ALLOWED_SECONDS]
  const shot = request?.shot && typeof request.shot === 'object' ? request.shot : {}
  const params = shot.params && typeof shot.params === 'object' ? shot.params : {}
  const duration = Number(shot.durationSec)
  const paramSeconds = Number(params.seconds)
  let target = Number(DEFAULT_SECONDS)
  if (Number.isFinite(duration) && duration > 0) target = duration
  else if (Number.isFinite(paramSeconds) && paramSeconds > 0) target = paramSeconds
  return nearestAllowed(allowed, target)
}

export function sizeForRequest(request, opts = {}) {
  const override = parseVideoSize(opts.size)
  if (override) return override
  const params = request?.shot?.params
  return aspectToVideoSize(request?.project?.aspect, params && typeof params === 'object' ? params : undefined)
}

/** 把契约里的风格 / 镜头提示词 / 负向词拼成上游 prompt（风格前缀规则与 ComfyUI / cloud-images 桥接一致） */
export function buildPrompt(request) {
  const project = request?.project && typeof request.project === 'object' ? request.project : {}
  const shot = request?.shot && typeof request.shot === 'object' ? request.shot : {}
  const style = typeof project.style === 'string' ? project.style.trim() : ''
  const promptStr = typeof shot.prompt === 'string' ? shot.prompt.trim() : ''
  const actionStr = typeof shot.action === 'string' ? shot.action.trim() : ''
  const body = promptStr || actionStr
  const withStyle = style && body && !body.startsWith(style) ? `${style}. ${body}` : body
  const negative = typeof shot.negative === 'string' ? shot.negative.trim() : ''
  return negative ? `${withStyle}\n\nNegative prompt: ${negative}` : withStyle
}

/** 校验生成契约请求；返回空串表示合法，否则为可直接回给前端的中文错误 */
export function validateGenerateRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '请求体不是对象'
  if (body.format !== 'prompt-forge-generation-request') return 'format 必须是 prompt-forge-generation-request'
  if (body.version !== 1) return 'version 必须是 1'
  if (body.kind === 'keyframe') return '云端视频代理仅支持片段（clip），不支持关键帧（keyframe）'
  if (body.kind !== 'clip') return 'kind 必须是 clip 或 keyframe'
  if (!body.shot || typeof body.shot !== 'object' || Array.isArray(body.shot)) return '缺少 shot'
  const shot = body.shot
  const promptStr = typeof shot.prompt === 'string' ? shot.prompt.trim() : ''
  const actionStr = typeof shot.action === 'string' ? shot.action.trim() : ''
  if (!promptStr && !actionStr) return '缺少 shot.prompt 或 shot.action'
  const prompt = buildPrompt(body)
  if (prompt.length > MAX_PROMPT_CHARS) return `提示词超过 ${MAX_PROMPT_CHARS} 字符上限`
  return ''
}

/** 构造 OpenAI 兼容视频接口请求体：{ model, prompt, size, seconds }（seconds 为字符串） */
export function buildUpstreamPayload(request, opts = {}) {
  const model = typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : DEFAULT_MODEL
  return {
    model,
    prompt: buildPrompt(request),
    size: sizeForRequest(request, { size: opts.size }),
    seconds: pickVideoSeconds(request, { allowedSeconds: opts.allowedSeconds }),
  }
}

function asObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null
}

const PENDING_STATUSES = new Set(['queued', 'in_progress', 'processing', 'pending'])
const DONE_STATUSES = new Set(['completed', 'succeeded', 'success'])
const ERROR_STATUSES = new Set(['failed', 'cancelled', 'canceled', 'expired'])

/**
 * 解析上游视频任务响应（兼容 OpenAI 风格 { id, status, progress } 与 { data: { id, status } } 等）：
 *   - status: queued|in_progress|processing|pending → pending
 *   - status: completed|succeeded|success → done
 *   - status: failed|cancelled|canceled|expired → error（错误文本脱敏截断）
 *   - 未知形状/状态 → error
 * 返回 { status, upstreamId?, progress?, error? }。
 */
export function parseUpstreamVideo(json, secret = '') {
  const root = asObject(json)
  if (!root) return { status: 'error', error: '上游视频响应不是 JSON 对象' }
  const data = asObject(root.data) ?? (Array.isArray(root.data) ? asObject(root.data[0]) : null)
  const video = asObject(root.video)
  const layers = [root, data, video].filter(Boolean)

  let upstreamId = ''
  for (const layer of layers) {
    if (typeof layer.id === 'string' && isSafeUpstreamId(layer.id.trim())) {
      upstreamId = layer.id.trim()
      break
    }
  }

  let progress
  for (const layer of layers) {
    if (layer.progress === undefined || layer.progress === null || layer.progress === '') continue
    const p = Number(layer.progress)
    if (Number.isFinite(p)) {
      progress = Math.max(0, Math.min(100, Math.round(p)))
      break
    }
  }

  let statusRaw = ''
  for (const layer of layers) {
    const candidate =
      typeof layer.status === 'string' ? layer.status : typeof layer.state === 'string' ? layer.state : ''
    if (candidate.trim()) {
      statusRaw = candidate.trim()
      break
    }
  }
  const base = {}
  if (upstreamId) base.upstreamId = upstreamId
  if (progress !== undefined) base.progress = progress

  if (!statusRaw) {
    return { status: 'error', ...base, error: '上游视频响应缺少 status' }
  }
  const status = statusRaw.toLowerCase()
  if (PENDING_STATUSES.has(status)) return { status: 'pending', ...base }
  if (DONE_STATUSES.has(status)) return { status: 'done', ...base }

  if (ERROR_STATUSES.has(status)) {
    let detail = ''
    for (const layer of layers) {
      const raw = layer.error
      if (typeof raw === 'string' && raw.trim()) {
        detail = raw.trim()
        break
      }
      const errObj = asObject(raw)
      if (errObj && typeof errObj.message === 'string' && errObj.message.trim()) {
        detail = errObj.message.trim()
        break
      }
      if (typeof layer.failure_reason === 'string' && layer.failure_reason.trim()) {
        detail = layer.failure_reason.trim()
        break
      }
      if (typeof layer.message === 'string' && layer.message.trim()) {
        detail = layer.message.trim()
        break
      }
    }
    const clean = detail ? sanitizeText(detail, secret).slice(0, 300) : ''
    return { status: 'error', ...base, error: clean ? `上游视频生成失败：${clean}` : '上游视频生成失败' }
  }

  return {
    status: 'error',
    ...base,
    error: `上游视频状态无法识别：${sanitizeText(statusRaw, secret).slice(0, 100)}`,
  }
}

/** 从上游响应中提取可选计费数值（cost / usage.cost / data.cost 等）；没有合法非负数值返回 undefined */
export function extractUpstreamCost(json) {
  const root = asObject(json)
  if (!root) return undefined
  const data = asObject(root.data) ?? (Array.isArray(root.data) ? asObject(root.data[0]) : null)
  const layers = [
    root,
    data,
    asObject(root.usage),
    asObject(data?.usage),
    asObject(root.billing),
    asObject(root.cost_details),
  ].filter(Boolean)
  for (const layer of layers) {
    for (const key of ['cost', 'total_cost', 'amount']) {
      const v = layer[key]
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
    }
  }
  return undefined
}

/** 脱敏上游错误文本：去掉密钥原文、Bearer 头与常见 sk- 形态，压缩空白 */
export function sanitizeText(value, secret = '') {
  let s = String(value ?? '')
  if (secret && secret.length >= 4) s = s.split(secret).join('***')
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
  s = s.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
  return s.replace(/\s+/g, ' ').trim()
}

/** 把上游非 2xx 映射为可读中文错误（不泄漏密钥；截断到 300 字符） */
export function mapUpstreamError(status, bodyText, apiKey = '') {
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
  if (code === 401 || code === 403) return `上游视频接口鉴权失败（${label}），请检查 PF_CLOUD_VIDEO_API_KEY`
  if (code === 429) return `上游视频接口限流（429），请稍后重试`
  return `上游视频接口返回 ${label}${detail ? `：${detail}` : ''}`
}

/**
 * 上游 HTTP 错误 → 桥接 HTTP 状态（前端 runner 按 isRetryableStatus 决定是否重试）：
 *   - 408 / 429 / 5xx → 502（可重试）
 *   - 其余 4xx → 400（不重试，避免重复提交计费/无效重试）
 */
export function bridgeHttpStatusForUpstream(status) {
  const code = Number(status)
  if (code === 408 || code === 429 || code >= 500) return 502
  return 400
}

/** 按魔数判断视频 MIME：webm / quicktime(ftyp qt) / mp4(ftyp 或常见 box)；未知回退 video/mp4 */
export function mimeFromVideoBytes(value) {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value || [])
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm'
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') {
    const brand = b.toString('ascii', 8, 12).toLowerCase()
    if (brand === 'qt  ') return 'video/quicktime'
    return 'video/mp4'
  }
  if (b.length >= 8) {
    const box = b.toString('ascii', 4, 8).toLowerCase()
    if (['moov', 'mdat', 'wide', 'free', 'skip'].includes(box)) return 'video/mp4'
  }
  if (b.length >= 4 && b.toString('ascii', 0, 4) === 'OggS') return 'video/ogg'
  return 'video/mp4'
}
