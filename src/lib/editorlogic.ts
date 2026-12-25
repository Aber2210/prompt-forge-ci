/**
 * 编辑器纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 覆盖：草稿 flush 调度、变量提取（含 messages/negative）、出现次数计数、
 * 参数键重命名防碰撞、变量元数据合并。
 *
 * 所有函数纯输入输出，可脱离 React/DB 做 Node 断言。
 */

import type { PromptMessage, PromptVariable } from './types.ts'
import { extractVariables } from './utils.ts'
import { variableRegex } from './template.ts'

/* ---------------- 草稿 flush 调度 ---------------- */

export interface FlushState {
  /** 是否有待落库的脏草稿 */
  dirty: boolean
  /** 脏草稿开始时间（毫秒），null 表示无脏草稿 */
  dirtySince: number | null
}

export interface FlushDecision {
  /** 是否应立即保存 */
  shouldSave: boolean
  /** 延迟保存的毫秒数（0 = 立即） */
  delay: number
}

/**
 * 计算 flush 策略：
 * - 不脏 → 不保存
 * - 脏 + 首次 → 立即记录 dirtySince，延迟 1400ms（防抖）
 * - 脏 + 已等 ≥5000ms → 立即保存（maxWait）
 * - 脏 + 未到 maxWait → 延迟 min(1400, 5000-waited)
 *
 * 切换条目前调用方应直接 save()（本函数仅用于定时器决策）。
 */
export function flushPolicy(state: FlushState, now: number): FlushDecision {
  if (!state.dirty || state.dirtySince == null) return { shouldSave: false, delay: 0 }
  const waited = now - state.dirtySince
  if (waited >= 5000) return { shouldSave: true, delay: 0 }
  return { shouldSave: false, delay: Math.max(0, Math.min(1400, 5000 - waited)) }
}

/* ---------------- 变量提取（含 messages） ---------------- */

/** 从正文 + 负向 + 多轮消息中提取变量（与 collectRunFields 口径一致） */
export function collectDraftVariables(
  content: string,
  messages?: PromptMessage[],
  negative?: string,
): PromptVariable[] {
  const seen = new Map<string, PromptVariable>()
  const addFrom = (text: string) => {
    for (const m of extractVariableNames(text)) {
      if (!seen.has(m)) seen.set(m, { name: m, label: '', value: '', required: undefined })
    }
  }
  addFrom(content ?? '')
  addFrom(negative ?? '')
  if (messages) for (const msg of messages) addFrom(msg.content ?? '')
  return [...seen.values()]
}

/** 提取文本中的变量名（委托 utils.extractVariables 单一实现） */
export function extractVariableNames(text: string): string[] {
  return extractVariables(text).map((v) => v.name)
}

/* ---------------- 变量出现次数 ---------------- */

/**
 * 统计变量在文本中作为占位符的出现次数。
 * 只统计 `{{name}}` / `{name}` 形态，不统计裸名子串——
 * 变量名 `a` 不应命中正文里每个字母 a。
 *
 * 支持分段计数（数组形式）：每段独立正则求和，避免跨段拼接出假占位符。
 * 例：`['{{tem', 'plate}}']` 计 `template` → 0（而非拼接后误计 1）。
 */
export function countVariableOccurrences(text: string | string[], name: string): number {
  if (!name) return 0
  const re = variableRegex(name)
  const texts = Array.isArray(text) ? text : [text]
  return texts.reduce((sum, t) => sum + (t.match(re) ?? []).length, 0)
}

/* ---------------- 可编辑字段白名单（stale patch 防护） ---------------- */

import { DIRTY_FIELDS, DIRTY_JSON_FIELDS } from './utils.ts'
import type { Prompt } from './types.ts'

/**
 * 从草稿中提取可持久化的 patch（纯函数，Node 可断言）。
 *
 * 白名单 = DIRTY_FIELDS + DIRTY_JSON_FIELDS。
 * 排除 favorite/pinned/status/usageCount/lastUsedAt 等非编辑字段——
 * 整份草稿当 patch 传入会用挂载时快照覆盖并发更新（点收藏/归档后自动保存会撤销操作）。
 */
