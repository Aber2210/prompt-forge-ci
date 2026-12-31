/**
 * 版本时间线纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 覆盖：跨条目事件流构建（全库版本按时间归并 + 宿主条目标题/预览）、
 *      按日分组、筛选（条目/关键词/时间范围）、任意两版行级增减统计（LCS）、
 *      版本文本拼装（正文/负向/消息统一参与对比）。
 */
import type { Prompt, PromptMessage, PromptVersion } from './types.ts'
import { canonicalEqual } from './canon.ts'
import { getLang, translate } from './i18n.ts'

/** 时间线事件：一条版本快照 + 宿主条目信息 */
export interface TimelineEvent {
  /** 版本行 id */
  id: string
  promptId: string
  /** 宿主条目当前标题；条目已删则为「（已删除）」 */
  promptTitle: string
  /** 该版本快照时的标题 */
  title: string
  version: number
  changeNote?: string
  createdAt: number
  /** 正文首段预览（单行化） */
  preview: string
  /** 该版本正文全文（两版对比用） */
  content: string
  negative?: string
  messages?: PromptMessage[]
}

export interface TimelineFilter {
  /** 只看某条提示词；null/缺省 = 全部 */
  promptId?: string | null
  /** 关键词：匹配条目标题 / 版本标题 / changeNote / 正文（大小写不敏感） */
  query?: string
  /** 起始时间（含） */
  since?: number
  /** 截止时间（含） */
  until?: number
}

export interface TimelineDay {
  /** YYYY-MM-DD（本地时区） */
  key: string
  /** 今天 / 昨天 / M月D日 / YYYY年M月D日 */
  label: string
  events: TimelineEvent[]
}

export interface TimelineStats {
  total: number
  /** 有版本事件的不同条目数 */
  promptCount: number
  dayCount: number
  firstAt: number
  lastAt: number
}

/** 正文首段预览：截断 + 换行压成空格 */
export function previewOf(content: string, len = 120): string {
  const oneLine = (content ?? '').replace(/\s+/g, ' ').trim()
  return oneLine.length > len ? `${oneLine.slice(0, len)}…` : oneLine
}

