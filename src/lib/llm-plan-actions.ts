/**
 * C2 Phase 1：LLM 分镜规划的领域动作（配置存取、凭据保管、生成编排、写入项目）。
 *
 * 边界：
 *   - UI 只调用本模块（满足 check-ui-writes：组件内不直接写 DB/设置）；
 *   - Tauri + Windows：API Key 走既有 Rust 安全凭据库（`llm:api-key`，mode=bearer，
 *     绑定 LLM baseUrl 来源），IndexedDB 只保存非敏感配置 { baseUrl, model, timeoutMs }；
 *     请求由 pf_fetch 按 authRefs 注入，前端从不读取/拼回明文；
 *   - 浏览器 / 非 Windows 桌面：API Key 仅保留在当前页面会话内存（llm-key-session.ts），
 *     不写库、不进导出包，刷新即失效；
 *   - 生成结果先返回草稿，只有用户确认后才由 applyLlmPlanDraft 写入镜头/计划。
 */

import { db, getSetting, setSetting } from './db.ts'
import { addShot } from './studio.ts'
import { updatePlanSteps } from './agentplan.ts'
import { validatePlanSteps } from './planmodel.ts'
import {
  HAS_SECRET_VAULT,
  LLM_API_KEY_REF,
  originOfUrl,
  planVaultSecretSave,
  vaultOps,
  vaultStatusMatches,
  type VaultOps,
  type VaultStatus,
} from './secret-vault.ts'
import { clearLlmSessionKey, getLlmSessionKey, setLlmSessionKey } from './llm-key-session.ts'
import {
  DEFAULT_LLM_TIMEOUT_MS,
  LlmPlanError,
  MAX_LLM_TIMEOUT_MS,
  MIN_LLM_TIMEOUT_MS,
  buildPlanPrompt,
  normalizeLlmBaseUrl,
  parseLlmConfig,
  type LlmPlanConfig,
  type LlmPlanDraft,
} from './llm-plan.ts'
import { generateLlmPlan, type LlmChatDeps, type LlmPlanResult } from './llm-client.ts'

const LLM_SETTINGS_KEY = 'studio:llm-plan'

export interface LlmVaultDeps {
  useVault: boolean
  ops: VaultOps
}

export interface LlmSettingsState {
  config: LlmPlanConfig
  /** 本机安全凭据库已有与当前 baseUrl 来源匹配的 API Key（不回显明文） */
  keySaved: boolean
  /** 凭据库存在损坏/无法解密的条目，需用户重新输入 */
  keyBroken: boolean
  /** 当前环境是否启用 Rust 安全凭据库（仅 Tauri + Windows） */
  vault: boolean
  /** 非 vault 环境：本次页面会话内存中是否已有与当前来源匹配的 Key */
  hasSessionKey: boolean
}

export interface SaveLlmSettingsInput {
  baseUrl: string
  model: string
  timeoutMs?: number
  /** 新输入的 API Key：留空 = 保持（vault：若来源变了则删除旧绑定）；仅内存保存，不落库 */
  apiKey?: string
  /** 显式清除已保存/会话内存中的 API Key */
  clearKey?: boolean
}

export interface GenerateLlmPlanOptions {
  brief?: string
  context?: string
  signal?: AbortSignal
  /** 本次输入框新输入的 API Key（vault 路径会先写入 vault，再只用 authRefs） */
  apiKey?: string
}

export interface LlmPlanActionDeps {
  vault?: LlmVaultDeps
  chat?: LlmChatDeps
}

export interface ApplyLlmPlanOptions {
  /** 草稿包含 planSteps 时是否同时更新 Agent 计划步骤（会重置计划进度）；默认 true */
  applySteps?: boolean
}

export interface ApplyLlmPlanResult {
  shotsAdded: number
  stepsUpdated: boolean
}

const defaultVaultDeps: LlmVaultDeps = { useVault: HAS_SECRET_VAULT, ops: vaultOps }
const defaultActionDeps: LlmPlanActionDeps = { vault: defaultVaultDeps }

