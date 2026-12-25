/**
 * 保存的搜索 / 智能集合纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 覆盖：创建与校验、重命名、删除、排序移动、序列化 / 反序列化、
 *      名称建议去重、当前状态是否命中某视图的判断。
 *
 * 一个 SavedView 只存"查询意图"（查询串 + 类型过滤 + 排序），
 * 点击时对当前数据实时过滤——即"智能集合"的动态语义。
 */
import type { PromptType } from './types.ts'
import type { SortKey } from './search.ts'

export interface SavedView {
  id: string
  name: string
  /** 搜索查询串（含 tag: / type: / rating: / before: 等语法） */
  query: string
  /** 类型过滤（空数组 = 不限） */
  types: PromptType[]
  sort: SortKey
  sortDir: 'asc' | 'desc'
  createdAt: number
}

const VALID_TYPES: readonly string[] = ['text', 'chat', 'image', 'video', 'audio', 'structured', 'code', 'agent']
const VALID_SORTS: readonly string[] = ['updated', 'created', 'title', 'usage', 'relevance', 'rating']

/* ---------------- 创建 ---------------- */

let seq = 0
/** 生成视图 id（时间戳 + 自增，浏览器 / Node 皆可用，无需 crypto） */
export function newViewId(): string {
  seq = (seq + 1) % 0xffff
  return `sv-${Date.now().toString(36)}-${seq.toString(36)}`
}

export interface CreateViewOpts {
  types?: PromptType[]
  sort?: SortKey
  sortDir?: 'asc' | 'desc'
  now?: number
}

/**
 * 视图查询串归一：历史版本把「仅类型筛选」保存为字面量 `*`，
 * 直接当搜索词会让结果为空；这里统一映射为空串（无文本查询）。
 */
export function viewQueryText(query: string): string {
  const q = (query ?? '').trim()
  return q === '*' ? '' : q
}

/**
 * 创建 SavedView。name 必须非空；query 可为空（仅类型过滤视图），
 * 但 query 与 types 不能同时为空；返回 null 表示参数非法。
 * 自动去除首尾空白；name 超长截断到 60 字符。
 */
export function createSavedView(name: string, query: string, opts: CreateViewOpts = {}): SavedView | null {
  const n = (name ?? '').trim()
  const q = viewQueryText(query)
  const types = [...(opts.types ?? [])]
  if (!n || (!q && !types.length)) return null
  return {
    id: newViewId(),
    name: n.slice(0, 60),
    query: q,
    types,
    sort: opts.sort ?? 'updated',
    sortDir: opts.sortDir ?? 'desc',
    createdAt: opts.now ?? Date.now(),
  }
}

/* ---------------- 校验 / 反序列化 ---------------- */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 从任意 JSON 对象解析一个 SavedView；任何字段缺失 / 非法返回 null */
export function normalizeView(raw: unknown): SavedView | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id : ''
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const query = viewQueryText(typeof raw.query === 'string' ? raw.query : '')

  const rawTypes = Array.isArray(raw.types) ? raw.types : []
  const types = rawTypes.filter((t): t is PromptType => typeof t === 'string' && VALID_TYPES.includes(t))
  if (!id || !name || (!query && !types.length)) return null

  const sort = typeof raw.sort === 'string' && VALID_SORTS.includes(raw.sort) ? (raw.sort as SortKey) : 'updated'
  const sortDir = raw.sortDir === 'asc' ? 'asc' : 'desc'
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0

  return { id, name: name.slice(0, 60), query, types, sort, sortDir, createdAt }
}

/** 解析视图数组；逐项校验，非法项静默丢弃 */
export function normalizeViews(raw: unknown): SavedView[] {
  if (!Array.isArray(raw)) return []
  return raw.map(normalizeView).filter((v): v is SavedView => v !== null)
}

/** JSON 字符串 → SavedView[]；解析失败返回空数组 */
export function deserializeViews(json: string): SavedView[] {
  try {
    return normalizeViews(JSON.parse(json))
  } catch {
    return []
  }
}

/** SavedView[] → JSON 字符串 */
export function serializeViews(views: SavedView[]): string {
  return JSON.stringify(views)
}

/* ---------------- 修改操作（返回新数组，不 mutate） ---------------- */

/** 重命名；name 为空或 id 不存在返回原数组 */
export function renameView(views: SavedView[], id: string, name: string): SavedView[] {
  const n = (name ?? '').trim()
  if (!n) return views
  if (!views.some((v) => v.id === id)) return views
  return views.map((v) => (v.id === id ? { ...v, name: n.slice(0, 60) } : v))
}

/** 删除指定 id；不存在返回原数组 */
export function deleteView(views: SavedView[], id: string): SavedView[] {
  if (!views.some((v) => v.id === id)) return views
  return views.filter((v) => v.id !== id)
}

/* ---------------- 名称建议 ---------------- */

/**
 * 基于 base 生成不与现有视图冲突的名称：
 * "搜索" → "搜索 2" / "搜索 3" …；已有完全同名也递增。
 */
export function suggestViewName(existing: SavedView[], base: string): string {
  const b = (base ?? '').trim() || '搜索'
  const names = new Set(existing.map((v) => v.name))
  if (!names.has(b)) return b
  for (let i = 2; i < 1000; i++) {
    const candidate = `${b} ${i}`
    if (!names.has(candidate)) return candidate
  }
  return `${b} ${Date.now()}`
}

/* ---------------- 状态匹配 ---------------- */

/** 当前查询状态是否与某视图一致（名称不参与比较） */
export function viewMatches(view: SavedView, query: string, types: PromptType[]): boolean {
  if (viewQueryText(view.query) !== viewQueryText(query ?? '')) return false
  const a = [...view.types].sort()
  const b = [...(types ?? [])].sort()
  return a.length === b.length && a.every((t, i) => t === b[i])
}

/** 批量查找命中的视图 id（可能多个视图定义相同查询，返回第一个） */
export function findMatchingView(views: SavedView[], query: string, types: PromptType[]): SavedView | null {
  return views.find((v) => viewMatches(v, query, types)) ?? null
}
