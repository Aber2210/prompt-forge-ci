/**
 * 云端图像代理桥接的纯逻辑：契约请求 → OpenAI 兼容 /images/generations 载荷，
 * 以及上游响应解析、错误脱敏、下载 URL 白名单。
 *
 * 不含网络/文件，便于直接断言。真正提交与下载在 server.mjs。
 */

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_MODEL = 'gpt-image-1'
export const MAX_PROMPT_CHARS = 4000
/** 生成契约请求体上限（1MB）；桥接不读取参考图，仅取 prompt/aspect 等字段 */
export const MAX_BODY_BYTES = 1024 * 1024
/** 仅支持图像关键帧；片段（clip）由 server 明确拒绝 */
export const CAPABILITIES = ['keyframe']
/** OpenAI 兼容图像接口允许的尺寸集合（gpt-image-1 / dall-e 系列通用） */
export const ALLOWED_SIZES = ['1024x1024', '1024x1536', '1536x1024']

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

/** 拼接 {base}/images/generations；base 已带该后缀时不重复拼接 */
export function imagesGenerationsUrl(baseUrl) {
  const base = normalizeBaseUrl(baseUrl)
  if (!base) throw new Error('上游 base URL 不是合法 http(s) 地址')
  return base.endsWith('/images/generations') ? base : `${base}/images/generations`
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

/**
 * 按宽高比选择上游 size：
 *   - 优先显式 width/height（shot.params），其次 project.aspect；
 *   - 横向 → 1536x1024，纵向 → 1024x1536，接近方形/未知 → 1024x1024。
 */
export function pickImageSize(input = {}) {
  const w = Number(input.width)
  const h = Number(input.height)
  let ratio = null
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) ratio = w / h
  else ratio = parseAspectRatio(input.aspect)
  if (ratio === null) return '1024x1024'
  if (ratio >= 1.15) return '1536x1024'
  if (ratio <= 1 / 1.15) return '1024x1536'
  return '1024x1024'
}

export function sizeForRequest(request) {
  const params = request?.shot?.params
  const width = params && typeof params === 'object' ? params.width : undefined
  const height = params && typeof params === 'object' ? params.height : undefined
  return pickImageSize({ aspect: request?.project?.aspect, width, height })
}

/** 把契约里的风格 / 镜头提示词 / 负向词拼成上游 prompt（风格前缀规则与 ComfyUI 桥接一致） */
export function buildPrompt(request) {
  const project = request?.project && typeof request.project === 'object' ? request.project : {}
  const shot = request?.shot && typeof request.shot === 'object' ? request.shot : {}
  const style = typeof project.style === 'string' ? project.style.trim() : ''
  const rawPrompt = typeof shot.prompt === 'string' ? shot.prompt : typeof shot.action === 'string' ? shot.action : ''
  const body = rawPrompt.trim()
  const withStyle = style && !body.startsWith(style) ? `${style}. ${body}` : body
  const negative = typeof shot.negative === 'string' ? shot.negative.trim() : ''
  return negative ? `${withStyle}\n\nNegative prompt: ${negative}` : withStyle
}

/** 校验生成契约请求；返回空串表示合法，否则为可直接回给前端的中文错误 */
export function validateGenerateRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '请求体不是对象'
  if (body.kind === 'clip') return '云端图像代理仅支持关键帧（keyframe），不支持片段（clip）'
  if (body.kind !== 'keyframe') return 'kind 必须是 keyframe 或 clip'
  if (!body.shot || typeof body.shot !== 'object' || Array.isArray(body.shot)) return '缺少 shot'
  const shot = body.shot
  const raw = typeof shot.prompt === 'string' ? shot.prompt : typeof shot.action === 'string' ? shot.action : ''
  if (!raw.trim()) return '缺少 shot.prompt 或 shot.action'
  const prompt = buildPrompt(body)
  if (prompt.length > MAX_PROMPT_CHARS) return `提示词超过 ${MAX_PROMPT_CHARS} 字符上限`
  return ''
}

/** 构造 OpenAI 兼容图像接口请求体：{ model, prompt, size } */
export function buildUpstreamPayload(request, opts = {}) {
  return {
    model: typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : DEFAULT_MODEL,
    prompt: buildPrompt(request),
    size: sizeForRequest(request),
  }
}

/** 从上游响应中提取第一张图：data[0].b64_json 或 data[0].url；都没有返回 null */
export function extractImageResult(json) {
  const item = json && Array.isArray(json.data) ? json.data[0] : null
  if (!item || typeof item !== 'object') return null
  if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
    return { kind: 'b64', b64: item.b64_json.trim() }
  }
  if (typeof item.url === 'string' && item.url.trim()) {
    return { kind: 'url', url: item.url.trim() }
  }
  return null
}

/** 按魔数判断图片 MIME；未知回退 image/png */
export function mimeFromBytes(value) {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value || [])
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp'
  }
  if (b.length >= 6 && (b.toString('ascii', 0, 6) === 'GIF87a' || b.toString('ascii', 0, 6) === 'GIF89a')) {
    return 'image/gif'
  }
  return 'image/png'
}

/**
 * 下载 URL 白名单：仅允许 http(s)、无内嵌凭据，且主机（含端口）与配置的上游 base URL 完全一致。
 * 前端无法影响该地址；上游返回的 URL 也不能把桥接引向第三方主机（防 SSRF/令牌外泄）。
 */
export function isAllowedDownloadUrl(rawUrl, baseUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false
  let target
  let base
  try {
    target = new URL(rawUrl)
    base = new URL(baseUrl)
  } catch {
    return false
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false
  if (target.username || target.password) return false
  return target.host.toLowerCase() === base.host.toLowerCase()
}

/** 脱敏上游错误文本：去掉密钥原文、Bearer 头与常见 sk- 形态，压缩空白 */
export function sanitizeText(value, secret = '') {
  let s = String(value ?? '')
  if (secret && secret.length >= 4) s = s.split(secret).join('***')
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
  s = s.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
  return s.replace(/\s+/g, ' ').trim()
}

/** 把上游非 2xx 映射为桥接 502 的可读中文错误（不泄漏密钥） */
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
  if (status === 401 || status === 403) return `上游图像接口鉴权失败（${status}），请检查 PF_CLOUD_API_KEY`
  if (status === 429) return `上游图像接口限流（429），请稍后重试`
  return `上游图像接口返回 ${status}${detail ? `：${detail}` : ''}`
}
