/**
 * C2 Phase 1：OpenAI 兼容 Chat 规划（LLM 分镜/计划生成）的纯逻辑。
 *
 * 不依赖 DB / 网络 / UI，可在 Node 断言脚本与浏览器测试中直接导入：
 *   - 接口地址归一与请求构造（POST {baseUrl}/chat/completions）；
 *   - 中文规划提示词（要求模型返回严格 JSON：shots 数组）；
 *   - 模型响应解析（容忍 ```json 代码块/前后说明）、字段校验、截断上限；
 *   - 映射到现有 Shot / PlanStep 草稿（与 types.ts / planmodel.ts 对齐）。
 *
 * 密钥不进入请求之外的任何返回值/错误消息；桌面端由 Rust vault 按来源注入，
 * 浏览器端仅在内存中拼 Authorization 头。
 */

import type { PlanSkill, PlanStep, Shot, VideoProject } from './types.ts'
import { validatePlanSteps } from './planmodel.ts'

export type LlmErrorCode =
  'config' | 'parse' | 'auth' | 'rate_limit' | 'http' | 'timeout' | 'canceled' | 'network' | 'response_too_large'

export class LlmPlanError extends Error {
  code: LlmErrorCode
  status?: number

  constructor(code: LlmErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'LlmPlanError'
    this.code = code
    this.status = status
  }
}

export const DEFAULT_LLM_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_LLM_MODEL = 'gpt-4o-mini'
export const DEFAULT_LLM_TIMEOUT_MS = 60_000
export const MIN_LLM_TIMEOUT_MS = 5_000
export const MAX_LLM_TIMEOUT_MS = 180_000

/** 单次 chat 响应体上限（1MB），防止异常/恶意端点把大响应读入内存 */
export const MAX_LLM_REPLY_BYTES = 1024 * 1024
/** 模型返回的文本内容上限（1M 字符），超出直接判解析失败 */
export const MAX_LLM_RESPONSE_CHARS = 1_000_000
/** 单次规划最多采纳的镜头数 */
export const MAX_LLM_PLAN_SHOTS = 24
/** 模型可输出的计划步骤上限 */
const MAX_LLM_PLAN_STEPS = 12
/** 每条规划最多保留的警告条数（避免响应被海量无效项放大） */
const MAX_WARNINGS = 8

export interface LlmPlanConfig {
  baseUrl: string
  model: string
  timeoutMs: number
}

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LlmUsage {
  promptTokens?: number
  completionTokens?: number
}

export interface LlmChatCompletion {
  content: string
  model?: string
  usage?: LlmUsage
}

export interface LlmPlanShotDraft {
  /** 人类可读标题（不写入 Shot；用于预览与 action 兜底） */
  title: string
  durationSec: number
  camera: string
  action: string
  dialogue?: string
  prompt: string
  negative?: string
}

export interface LlmPlanDraft {
  shots: LlmPlanShotDraft[]
  /** 可选的 Agent 计划步骤（来自响应 planSteps；无效时忽略） */
  steps: PlanStep[]
  warnings: string[]
  /** 是否发生过镜头数/字段长度截断 */
  truncated: boolean
}

export interface PlanPromptInput {
  project: VideoProject
  shots?: Shot[]
  brief?: string
  context?: string
}

export interface LlmChatRequestInput {
  baseUrl: string
  model: string
  messages: LlmChatMessage[]
  apiKey?: string
  temperature?: number
  maxOutputTokens?: number
  /** 默认 false：兼容服务可能拒绝 response_format，解析端已容忍代码块 JSON */
  jsonMode?: boolean
}

export interface LlmChatRequest {
  url: string
  headers: Record<string, string>
  body: string
}

export interface LlmChatRequestBody {
  model: string
  messages: LlmChatMessage[]
  temperature: number
  max_tokens?: number
  response_format?: { type: 'json_object' }
}