function dayKeyOf(ts: number): string {
  const d = new Date(ts)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/**
 * 跨条目时间线事件流。
 * 排序：createdAt 降序 → version 降序 → id 降序（保确定性）。
 * 事件携带宿主条目当前标题（条目已删回落「（已删除）」）。
 */
export function buildTimeline(
  versions: PromptVersion[],
  prompts: Pick<Prompt, 'id' | 'title'>[],
  opts: TimelineFilter = {},
): TimelineEvent[] {
  const titleById = new Map(prompts.map((p) => [p.id, p.title]))
  const events: TimelineEvent[] = []
  for (const v of versions) {
    events.push({
      id: v.id,
      promptId: v.promptId,
      promptTitle: titleById.get(v.promptId) ?? '（已删除）',
      title: v.title,
      version: v.version,
      changeNote: v.changeNote,
      createdAt: v.createdAt,
      preview: previewOf(v.content),
      content: v.content,
      negative: v.negative,
      messages: v.messages,
    })
  }
  const filtered = filterTimeline(events, opts)
  filtered.sort(
    (a, b) => b.createdAt - a.createdAt || b.version - a.version || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  )
  return filtered
}

/**
 * 基于已构建事件做筛选（纯函数，Node 可断言）。
 * TimelineDialog 已有全量 base，筛选时只需调用本函数，避免每次输入都重建事件与 preview。
 */
export function filterTimeline(events: TimelineEvent[], opts: TimelineFilter = {}): TimelineEvent[] {
  const q = (opts.query ?? '').trim().toLowerCase()
  if (!opts.promptId && opts.since === undefined && opts.until === undefined && !q) return events
  return events.filter((e) => {
    if (opts.promptId && e.promptId !== opts.promptId) return false
    if (opts.since !== undefined && e.createdAt < opts.since) return false
    if (opts.until !== undefined && e.createdAt > opts.until) return false
    if (q) {
      const hay = `${e.promptTitle}\n${e.title}\n${e.changeNote ?? ''}\n${e.content}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

/**
 * 事件比较函数（含 tie-break）：createdAt 降序 → version 降序 → id 降序。
 * 供 UI 排序 pickedEvents 使用，与 buildTimeline 口径一致。
 */
export function compareEvents(
  a: { createdAt: number; version: number; id: string },
  b: { createdAt: number; version: number; id: string },
): number {
  return b.createdAt - a.createdAt || b.version - a.version || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
}

/** 按日分组（输入应为 buildTimeline 的降序输出；组间保持降序、组内保持原序） */
export function groupTimeline(events: TimelineEvent[], now = Date.now()): TimelineDay[] {
  const today = dayKeyOf(now)
  const yesterday = dayKeyOf(now - 86_400_000)
  const year = String(new Date(now).getFullYear())

  const out: TimelineDay[] = []
  const byKey = new Map<string, TimelineDay>()
  for (const ev of events) {
    const key = dayKeyOf(ev.createdAt)
    let day = byKey.get(key)
    if (!day) {
      day = { key, label: dayLabel(key, today, yesterday, year), events: [] }
      byKey.set(key, day)
      out.push(day)
    }
    day.events.push(ev)
  }
  return out
}

function dayLabel(key: string, today: string, yesterday: string, year: string): string {
  const lang = getLang()
  if (key === today) return translate(lang, 'timeline.today')
  if (key === yesterday) return translate(lang, 'timeline.yesterday')
  const [y, m, d] = key.split('-')
  return y === year
    ? translate(lang, 'timeline.monthDay', { month: Number(m), day: Number(d), iso: key })
    : translate(lang, 'timeline.yearMonthDay', { year: y, month: Number(m), day: Number(d), iso: key })
}

export function timelineStats(events: TimelineEvent[]): TimelineStats {
  const promptIds = new Set<string>()
  const days = new Set<string>()
  let firstAt = Infinity
  let lastAt = -Infinity
  for (const ev of events) {
    promptIds.add(ev.promptId)
    days.add(dayKeyOf(ev.createdAt))
    if (ev.createdAt < firstAt) firstAt = ev.createdAt
    if (ev.createdAt > lastAt) lastAt = ev.createdAt
  }
  return {
    total: events.length,
    promptCount: promptIds.size,
    dayCount: days.size,
    firstAt: events.length ? firstAt : 0,
    lastAt: events.length ? lastAt : 0,
  }
}

/**
 * 版本参与对比的完整文本：正文 + 负向 + 多轮消息按固定顺序拼装。
 * chat / 图片类条目正文可能为空，只比 content 会漏掉真正的变化。
 */
export function versionText(v: Pick<PromptVersion, 'content' | 'negative' | 'messages'>): string {
  const parts = [v.content ?? '']
  if (v.negative) parts.push(`[负向] ${v.negative}`)
  for (const m of v.messages ?? []) parts.push(`[${m.role}] ${m.content}`)
  return parts.join('\n')
}

export interface LineStats {
  added: number
  removed: number
}

/**
 * 行级增减统计（供摘要徽标，不替代 DiffView 展示）。
 * 先剪公共前后缀再对中间段做 LCS；极端尺寸退化为整段计数（保底 O(1) 内存）。
 */
export function lineDiffStats(a: string, b: string): LineStats {
  const la = (a ?? '').split('\n')
  const lb = (b ?? '').split('\n')
  let s = 0
  while (s < la.length && s < lb.length && la[s] === lb[s]) s++
  let ea = la.length
  let eb = lb.length
  while (ea > s && eb > s && la[ea - 1] === lb[eb - 1]) {
    ea--
    eb--
  }
  const ma = la.slice(s, ea)
  const mb = lb.slice(s, eb)
  if (!ma.length && !mb.length) return { added: 0, removed: 0 }
  // 超大中间段退化为整段计数（乘积上限 ~40 万格）
  if (ma.length * mb.length > 400_000) return { added: mb.length, removed: ma.length }
  const lcs = lcsLen(ma, mb)
  return { added: mb.length - lcs, removed: ma.length - lcs }
}

function lcsLen(a: string[], b: string[]): number {
  const m = a.length
  const n = b.length
  let prev = new Array<number>(n + 1).fill(0)
  let cur = new Array<number>(n + 1).fill(0)
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    }
    const t = prev
    prev = cur
    cur = t
    cur.fill(0)
  }
  return prev[n]
}

/* ---------- 快照策略（#104：合并窗口可配） ---------- */

export const DEFAULT_MERGE_WINDOW_SEC = 60

/** 合并窗口秒数清洗：非数回退默认，夹在 [0, 3600]；0 = 关闭合并（每次改动独立快照） */
export function normalizeMergeWindow(v: unknown, fallback = DEFAULT_MERGE_WINDOW_SEC): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback
  if (n < 0) return 0
  if (n > 3600) return 3600
  return n
}

export type SnapshotPlan = 'skip' | 'merge' | 'create'

export interface SnapshotCandidate {
  title: string
  content: string
  negative?: string
  messages?: PromptMessage[]
}

/**
 * 快照动作决策：内容没变跳过 / 合并窗口内并入窗口起点版本（保留窗口起点正文） / 否则新建。
 * 变化判定含 title/content/negative/messages——旧版只比前两者，
 * 负向与多轮消息的改动会被误判为「没变」而丢快照。
 */
export function planSnapshot(
  last: (SnapshotCandidate & { createdAt: number }) | null | undefined,
  cur: SnapshotCandidate,
  now: number,
  mergeWindowMs: number,
): SnapshotPlan {
  if (!last) return 'create'
  const changed =
    last.title !== cur.title ||
    last.content !== cur.content ||
    (last.negative ?? '') !== (cur.negative ?? '') ||
    !canonicalEqual(last.messages ?? null, cur.messages ?? null)
  if (!changed) return 'skip'
  if (mergeWindowMs > 0 && now - last.createdAt < mergeWindowMs) return 'merge'
  return 'create'
}