async function safeVaultStatus(ops: VaultOps, id: string): Promise<VaultStatus | null> {
  try {
    return await ops.status(id)
  } catch {
    return null
  }
}

/** 读取 LLM 配置与密钥状态（密钥本身永不返回给调用方/UI） */
export async function loadLlmSettings(deps: LlmVaultDeps = defaultVaultDeps): Promise<LlmSettingsState> {
  const raw = await getSetting<unknown>(LLM_SETTINGS_KEY, null)
  const config = parseLlmConfig(raw)
  const origin = originOfUrl(config.baseUrl)
  if (deps.useVault) {
    const status = await safeVaultStatus(deps.ops, LLM_API_KEY_REF)
    return {
      config,
      keySaved: vaultStatusMatches(status, origin, 'bearer'),
      keyBroken: status?.broken === true,
      vault: true,
      hasSessionKey: false,
    }
  }
  return {
    config,
    keySaved: false,
    keyBroken: false,
    vault: false,
    hasSessionKey: !!getLlmSessionKey(origin ?? ''),
  }
}

/**
 * 保存非敏感配置与（可选）API Key：
 *   - 输入新 Key → vault 写入/覆盖（绑定 baseUrl 来源），或浏览器会话内存保存；
 *   - 留空 → 保持当前来源的旧 Key；若来源变化且未输入新 Key，删除旧绑定/清理会话 Key（fail-closed）；
 *   - clearKey → 删除；
 *   - IndexedDB 只写 { baseUrl, model, timeoutMs }，任何路径都不存放明文 Key。
 */
export async function saveLlmSettings(
  input: SaveLlmSettingsInput,
  deps: LlmVaultDeps = defaultVaultDeps,
): Promise<LlmSettingsState> {
  const baseUrl = normalizeLlmBaseUrl(input.baseUrl)
  if (!baseUrl) {
    throw new LlmPlanError('config', '接口地址需为合法的 http(s) 地址（例如 https://api.openai.com/v1）')
  }
  const model = (input.model ?? '').trim()
  if (!model) throw new LlmPlanError('config', '模型名称不能为空')
  if (model.length > 120) throw new LlmPlanError('config', '模型名称过长（最多 120 个字符）')
  const timeoutRaw =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_LLM_TIMEOUT_MS
  const timeoutMs = Math.min(MAX_LLM_TIMEOUT_MS, Math.max(MIN_LLM_TIMEOUT_MS, Math.round(timeoutRaw)))
  const apiKey = (input.apiKey ?? '').trim()
  if (apiKey && /[\r\n\0]/.test(apiKey)) throw new LlmPlanError('config', 'API Key 含有非法字符')
  if (apiKey.length > 4096) throw new LlmPlanError('config', 'API Key 过长')
  const origin = originOfUrl(baseUrl)
  if (!origin) throw new LlmPlanError('config', '接口地址无法解析来源')

  if (deps.useVault) {
    const existing = await safeVaultStatus(deps.ops, LLM_API_KEY_REF)
    const plan = planVaultSecretSave({
      mode: 'bearer',
      origin,
      input: apiKey,
      clear: input.clearKey === true,
      existing,
    })
    if (plan.setValue) await deps.ops.set(LLM_API_KEY_REF, plan.setValue, 'bearer', origin)
    else if (plan.remove) await deps.ops.remove(LLM_API_KEY_REF)
    // 桌面安全凭据库路径不使用会话内存
    clearLlmSessionKey()
  } else if (input.clearKey === true) {
    clearLlmSessionKey()
  } else if (apiKey) {
    setLlmSessionKey(origin, apiKey)
  } else if (!getLlmSessionKey(origin)) {
    // 来源变化且未输入新 Key：不把旧会话 Key 带到新主机
    clearLlmSessionKey()
  }

  await setSetting(LLM_SETTINGS_KEY, { baseUrl, model, timeoutMs })
  return loadLlmSettings(deps)
}