/** 去掉首尾空白与末尾斜杠；仅接受 http(s)、禁止内嵌 userinfo/查询/片段。非法返回 null */
export function normalizeLlmBaseUrl(raw: string): string | null {
  const s = (raw ?? '').trim()
  if (!s) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`
  try {
    const u = new URL(withScheme)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password) return null
    if (u.search || u.hash) return null
    const path = u.pathname.replace(/\/+$/, '')
    return `${u.protocol}//${u.host}${path}`
  } catch {
    return null
  }
}

/** {baseUrl 归一}/chat/completions；已带 /chat/completions 时不重复拼接 */
export function llmChatCompletionsUrl(baseUrl: string): string | null {
  const base = normalizeLlmBaseUrl(baseUrl)
  if (!base) return null
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`
}

/** 读取存储里的 LLM 配置：逐字段校验/兜底，坏形状回退默认值 */
export function parseLlmConfig(value: unknown): LlmPlanConfig {
  const r = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const normalized = typeof r.baseUrl === 'string' ? normalizeLlmBaseUrl(r.baseUrl) : null
  const modelRaw = typeof r.model === 'string' ? r.model.trim() : ''
  const timeoutRaw =
    typeof r.timeoutMs === 'number' && Number.isFinite(r.timeoutMs) ? r.timeoutMs : DEFAULT_LLM_TIMEOUT_MS
  return {
    baseUrl: normalized ?? DEFAULT_LLM_BASE_URL,
    model: modelRaw ? modelRaw.slice(0, 120) : DEFAULT_LLM_MODEL,
    timeoutMs: Math.min(MAX_LLM_TIMEOUT_MS, Math.max(MIN_LLM_TIMEOUT_MS, Math.round(timeoutRaw))),
  }
}

/** 构造 OpenAI 兼容 Chat Completions 请求（不含网络/超时/凭据库引用） */
export function buildChatRequest(input: LlmChatRequestInput): LlmChatRequest {
  const url = llmChatCompletionsUrl(input.baseUrl)
  if (!url) throw new LlmPlanError('config', '接口地址需为合法的 http(s) 地址（例如 https://api.openai.com/v1）')
  const model = (input.model ?? '').trim()
  if (!model) throw new LlmPlanError('config', '模型名称不能为空')
  if (model.length > 120) throw new LlmPlanError('config', '模型名称过长（最多 120 个字符）')
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    throw new LlmPlanError('config', '请求消息不能为空')
  }
  const messages: LlmChatMessage[] = input.messages.map((m) => ({ role: m.role, content: m.content }))
  if (messages.some((m) => typeof m.content !== 'string' || !m.content.trim())) {
    throw new LlmPlanError('config', '请求消息内容不能为空')
  }
  const key = (input.apiKey ?? '').trim()
  if (/[\r\n\0]/.test(key)) throw new LlmPlanError('config', 'API Key 含有非法字符')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  }
  if (key) headers.authorization = `Bearer ${key}`
  const payload: LlmChatRequestBody = {
    model,
    messages,
    temperature:
      typeof input.temperature === 'number' && Number.isFinite(input.temperature)
        ? Math.min(2, Math.max(0, input.temperature))
        : 0.4,
  }
  if (
    typeof input.maxOutputTokens === 'number' &&
    Number.isFinite(input.maxOutputTokens) &&
    input.maxOutputTokens > 0
  ) {
    payload.max_tokens = Math.min(32_768, Math.round(input.maxOutputTokens))
  }
  if (input.jsonMode) payload.response_format = { type: 'json_object' }
  return { url, headers, body: JSON.stringify(payload) }
}

const clip = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/**
 * 中文规划提示词：要求模型只返回严格 JSON：
 * { "shots": [{ title, durationSec, camera, action, dialogue?, prompt, negative? }] }
 */
export function buildPlanPrompt(input: PlanPromptInput): { system: string; user: string } {
  const p = input.project
  const existing =
    [...(input.shots ?? [])]
      .sort((a, b) => a.order - b.order)
      .slice(0, 40)
      .map((s, i) => {
        const text = clip(s.action || s.prompt, 120)
        return `#${i + 1} ${Number.isFinite(s.durationSec) ? s.durationSec : 5}s ${clip(s.camera, 60) || '—'}｜${text || '（空）'}`
      })
      .join('\n') || '（暂无）'

  const system = [
    '你是一名短片分镜导演与视频提示词工程师。',
    '请根据项目设定，把故事拆成可直接用于 AI 视频生成的连续镜头计划（分镜表）。',
    '只返回一个合法 JSON 对象，不要输出 Markdown 代码块、解释或 JSON 之外的任何文字。JSON 结构必须为：',
    '{"shots":[{"title":"镜头标题","durationSec":5,"camera":"景别/机位/运镜","action":"画面与动作描述","dialogue":"台词或旁白（可省略）","prompt":"用于视频生成模型的完整提示词","negative":"需要避免的元素（可省略）"}]}',
    '要求：',
    '1. shots 为数组，至少 1 个、最多 24 个镜头，按播放顺序排列；每个镜头 3–10 秒，总时长尽量接近目标时长。',
    '2. 每个镜头必须填写非空的 prompt 与 action；camera、durationSec 尽量填写；title 用于人类识别。',
    '3. prompt 写清主体、动作、场景、光线、镜头运动与风格，避免空泛；negative 写不希望出现的元素。',
    '4. 所有镜头保持角色、场景、风格锚点一致；不要引用不存在的素材文件。',
    '5. 默认使用中文；若用户明确要求其他语言则跟随用户。不要输出任何密钥或与任务无关的内容。',
  ].join('\n')

  const lines = [
    `项目标题：${clip(p.title, 120) || '未命名项目'}`,
    `一句话故事：${clip(p.logline, 2000) || '（未填写）'}`,
    `目标时长：${Number.isFinite(p.targetDurationSec) ? p.targetDurationSec : 60} 秒`,
    `画幅：${clip(p.aspect, 20) || '16:9'}`,
    `视觉风格：${clip(p.style, 500) || '（未指定）'}`,
    `角色锚点：${clip(p.anchors?.characters, 800) || '（未指定）'}`,
    `场景锚点：${clip(p.anchors?.scenes, 800) || '（未指定）'}`,
    `风格锚点：${clip(p.anchors?.style, 800) || '（未指定）'}`,
    `已有镜头（仅作风格与连续性参考，不要重复）：\n${existing}`,
  ]
  if (input.brief?.trim()) lines.push(`补充要求：${clip(input.brief, 2000)}`)
  if (input.context?.trim()) lines.push(`上下文：${clip(input.context, 4000)}`)
  lines.push('请输出严格 JSON（只包含 shots 数组）。')
  return { system, user: lines.join('\n') }
}

