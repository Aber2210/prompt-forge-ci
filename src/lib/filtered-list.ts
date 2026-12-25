import { createFilterContext, parseQuery, type FilterContext, type FilterOptions } from './search.ts'
import type { Prompt } from './types.ts'

export interface FilteredListCache {
  opts: FilterOptions
  prompts: Prompt[]
  idxVersion: number
  list: Prompt[]
  ctx: FilterContext
  /** prompts 数组内的原始次序（稳定排序同键时的隐式并列规则） */
  order: Map<string, number>
}

function build(opts: FilterOptions, prompts: Prompt[], idxVersion: number): FilteredListCache {
  const ctx = createFilterContext(opts)
  const order = new Map<string, number>()
  for (let i = 0; i < prompts.length; i++) order.set(prompts[i].id, i)
  return { opts, prompts, idxVersion, list: prompts.filter(ctx.matches).sort(ctx.compare), ctx, order }
}

/** 数组长度相同且仅一个位置对象引用变化时返回该下标；否则返回 null（增删/多条变化） */
function singleChangedIndex(a: Prompt[], b: Prompt[]): number | null {
  if (a.length !== b.length) return null
  let idx = -1
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      if (idx !== -1) return null
      idx = i
    }
  }
  return idx === -1 ? null : idx
}

/**
 * 增量维护列表派生结果（P-05）：
 * - 过滤/排序条件变化、条目增删、多条变化或查询含搜索词时整表重算；
 * - 仅单条编辑（自动保存/收藏切换等，数组长度不变且仅一个元素引用变化）且查询不含搜索词时，
 *   只重新判断该条谓词并二分插入既有有序列表，避免每次保存对全库 O(N log N) 重排。
 */
export function updateFilteredList(
  prev: FilteredListCache | null,
  prompts: Prompt[],
  opts: FilterOptions,
  idxVersion: number,
): FilteredListCache {
  if (!prev || prev.opts !== opts) return build(opts, prompts, idxVersion)

  const hasSearchTerms = parseQuery(opts.query).termGroups.length !== 0
  if (hasSearchTerms) {
    // 搜索分数来自索引，内容编辑与索引重建都会改变命中/相关性排序：维持整表重算
    if (prev.prompts === prompts && prev.idxVersion === idxVersion) return prev
    return build(opts, prompts, idxVersion)
  }
  if (prev.prompts === prompts) {
    // 纯过滤/排序结果与搜索索引版本无关
    return prev.idxVersion === idxVersion ? prev : { ...prev, idxVersion }
  }

  const changed = singleChangedIndex(prev.prompts, prompts)
  if (changed === null) return build(opts, prompts, idxVersion)
  const oldP = prev.prompts[changed]
  const newP = prompts[changed]
  if (!oldP || !newP || oldP === newP || oldP.id !== newP.id) return build(opts, prompts, idxVersion)

  const matchOld = prev.ctx.matches(oldP)
  const matchNew = prev.ctx.matches(newP)
  if (!matchOld && !matchNew) return { ...prev, prompts, idxVersion }

  let list = prev.list
  if (matchOld) {
    const removedAt = list.indexOf(oldP)
    if (removedAt === -1) return build(opts, prompts, idxVersion)
    if (!matchNew) {
      const next = list.slice()
      next.splice(removedAt, 1)
      return { ...prev, prompts, idxVersion, list: next }
    }
    // 仍在列表中：先摘除旧条目，再按当前比较器插入新条目（键可能变化：updatedAt/title/pinned 等）
    const next = list.slice()
    next.splice(removedAt, 1)
    list = next
  }

  // 与稳定排序等价的完整总序：比较器同键时按 prompts 原始次序（数组内下标未变）
  const indexOf = (p: Prompt) => prev.order.get(p.id) ?? Number.MAX_SAFE_INTEGER
  const compareFull = (a: Prompt, b: Prompt) => {
    const c = prev.ctx.compare(a, b)
    return c !== 0 ? c : indexOf(a) - indexOf(b)
  }
  // 二分插入：找到首个大于 newP 的位置（同键按原始次序排在其后）
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (compareFull(list[mid], newP) <= 0) lo = mid + 1
    else hi = mid
  }
  const next = list.slice()
  next.splice(lo, 0, newP)
  return { ...prev, prompts, idxVersion, list: next }
}
