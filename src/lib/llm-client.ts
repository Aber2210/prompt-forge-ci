/**
 * C2 Phase 1：OpenAI 兼容 Chat 规划的客户端（统一走 `httpFetch`）。
 *
 * - 桌面（Tauri）：请求经 Rust `pf_fetch` 发出，无 CORS；API Key 存 Rust vault 时
 *   只传 `authRefs: [LLM_API_KEY_REF]`，由 Rust 按 baseUrl 来源注入 Bearer，前端不接触明文。
 * - 浏览器 / 非 Windows 桌面：`httpFetch` 走全局 fetch（受 CORS 约束），API Key 仅来自
 *   本次会话内存/输入框，直接拼 `Authorization`，不落盘。
 * - 统一支持超时（AbortController）与外部 `AbortSignal` 取消；错误一律转成可读中文
 *   `LlmPlanError`，不打印/不携带密钥明文。
 */

import { allowHostForTrustedEndpoint, httpFetch, readBodyLimited, type FetchLike, type HttpInit } from './http.ts'
import {
  DEFAULT_LLM_TIMEOUT_MS,
  LlmPlanError,
  MAX_LLM_REPLY_BYTES,
  buildChatRequest,
  parseChatCompletion,
  parsePlanResponse,
  type LlmChatMessage,
  type LlmPlanDraft,
  type LlmUsage,
} from './llm-plan.ts'

export interface LlmChatInput {
  baseUrl: string
  model: string
  /** 仅在浏览器/会话内存路径使用；桌面 vault 路径不要传（改用 authRefs） */
  apiKey?: string
  /** 用户提示词 */
  prompt: string
  /** 可选系统提示词（如 buildPlanPrompt().system） */
  system?: string
  timeoutMs?: number
  temperature?: number
  signal?: AbortSignal
  /** 桌面 vault 引用（由 Rust pf_fetch 按 baseUrl 来源注入 Bearer）；与 apiKey 互斥 */
  authRefs?: string[]
}

export interface LlmChatDeps {
  /** 测试/复用注入；默认统一出口 httpFetch */
  fetch?: FetchLike
}

export interface LlmChatResult {
  content: string
  model?: string
  usage?: LlmUsage
}

export interface LlmPlanResult extends LlmChatResult {
  draft: LlmPlanDraft
}

const MIN_CLIENT_TIMEOUT_MS = 100
const MAX_CLIENT_TIMEOUT_MS = 300_000

function clientTimeout(timeoutMs: number | undefined): number {
  const n = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_LLM_TIMEOUT_MS
  return Math.min(MAX_CLIENT_TIMEOUT_MS, Math.max(MIN_CLIENT_TIMEOUT_MS, Math.round(n)))
}

/** 避免上游错误体把密钥回显到 toast/日志 */
function redactSecret(text: string, secret?: string): string {
  const s = (secret ?? '').trim()
  if (!s) return text
  return text.split(s).join('***')
}

function providerDetail(text: string, apiKey?: string): string {
  let raw = text
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const err = parsed?.error
    if (typeof err === 'string') raw = err
    else if (err && typeof err === 'object' && !Array.isArray(err)) {
      const msg = (err as Record<string, unknown>).message
      if (typeof msg === 'string') raw = msg
    } else if (typeof parsed?.message === 'string') {
      raw = parsed.message
    }
  } catch {
    /* 非 JSON 错误体直接截断展示 */
  }
  const clean = redactSecret(raw, apiKey).replace(/\s+/g, ' ').trim()
  return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean
}

function httpError(status: number, text: string, apiKey?: string): LlmPlanError {
  const detail = providerDetail(text, apiKey)
  if (status === 401 || status === 403) {
    return new LlmPlanError('auth', `鉴权失败（${status}），请检查 API Key 是否正确、有权限或已过期`, status)
  }
  if (status === 404) {
    return new LlmPlanError(
      'http',
      `接口地址或模型不存在（404），请检查 Base URL（OpenAI 兼容通常以 /v1 结尾）与模型名${detail ? `：${detail}` : ''}`,
      status,
    )
  }
  if (status === 429) {
    return new LlmPlanError('rate_limit', `请求过于频繁或额度不足（429）${detail ? `：${detail}` : ''}`, status)
  }
  if (status >= 500) {
    return new LlmPlanError('http', `模型服务暂时不可用（${status}）${detail ? `：${detail}` : ''}`, status)
  }
  if (status === 400 || status === 422) {
    return new LlmPlanError('http', `模型服务拒绝了请求（${status}）${detail ? `：${detail}` : ''}`, status)
  }
  return new LlmPlanError('http', `模型服务返回错误 ${status}${detail ? `：${detail}` : ''}`, status)
}