/** 解析 OpenAI 兼容 chat 响应：取 choices[0].message.content（支持字符串或 text 分块） */
export function parseChatCompletion(value: unknown): LlmChatCompletion {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LlmPlanError('parse', '模型响应不是 JSON 对象')
  }
  const root = value as Record<string, unknown>
  const choices = root.choices
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new LlmPlanError('parse', '模型响应缺少 choices[0]')
  }
  const first = choices[0]
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    throw new LlmPlanError('parse', '模型响应 choices[0] 格式无效')
  }
  const message = (first as Record<string, unknown>).message
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new LlmPlanError('parse', '模型响应缺少 choices[0].message.content')
  }
  const contentRaw = (message as Record<string, unknown>).content
  let content = ''
  if (typeof contentRaw === 'string') {
    content = contentRaw
  } else if (Array.isArray(contentRaw)) {
    content = contentRaw
      .map((part) =>
        part &&
        typeof part === 'object' &&
        !Array.isArray(part) &&
        typeof (part as Record<string, unknown>).text === 'string'
          ? ((part as Record<string, unknown>).text as string)
          : '',
      )
      .join('')
  }
  const trimmed = content.trim()
  if (!trimmed) throw new LlmPlanError('parse', '模型响应缺少 choices[0].message.content')
  const usageRaw = root.usage
  let usage: LlmUsage | undefined
  if (usageRaw && typeof usageRaw === 'object' && !Array.isArray(usageRaw)) {
    const u = usageRaw as Record<string, unknown>
    usage = {
      promptTokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined,
      completionTokens: typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined,
    }
  }
  const modelRaw = root.model
  return {
    content: trimmed,
    model: typeof modelRaw === 'string' && modelRaw.trim() ? modelRaw.trim().slice(0, 120) : undefined,
    usage,
  }
}

