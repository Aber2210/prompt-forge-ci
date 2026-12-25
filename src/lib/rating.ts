/**
 * 评分体系纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 覆盖：评分归一化（0-5 整数）、查询表达式解析（rating:>=N / rating:N）、
 *      排序比较器、筛选谓词。
 * 供 search.ts 的 parseQuery / filterPrompts 调用，check-rating.mjs 断言守着。
 */

/** 评分范围 */
export const RATING_MIN = 0
export const RATING_MAX = 5

/**
 * 归一化评分值：钳到 [0,5] 整数；undefined/null/非法 → undefined（未评分）。
 */
export function normalizeRating(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '')) return undefined
  if (typeof v !== 'number' && typeof v !== 'string') return undefined
  const n = Number(v)
  if (!Number.isFinite(n)) return undefined
  const rounded = Math.round(n)
  if (rounded < RATING_MIN) return RATING_MIN
  if (rounded > RATING_MAX) return RATING_MAX
  return rounded
}

/** 评分筛选范围（含端点） */
export interface RatingRange {
  min?: number
  max?: number
}

/**
 * 解析 rating: 查询值 → 筛选范围。
 *   `>=4` → {min:4}；`<=2` → {max:2}；`3` → {min:3,max:3}；`0` → {min:0,max:0}
 * 非法返回 null（调用方丢弃该过滤）。
 */
export function parseRatingExpr(val: string): RatingRange | null {
  const trimmed = val.trim()
  if (!trimmed) return null
  // >=N / <=N / >N / <N
  const op = /^(>=|<=|>|<)\s*(\d+)$/.exec(trimmed)
  if (op) {
    const n = Number(op[2])
    if (n < RATING_MIN || n > RATING_MAX) return null
    switch (op[1]) {
      case '>=':
        return { min: n }
      case '<=':
        return { max: n }
      case '>':
        return { min: n + 1 }
      case '<':
        return { max: n - 1 }
    }
  }
  // N（精确值）
  const exact = /^(\d+)$/.exec(trimmed)
  if (exact) {
    const n = Number(exact[1])
    if (n < RATING_MIN || n > RATING_MAX) return null
    return { min: n, max: n }
  }
  return null
}

/**
 * 评分筛选谓词：rating 取 `p.rating ?? 0`（未评视为 0 分），范围含端点。
 */
export function matchRating(rating: number | undefined, range: RatingRange): boolean {
  const v = rating ?? 0
  if (range.min !== undefined && v < range.min) return false
  if (range.max !== undefined && v > range.max) return false
  return true
}

/**
 * 评分排序比较器（降序：高分在前；升序相反）。
 * 未评分视为 0 分，排最后（降序）/最前（升序）。
 */
export function compareRating(a: number | undefined, b: number | undefined, dir: 'asc' | 'desc'): number {
  const va = a ?? 0
  const vb = b ?? 0
  return (va - vb) * (dir === 'asc' ? 1 : -1)
}
