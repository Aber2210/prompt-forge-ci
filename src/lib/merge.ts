/**
 * 同步合并纯逻辑（从 sync.ts 抽出）：零 DB / WebDAV / store 依赖，Node 可直接断言。
 *
 * 冲突语义：两端同一时间戳（updatedAt 并列）且内容不同 → 同分冲突，
 * 合并结果保留本地版（并列时本地胜出），但远端版完整留档在 SyncConflict 里，
 * 供事后逐条改判（改用远端版 / 两者都留）——只存 diff 文本无法执行改判。
 */
import type { EntityKind, Group, ProjectBundle, Prompt, Source, SyncBundle, Tag } from './types.ts'
import { isPrompt } from './prompt-meta.ts'
import { canonicalEqual } from './canon.ts'
import { clampBundleTs } from './syncguard.ts'

/** 同分冲突明细：时间戳并列但内容不同的条目（本地胜出，远端版本被丢弃前留档） */
export interface SyncConflict {
  id: string
  kind: EntityKind
  label: string
  localText: string
  remoteText: string
  /** 完整双版本实体：供「改用远端版 / 两者都留」事后执行（合并时本地胜出，远端版只留档在此） */
  localEntity: unknown
  remoteEntity: unknown
}

export interface MergeStats {
  pulled: number
  pushed: number
  deleted: number
  conflicts: number
  /** 明细供 UI 展开 diff；上限 20 条防超大冲突集撑爆内存/弹窗 */
  conflictItems: SyncConflict[]
}

const CONFLICT_ITEMS_CAP = 20

const entityLabel = (x: unknown): string => {
  const r = x as { title?: string; name?: string; id?: string }
  return (r.title || r.name || r.id || '未命名').toString()
}

/** 冲突对比文本：prompt 比「标题 + 正文」最有信息量，其余实体用缩进 JSON */
function entityDiffText(x: unknown, kind: EntityKind): string {
  if (kind === 'prompt' && isPrompt(x)) {
    return `${x.title}\n\n${x.content}`
  }
  return JSON.stringify(x, null, 2)
}

const stampOf = (x: { updatedAt?: number; createdAt?: number }) => x.updatedAt ?? x.createdAt ?? 0

/** 合并后墓碑只剩 id + 时间，用 id 前缀还原实体类型（兜底用，正常应来自原始墓碑） */
const inferKind = (id: string): EntityKind =>
  id.startsWith('grp_') ? 'group' : id.startsWith('tag_') ? 'tag' : id.startsWith('src_') ? 'source' : 'prompt'

interface MergeInput<T extends { id: string }> {
  local: T[]
  remote: T[]
  /** 已合并好的墓碑（id → 最晚删除时间），全量一次计算后由各实体复用 */
  tomb: Map<string, number>
}

/** 合并两端墓碑：同一 id 取最晚删除时间（只算一次，避免 5 类实体各合并一份全量 Map） */
function mergeTombMaps(local: Map<string, number>, remote: Map<string, number>): Map<string, number> {
  const merged = new Map(local)
  for (const [id, t] of remote) {
    const cur = merged.get(id) ?? 0
    if (t > cur) merged.set(id, t)
  }
  return merged
}

function mergeEntities<T extends { id: string }>(
  kind: EntityKind,
  { local, remote, tomb: tombMap }: MergeInput<T>,
  stats: MergeStats,
): { items: T[] } {
  const localMap = new Map(local.map((x) => [x.id, x]))
  const remoteMap = new Map(remote.map((x) => [x.id, x]))
  const ids = new Set([...localMap.keys(), ...remoteMap.keys()])
  const items: T[] = []

  for (const id of ids) {
    const l = localMap.get(id)
    const r = remoteMap.get(id)
    if (!l && !r) continue

    const tomb = tombMap.get(id) ?? 0
    const ls = l ? stampOf(l as { updatedAt?: number; createdAt?: number }) : 0
    const rs = r ? stampOf(r as { updatedAt?: number; createdAt?: number }) : 0

    // 墓碑最优先：只要删除时间晚于任何现存版本，就保持删除。
    // 必须在「只有一方有」的分支之前判断，否则对端已删除的条目
    // 会被本端仅有的一份重新推回去（删除无法传播的经典 bug）。
    if (tomb > Math.max(ls, rs)) continue

    // 只有一方有 → 新增
    if (!l) {
      items.push(r as T)
      stats.pulled++
      continue
    }
    if (!r) {
      items.push(l)
      stats.pushed++
      continue
    }

    // 两边都有：以更新时间为准（last-write-wins）
    if (ls === rs && !canonicalEqual(l, r)) {
      stats.conflicts++
      if (stats.conflictItems.length < CONFLICT_ITEMS_CAP) {
        stats.conflictItems.push({
          id,
          kind,
          label: entityLabel(l),
          localText: entityDiffText(l, kind),
          remoteText: entityDiffText(r, kind),
          localEntity: l,
          remoteEntity: r,
        })
      }
    }
    const winner = rs > ls ? r : l
    items.push(winner as T)
    // 统计：只在内容确实变化时计数（避免假 pulled/pushed）
    if (!canonicalEqual(l, r)) {
      if (rs > ls) stats.pulled++
      else stats.pushed++
    }
  }

  return { items }
}