export function pickEditablePatch(draft: Record<string, unknown> | Prompt): Record<string, unknown> {
  const allowed = new Set<string>([...DIRTY_FIELDS, ...DIRTY_JSON_FIELDS])
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(draft as Record<string, unknown>)) {
    if (allowed.has(k)) out[k] = v
  }
  return out
}

/* ---------------- 参数键重命名编辑会话 ---------------- */

export interface RenameSession {
  /** 正在编辑的原始键名（null = 未在编辑） */
  editingKey: string | null
  /** 本地编辑值（允许临时碰撞/空值，blur/Enter 时才校验） */
  draft: string
}

/** 开始编辑某个键名 */
export function beginRename(key: string): RenameSession {
  return { editingKey: key, draft: key }
}

/** 更新编辑中的键名（不校验，允许临时碰撞/空值） */
export function editRename(s: RenameSession, next: string): RenameSession {
  return { ...s, draft: next }
}

/** 提交编辑（blur/Enter 时调用）：校验碰撞/空值，返回新 map 或拒绝 */
export function commitRename(
  s: RenameSession,
  map: Record<string, string | number>,
): { map: Record<string, string | number>; ok: boolean; error?: string; session: RenameSession } {
  if (s.editingKey === null) return { map, ok: false, error: 'not-editing', session: s }
  const result = renameParamKey(map, s.editingKey, s.draft)
  return { map: result.map, ok: result.ok, error: result.error, session: { editingKey: null, draft: '' } }
}

/** 取消编辑（Escape 时调用） */
export function cancelRename(): RenameSession {
  return { editingKey: null, draft: '' }
}

/* ---------------- 参数键重命名 ---------------- */

export interface RenameResult {
  map: Record<string, string | number>
  ok: boolean
  error?: string
}

/**
 * 重命名参数键，防碰撞：
 * - 目标键已存在且 ≠ 旧键 → 拒绝（返回原 map + error）
 * - 新键为空/纯空白 → 拒绝
 * - 旧键不存在 → 拒绝
 * - 合法 → 返回新 map
 */
export function renameParamKey(map: Record<string, string | number>, oldKey: string, newKey: string): RenameResult {
  const clean = (newKey ?? '').trim()
  if (!clean) return { map, ok: false, error: '键名不能为空' }
  if (clean === oldKey) return { map, ok: true }
  if (!(oldKey in map)) return { map, ok: false, error: '原键不存在' }
  if (clean in map) return { map, ok: false, error: `键名「${clean}」已存在` }
  const next: Record<string, string | number> = {}
  for (const [k, v] of Object.entries(map)) {
    next[k === oldKey ? clean : k] = v
  }
  return { map: next, ok: true }
}

/**
 * 生成不碰撞的新参数键名。
 * 从 param1 开始递增，跳过已存在的键名。
 */
export function nextParamKey(map: Record<string, unknown>): string {
  let i = 1
  while (`param${i}` in map) i++
  return `param${i}`
}

/**
 * 变量元数据合并（唯一权威规则，供 updatePrompt/createPrompt/restoreVersion 共用）。
 *
 * 规则：
 * 1. 从全部文本（content + negative + messages）提取当前存在的变量名集合
 * 2. 对每个检测到的变量，元数据优先级：patchVars > curVars > 空
 * 3. 不在文本中出现的旧变量元数据被摘除（防止脏循环）
 *
 * @param curVars 当前已保存的变量元数据（DB 旧值）
 * @param patchVars 本次补丁中的变量元数据（用户编辑的 label/required/value）
 * @param texts 全量文本源（content, negative, ...messages）
 */
export function mergeVariables(
  curVars: PromptVariable[] | undefined,
  patchVars: PromptVariable[] | undefined,
  texts: string[],
): PromptVariable[] {
  const curMap = new Map((curVars ?? []).map((v) => [v.name, v]))
  const patchMap = new Map((patchVars ?? []).map((v) => [v.name, v]))
  const detected = extractVariableNames(texts.join('\n'))
  return detected.map((name) => {
    const fromPatch = patchMap.get(name)
    if (fromPatch) return fromPatch
    const fromCur = curMap.get(name)
    if (fromCur) return fromCur
    return { name, label: '', value: '', required: undefined }
  })
}