/**
 * 生成分镜计划草稿（不写库）：由调用方预览后决定是否 applyLlmPlanDraft。
 * 错误统一为可读中文 LlmPlanError；取消时为 code='canceled'。
 */
export async function generateLlmPlanDraft(
  projectId: string,
  opts: GenerateLlmPlanOptions = {},
  deps: LlmPlanActionDeps = defaultActionDeps,
): Promise<LlmPlanResult> {
  const vaultDeps = deps.vault ?? defaultVaultDeps
  const project = await db.projects.get(projectId)
  if (!project) throw new LlmPlanError('config', '项目不存在或已删除')
  const shots = await db.shots.where('projectId').equals(projectId).sortBy('order')
  const state = await loadLlmSettings(vaultDeps)
  const baseUrl = normalizeLlmBaseUrl(state.config.baseUrl)
  if (!baseUrl) throw new LlmPlanError('config', '接口地址需为合法的 http(s) 地址')
  const origin = originOfUrl(baseUrl)
  if (!origin) throw new LlmPlanError('config', '接口地址无法解析来源')
  const { system, user } = buildPlanPrompt({ project, shots, brief: opts.brief, context: opts.context })

  const typed = (opts.apiKey ?? '').trim()
  if (typed && /[\r\n\0]/.test(typed)) throw new LlmPlanError('config', 'API Key 含有非法字符')
  if (typed.length > 4096) throw new LlmPlanError('config', 'API Key 过长')

  let apiKey: string | undefined
  let authRefs: string[] | undefined
  if (vaultDeps.useVault) {
    if (typed) {
      // 新输入 Key：先写入 Rust vault（绑定来源），之后仅用 authRefs，明文不回传前端头
      await vaultDeps.ops.set(LLM_API_KEY_REF, typed, 'bearer', origin)
      authRefs = [LLM_API_KEY_REF]
    } else if (state.keySaved) {
      authRefs = [LLM_API_KEY_REF]
    } else if (state.keyBroken) {
      throw new LlmPlanError('config', '已保存的 API Key 无法解密，请重新输入并保存')
    }
    // 否则按无 Key 发送（本地免鉴权的 OpenAI 兼容服务）
  } else {
    apiKey = typed || getLlmSessionKey(origin) || undefined
  }

  return generateLlmPlan(
    {
      baseUrl,
      model: state.config.model,
      apiKey,
      authRefs,
      prompt: user,
      system,
      timeoutMs: state.config.timeoutMs,
      signal: opts.signal,
    },
    deps.chat,
  )
}

/**
 * 把预览确认后的草稿写入现有项目：追加镜头（addShot），可选更新 Agent 计划步骤
 * （updatePlanSteps，会重置计划进度）。先更新计划再追加镜头，计划执行中时不会产生半写入镜头。
 */
export async function applyLlmPlanDraft(
  projectId: string,
  draft: LlmPlanDraft,
  opts: ApplyLlmPlanOptions = {},
): Promise<ApplyLlmPlanResult> {
  const project = await db.projects.get(projectId)
  if (!project) throw new Error('项目不存在或已删除')
  if (!draft || !Array.isArray(draft.shots) || !draft.shots.length) throw new Error('没有可写入的镜头')
  const applySteps = opts.applySteps !== false && Array.isArray(draft.steps) && draft.steps.length > 0
  if (applySteps) {
    const steps = draft.steps.map((s) => ({ ...s }))
    const error = validatePlanSteps(steps)
    if (error) throw new Error(`计划步骤无效：${error}`)
    await updatePlanSteps(projectId, steps)
  }
  let shotsAdded = 0
  for (const s of draft.shots) {
    const durationSec = Math.min(60, Math.max(1, Number.isFinite(s.durationSec) ? s.durationSec : 5))
    await addShot(projectId, {
      durationSec,
      camera: s.camera,
      action: s.action,
      dialogue: s.dialogue,
      prompt: s.prompt,
      negative: s.negative,
      status: 'draft',
    })
    shotsAdded++
  }
  return { shotsAdded, stepsUpdated: applySteps }
}
