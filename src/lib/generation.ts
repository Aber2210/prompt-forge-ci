/**
 * 生成请求/响应的纯逻辑：与具体厂商解耦的最小契约。
 *
 * 请求描述"这一镜要什么"，响应只允许三种结果：拿到资产、异步排队、明确失败。
 * 网络、OPFS、DB 写入在 runner.ts；这里保持可在 Node 里直接断言。
 */

import type { ProjectAsset, Shot, VideoProject } from './types.ts'
import { parseBase64DataUrl } from '../../shared/codec.mjs'

export type GenerationKind = 'keyframe' | 'clip'

export interface StudioProvider {
  id: string
  name: string
  endpoint: string
  /**
   * 生成服务令牌。Tauri + Windows：保存在 Rust 安全凭据库（绑定 endpoint 来源、
   * 由 Rust 注入 Bearer）；IndexedDB 与加载结果中恒为 undefined，只用 `hasToken` 表示已保存。
   * 浏览器 / 非 Windows：保持原有明文/密封存储，加载时还原明文。
   */
  token?: string
  /** 仅内存派生：Tauri + Windows 凭据库中已有该 Provider 的令牌 */
  hasToken?: boolean
  /** 仅保存入参使用（不落盘）：显式清除已保存令牌 */
  clearToken?: boolean
  /** 可选健康检查地址；桥接预设指向 /health，用于“测试连接” */
  healthUrl?: string
  timeoutMs: number
  /** 能力列表：决定自动路由时是否可选 */
  capabilities: GenerationKind[]
  /** 来源预设（comfyui / cloud / custom），仅用于 UI 提示 */
  preset?: string
}

export interface GenerationRequest {
  format: 'prompt-forge-generation-request'
  version: 1
  /** 本次运行的唯一 id；同时作为 Idempotency-Key，重试时可被服务端去重 */
  requestId: string
  kind: GenerationKind
  project: {
    id: string
    title: string
    logline: string
    aspect: string
    style: string
    anchors?: VideoProject['anchors']
    assembly?: VideoProject['assembly']
  }
  shot: {
    id: string
    index: number
    durationSec: number
    camera: string
    action: string
    dialogue?: string
    prompt: string
    negative?: string
    params?: Record<string, string | number>
    promptRef?: string
  }
  /** 参考资产：片段生成时带关键帧，关键帧生成时带参考图 */
  assets: { kind: ProjectAsset['kind']; uri: string; mime?: string; dataUrl?: string }[]
}

export type GenerationReply =
  | {
      kind: 'asset'
      url?: string
      base64?: string
      dataUrl?: string
      mime?: string
      cost?: number
      providerRunId?: string
    }
  | { kind: 'pending'; statusUrl: string; pollMs: number; cancelUrl?: string }
  | { kind: 'error'; error: string }

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

function httpUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null
  try {
    const u = new URL(v)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null
  } catch {
    return null
  }
}

export function buildGenerationRequest(input: {
  project: VideoProject
  shot: Shot
  shots: Shot[]
  assets: (Pick<ProjectAsset, 'kind' | 'uri' | 'mime'> & { dataUrl?: string })[]
  kind: GenerationKind
  promptRef?: string
  requestId: string
}): GenerationRequest {
  const ordered = [...input.shots].sort((a, b) => a.order - b.order)
  const index =
    Math.max(
      0,
      ordered.findIndex((s) => s.id === input.shot.id),
    ) + 1
  const refs = input.assets.filter((a) =>
    input.kind === 'clip' ? a.kind === 'keyframe' || a.kind === 'reference' : a.kind === 'reference',
  )
  return {
    format: 'prompt-forge-generation-request',
    version: 1,
    requestId: input.requestId,
    kind: input.kind,
    project: {
      id: input.project.id,
      title: input.project.title,
      logline: input.project.logline,
      aspect: input.project.aspect,
      style: input.project.style,
      anchors: input.project.anchors,
      assembly: input.project.assembly,
    },
    shot: {
      id: input.shot.id,
      index,
      durationSec: input.shot.durationSec,
      camera: input.shot.camera,
      action: input.shot.action,
      dialogue: input.shot.dialogue,
      prompt: input.shot.prompt,
      negative: input.shot.negative,
      params: input.shot.params,
      promptRef: input.promptRef,
    },
    assets: refs.map((a) => ({ kind: a.kind, uri: a.uri, mime: a.mime, dataUrl: a.dataUrl })),
  }
}

/**
 * 哪些 HTTP 状态值得重试：
 *   - 408/425/429：请求超时/过早/限流，通常等一会就好；
 *   - 5xx：服务端临时故障；
 *   - 其余 4xx（400/401/403/404/422）是请求本身的问题，重试只会重复失败。
 */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

