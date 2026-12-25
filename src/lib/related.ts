/**
 * 条目关联推荐纯逻辑（不开浏览器、零 DB / 索引依赖）
 *
 * 评分 = 标签 Jaccard × 0.5 + 词重合 Jaccard × 0.35 + 同类型加分 × 0.15
 * 只在 active 条目间比较；排除自身；按得分降序取前 N。
 */
import type { Prompt } from './types.ts'
import { promptSearchText, tokenSet } from './search-text.ts'

export interface RelatedItem {
  id: string
  /** 综合得分 [0, 1] */
  score: number
  /** 标签 Jaccard [0, 1] */
  tagScore: number
  /** 词重合 Jaccard [0, 1] */
  wordScore: number
  /** 同类型 = 1，否则 0 */
  typeBonus: number
}

function tagSet(p: Prompt): Set<string> {
  return new Set((p.tags ?? []).map((t) => t.toLowerCase()))
}

// 按对象身份缓存分词/标签集合：列表更新使用不可变对象，旧对象可被 GC 回收；
// 避免每次相关推荐对全量候选重复分词（target 与候选均受益）。
const wordsCache = new WeakMap<Prompt, Set<string>>()
const tagCache = new WeakMap<Prompt, Set<string>>()
function promptWords(p: Prompt): Set<string> {
  let w = wordsCache.get(p)
  if (!w) {
    w = tokenSet(promptSearchText(p))
    wordsCache.set(p, w)
  }
  return w
}
function promptTags(p: Prompt): Set<string> {
  let t = tagCache.get(p)
  if (!t) {
    t = tagSet(p)
    tagCache.set(p, t)
  }
  return t
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

/**
 * 为 target 从 candidates 中找出最相似的条目。
 * 纯函数，check-related.mjs 有断言守着。
 */
export function relatedPrompts(target: Prompt, candidates: Prompt[], limit = 5): RelatedItem[] {
  const tTags = promptTags(target)
  const tWords = promptWords(target)
  const out: RelatedItem[] = []

  for (const c of candidates) {
    if (c.id === target.id) continue
    if (c.status !== 'active') continue

    const tagScore = jaccard(tTags, promptTags(c))
    const wordScore = jaccard(tWords, promptWords(c))
    const typeBonus = c.type === target.type ? 1 : 0
    const score = tagScore * 0.5 + wordScore * 0.35 + typeBonus * 0.15

    if (score <= 0) continue
    out.push({ id: c.id, score, tagScore, wordScore, typeBonus })
  }

  out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  return out.slice(0, limit)
}
