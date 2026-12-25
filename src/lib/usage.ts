/**
 * 使用分析纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 覆盖：真·最近使用排序（按 lastUsedAt）、Top N 常用、使用概况聚合。
 */
import type { Prompt } from './types.ts'

export interface UsageEntry {
  id: string
  title: string
  usageCount: number
  lastUsedAt: number
}

export interface UsageSummary {
  /** 总使用次数 */
  totalUses: number
  /** 至少用过一次的条目数 */
  usedCount: number
  /** 条目总数 */
  totalCount: number
  /** 平均使用次数（仅计用过的） */
  avgUses: number
  /** 最常用 Top N（按 usageCount 降序） */
  topUsed: UsageEntry[]
  /** 最近使用 Top N（按 lastUsedAt 降序） */
  recentUsed: UsageEntry[]
}

/** 单条 → UsageEntry（缺 lastUsedAt 视为 0） */
function toEntry(p: Prompt): UsageEntry {
  return { id: p.id, title: p.title ?? '', usageCount: p.usageCount, lastUsedAt: p.lastUsedAt ?? 0 }
}

/** 真·最近使用：按 lastUsedAt 降序，未使用（0/undefined）排最后 */
export function recentPrompts(prompts: Prompt[], limit = 20): Prompt[] {
  return prompts
    .filter((p) => (p.lastUsedAt ?? 0) > 0)
    .slice()
    .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || b.usageCount - a.usageCount)
    .slice(0, limit)
}

/** 最常用：按 usageCount 降序，同次数按 lastUsedAt 降序 */
export function topPrompts(prompts: Prompt[], limit = 10): Prompt[] {
  return prompts
    .filter((p) => p.usageCount > 0)
    .slice()
    .sort((a, b) => b.usageCount - a.usageCount || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
    .slice(0, limit)
}

/** 使用概况聚合 */
export function usageSummary(prompts: Prompt[], limit = 5): UsageSummary {
  const used = prompts.filter((p) => p.usageCount > 0)
  const totalUses = used.reduce((s, p) => s + p.usageCount, 0)
  return {
    totalUses,
    usedCount: used.length,
    totalCount: prompts.length,
    avgUses: used.length ? totalUses / used.length : 0,
    topUsed: topPrompts(prompts, limit).map(toEntry),
    recentUsed: recentPrompts(prompts, limit).map(toEntry),
  }
}