/** 解析生成服务响应；任何不认识的形状都归为 error，由 runner 记录到 runs */
export function parseGenerationReply(value: unknown): GenerationReply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'error', error: '响应不是 JSON 对象' }
  }
  const r = value as Record<string, unknown>
  if (r.ok === false) {
    return { kind: 'error', error: str(r.error, 2000) || '生成服务返回失败' }
  }
  const pending = r.pending
  if (pending && typeof pending === 'object' && !Array.isArray(pending)) {
    const p = pending as Record<string, unknown>
    const statusUrl = httpUrl(p.statusUrl)
    if (!statusUrl) return { kind: 'error', error: 'pending.statusUrl 不是 http(s) 地址' }
    const pollMs = Math.min(60_000, Math.max(200, num(p.pollMs) ?? 2000))
    // 可选取消端点：只接受 http(s)，缺失/非法忽略为 undefined（不因此拒绝生成）
    const cancelUrl = httpUrl(p.cancelUrl) ?? undefined
    return { kind: 'pending', statusUrl, pollMs, cancelUrl }
  }
  const asset = r.asset
  if (asset && typeof asset === 'object' && !Array.isArray(asset)) {
    const a = asset as Record<string, unknown>
    const url = httpUrl(a.url)
    const base64 = typeof a.base64 === 'string' ? a.base64 : undefined
    const dataUrl = typeof a.dataUrl === 'string' ? a.dataUrl : undefined
    if (!url && !base64 && !dataUrl) return { kind: 'error', error: 'asset 缺少 url / base64 / dataUrl' }
    return {
      kind: 'asset',
      url: url ?? undefined,
      base64,
      dataUrl,
      mime: str(a.mime, 200) || undefined,
      cost: num(r.cost),
      providerRunId: str(r.providerRunId, 200) || undefined,
    }
  }
  return { kind: 'error', error: '响应缺少 asset 或 pending' }
}

/** Retry-After 解析上限：单次等待不超过 60 秒（避免服务端/异常头导致长时间挂起） */
const MAX_RETRY_AFTER_MS = 60_000

/**
 * 解析 HTTP `Retry-After` 响应头为毫秒等待时长：
 *   - 非负整数秒（如 `2`）→ 秒 × 1000；
 *   - HTTP-date（如 `Wed, 21 Oct 2015 07:28:00 GMT`）→ 与当前时间差（过去时间按 0）；
 *   - 缺失/非法 → undefined；
 *   - 结果夹紧到 [0, 60_000]。
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  if (typeof headerValue !== 'string') return undefined
  const raw = headerValue.trim()
  if (!raw) return undefined
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw) * 1000
    if (!Number.isFinite(ms)) return undefined
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms))
  }
  // 以数字/符号开头的非整数秒串（如 "-1"、"2.5"）不是合法 HTTP-date，避免被 Date.parse 误当成年份
  if (/^[+-]?\d/.test(raw)) return undefined
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return undefined
  const delta = at - now
  if (!Number.isFinite(delta)) return undefined
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, delta))
}

/** 设置里的生成服务配置：只允许 http(s)，超时收敛到 10 秒–10 分钟 */
export function parseProviderConfig(value: unknown): StudioProvider | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const r = value as Record<string, unknown>
  const endpoint = httpUrl(r.endpoint)
  if (!endpoint) return null
  const timeoutMs = Math.min(600_000, Math.max(10_000, num(r.timeoutMs) ?? 120_000))
  const token = str(r.token, 2000)
  const healthUrl = httpUrl(r.healthUrl)
  const caps = Array.isArray(r.capabilities)
    ? [...new Set(r.capabilities.filter((c): c is GenerationKind => c === 'keyframe' || c === 'clip'))]
    : []
  return {
    id: str(r.id, 100) || 'default',
    name: str(r.name, 100) || 'HTTP 生成服务',
    endpoint,
    token: token || undefined,
    healthUrl: healthUrl || undefined,
    timeoutMs,
    // 旧配置没有 capabilities：默认两种都会，保持向后兼容
    capabilities: caps.length ? caps : ['keyframe', 'clip'],
    preset: str(r.preset, 50) || undefined,
  }
}

/** 从 data URL 拆出 mime 与 base64（只接受 base64 形式） */
export function splitDataUrl(dataUrl: string): { mime?: string; base64: string } | null {
  const parsed = parseBase64DataUrl(dataUrl)
  return parsed ? { mime: parsed.mime || undefined, base64: parsed.base64 } : null
}
