/**
 * 数据完整性纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 覆盖：contentHash 校验（哈希与标题/正文/负向词/多轮消息是否一致）、修复计划、
 *      外部数据归一化（同步/备份导入时强制重算或校验 hash）。
 *
 * 背景：contentHash 是 128 位 cyrb128 指纹（历史实现为 32 位 djb2，见 utils.hashString），用于跨源导入去重。旧算法只算 title/content，
 *   导致「同标题同正文、messages 不同」的两条 chat 指纹相同；坏 hash 会污染
 *   byHash 索引，导致误判重复或漏判重复。
 */
import type { Prompt } from './types.ts'
// 带扩展名：Node --experimental-strip-types 直接跑断言时解析不了无扩展相对导入
import { promptHashOf } from './utils.ts'

/** 哈希字段形状检查：必须是非空字符串 */
export function isHashShape(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}

/** 校验单条 contentHash 是否与参与指纹的字段一致 */
export function verifyPromptHash(
  p: Pick<Prompt, 'title' | 'content' | 'negative' | 'messages' | 'contentHash'>,
): boolean {
  return p.contentHash === promptHashOf(p)
}

export interface HashRepair {
  id: string
  oldHash: string
  newHash: string
}

/**
 * 全库哈希修复计划：找出 hash 失配的条目并给出正确值。
 * 只列失配项，不动数据——调用方决定何时落库。
 */
export function planHashRepair(
  prompts: Pick<Prompt, 'id' | 'title' | 'content' | 'negative' | 'messages' | 'contentHash'>[],
): HashRepair[] {
  const out: HashRepair[] = []
  for (const p of prompts) {
    if (verifyPromptHash(p)) continue
    out.push({ id: p.id, oldHash: p.contentHash ?? '', newHash: promptHashOf(p) })
  }
  return out
}

/**
 * 外部数据归一化：同步/备份导入时对 prompt 的 contentHash 做校验。
 * - hash 缺失或类型错误 → 重算补齐（不拒收，内容本身可信即可）
 * - hash 存在但与内容不符 → 重算修正（远端可能被截断/篡改，以本地计算为准）
 * 返回修正后的副本 + 是否发生变更。
 */
export function normalizeIncomingPrompt<
  T extends {
    title?: unknown
    content?: unknown
    negative?: unknown
    messages?: unknown
    contentHash?: unknown
  },
>(raw: T): { prompt: T & { contentHash: string }; fixed: boolean } {
  const title = typeof raw.title === 'string' ? raw.title : String(raw.title ?? '')
  const content = typeof raw.content === 'string' ? raw.content : String(raw.content ?? '')
  const negative = typeof raw.negative === 'string' ? raw.negative : ''
  // messages 参与指纹：远端可能带来「同标题同正文、多轮内容不同」的 chat，
  // 不纳入就会把它们算成同一条。这里做最小形状归一，与 parseSyncBundleDetailed 的口径一致。
  const messages = Array.isArray(raw.messages)
    ? raw.messages
        .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
        .map((m) => ({ role: String(m.role ?? 'user'), content: String(m.content ?? '') }))
    : undefined
  const expected = promptHashOf({ title, content, negative, messages })
  const current = raw.contentHash
  const fixed = !isHashShape(current) || current !== expected
  return {
    prompt: { ...raw, title, content, contentHash: expected } as T & { contentHash: string },
    fixed,
  }
}

/**
 * 批量归一化：返回修正后的数组 + 修正条数。
 * 供 parseSyncBundleDetailed / restoreSnapshot 调用。
 */
export function normalizeIncomingPrompts<T extends { title?: unknown; content?: unknown; contentHash?: unknown }>(
  raws: T[],
): { prompts: (T & { contentHash: string })[]; fixedCount: number } {
  let fixedCount = 0
  const prompts = raws.map((r) => {
    const { prompt, fixed } = normalizeIncomingPrompt(r)
    if (fixed) fixedCount++
    return prompt
  })
  return { prompts, fixedCount }
}
