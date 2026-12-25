/**
 * 提示词组合 / 链式引用纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 语法：`{{> ref}}` —— 把 ref 对应提示词的正文（content）内联展开。
 *   ref 可以是提示词标题或 ID，由调用方 lookup 解析。
 *   负向提示词 / 多轮消息不参与内联（语义归属各自的宿主场景）。
 *
 * 解析顺序：先展开 include，再填变量——被引提示词里也可以有自己的 {{变量}}。
 * 安全护栏：环检测（visited 集合）、深度上限（默认 5）、缺失引用回报。
 */

import type { PromptMessage } from './types.ts'

export interface IncludeSource {
  content: string
  negative?: string
  messages?: { role: PromptMessage['role']; content: string }[]
}

/** ref → 源文本（null = 找不到） */
export type IncludeLookup = (ref: string) => IncludeSource | null

export interface ComposeResult {
  content: string
  negative: string
  messages: { role: PromptMessage['role']; content: string }[]
  /** 找不到的引用名 */
  missing: string[]
  /** 构成循环的引用名（在链上重复出现） */
  circular: string[]
  /** 超出深度上限的引用名 */
  depthExceeded: string[]
}

/**
 * include 指令正则（三种形式）：
 * 1. `{{> ref}}` —— 普通引用（ref 不含 `}`）
 * 2. `{{> "a}b"}}` —— 引号引用（ref 可含 `}`）
 * 3. `\{\{> ref\}\}` —— 转义，输出字面量 `{{> ref}}`（先于展开处理）
 */
const INCLUDE_RE = /\{\{>\s*(?:"([^"]+?)"|([^}]+?))\s*\}\}/g
const ESCAPE_RE = /\\\{\\\{>\s*([^}]+?)\s*\\\}\\\}/g

/** 单趟展开文本中的所有 include，返回展开后文本 + 各引用的结果标注 */
function expandText(
  text: string,
  lookup: IncludeLookup,
  visited: Set<string>,
  depth: number,
  maxDepth: number,
  out: { missing: string[]; circular: string[]; depthExceeded: string[] },
): string {
  // 先处理转义：\{\{> ref\}\} → 占位符（防止 INCLUDE_RE 二次匹配），最后还原
  const escaped: string[] = []
  let result = text.replace(ESCAPE_RE, (_full, ref: string) => {
    escaped.push(`{{> ${ref.trim()}}}`)
    return `\x00ESC${escaped.length - 1}\x00`
  })
  // 展开正常引用（双捕获组：引号形式或普通形式）
  result = result.replace(INCLUDE_RE, (_full, quotedRef: string | undefined, plainRef: string | undefined) => {
    const ref = (quotedRef ?? plainRef ?? '').trim()
    if (!ref) return _full // 空引用当字面量
    if (visited.has(ref)) {
      if (!out.circular.includes(ref)) out.circular.push(ref)
      return `{{> ${ref}}}` // 保留原指令，便于用户定位
    }
    if (depth >= maxDepth) {
      if (!out.depthExceeded.includes(ref)) out.depthExceeded.push(ref)
      return `{{> ${ref}}}`
    }
    const src = lookup(ref)
    if (!src) {
      if (!out.missing.includes(ref)) out.missing.push(ref)
      return `{{> ${ref}}}`
    }
    visited.add(ref)
    // 只展开 content；负向/消息不参与内联
    const resolved = expandText(src.content, lookup, visited, depth + 1, maxDepth, out)
    visited.delete(ref)
    return resolved
  })
  // 还原转义占位符（NUL 包裹的占位符不会与用户正文冲突）
  // eslint-disable-next-line no-control-regex
  return result.replace(/\x00ESC(\d+)\x00/g, (_, i) => escaped[Number(i)] ?? '')
}

/**
 * 解析提示词组合：把 content / negative / messages 中的 `{{> ref}}` 逐层展开。
 * 纯函数，check-compose.mjs 有断言守着。
 */
export function resolveIncludes(
  source: IncludeSource,
  lookup: IncludeLookup,
  opts?: { maxDepth?: number },
): ComposeResult {
  const maxDepth = opts?.maxDepth ?? 5
  const acc = { missing: [] as string[], circular: [] as string[], depthExceeded: [] as string[] }
  const visited = new Set<string>()

  const content = expandText(source.content, lookup, visited, 0, maxDepth, acc)
  const negative = source.negative ? expandText(source.negative, lookup, visited, 0, maxDepth, acc) : ''
  const messages = (source.messages ?? []).map((m) => ({
    role: m.role,
    content: expandText(m.content, lookup, visited, 0, maxDepth, acc),
  }))

  return { content, negative, messages, ...acc }
}

/**
 * 解析 include 引用的查找结果（纯函数，供 RunDialog lookup 使用）。
 *
 * 解析优先级：
 * 1. ID 精确匹配（最高优先）
 * 2. 标题匹配中 status==='active' 优先
 * 3. 同名多条时按 updatedAt 降序取首条（确定性）
 *
 * @param candidates 候选提示词列表
 * @param ref 引用名（ID 或标题）
 * @returns 匹配结果 + 歧义标题列表
 */
export function resolveLookup(
  candidates: {
    id: string
    title: string
    status?: string
    updatedAt?: number
    content: string
    negative?: string
    messages?: { role: 'system' | 'user' | 'assistant'; content: string }[]
  }[],
  ref: string,
): { source: IncludeSource | null; ambiguous: string[] } {
  // ID 精确匹配
  const byId = candidates.find((p) => p.id === ref)
  if (byId) return { source: byId, ambiguous: [] }

  // 标题匹配
  const byTitle = candidates.filter((p) => p.title === ref && p.status !== 'trashed')
  if (byTitle.length === 0) return { source: null, ambiguous: [] }

  // active 优先
  const active = byTitle.filter((p) => p.status === 'active')
  const pool = active.length > 0 ? active : byTitle

  // 确定性排序：updatedAt 降序取首条
  pool.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

  const ambiguous = byTitle.length > 1 ? [ref] : []
  return { source: pool[0], ambiguous }
}
