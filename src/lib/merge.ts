/**
 * 同步合并纯逻辑（从 sync.ts 抽出）：零 DB / WebDAV / store 依赖，Node 可直接断言。
 *
 * 冲突语义：两端同一时间戳（updatedAt 并列）且内容不同 → 同分冲突，
 * 合并结果保留本地版（并列时本地胜出），但远端版完整留档在 SyncConflict 里，
 * 供事后逐条改判（改用远端版 / 两者都留）——只存 diff 文本无法执行改判。
 */
import type { EntityKind, Group, ProjectBundle, Prompt, Source, SyncBundle, Tag, Tombstone } from './types.ts'
import { tombKey, tombRawId } from './tombstones.ts'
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

const VALID_TOMB_KINDS = new Set<string>(['prompt', 'group', 'tag', 'source', 'project'])

/** 合并后墓碑只剩 id + 时间，用 id 前缀还原实体类型（兜底用，正常应来自原始墓碑） */
const inferKind = (id: string): EntityKind =>
  id.startsWith('grp_') ? 'group' : id.startsWith('tag_') ? 'tag' : id.startsWith('src_') ? 'source' : 'prompt'

interface MergeCoreSpec<T> {
  local: T[]
  remote: T[]
  tomb: Map<string, number>
  idOf: (x: T) => string
  stampOf: (x: T) => number
  labelOf: (x: T) => string
}

/**
 * 实体/项目共用合并主循环（M-067 去重：消除 mergeEntities 与 mergeProjects 55 行复制）。
 * LWW、同分冲突留档、墓碑优先逻辑只维护一份；stats.deleted 只在墓碑实际压掉现存行时累加（M-069）。
 */
function mergeCore<T>(kind: EntityKind, spec: MergeCoreSpec<T>, stats: MergeStats): { items: T[] } {
  const { local, remote, tomb: tombMap, idOf, stampOf: stamp, labelOf } = spec
  const localMap = new Map(local.map((x) => [idOf(x), x]))
  const remoteMap = new Map(remote.map((x) => [idOf(x), x]))
  const ids = new Set([...localMap.keys(), ...remoteMap.keys()])
  const items: T[] = []

  for (const id of ids) {
    const l = localMap.get(id)
    const r = remoteMap.get(id)
    if (!l && !r) continue

    const tomb = tombMap.get(id) ?? 0
    const ls = l ? stamp(l) : 0
    const rs = r ? stamp(r) : 0

    // 墓碑最优先：只要删除时间晚于任何现存版本，就保持删除。
    if (tomb > Math.max(ls, rs)) {
      stats.deleted++
      continue
    }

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

    if (ls === rs && !canonicalEqual(l, r)) {
      stats.conflicts++
      if (stats.conflictItems.length < CONFLICT_ITEMS_CAP) {
        stats.conflictItems.push({
          id,
          kind,
          label: labelOf(l),
          localText: entityDiffText(l, kind),
          remoteText: entityDiffText(r, kind),
          localEntity: l,
          remoteEntity: r,
        })
      }
    }
    const winner = rs > ls ? r : l
    items.push(winner as T)
    if (!canonicalEqual(l, r)) {
      if (rs > ls) stats.pulled++
      else stats.pushed++
    }
  }

  return { items }
}

function mergeEntities<T extends { id: string }>(
  kind: EntityKind,
  { local, remote, tomb: tombMap }: { local: T[]; remote: T[]; tomb: Map<string, number> },
  stats: MergeStats,
): { items: T[] } {
  return mergeCore<T>(
    kind,
    {
      local,
      remote,
      tomb: tombMap,
      idOf: (x) => x.id,
      stampOf: (x) => stampOf(x as { updatedAt?: number; createdAt?: number }),
      labelOf: entityLabel,
    },
    stats,
  )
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
  // 与 mergeEntities 共用 mergeCore（M-067）；项目以 project.updatedAt 与 project.title 参与比较
  return mergeCore<ProjectBundle>(
    'project',
    {
      local,
      remote,
      tomb: tombMap,
      idOf: (b) => b.project.id,
      stampOf: (b) => stampOf(b.project),
      labelOf: (b) => b.project.title,
    },
    stats,
  )
}

