import MiniSearch, { type Options } from 'minisearch'
import type { Prompt, PromptType } from './types.ts'
import { compareRating, matchRating } from './rating.ts'
import { pipelineText } from './pipeline.ts'
import { parseQuery, tokenize } from './search-query.ts'
import { promptBodyText } from './search-text.ts'

export { KNOWN_TYPES, parseDateVal, parseQuery, tokenize, typeLabel, type ParsedQuery } from './search-query.ts'
export { editDistance, suggestTerms, tokenSuggestions, type TokenSuggestion } from './search-suggest.ts'

/* ---------------- 索引 ---------------- */

type Doc = {
  id: string
  title: string
  content: string
  description: string
  tags: string
  negative: string
  notes: string
  model: string
}

function toDoc(p: Prompt): Doc {
  return {
    id: p.id,
    title: p.title ?? '',
    content: promptBodyText(p) + '\n' + pipelineText(p.pipeline),
    description: p.description ?? '',
    tags: (p.tags ?? []).join(' '),
    negative: p.negative ?? '',
    notes: p.notes ?? '',
    model: p.model ?? '',
  }
}

/** 搜索引擎实例（导出类以便测试独立实例，互不共享索引状态；生产用下方 engine 单例） */
export class SearchEngine {
  private mini: MiniSearch<Doc> | null = null
  private docs = new Map<string, Doc>()
  /** 已入索引的 doc 快照——MiniSearch.remove 需要当初 add 进去的那份文档 */
  private indexed = new Map<string, Doc>()
  private sig = new Map<string, string>()
  /** 上一次同步时的 Prompt 对象引用：不可变更新下未变化的条目可跳过 toDoc/签名重算 */
  private promptRefs = new Map<string, Prompt>()
  private dirty = new Set<string>()
  private dropped = new Set<string>()
  private building = false
  private queued = false
  private epoch = 0
  private listeners = new Set<() => void>()
  private version = 0