interface ClipState {
  truncated: boolean
}

const textField = (v: unknown, max: number, state: ClipState): string => {
  if (typeof v !== 'string') return ''
  const s = v.replaceAll(String.fromCharCode(0), '').replace(/\r\n?/g, '\n').trim()
  if (s.length > max) {
    state.truncated = true
    return s.slice(0, max).trimEnd()
  }
  return s
}

const durationField = (v: unknown): number => {
  const raw = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  const n = Number.isFinite(raw) ? raw : 5
  return Math.min(60, Math.max(1, Math.round(n * 10) / 10))
}

/** 从带说明文字/代码块的模型输出中提取第一个可解析 JSON 值 */
function extractJsonValue(text: string): unknown {
  const raw = text.trim()
  if (!raw) throw new LlmPlanError('parse', '模型返回内容为空')
  const candidates: string[] = []
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence?.[1]?.trim()) candidates.push(fence[1].trim())
  candidates.push(raw)
  const firstObj = raw.indexOf('{')
  const lastObj = raw.lastIndexOf('}')
  if (firstObj >= 0 && lastObj > firstObj) candidates.push(raw.slice(firstObj, lastObj + 1))
  const firstArr = raw.indexOf('[')
  const lastArr = raw.lastIndexOf(']')
  if (firstArr >= 0 && lastArr > firstArr) candidates.push(raw.slice(firstArr, lastArr + 1))
  for (const c of candidates) {
    try {
      return JSON.parse(c)
    } catch {
      /* 尝试下一种提取方式 */
    }
  }
  throw new LlmPlanError('parse', '模型返回的内容不是合法 JSON，请重试或换用更稳定的模型')
}

function safeId(raw: unknown, fallback: string, used: Set<string>): string {
  let id = typeof raw === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(raw) ? raw : fallback
  let n = 1
  while (used.has(id)) {
    id = `${fallback}_${++n}`.slice(0, 40)
  }
  used.add(id)
  return id
}

function mapPlanSteps(raw: unknown, warnings: string[]): PlanStep[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    if (warnings.length < MAX_WARNINGS) warnings.push('planSteps 不是数组，已忽略计划步骤')
    return []
  }
  const allowed: ReadonlySet<string> = new Set<PlanSkill>(['keyframes.generate', 'clips.generate', 'project.snapshot'])
  const used = new Set<string>()
  const steps: PlanStep[] = []
  for (let i = 0; i < raw.length && steps.length < MAX_LLM_PLAN_STEPS; i++) {
    const item = raw[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const r = item as Record<string, unknown>
    const title = typeof r.title === 'string' ? r.title.trim().slice(0, 100) : ''
    if (!title) continue
    const isCheckpoint = r.kind === 'checkpoint' || (r.kind !== 'skill' && typeof r.skill !== 'string')
    if (isCheckpoint) {
      steps.push({ id: safeId(r.id, `chk_${i + 1}`, used), kind: 'checkpoint', title })
      continue
    }
    const skill = typeof r.skill === 'string' && allowed.has(r.skill) ? (r.skill as PlanSkill) : null
    if (!skill) {
      if (warnings.length < MAX_WARNINGS) warnings.push(`第 ${i + 1} 条计划步骤技能无效，已忽略`)
      continue
    }
    const step: PlanStep = { id: safeId(r.id, `step_${i + 1}`, used), kind: 'skill', skill, title }
    if (skill !== 'project.snapshot') step.scope = r.scope === 'all' ? 'all' : 'missing'
    steps.push(step)
  }
  if (!steps.length) return []
  const error = validatePlanSteps(steps)
  if (error) {
    if (warnings.length < MAX_WARNINGS) warnings.push(`计划步骤无效，已忽略：${error}`)
    return []
  }
  return steps
}