export function mergeBundles(localIn: SyncBundle, remoteIn: SyncBundle): { bundle: SyncBundle; stats: MergeStats } {
  // 两端时间戳先钳制：未来时钟/伪造包不应永久赢下 LWW，也不应让墓碑压死本地
  const local = clampBundleTs(localIn)
  const remote = clampBundleTs(remoteIn)
  // 旧包没有 projects 字段：合并结果也不能补成 []，否则整库还原会把它当成
  // “远端明确没有项目”而删光本地项目。只有任一端声明过 projects 才输出该字段。
  const hasProjects = localIn.projects !== undefined || remoteIn.projects !== undefined
  const stats: MergeStats = { pulled: 0, pushed: 0, deleted: 0, conflicts: 0, conflictItems: [] }
  // 墓碑按 (kind, 裸 id) 身份合并：不同 kind 共用同一裸 id 时互不影响（F-02/M-068）；
  // 兼容旧包缺 kind 字段时按 id 前缀推断；线格式输出为 { id, deletedAt, kind }，有 deviceId 时一并保留（DEV-18）。
  const mergedTombsInfo = new Map<string, { kind: EntityKind; rawId: string; deletedAt: number; deviceId?: string }>()
  const allTombs: Tombstone[] = [...(local.tombstones ?? []), ...(remote.tombstones ?? [])]
  for (const rawT of allTombs) {
    const rawId = tombRawId(rawT)
    const kind: EntityKind = rawT.kind && VALID_TOMB_KINDS.has(rawT.kind) ? rawT.kind : inferKind(rawId)
    const k = tombKey(kind, rawId)
    const prev = mergedTombsInfo.get(k)
    const dev = typeof rawT.deviceId === 'string' && rawT.deviceId ? rawT.deviceId : undefined
    if (!prev || rawT.deletedAt > prev.deletedAt) {
      const keepDev = dev ?? prev?.deviceId
      mergedTombsInfo.set(k, { kind, rawId, deletedAt: rawT.deletedAt, ...(keepDev ? { deviceId: keepDev } : {}) })
    } else if (rawT.deletedAt === prev.deletedAt && dev && (!prev.deviceId || dev < prev.deviceId)) {
      // 同 deletedAt 并列时取字典序最小 deviceId，保证合并与两端输入顺序无关（交换律）
      mergedTombsInfo.set(k, { ...prev, deviceId: dev })
    }
  }
  const kindTombMaps = new Map<EntityKind, Map<string, number>>()
  for (const info of mergedTombsInfo.values()) {
    let m = kindTombMaps.get(info.kind)
    if (!m) {
      m = new Map()
      kindTombMaps.set(info.kind, m)
    }
    m.set(info.rawId, Math.max(m.get(info.rawId) ?? 0, info.deletedAt))
  }
  const emptyTomb = new Map<string, number>()
  const tombOf = (kind: EntityKind): Map<string, number> => kindTombMaps.get(kind) ?? emptyTomb

  const p = mergeEntities<Prompt>(
    'prompt',
    { local: local.prompts, remote: remote.prompts ?? [], tomb: tombOf('prompt') },
    stats,
  )
  const g = mergeEntities<Group>(
    'group',
    { local: local.groups, remote: remote.groups ?? [], tomb: tombOf('group') },
    stats,
  )
  const tRaw = mergeEntities<Tag>('tag', { local: local.tags, remote: remote.tags ?? [], tomb: tombOf('tag') }, stats)
  const s = mergeEntities<Source>(
    'source',
    { local: local.sources, remote: remote.sources ?? [], tomb: tombOf('source') },
    stats,
  )
  const pr = mergeProjects(local.projects ?? [], remote.projects ?? [], tombOf('project'), stats)

  // 标签按名字折叠：标签 id 是各设备本地生成的，同名标签在两台设备上 id 不同，
  // 不折叠会导致每同步一次标签就翻倍。prompt 引用标签用的是名字，所以折叠是安全的。
  const { items: tags, aliasIds, aliasToCanonical } = dedupeTags(tRaw.items)
  const rewrittenPrompts = rewriteTagRefs(p.items, aliasToCanonical)

  // 只保留「同 kind 对应实体已不存活」的墓碑：按 (kind, 裸 id) 判断存活，避免跨 kind 同 id 误删墓碑
  const alive = new Set<string>([
    ...p.items.map((x) => tombKey('prompt', x.id)),
    ...g.items.map((x) => tombKey('group', x.id)),
    ...tags.map((x) => tombKey('tag', x.id)),
    ...s.items.map((x) => tombKey('source', x.id)),
    ...pr.items.map((b) => tombKey('project', b.project.id)),
  ])
  const outTombs = new Map<string, { id: string; deletedAt: number; kind: EntityKind; deviceId?: string }>()
  for (const info of mergedTombsInfo.values()) {
    if (alive.has(tombKey(info.kind, info.rawId))) continue
    outTombs.set(tombKey(info.kind, info.rawId), {
      id: info.rawId,
      deletedAt: info.deletedAt,
      kind: info.kind,
      ...(info.deviceId ? { deviceId: info.deviceId } : {}),
    })
  }
  // 被折叠掉的别名标签也要作为墓碑传播，否则对端本地的重复行删不掉；
  // 这些标签行是本次合并真实移除的行，计入 stats.deleted（而历史保留墓碑不计入，M-069）。
  const now = Date.now()
  let foldedTags = 0
  for (const id of aliasIds) {
    if (alive.has(tombKey('tag', id))) continue
    foldedTags++
    const k = tombKey('tag', id)
    if (!outTombs.has(k)) outTombs.set(k, { id, deletedAt: now, kind: 'tag' })
  }
  stats.deleted += foldedTags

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
      tombstones: [...outTombs.values()],
    },
    stats,
  }
}