  getVersion() {
    return this.version
  }
  get ready() {
    return this.mini !== null
  }
  get size() {
    return this.docs.size
  }
  /** 待应用的变更数（测试与调试用） */
  get pending() {
    return this.dirty.size + this.dropped.size
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  private notify() {
    this.version++
    this.listeners.forEach((l) => l())
  }

  private static sigOf(d: Doc) {
    // 用 NUL 分隔避免字段边界歧义（title="a" desc="b c" 与 title="a b" desc="c" 会撞签名）
    return `${d.title}\u0000${d.description}\u0000${d.tags}\u0000${d.negative}\u0000${d.notes}\u0000${d.model}\u0000${d.content.length}\u0000${d.content}`
  }

  private opts(): Options<Doc> {
    return {
      idField: 'id',
      fields: ['title', 'content', 'description', 'tags', 'negative', 'notes', 'model'],
      storeFields: [],
      tokenize,
      searchOptions: {
        boost: { title: 5, tags: 3, description: 2, notes: 2, content: 1, model: 1, negative: 0.5 },
        prefix: true,
        fuzzy: 0.2,
        combineWith: 'AND',
      },
    }
  }

  setAll(prompts: Prompt[]) {
    // 作废进行中的全量构建：其完成时不得把旧快照写回新状态（由 queued 重新构建）
    this.epoch++
    this.promptRefs = new Map(prompts.map((p) => [p.id, p]))
    this.docs = new Map(prompts.map((p) => [p.id, toDoc(p)]))
    this.sig = new Map([...this.docs].map(([id, d]) => [id, SearchEngine.sigOf(d)]))
    this.indexed.clear()
    this.dirty.clear()
    this.dropped.clear()
    this.mini = null
    void this.applyPending()
  }

  /** 与外部列表做增量同步：只重建发生变化的部分 */
  syncFrom(prompts: Prompt[]) {
    const seen = new Set<string>()
    let changed = false
    for (const p of prompts) {
      seen.add(p.id)
      // 引用未变 = 内容未变（store 使用不可变更新）：跳过全库 toDoc/签名字符串重算
      if (this.promptRefs.get(p.id) === p) continue
      this.promptRefs.set(p.id, p)
      const d = toDoc(p)
      const s = SearchEngine.sigOf(d)
      if (this.sig.get(p.id) !== s) {
        this.sig.set(p.id, s)
        this.docs.set(p.id, d)
        changed = true
        this.dirty.add(p.id)
        this.dropped.delete(p.id)
      }
    }
    for (const id of [...this.docs.keys()]) {
      if (!seen.has(id)) {
        this.promptRefs.delete(id)
        this.docs.delete(id)
        this.sig.delete(id)
        changed = true
        this.dirty.delete(id)
        this.dropped.add(id)
      }
    }
    if (changed) void this.applyPending()
  }

  upsert(p: Prompt) {
    const d = toDoc(p)
    this.promptRefs.set(p.id, p)
    this.docs.set(p.id, d)
    this.sig.set(p.id, SearchEngine.sigOf(d))
    this.markDirty(p.id)
    void this.applyPending()
  }

  upsertMany(ps: Prompt[]) {
    let changed = false
    for (const p of ps) {
      if (this.promptRefs.get(p.id) === p && this.docs.has(p.id)) continue
      const d = toDoc(p)
      const sig = SearchEngine.sigOf(d)
      this.promptRefs.set(p.id, p)
      if (this.sig.get(p.id) === sig && this.docs.has(p.id)) continue
      this.docs.set(p.id, d)
      this.sig.set(p.id, sig)
      this.markDirty(p.id)
      changed = true
    }
    if (changed) void this.applyPending()
  }

  remove(id: string) {
    this.promptRefs.delete(id)
    this.docs.delete(id)
    this.sig.delete(id)
    this.dirty.delete(id)
    this.dropped.add(id)
    void this.applyPending()
  }

  /** 批量删除并只做一次 applyPending/notify（供 DB complete 批量钩子使用） */
  removeMany(ids: string[]) {
    let changed = false
    for (const id of ids) {
      const had = this.docs.has(id) || this.indexed.has(id)
      this.promptRefs.delete(id)
      this.docs.delete(id)
      this.sig.delete(id)
      this.dirty.delete(id)
      if (had) {
        this.dropped.add(id)
        changed = true
      }
    }
    if (changed) void this.applyPending()
  }

  private markDirty(id: string) {
    this.dirty.add(id)
    this.dropped.delete(id)
  }

  /**
   * 应用待处理的变更。
   * 首次（或 setAll 之后）走全量构建；之后只处理 dirty / dropped 里的 id，
   * 于是一次编辑是 O(1) 而不是 O(N) 的全量重建。
   */
  private async applyPending() {
    if (this.building) {
      this.queued = true
      return
    }
    this.building = true
    try {
      if (!this.mini) {
        // 构建前快照 docs/sig/epoch：每 1500 条让出事件循环期间允许 upsert/remove/setAll。
        // 旧实现结束时把「当前 docs」全量当已索引并清空 dirty/dropped，期间的变更会永久丢失。
        const epoch = this.epoch
        const built = new Map(this.docs)
        const builtSig = new Map(this.sig)
        const mini = new MiniSearch<Doc>(this.opts())
        const arr = [...built.values()]
        for (let i = 0; i < arr.length; i += 1500) {
          mini.addAll(arr.slice(i, i + 1500))
          if (i + 1500 < arr.length) await new Promise((r) => setTimeout(r, 0))
        }
        // setAll 在构建期间发生：丢弃旧快照结果，由 finally 里的 queued 触发按新 docs 重建
        if (epoch !== this.epoch) return
        this.mini = mini
        this.indexed = new Map(built)
        // 对账：只把真正已进索引的快照记为 indexed，期间新增/变更/删除重新纳入待处理队列
        this.dirty.clear()
        this.dropped.clear()
        for (const id of built.keys()) {
          if (!this.docs.has(id)) this.dropped.add(id)
        }
        for (const id of this.docs.keys()) {
          if (!built.has(id) || builtSig.get(id) !== this.sig.get(id)) this.dirty.add(id)
        }
        this.notify()
        return
      }

      const had = this.dirty.size > 0 || this.dropped.size > 0
      const mini = this.mini

      for (const id of this.dropped) {
        const old = this.indexed.get(id)
        if (old) {
          try {
            mini.remove(old)
          } catch {
            /* 不在索引里就算了 */
          }
        }
        this.indexed.delete(id)
      }
      this.dropped.clear()

      for (const id of this.dirty) {
        const old = this.indexed.get(id)
        if (old) {
          try {
            mini.remove(old)
          } catch {
            /* noop */
          }
        }
        const d = this.docs.get(id)
        if (d) {
          mini.add(d)
          this.indexed.set(id, d)
        } else this.indexed.delete(id)
      }
      this.dirty.clear()

      if (had) this.notify()
    } finally {
      this.building = false
      if (this.queued) {
        this.queued = false
        void this.applyPending()
      }
    }
  }

  /** 返回 id -> score。combineWith='AND'（默认）全部词命中；'OR' 任一词命中 */
  searchScores(text: string, combineWith: 'AND' | 'OR' = 'AND'): Map<string, number> | null {
    if (!text.trim()) return null
    const out = new Map<string, number>()
    if (this.mini) {
      try {
        const res = this.mini.search(text, { prefix: true, fuzzy: 0.2, combineWith })
        for (const r of res) out.set(String(r.id), r.score)
        // 主路径正常返回空就是「没有匹配」，不要再用子串回退找补——
        // 那会产生主路径解释不了的幽灵结果（模糊/分词没命中，字面量却撞上）
        return out
      } catch {
        /* 索引异常才落到朴素匹配 */
      }
    }
    // 朴素回退（索引尚未建好时）：按词 AND/OR 子串匹配，与主路径 combineWith 语义一致。
    // 整串 includes 会把空格当字面量，多词查询漏召回
    const needles = text.trim().toLowerCase().split(/\s+/).filter(Boolean)
    for (const d of this.docs.values()) {
      const hay = `${d.title}\n${d.description}\n${d.tags}\n${d.content}`.toLowerCase()
      const hit = combineWith === 'AND' ? needles.every((n) => hay.includes(n)) : needles.some((n) => hay.includes(n))
      if (hit) out.set(d.id, 1)
    }
    return out
  }
}

export const engine = new SearchEngine()

/* ---------------- 过滤 + 排序 ---------------- */

export type SortKey = 'updated' | 'created' | 'title' | 'usage' | 'relevance' | 'rating'

export interface FilterOptions {
  query: string
  types: PromptType[]
  tags: string[]
  groupIds: string[] | null // null = 不限；包含 '__none__' 表示未分组
  sourceId: string | null
  status: 'active' | 'archived' | 'trashed'
  favoriteOnly: boolean
  sort: SortKey
  sortDir: 'asc' | 'desc'
  /** id → 名字。group:xxx / src:xxx 是按名字匹配的，必须带上传入 */
  groupNames?: Map<string, string> | null
  sourceNames?: Map<string, string> | null
  /** 最近使用视图：只保留有 lastUsedAt 的条目并按最近使用倒序（优先于置顶/排序键） */
  recent?: boolean
}

/** 可复用的过滤/排序上下文：matches 判定单条是否命中，compare 为最终展示顺序（含置顶/最近使用） */
export interface FilterContext {
  matches: (p: Prompt) => boolean
  compare: (a: Prompt, b: Prompt) => number
}

// 复用同一个 Collator 实例：sort 比较器里逐次 localeCompare(..., 'zh-Hans-CN') 每次都要查表/建比较器
const titleCollator = new Intl.Collator('zh-Hans-CN')

export function createFilterContext(opts: FilterOptions): FilterContext {
  const q = parseQuery(opts.query)
  // 召回：无 OR 时整串 AND（与旧行为一致）；有 OR 时逐组 OR、组间交集，分数求和
  let scores: Map<string, number> | null = null
  const hasOr = q.termGroups.some((g) => g.length > 1)
  if (q.termGroups.length) {
    if (!hasOr) {
      scores = engine.searchScores(q.text)
    } else {
      scores = new Map()
      let empty = true
      for (const g of q.termGroups) {
        const gs = engine.searchScores(g.join(' '), 'OR')
        if (!gs) continue
        if (empty) {
          for (const [id, s] of gs) scores.set(id, s)
          empty = false
        } else {
          const next = new Map<string, number>()
          for (const [id, s] of gs) {
            const prev = scores.get(id)
            if (prev !== undefined) next.set(id, prev + s)
          }
          scores = next
        }
      }
      if (empty) scores = null
    }
  }

  const typeSet = new Set([...opts.types, ...q.types])
  const tagSet = new Set([...opts.tags, ...q.tags].map((t) => t.toLowerCase()))
  // 过滤谓词会对全量条目逐条执行：匹配数组在循环外算一次，避免每条都展开 Set
  const groupNeedles = q.groups.length ? q.groups : null
  const srcNeedles = q.sources.length ? q.sources : null

  // is:archived 要能跨视图捞出归档条目，所以它以查询为准覆盖视图的 status
  const wantStatus = q.archivedOnly ? 'archived' : opts.status

  // 最近使用视图：只保留用过且有 lastUsedAt 的条目
  const matches = (p: Prompt): boolean => {
    if (opts.recent && !p.lastUsedAt) return false
    if (p.status !== wantStatus) return false
    if (q.before !== undefined && p.updatedAt >= q.before) return false
    if (q.after !== undefined && p.updatedAt < q.after) return false
    if (opts.favoriteOnly || q.favOnly) {
      if (!p.favorite) return false
    }
    if (typeSet.size && !typeSet.has(p.type)) return false
    if (tagSet.size && !p.tags.some((t) => tagSet.has(t.toLowerCase()))) return false
    if (opts.sourceId && p.sourceId !== opts.sourceId) return false
    // src: 按「源的名字」匹配，不是 sourceId（无来源的本地条目不参与 src: 过滤，帮助文档已注明）
    if (srcNeedles) {
      const name = (opts.sourceNames?.get(p.sourceId ?? '') ?? '').toLowerCase()
      if (!p.sourceId || !srcNeedles.some((x) => name.includes(x))) return false
    }
    if (q.hasVar && !(p.variables?.length || /\{\{|\{(?!\s*\})/.test(p.content))) return false
    if (q.pinnedOnly && !p.pinned) return false
    if (q.unusedOnly && (p.usageCount ?? 0) > 0) return false
    if (q.usageMin !== undefined && (p.usageCount ?? 0) < q.usageMin) return false
    if (q.ratingRange && !matchRating(p.rating, q.ratingRange)) return false

    if (opts.groupIds) {
      if (opts.groupIds.includes('__none__')) {
        if (p.groupId) return false
      } else if (!opts.groupIds.includes(p.groupId ?? '')) return false
    }
    // group: 按「分组的名字」匹配，不是 groupId
    if (groupNeedles) {
      const name = (opts.groupNames?.get(p.groupId ?? '') ?? '').toLowerCase()
      if (!groupNeedles.some((x) => name.includes(x))) return false
    }
    if (scores && !scores.has(p.id)) return false
    if (q.notTerms.length || (!hasOr && q.phrases.length)) {
      // 与召回字段对齐（toDoc 同款含 notes/model/negative/messages）：排除词漏 notes/model 会漏排除（F-23）
      const d = toDoc(p)
      const hay =
        `${d.title}\n${d.content}\n${d.description}\n${d.tags}\n${d.negative}\n${d.notes}\n${d.model}`.toLowerCase()
      if (q.notTerms.some((n) => hay.includes(n))) return false
      // 引号精确短语：要求按原词序连续相邻命中，拒绝逆序/隔词文档（F-22；OR 组由分数并集召回）
      if (!hasOr && q.phrases.some((ph) => !hay.includes(ph))) return false
    }
    return true
  }

  const dir = opts.sortDir === 'asc' ? 1 : -1
  const mainCompare = (a: Prompt, b: Prompt): number => {
    switch (opts.sort) {
      case 'relevance':
        if (scores) {
          const d = (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0)
          if (d) return d
        }
        return (b.updatedAt - a.updatedAt) * dir
      case 'title':
        return titleCollator.compare(a.title ?? '', b.title ?? '') * dir
      case 'usage':
        return (a.usageCount - b.usageCount) * dir
      case 'rating':
        return compareRating(a.rating, b.rating, opts.sortDir)
      case 'created':
        return (a.createdAt - b.createdAt) * dir
      default:
        return (a.updatedAt - b.updatedAt) * dir
    }
  }

  // 稳定排序等价的总序：最近使用视图按 lastUsedAt 倒序优先；一般视图置顶优先；同键保持输入顺序
  const compare = opts.recent
    ? (a: Prompt, b: Prompt): number =>
        (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || (b.pinned ?? 0) - (a.pinned ?? 0) || mainCompare(a, b)
    : (a: Prompt, b: Prompt): number => (b.pinned ?? 0) - (a.pinned ?? 0) || mainCompare(a, b)
  return { matches, compare }
}