/**
 * 同名标签折叠。
 * 保留 id 字典序最小的那条作为正主——这个规则是确定性的，
 * 两端各自算都会得到同一个 id，因此合并结果能收敛。
 */
function dedupeTags(items: Tag[]): { items: Tag[]; aliasIds: string[]; aliasToCanonical: Map<string, string> } {
  const byName = new Map<string, Tag[]>()
  for (const t of items) {
    const key = t.name.trim().toLowerCase()
    const arr = byName.get(key)
    if (arr) arr.push(t)
    else byName.set(key, [t])
  }
  const kept: Tag[] = []
  const aliasIds: string[] = []
  const aliasToCanonical = new Map<string, string>()
  for (const arr of byName.values()) {
    const sorted = [...arr].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const canonical = sorted[0].name
    kept.push(sorted[0])
    for (const dup of sorted.slice(1)) {
      aliasIds.push(dup.id)
      aliasToCanonical.set(dup.name.trim().toLowerCase(), canonical)
    }
  }
  return { items: kept, aliasIds, aliasToCanonical }
}

/**
 * 标签引用改写（纯函数，Node 可断言）。
 * dedupeTags 折叠 tags 表后，prompt.tags 里的别名拼写必须统一改写为正主名，
 * 否则计数/孤儿检测/重命名/删除全部对不上。
 * @param prompts 带 tags 引用的提示词数组
 * @param aliasToCanonical 别名（lowercase key）→ 正主名 映射
 */
export function rewriteTagRefs<T extends { tags?: string[] }>(
  prompts: T[],
  aliasToCanonical: Map<string, string>,
): T[] {
  return prompts.map((p) => {
    if (!p.tags?.length) return p
    const rewritten = p.tags.map((t) => {
      const key = t.trim().toLowerCase()
      return aliasToCanonical.get(key) ?? t
    })
    return { ...p, tags: [...new Set(rewritten)] }
  })
}

/**
 * 项目聚合合并。
 *
 * 项目以 `project + shots` 为一个整体同步：项目级 updatedAt 决定胜负，
 * 胜者的镜头组整体替换对端，避免出现「项目是本地的、镜头是远端的」中间态。
 * 墓碑仍然最优先：删除时间晚于项目更新时间时保持删除。
 */
function mergeProjects(
  local: ProjectBundle[],
  remote: ProjectBundle[],
  tombMap: Map<string, number>,
  stats: MergeStats,
): { items: ProjectBundle[] } {
  const localMap = new Map(local.map((b) => [b.project.id, b]))
  const remoteMap = new Map(remote.map((b) => [b.project.id, b]))
  const ids = new Set([...localMap.keys(), ...remoteMap.keys()])
  const items: ProjectBundle[] = []

  for (const id of ids) {
    const l = localMap.get(id)
    const r = remoteMap.get(id)
    if (!l && !r) continue

    const tomb = tombMap.get(id) ?? 0
    const ls = l ? (l.project.updatedAt ?? l.project.createdAt ?? 0) : 0
    const rs = r ? (r.project.updatedAt ?? r.project.createdAt ?? 0) : 0
    if (tomb > Math.max(ls, rs)) continue

    if (!l) {
      items.push(r as ProjectBundle)
      stats.pulled++
      continue
    }
    if (!r) {
      items.push(l)
      stats.pushed++
      continue
    }

    if (ls === rs && !canonicalEqual(l, r)) {
      stats.conflicts++
      if (stats.conflictItems.length < CONFLICT_ITEMS_CAP) {
        stats.conflictItems.push({
          id,
          kind: 'project',
          label: l.project.title,
          localText: JSON.stringify(l, null, 2),
          remoteText: JSON.stringify(r, null, 2),
          localEntity: l,
          remoteEntity: r,
        })
      }
    }
    const winner = rs > ls ? r : l
    items.push(winner as ProjectBundle)
    if (!canonicalEqual(l, r)) {
      if (rs > ls) stats.pulled++
      else stats.pushed++
    }
  }

  return { items }
}

