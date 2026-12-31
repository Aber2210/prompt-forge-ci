/**
 * 侧栏统计模型：条目计数与分组树聚合（纯逻辑，从 Sidebar.tsx 拆出）。
 */
import type { Group, Prompt } from './types.ts'

export interface SidebarCounts {
  byGroup: Map<string, number>
  byTag: Map<string, number>
  favCount: number
  recentCount: number
  ungroupedCount: number
  archivedCount: number
  trashedCount: number
}

export function countPrompts(prompts: Prompt[]): SidebarCounts {
  const active = prompts.filter((p) => p.status === 'active')
  const byGroup = new Map<string, number>()
  const byTag = new Map<string, number>()
  let favCount = 0,
    recentCount = 0,
    ungroupedCount = 0,
    archivedCount = 0,
    trashedCount = 0
  for (const p of active) {
    if (p.groupId) byGroup.set(p.groupId, (byGroup.get(p.groupId) ?? 0) + 1)
    for (const t of p.tags) byTag.set(t, (byTag.get(t) ?? 0) + 1)
    if (p.favorite) favCount++
    if (p.usageCount > 0) recentCount++
    if (!p.groupId) ungroupedCount++
  }
  for (const p of prompts) {
    if (p.status === 'archived') archivedCount++
    if (p.status === 'trashed') trashedCount++
  }
  return { byGroup, byTag, favCount, recentCount, ungroupedCount, archivedCount, trashedCount }
}

export interface GroupStats {
  subtreeTotal: Map<string, number>
  descendantCount: Map<string, number>
  childrenOf: Map<string, Group[]>
  roots: Group[]
}

/** 预计算每个分组的子树条目总数与后代分组数（一次带 memo 的后序遍历，含环保护） */
export function buildGroupStats(groups: Group[], byGroup: Map<string, number>): GroupStats {
  const childrenOf = new Map<string, Group[]>()
  for (const g of groups) {
    const key = g.parentId ?? ''
    const arr = childrenOf.get(key)
    if (arr) arr.push(g)
    else childrenOf.set(key, [g])
  }
  for (const arr of childrenOf.values()) arr.sort((a, b) => a.order - b.order)
  const roots = childrenOf.get('') ?? []
  const subtreeTotal = new Map<string, number>()
  const descendantCount = new Map<string, number>()
  // visiting 集合防脏数据成环（A.parentId=B 且 B.parentId=A）导致无限递归栈溢出
  const visiting = new Set<string>()
  const visit = (id: string): { total: number; desc: number } => {
    const cached = subtreeTotal.get(id)
    if (cached !== undefined) return { total: cached, desc: descendantCount.get(id)! }
    if (visiting.has(id)) return { total: 0, desc: 0 }
    visiting.add(id)
    let total = byGroup.get(id) ?? 0
    let desc = 0
    for (const c of childrenOf.get(id) ?? []) {
      const r = visit(c.id)
      total += r.total
      desc += 1 + r.desc
    }
    visiting.delete(id)
    subtreeTotal.set(id, total)
    descendantCount.set(id, desc)
    return { total, desc }
  }
  for (const g of groups) visit(g.id)
  return { subtreeTotal, descendantCount, childrenOf, roots }
}

/** 收集某分组及其全部后代分组的 id（BFS + seen 防环保护；结果含 rootId 本身，供列表子树过滤使用） */
export function collectSubtreeGroupIds(groups: { id: string; parentId?: string | null }[], rootId: string): string[] {
  const childrenOf = new Map<string, string[]>()
  for (const g of groups) {
    const pk = g.parentId ?? ''
    const arr = childrenOf.get(pk)
    if (arr) arr.push(g.id)
    else childrenOf.set(pk, [g.id])
  }
  const out: string[] = []
  const seen = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length) {
    const cur = queue.shift()!
    out.push(cur)
    for (const child of childrenOf.get(cur) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      queue.push(child)
    }
  }
  return out
}