/**
 * 解析模型输出的分镜计划文本：
 *   - 容忍 ```json 代码块、前后说明文字、顶层直接数组；
 *   - 顶层对象使用 shots 数组（缺失时兼容 steps 别名作为镜头列表）；
 *   - 可选 planSteps 映射为 PlanStep[]（经 planmodel.validatePlanSteps 校验）；
 *   - 无效字段忽略、超长截断、镜头上限 24；全部无效则抛出可读中文错误。
 */
export function parsePlanResponse(text: string): LlmPlanDraft {
  if (typeof text !== 'string') throw new LlmPlanError('parse', '模型返回内容不是文本')
  if (text.length > MAX_LLM_RESPONSE_CHARS) {
    throw new LlmPlanError('parse', '模型返回内容过长（超过 1M 字符上限），请缩小目标时长或镜头数')
  }
  const parsed = extractJsonValue(text)
  const state: ClipState = { truncated: false }
  const warnings: string[] = []
  let rawShots: unknown[]
  let rawPlanSteps: unknown

  if (Array.isArray(parsed)) {
    rawShots = parsed
  } else if (parsed && typeof parsed === 'object') {
    const root = parsed as Record<string, unknown>
    if (Array.isArray(root.shots)) rawShots = root.shots
    else if (Array.isArray(root.steps)) rawShots = root.steps
    else throw new LlmPlanError('parse', '模型返回 JSON 缺少 shots 数组')
    rawPlanSteps = root.planSteps
  } else {
    throw new LlmPlanError('parse', '模型返回 JSON 不是对象或数组')
  }

  if (rawShots.length > MAX_LLM_PLAN_SHOTS) {
    state.truncated = true
    if (warnings.length < MAX_WARNINGS)
      warnings.push(`镜头数超过 ${MAX_LLM_PLAN_SHOTS}，仅保留前 ${MAX_LLM_PLAN_SHOTS} 条`)
  }
  const shots: LlmPlanShotDraft[] = []
  for (const item of rawShots.slice(0, MAX_LLM_PLAN_SHOTS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      if (warnings.length < MAX_WARNINGS) warnings.push('存在不是对象的镜头条目，已忽略')
      continue
    }
    const r = item as Record<string, unknown>
    const title = textField(r.title, 80, state) || `镜头 ${shots.length + 1}`
    const promptRaw = textField(r.prompt, 4000, state)
    const actionRaw = textField(r.action, 1000, state)
    if (!promptRaw && !actionRaw) {
      if (warnings.length < MAX_WARNINGS) warnings.push(`镜头「${title}」缺少 prompt/action，已忽略`)
      continue
    }
    const prompt = promptRaw || actionRaw
    const action = actionRaw || prompt.slice(0, 1000)
    const camera = textField(r.camera, 200, state)
    const dialogue = textField(r.dialogue, 1000, state)
    const negative = textField(r.negative, 1000, state)
    const shot: LlmPlanShotDraft = {
      title,
      durationSec: durationField(r.durationSec),
      camera,
      action,
      prompt,
    }
    if (dialogue) shot.dialogue = dialogue
    if (negative) shot.negative = negative
    shots.push(shot)
  }
  if (!shots.length) {
    throw new LlmPlanError('parse', '模型没有返回可用的分镜（需要至少一条包含 prompt 或 action 的镜头）')
  }
  if (state.truncated && warnings.length < MAX_WARNINGS) {
    warnings.push('部分字段或镜头数量超过上限，已自动截断')
  }
  const steps = mapPlanSteps(rawPlanSteps, warnings)
  return { shots, steps, warnings, truncated: state.truncated }
}