export function mergeBundles(localIn: SyncBundle, remoteIn: SyncBundle): { bundle: SyncBundle; stats: MergeStats } {
  // 两端时间戳先钳制：未来时钟/伪造包不应永久赢下 LWW，也不应让墓碑压死本地
  const local = clampBundleTs(localIn)
  const remote = clampBundleTs(remoteIn)
  // 旧包没有 projects 字段：合并结果也不能补成 []，否则整库还原会把它当成
  // “远端明确没有项目”而删光本地项目。只有任一端声明过 projects 才输出该字段。
  const hasProjects = localIn.projects !== undefined || remoteIn.projects !== undefined
  const stats: MergeStats = { pulled: 0, pushed: 0, deleted: 0, conflicts: 0, conflictItems: [] }
  const localTomb = new Map(local.tombstones.map((t) => [t.id, t.deletedAt]))
  const remoteTomb = new Map((remote.tombstones ?? []).map((t) => [t.id, t.deletedAt]))
  // 墓碑只合并一次，五类实体共用同一份 Map（原实现每个实体各合并一遍全量墓碑）
  const tomb = mergeTombMaps(localTomb, remoteTomb)

  const p = mergeEntities<Prompt>('prompt', { local: local.prompts, remote: remote.prompts ?? [], tomb }, stats)
  const g = mergeEntities<Group>('group', { local: local.groups, remote: remote.groups ?? [], tomb }, stats)
  const tRaw = mergeEntities<Tag>('tag', { local: local.tags, remote: remote.tags ?? [], tomb }, stats)
  const s = mergeEntities<Source>('source', { local: local.sources, remote: remote.sources ?? [], tomb }, stats)
  const pr = mergeProjects(local.projects ?? [], remote.projects ?? [], tomb, stats)

  // 标签按名字折叠：标签 id 是各设备本地生成的，同名标签在两台设备上 id 不同，
  // 不折叠会导致每同步一次标签就翻倍。prompt 引用标签用的是名字，所以折叠是安全的。
  const { items: tags, aliasIds, aliasToCanonical } = dedupeTags(tRaw.items)
  const rewrittenPrompts = rewriteTagRefs(p.items, aliasToCanonical)

  // 只保留「确实已被删除」的墓碑，避免无限膨胀
  const alive = new Set<string>([
    ...p.items.map((x) => x.id),
    ...g.items.map((x) => x.id),
    ...tags.map((x) => x.id),
    ...s.items.map((x) => x.id),
    ...pr.items.map((b) => b.project.id),
  ])
  const mergedTombs = new Map<string, number>()
  for (const [id, at] of tomb) {
    if (alive.has(id)) continue
    // 不按时间淘汰：删除记录是跨设备传播的唯一依据，丢掉会让离线设备复活条目
    mergedTombs.set(id, at)
  }
  // 被折叠掉的别名标签也要作为墓碑传播，否则对端本地的重复行删不掉
  const now = Date.now()
  for (const id of aliasIds) if (!alive.has(id)) mergedTombs.set(id, now)
  stats.deleted = mergedTombs.size

  // 用原始墓碑里记录的 kind，缺失时按 id 前缀推断
  const kindOf = new Map<string, EntityKind>()
  for (const t of [...local.tombstones, ...(remote.tombstones ?? [])]) kindOf.set(t.id, t.kind)

  return {
    bundle: {
      format: 'prompt-forge-sync',
      version: 2,
      deviceId: local.deviceId,
      deviceName: local.deviceName,
      updatedAt: Date.now(),
      prompts: rewrittenPrompts,
      groups: g.items,
      tags,
      sources: s.items,
      ...(hasProjects ? { projects: pr.items } : {}),
      tombstones: [...mergedTombs].map(([id, deletedAt]) => ({ id, deletedAt, kind: kindOf.get(id) ?? inferKind(id) })),
    },
    stats,
  }
}