/**
 * 调用 OpenAI 兼容 `/chat/completions`，返回 `choices[0].message.content` 文本。
 * 不重试（避免重复计费）；超时或取消会中断请求（桌面经 pf_abort）。
 */
export async function callLlmChat(input: LlmChatInput, deps: LlmChatDeps = {}): Promise<LlmChatResult> {
  if (!input.prompt || !input.prompt.trim()) throw new LlmPlanError('config', '提示词不能为空')
  const apiKey = (input.apiKey ?? '').trim()
  const authRefs = (input.authRefs ?? []).filter((r) => typeof r === 'string' && r.trim())
  if (apiKey && authRefs.length) {
    throw new LlmPlanError('config', '不能同时使用明文 API Key 与凭据库引用')
  }
  const messages: LlmChatMessage[] = []
  if (input.system?.trim()) messages.push({ role: 'system', content: input.system })
  messages.push({ role: 'user', content: input.prompt })
  const req = buildChatRequest({
    baseUrl: input.baseUrl,
    model: input.model,
    messages,
    // authRefs 路径绝不把明文拼进前端头；由 Rust 按绑定来源注入
    apiKey: authRefs.length ? undefined : apiKey || undefined,
    temperature: input.temperature,
  })
  const timeoutMs = clientTimeout(input.timeoutMs)
  const fetchFn = deps.fetch ?? httpFetch

  if (input.signal?.aborted) throw new LlmPlanError('canceled', '已取消')
  const ctrl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, timeoutMs)
  const onAbort = () => ctrl.abort()
  input.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    // 用户显式配置的 LLM 地址：桌面端登记其主机（允许本机/局域网自建服务），Rust 仍拒绝云元数据地址
    await allowHostForTrustedEndpoint(input.baseUrl)
    const init: HttpInit = {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: ctrl.signal,
    }
    if (authRefs.length) init.authRefs = authRefs
    const res = await fetchFn(req.url, init)
    let text: string
    try {
      text = await readBodyLimited(
        res,
        MAX_LLM_REPLY_BYTES,
        () => new LlmPlanError('response_too_large', '模型响应超过 1MB 上限，请减少目标时长或镜头数后重试'),
      )
    } catch (e) {
      if (e instanceof LlmPlanError) throw e
      throw new LlmPlanError('network', `读取模型响应失败：${redactSecret((e as Error)?.message ?? String(e), apiKey)}`)
    }
    if (!res.ok) throw httpError(res.status, text, apiKey)
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new LlmPlanError(
        'parse',
        '模型服务返回的不是合法 JSON，请确认 Base URL 指向 OpenAI 兼容 /chat/completions 接口',
      )
    }
    return parseChatCompletion(json)
  } catch (e) {
    if (e instanceof LlmPlanError) {
      // 取消优先于超时分类：外部主动取消不提示超时
      if (e.code !== 'canceled' && input.signal?.aborted) throw new LlmPlanError('canceled', '已取消')
      throw e
    }
    if (input.signal?.aborted) throw new LlmPlanError('canceled', '已取消')
    if (timedOut || (e as Error)?.name === 'AbortError') {
      throw new LlmPlanError('timeout', `模型响应超时（${Math.round(timeoutMs / 1000)} 秒），可重试或调大超时`)
    }
    const msg = redactSecret((e as Error)?.message || String(e), apiKey).slice(0, 300)
    throw new LlmPlanError(
      'network',
      `网络请求失败（浏览器直连可能被 CORS 拦截，可改用桌面端或支持 CORS 的中转地址）：${msg}`,
    )
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener('abort', onAbort)
  }
}

/** 调用 Chat 并把模型文本按分镜计划 JSON 解析（容忍 ```json 代码块/前后说明） */
export async function generateLlmPlan(input: LlmChatInput, deps: LlmChatDeps = {}): Promise<LlmPlanResult> {
  const result = await callLlmChat(input, deps)
  const draft = parsePlanResponse(result.content)
  return { ...result, draft }
}
