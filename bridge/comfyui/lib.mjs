/**
 * ComfyUI 桥接的纯逻辑：契约 → tokens → workflow，以及输出挑选。
 *
 * 不含网络/文件，便于直接断言。真正提交与轮询在 server.mjs。
 */
import { fnv1a32, parseBase64DataUrl } from '../../shared/codec.mjs'

export function parseDataUrl(value) {
  const parsed = parseBase64DataUrl(value)
  return parsed ? { mime: parsed.mime || 'application/octet-stream', base64: parsed.base64 } : null
}

export function aspectSize(aspect) {
  switch (aspect) {
    case '9:16':
      return { width: 576, height: 1024 }
    case '1:1':
      return { width: 768, height: 768 }
    case '4:3':
      return { width: 1024, height: 768 }
    case '21:9':
      return { width: 1024, height: 440 }
    default:
      return { width: 1024, height: 576 }
  }
}

function hashSeed(value) {
  return fnv1a32(value) % 2147483647
}

export function tokensForRequest(request, opts = {}) {
  const { project = {}, shot = {} } = request
  const style = String(project.style || '').trim()
  const body = String(shot.prompt || shot.action || '').trim()
  const prompt = style && !body.startsWith(style) ? `${style}. ${body}` : body
  const { width, height } = aspectSize(project.aspect)
  const duration = Number(shot.durationSec) || 4
  const params = shot.params || {}
  return {
    __PROMPT__: prompt,
    __NEGATIVE__: String(shot.negative || 'blurry, low quality, watermark, text'),
    __WIDTH__: width,
    __HEIGHT__: height,
    __FRAMES__: Math.min(49, Math.max(8, Math.round(duration * 8))),
    __SEED__: hashSeed(String(request.requestId || Date.now())),
    __STEPS__: Number(params.steps) || 25,
    __CFG__: Number(params.cfg) || 7,
    __CHECKPOINT__: opts.checkpoint || 'sd_xl_base_1.0.safetensors',
    __VIDEO_CHECKPOINT__: opts.videoCheckpoint || 'svd_xt_1_1.safetensors',
  }
}

/**
 * 深度替换 workflow 里的 __TOKEN__：
 *   - 整个字符串等于 token → 保留 token 的原始类型（数字仍是数字）；
 *   - 字符串内嵌 token → 转成字符串拼接。
 */
export function applyTokens(value, tokens) {
  if (typeof value === 'string') {
    if (Object.prototype.hasOwnProperty.call(tokens, value)) return tokens[value]
    return value.replace(/__[A-Z0-9_]+__/g, (m) =>
      Object.prototype.hasOwnProperty.call(tokens, m) ? String(tokens[m]) : m,
    )
  }
  if (Array.isArray(value)) return value.map((v) => applyTokens(v, tokens))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = applyTokens(v, tokens)
    return out
  }
  return value
}

const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
}

export function mimeForFile(name) {
  const m = String(name || '').match(/\.([a-z0-9]+)$/i)
  return (m && MIME_BY_EXT[m[1].toLowerCase()]) || 'application/octet-stream'
}

/**
 * 从 ComfyUI history outputs 里挑第一个可用产物。
 * 优先级：gifs（动图/视频）→ videos → images。
 */
export function pickOutput(outputs) {
  if (!outputs || typeof outputs !== 'object') return null
  for (const list of ['gifs', 'videos', 'images']) {
    for (const node of Object.values(outputs)) {
      const items = node && node[list]
      if (Array.isArray(items) && items.length) {
        const item = items[0]
        if (item && item.filename) {
          return {
            filename: item.filename,
            subfolder: item.subfolder || '',
            type: item.type || 'output',
            mime: mimeForFile(item.filename),
          }
        }
      }
    }
  }
  return null
}

/** 把请求里的关键帧 dataUrl 找出来（片段生成用） */
export function findKeyframeAsset(request) {
  const assets = Array.isArray(request.assets) ? request.assets : []
  const asset = assets.find((a) => a.kind === 'keyframe' && a.dataUrl)
  if (!asset) return null
  const parsed = parseDataUrl(asset.dataUrl)
  if (!parsed) return null
  return parsed
}

/* ---------------- 工作流预检 ---------------- */

const CHECKPOINT_NODES = new Set(['CheckpointLoaderSimple', 'ImageOnlyCheckpointLoader', 'CheckpointLoader'])

/**
 * 校验 workflow 与本机 ComfyUI 是否匹配。
 * objectInfo 为空时只做本地结构校验（节点/连线/占位符）。
 */
export function validateWorkflow(workflow, objectInfo, kind) {
  const errors = []
  const warnings = []
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) {
    return { errors: ['workflow 不是对象'], warnings }
  }

  const raw = JSON.stringify(workflow)
  const required = kind === 'clip' ? ['__PROMPT__', '__IMAGE__'] : ['__PROMPT__']
  for (const token of required) {
    if (!raw.includes(token)) warnings.push(`模板缺少 ${token}，对应输入不会被填充`)
  }

  for (const [id, node] of Object.entries(workflow)) {
    const type = node?.class_type
    if (!type) {
      errors.push(`节点 ${id} 缺少 class_type`)
      continue
    }
    const info = objectInfo ? objectInfo[type] : null
    if (objectInfo && !info) {
      errors.push(`节点 ${id} 的类型「${type}」未安装`)
    }
    const inputs = node.inputs || {}
    if (CHECKPOINT_NODES.has(type) && typeof inputs.ckpt_name === 'string' && objectInfo) {
      const options = info?.input?.required?.ckpt_name?.[0]
      if (Array.isArray(options) && !options.includes(inputs.ckpt_name)) {
        errors.push(`节点 ${id} 的 checkpoint「${inputs.ckpt_name}」不在 ComfyUI 列表中`)
      }
    }
    for (const [key, value] of Object.entries(inputs)) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'number') {
        if (!workflow[value[0]]) {
          errors.push(`节点 ${id} 的输入「${key}」指向不存在的节点 ${value[0]}`)
        }
      }
    }
  }

  return { errors, warnings }
}

/** 从 /object_info 里提取可用 checkpoint 列表 */
export function availableCheckpoints(objectInfo) {
  const out = new Set()
  for (const type of CHECKPOINT_NODES) {
    const options = objectInfo?.[type]?.input?.required?.ckpt_name?.[0]
    if (Array.isArray(options)) for (const o of options) if (typeof o === 'string') out.add(o)
  }
  return [...out].sort()
}
