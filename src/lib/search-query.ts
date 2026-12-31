/**
 * 查询语法解析（纯函数）：中文友好分词、过滤键解析、日期表达式与类型标签。
 * 从 search.ts 拆出，供过滤引擎、自动补全与 Node 断言脚本共用。
 */
import { PROMPT_TYPES } from './prompt-meta.ts'
import type { PromptType } from './types.ts'
import { parseRatingExpr, type RatingRange } from './rating.ts'

/* ---------------- 中文友好分词 ---------------- */

const CJK_RUN = /[㐀-䶿一-鿿぀-ヿ가-힯]+/g

export function tokenize(text: string): string[] {
  if (!text) return []
  const lower = text.toLowerCase()
  const tokens: string[] = []

  // 拉丁 / 数字 / 常见符号词
  const latin = lower.match(/[a-z0-9_#+.-]+/g)
  if (latin) tokens.push(...latin)

  // CJK：单字 + 二元切分，兼顾召回与精度
  const runs = lower.match(CJK_RUN)
  if (runs) {
    for (const run of runs) {
      for (let i = 0; i < run.length; i++) {
        tokens.push(run[i])
        if (i + 1 < run.length) tokens.push(run.slice(i, i + 2))
      }
    }
  }
  return tokens
}

/* ---------------- 查询语法解析 ---------------- */

export interface ParsedQuery {
  text: string
  terms: string[]
  tags: string[]
  types: PromptType[]
  groups: string[]
  sources: string[]
  notTerms: string[]
  /** 引号精确短语（小写归一）：要求连续子串按词序命中，而非仅分词 AND */
  phrases: string[]
  favOnly: boolean
  archivedOnly: boolean
  hasVar: boolean
  pinnedOnly: boolean
  /** 最少使用次数：used:>=5 → 5；used:3 → 3 */
  usageMin?: number
  /** 从未使用：is:unused */
  unusedOnly: boolean
  /**
   * OR 组：组内任一命中、组间全部命中（AND）。
   * `a OR b c` → [[a,b],[c]] = (a OR b) AND c；无 OR 时每组一词（等价全 AND）。
   */
  termGroups: string[][]
  /** updatedAt 上界（毫秒，不含）：before:2026-01-01 = 1 月 1 日 0 点之前 */
  before?: number
  /** updatedAt 下界（毫秒，含）：after:2026-01-01 = 1 月 1 日 0 点起 */
  after?: number
  /** 评分筛选范围：rating:>=4 → {min:4}；rating:0 → {min:0,max:0}（未评） */
  ratingRange?: RatingRange
}

export const KNOWN_TYPES: PromptType[] = ['text', 'chat', 'image', 'video', 'audio', 'structured', 'code', 'agent']

/**
 * 日期过滤值解析（纯函数，now 供相对值锚定）：
 *   YYYY-MM-DD → 当天 0 点（本地）；7d/2w/3m → now 往前推 7 天/2 周/3 个月（30 天/月）。
 * 非法返回 null（调用方丢弃该过滤而非当关键词搜）。
 */
export function parseDateVal(val: string, now: number): number | null {
  const abs = /^(\d{4})-(\d{2})-(\d{2})$/.exec(val)
  if (abs) {
    const y = Number(abs[1])
    const mo = Number(abs[2])
    const d = Number(abs[3])
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
    // 先用闰年 2000 构造避免 2/29 在 setFullYear 前因 1900 非闰年溢出；setFullYear(y, m, d) 直接按目标年历（含公元 0–99 年）计算（M-078）
    const dt = new Date(2000, mo - 1, d)
    dt.setFullYear(y, mo - 1, d)
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null
    return dt.getTime()
  }
  const rel = /^(\d+)([dwm])$/.exec(val)
  if (rel) {
    const n = Number(rel[1])
    const unit = rel[2] === 'd' ? 86_400_000 : rel[2] === 'w' ? 7 * 86_400_000 : 30 * 86_400_000
    return now - n * unit
  }
  return null
}

export function parseQuery(raw: string, now = Date.now()): ParsedQuery {
  const q: ParsedQuery = {
    text: '',
    terms: [],
    tags: [],
    types: [],
    groups: [],
    sources: [],
    notTerms: [],
    phrases: [],
    favOnly: false,
    archivedOnly: false,
    hasVar: false,
    pinnedOnly: false,
    unusedOnly: false,
    termGroups: [],
  }
  if (!raw || !raw.trim()) return q

  const rest: string[] = []
  // 优先匹配 -"排除短语" 与 "精确短语"，再匹配普通非空白 token（避免 -"foo bar" 被空格切碎产生引号碎片 F-23）
  const re = /-"([^"]*)"|"([^"]*)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    if (m[1] !== undefined) {
      const negPhrase = m[1].trim().toLowerCase()
      if (negPhrase) q.notTerms.push(negPhrase)
      continue
    }
    const token = m[2] !== undefined ? m[2] : m[3]
    if (!token) continue
    if (m[2] !== undefined && !token.includes(':') && !token.startsWith('#')) {
      const phraseNorm = token.trim().toLowerCase()
      if (phraseNorm) q.phrases.push(phraseNorm)
    }

    const colon = token.indexOf(':')
    if (colon > 0) {
      const key = token.slice(0, colon).toLowerCase()
      const val = token.slice(colon + 1)
      if (val) {
        if (key === 'tag' || key === '标签' || key === '#') {
          q.tags.push(val.toLowerCase())
          continue
        }
        if (key === 'type' || key === '类型') {
          const t = val.toLowerCase()
          if (KNOWN_TYPES.includes(t as PromptType)) q.types.push(t as PromptType)
          else {
            const cn = KNOWN_TYPES.find((x) => typeLabel(x) === val)
            if (cn) q.types.push(cn)
          }
          continue
        }
        if (key === 'group' || key === '分组') {
          q.groups.push(val.toLowerCase())
          continue
        }
        if (key === 'src' || key === 'source' || key === '源') {
          q.sources.push(val.toLowerCase())
          continue
        }
        if (key === 'before' || key === 'after') {
          // 日期键非法值静默丢弃（不当关键词搜，避免 `before:banana` 拿全文去撞）
          const ts = parseDateVal(val.toLowerCase(), now)
          if (ts !== null) {
            if (key === 'before') q.before = ts
            else q.after = ts
          }
          continue
        }
        if (key === 'rating' || key === '评分') {
          const range = parseRatingExpr(val.toLowerCase())
          if (range) q.ratingRange = range
          continue
        }
        if (key === 'used' || key === '使用') {
          // used:>=5 / used:5 / used:>3 → usageMin
          // `>` 是开区间（>3 不含 3），与 rating 的 parseRatingExpr 语义一致
          const um = /^(>=|>)?\s*(\d+)$/.exec(val.trim())
          if (um) q.usageMin = Number(um[2]) + (um[1] === '>' ? 1 : 0)
          continue
        }
        if (key === 'is') {
          if (val === 'fav' || val === 'favorite' || val === '收藏') q.favOnly = true
          if (val === 'archived' || val === '归档') q.archivedOnly = true
          if (val === 'var' || val === '变量') q.hasVar = true
          if (val === 'pinned' || val === '置顶') q.pinnedOnly = true
          if (val === 'unused' || val === '未使用') q.unusedOnly = true
          continue
        }
      }
    }
    if (token.startsWith('-') && token.length > 1) {
      q.notTerms.push(token.slice(1).toLowerCase())
      continue
    }
    if (token.startsWith('#') && token.length > 1) {
      q.tags.push(token.slice(1).toLowerCase())
      continue
    }
    rest.push(token)
  }

  // OR 分组：大写 OR 把相邻两项并成同组（组内任一命中）；首尾/连续 OR 丢弃；小写 or 仍当普通词
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    if (t === 'OR') {
      const next = rest[i + 1]
      if (q.termGroups.length && next && next !== 'OR') {
        q.termGroups[q.termGroups.length - 1].push(next)
        i++
      }
      continue
    }
    q.termGroups.push([t])
  }

  q.text = q.termGroups.flat().join(' ')
  q.terms = q.termGroups.flat().flatMap((t) => tokenize(t))
  return q
}

const TYPE_LABEL = new Map(PROMPT_TYPES.map((item) => [item.value, item.label]))

export function typeLabel(t: PromptType): string {
  return TYPE_LABEL.get(t) ?? t
}
