/**
 * 导入与源同步：importRawPrompts（新增/更新/跳过/三态冲突）与 syncSource。
 * 从 actions.ts 拆出；外部调用方仍经由 actions.ts 门面导入。
 */
import { db, getSetting, setSetting } from './db.ts'
import type { Group, Prompt, PromptType, RawPrompt, Tag } from './types.ts'
import { extractVariables, promptHashOf, uid } from './utils.ts'
import { mergeVariables } from './editorlogic.ts'
import { classifyImport, mergeRawTags, isLocallyEdited } from './importdecision.ts'
import { MAX_IMPORT_GROUPS, MAX_IMPORT_TAGS } from './syncguard.ts'
import { fetchText, normalizeUrl, parsePrompts, parsePromptsDetailed, type ProxyMode } from './importers.ts'
import { openFromStorage } from './secrets.ts'
import { HAS_SECRET_VAULT, originOfUrl } from './secret-vault.ts'
import { requestReload, toast } from './uibridge.ts'
import { getLang, translate, type TFunction } from './i18n.ts'
import { runExclusive } from './cross-tab.ts'
import { groupKey, loadGroupCache, resolveSourceHeaders } from './organize-actions.ts'
import { TAG_COLORS } from './tagmanage.ts'

/* ---------------- 导入 ---------------- */

export interface ImportOptions {
  sourceId?: string | null
  groupId?: string | null
  groupMode?: 'fixed' | 'auto' | 'none'
  dedupe?: boolean
  extraTags?: string[]
  typeOverride?: PromptType | null
  markFavorite?: boolean
  /**
   * 该源上次同步完成的时间。只有源同步会传，用于三态判定：
   * 条目 updatedAt 晚于它 = 本地在同步后改过，远端再来改时不能静默覆盖。
   */
  lastSyncAt?: number
  /** 附加写入源 lastSyncMessage 的说明（如 JSONL 解析失败跳过行数提示） */
  parseNote?: string
  /** 可选策略：远端本次不再下发的本源活跃条目移入回收站（默认 false，只增改不删本地） */
  pruneMissingToTrash?: boolean
  /** 进度回调（每处理 100 条一次）：超大文件导入向导用它渲染进度条 */
  onProgress?: (done: number, total: number) => void
}

export const SOURCE_SYNC_STATS_KEY = 'sources.lastSyncStats'

export interface SourceSyncStatsParams {
  added: number
  updated: number
  skipped: number
  conflicted: number
  parseNote: string
  pruned?: number
  crossSkipped?: number
}

/** 按给定语言格式源同步摘要文本（lastSyncMessage 回退字符串与实时渲染共用同一模板） */
export function formatSourceSyncMessage(t: TFunction, lang: string, p: SourceSyncStatsParams): string {
  const base = t('sources.lastSyncStats', { added: p.added, updated: p.updated, skipped: p.skipped })
  const conf = p.conflicted > 0 ? t('sources.lastSyncConflicts', { count: p.conflicted }) : ''
  const cross = p.crossSkipped && p.crossSkipped > 0 ? t('sources.lastSyncCrossSkipped', { count: p.crossSkipped }) : ''
  const prune = p.pruned && p.pruned > 0 ? t('sources.lastSyncPruned', { count: p.pruned }) : ''
  const extra = p.parseNote ? (lang === 'en' ? '; ' : '；') + p.parseNote : ''
  return base + conf + cross + prune + extra
}

/** SourcesDialog 渲染源状态消息：优先按持久化结构化 key/params 用当前语言翻译，兼容旧字符串数据 */
export function renderSourceSyncMessage(
  s: { lastSyncKey?: string | null; lastSyncParams?: Record<string, unknown> | null; lastSyncMessage?: string },
  t: TFunction,
  lang: string,
): string {
  const lp = s.lastSyncParams
  if (
    s.lastSyncKey === SOURCE_SYNC_STATS_KEY &&
    lp &&
    typeof lp.added === 'number' &&
    typeof lp.updated === 'number' &&
    typeof lp.skipped === 'number'
  ) {
    return formatSourceSyncMessage(t, lang, {
      added: lp.added,
      updated: lp.updated,
      skipped: lp.skipped,
      conflicted: typeof lp.conflicted === 'number' ? lp.conflicted : 0,
      parseNote: typeof lp.parseNote === 'string' ? lp.parseNote : '',
      pruned: typeof lp.pruned === 'number' ? lp.pruned : undefined,
      crossSkipped: typeof lp.crossSkipped === 'number' ? lp.crossSkipped : undefined,
    })
  }
  return s.lastSyncMessage ?? ''
}

export interface ImportResult {
  added: number
  updated: number
  skipped: number
  /** 本地已修改、保留本地版本条数（源同步三态冲突） */
  conflicted: number
  /** 从回收站/归档恢复为启用的条目数（updated 的子集，单独计数供「备份包体检」展示） */
  revived: number
  ids: string[]
  /** 备份包预览/导入：包含的版本历史条数 */
  versions?: number
  /** 备份包预览/导入：包含的视频项目数 */
  projects?: number
  /** 可选「远端缺失移入回收站」策略本次移入回收站的条数（仅 >0 时存在，保证默认结果形状不变） */
  pruned?: number
  /** 因内容指纹与「其它源」条目重复而跨源去重跳过的条数（与本地内容未变化跳过区分，仅 >0 时存在） */
  crossSourceSkipped?: number
}

/* ------- 导入匹配：importRawPrompts 与备份包体检（previewBundle）共用同一套判定，防两处漂移 ------- */

export interface MatchMaps {
  byRemote: Map<string, Prompt>
  byHash: Map<string, Prompt>
  /** 源内标题唯一的条目：内容指纹会随本地编辑变化，标题是此时唯一稳定的线索 */
  byTitle: Map<string, Prompt>
}

/** 与落库行 buildNewPrompt 完全一致的标题/正文归一口径：哈希必须基于最终落库字段计算（M-053） */
function normalizeImportFields(r: RawPrompt, index: number): { title: string; content: string } {
  const content = (r.content ?? '').trim()
  const title =
    (r.title ?? '').trim() || (content ? content.slice(0, 40).replace(/\s+/g, ' ') : `导入条目 ${index + 1}`)
  return { title, content }
}

export async function buildMatchMaps(
  raws: RawPrompt[],
  opts: { sourceId?: string | null; dedupe?: boolean },
): Promise<{ maps: MatchMaps; hashes: string[] }> {
  const sourceId = opts.sourceId ?? null
  // 已存在的条目（限该源），用于增量更新
  const existing: Prompt[] = sourceId ? await db.prompts.where('sourceId').equals(sourceId).toArray() : []
  const byRemote = new Map<string, Prompt>()
  for (const p of existing) if (p.remoteId) byRemote.set(p.remoteId, p)
  // 标题索引只认「源内唯一」的标题：重名时无法判断对应哪一条，宁可走新增也不猜。
  const titleSeen = new Map<string, number>()
  for (const p of existing) {
    const key = p.title.trim()
    titleSeen.set(key, (titleSeen.get(key) ?? 0) + 1)
  }
  const byTitle = new Map<string, Prompt>()
  for (const p of existing) {
    const key = p.title.trim()
    if (key && titleSeen.get(key) === 1) byTitle.set(key, p)
  }
  // 内容指纹去重（跨源）
  const hashes = raws.map((r, i) => {
    const { title, content } = normalizeImportFields(r, i)
    return promptHashOf({ title, content, negative: r.negative, messages: r.messages })
  })
  const byHash = new Map<string, Prompt>()
  for (let i = 0; i < hashes.length; i += 400) {
    const chunk = hashes.slice(i, i + 400)
    const found = await db.prompts.where('contentHash').anyOf(chunk).toArray()
    for (const p of found) if (!byHash.has(p.contentHash)) byHash.set(p.contentHash, p)
  }
  return { maps: { byRemote, byHash, byTitle }, hashes }
}

// opts.dedupe === false 时不做内容指纹匹配（用户显式要保留重复项），
// 但 remoteId 增量更新仍然生效，否则源同步会退化成纯追加
export function pickPrev(
  r: RawPrompt,
  hash: string,
  title: string,
  content: string,
  maps: MatchMaps,
  dedupe: boolean | undefined,
): Prompt | undefined {
  const byRemote = r.remoteId ? maps.byRemote.get(r.remoteId) : undefined
  if (byRemote) return byRemote
  if (dedupe === false) return undefined
  const byHash = maps.byHash.get(hash)
  // 指纹碰撞兜底：命中 hash 后仍做 title/content 精确比对，
  // 即便 128 位 hash 有理论碰撞，也不误判为「更新」覆盖既有内容
  const exact = byHash && byHash.title === title && byHash.content === content ? byHash : undefined
  if (exact) return exact
  // 本地改过内容后指纹必然变化，此时用源内唯一标题找回原条目，
  // 否则同一来源的条目会在每次同步时被当成新条目再导一遍（无限重复）。
  return maps.byTitle.get(title.trim())
}

// 纯函数在 ./importdecision.ts（零 DB 依赖，Node 可断言）
export { classifyImport, type ImportClass } from './importdecision.ts'

/* ------- 行构建：optional 字段表 + 新增/更新两个纯构造函数（防两处展开漂移） ------- */

/**
 * 备份包才携带的可选字段表：raw 有值才覆盖（undefined 保持目标行原值/默认值）。
 * 新增行与更新行共用同一张表，避免 favorite/pinned 的 0|1 转换各写一遍。
 */
/** group 路径按 / 拆分的最大层级深度：防异常深链撑爆分组树（PM-21） */
const MAX_GROUP_PATH_DEPTH = 16

const OPTIONAL_RAW_FIELDS: { key: keyof RawPrompt; to?: (v: unknown) => unknown }[] = [
  { key: 'usageCount' },
  { key: 'favorite', to: (v) => (v ? 1 : 0) },
  { key: 'rating' },
  { key: 'notes' },
  { key: 'params' },
  { key: 'createdAt' },
  { key: 'status' },
  { key: 'pinned', to: (v) => (v ? 1 : 0) },
  { key: 'lastUsedAt' },
]

function rawOptionalFields(r: RawPrompt): Partial<Prompt> {
  const out: Record<string, unknown> = {}
  for (const f of OPTIONAL_RAW_FIELDS) {
    const v = r[f.key]
    if (v === undefined) continue
    out[f.key] = f.to ? f.to(v) : v
  }
  return out as Partial<Prompt>
}

interface RowContext {
  now: number
  hash: string
  sourceId: string | null
  groupId: string | null
  groupMode: 'fixed' | 'auto' | 'none'
  title: string
  content: string
  typeOverride?: PromptType | null
}

/** 已存在条目的更新行：以 prev 为底，overlay raw 中新到的字段（undefined 不覆盖） */
function buildUpdatePrompt(prev: Prompt, r: RawPrompt, c: RowContext): Prompt {
  return {
    ...prev,
    title: c.title,
    content: c.content,
    // type 保留：r.type 未提供时用 prev.type，不重置为 'text'
    type: c.typeOverride ?? r.type ?? prev.type ?? 'text',
    description: r.description ?? prev.description,
    messages: r.messages ?? prev.messages,
    negative: r.negative ?? prev.negative,
    pipeline: r.pipeline ?? prev.pipeline,
    author: r.author ?? prev.author,
    model: r.model ?? prev.model,
    tags: mergeRawTags(prev.tags, r.tags),
    groupId: c.groupMode === 'none' ? prev.groupId : c.groupId,
    sourceId: r.sourceId !== undefined ? r.sourceId : (c.sourceId ?? prev.sourceId),
    remoteId: r.remoteId ?? prev.remoteId,
    // 变量元数据合并：patch 优先 > cur 回落，文本源含 content+negative+messages
    variables:
      r.variables ??
      mergeVariables(prev.variables, undefined, [
        c.content,
        r.negative ?? prev.negative ?? '',
        ...(r.messages ?? prev.messages ?? []).map((m) => m.content),
      ]),
    contentHash: c.hash,
    updatedAt: r.updatedAt ?? c.now,
    ...rawOptionalFields(r),
  }
}

/** 新建条目的插入行：raw 缺失字段按默认值补齐（active/未收藏/未置顶/0 次使用） */
function buildNewPrompt(r: RawPrompt, c: RowContext, tags: string[], markFavorite?: boolean): Prompt {
  return {
    // 可选字段先铺底，显式默认值（含 markFavorite 覆盖）在后，保持原有优先级
    ...rawOptionalFields(r),
    id: uid('pm_'),
    title: c.title,
    content: c.content,
    type: c.typeOverride ?? r.type ?? 'text',
    description: r.description,
    messages: r.messages,
    negative: r.negative,
    params: r.params,
    pipeline: r.pipeline,
    model: r.model,
    groupId: c.groupId,
    tags,
    sourceId: r.sourceId !== undefined ? r.sourceId : c.sourceId,
    remoteId: r.remoteId,
    author: r.author,
    variables:
      r.variables ??
      extractVariables([c.content, r.negative ?? '', ...(r.messages ?? []).map((m) => m.content)].join('\n')),
    status: r.status ?? 'active',
    favorite: r.favorite ? 1 : markFavorite ? 1 : 0,
    pinned: r.pinned ? 1 : 0,
    usageCount: r.usageCount ?? 0,
    contentHash: c.hash,
    createdAt: r.createdAt ?? c.now,
    updatedAt: r.updatedAt ?? c.now,
  }
}

export async function importRawPrompts(raws: RawPrompt[], opts: ImportOptions = {}): Promise<ImportResult> {
  const now = Date.now()
  const groupMode = opts.groupMode ?? 'none'
  const sourceId = opts.sourceId ?? null

  // 规模上限预检（纯计算，放事务外 fail-fast）
  if (groupMode === 'auto') {
    const names = new Set<string>()
    for (const r of raws) {
      if (!r.group) continue
      const segs = r.group
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, MAX_GROUP_PATH_DEPTH)
      if (segs.length) names.add(segs.join('/'))
    }
    if (names.size > MAX_IMPORT_GROUPS) {
      throw new Error(`本次导入声明了 ${names.size} 个分组，超过 ${MAX_IMPORT_GROUPS} 个上限，已中止`)
    }
  }
  const allTags = new Set<string>(opts.extraTags ?? [])
  for (const r of raws) for (const t of r.tags ?? []) allTags.add(t)
  if (allTags.size > MAX_IMPORT_TAGS) {
    throw new Error(`本次导入声明了 ${allTags.size} 个标签，超过 ${MAX_IMPORT_TAGS} 个上限，已中止`)
  }

  const parentGroupId = opts.groupId ?? null
  const lastSyncAt = opts.lastSyncAt ?? 0
  const typeOverride = opts.typeOverride ?? null

  // 事务外完成预读与纯计算规划（不产生长事务写锁、不跨原生 async 边界破坏 Dexie 事务上下文）：
  // 真实浏览器 IndexedDB 下，若事务回调内多层原生 async 辅助函数夹纯内存返回，会触发 PrematureCommitError。
  const { maps, hashes } = await buildMatchMaps(raws, opts)
  const groupCache = groupMode === 'auto' ? await loadGroupCache() : null
  const newGroups: Group[] = []

  const resolveGroupIdSync = (r: RawPrompt): string | null => {
    if (groupMode === 'auto' && r.group && groupCache) {
      // PM-21：group 字符串按 / 拆为层级路径逐层复用/新建分组，不再建含斜杠的单层字面组
      const segs = r.group
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, MAX_GROUP_PATH_DEPTH)
      if (!segs.length) return parentGroupId
      let curParent: string | null = parentGroupId
      for (const name of segs) {
        const key = groupKey(name, curParent)
        const hit = groupCache.byKey.get(key)
        if (hit) {
          curParent = hit
          continue
        }
        const siblings = groupCache.all.filter((g) => (g.parentId ?? null) === (curParent ?? null))
        const g: Group = {
          id: uid('grp_'),
          name,
          parentId: curParent,
          order: siblings.length,
          createdAt: now,
          updatedAt: now,
        }
        groupCache.all.push(g)
        groupCache.byKey.set(key, g.id)
        newGroups.push(g)
        curParent = g.id
      }
      return curParent
    }
    return parentGroupId
  }

  const makeCtx = (title: string, content: string, groupId: string | null, hash: string): RowContext => ({
    now,
    hash,
    sourceId,
    groupId,
    groupMode: groupMode as RowContext['groupMode'],
    title,
    content,
    typeOverride,
  })

  let skipped = 0
  let crossSourceSkippedCount = 0
  let revived = 0
  const tagNames = new Set<string>(opts.extraTags ?? [])
  const pendingWrites = new Map<string, Prompt>()
  const newRowIds = new Set<string>()
  const matchedSourceRowIds = new Set<string>()
  const consumedUpdateIds = new Set<string>()
  const conflictedSet = new Set<string>()
  const reviveSet = new Set<string>()

  // PM-01：未解决「本地已改」冲突按源持久登记在 settings（不改 IndexedDB schema），
  // 即使源级 lastSyncAt 已推进，后续第 2、第 3 次同步仍继续保护这些本地编辑不被静默覆盖。
  // 直到本地内容与远端一致（cls.action === 'skip'）或被成功合并/改判后才从登记中移除。
  const conflictGuardKey = sourceId ? `source:conflictGuard:${sourceId}` : null
  const guardRow = conflictGuardKey ? await db.settings.get(conflictGuardKey) : undefined
  const prevGuard =
    guardRow && guardRow.value && typeof guardRow.value === 'object' && !Array.isArray(guardRow.value)
      ? (guardRow.value as Record<string, number>)
      : {}
  const nextGuard: Record<string, number> = { ...prevGuard }

  for (let i = 0; i < raws.length; i++) {
    if (opts.onProgress && (i % 100 === 0 || i === raws.length - 1)) opts.onProgress(i, raws.length)
    const r = raws[i]
    const { title, content } = normalizeImportFields(r, i)
    // 空正文跳过必须计入 skipped（F-33：向导显示条数与入库/toast 一致）
    if (!content && !r.messages?.length) {
      skipped++
      continue
    }
    const lookupHash = hashes[i]
    const tags = [...new Set([...(r.tags ?? []), ...(opts.extraTags ?? [])])]
    tags.forEach((t) => tagNames.add(t))

    const prev = pickPrev(r, lookupHash, title, content, maps, opts.dedupe)
    // 跨源 byHash 命中不抢改（M-055/F-17）——仅针对「已归属另一个非空 sourceId」的条目；
    // sourceId 为 null 的未关联条目（删源保留/本地手建）允许被当前源认领关联（PM-11 重加源死锁修复）。
    const targetSid = prev ? (r.sourceId !== undefined ? r.sourceId : sourceId) : sourceId
    if (prev) {
      const remoteHit =
        r.sourceId !== undefined || sourceId !== null
          ? r.remoteId
            ? maps.byRemote.get(r.remoteId)?.id
            : undefined
          : undefined
      const isCrossSource = prev.sourceId != null && prev.sourceId !== targetSid && prev.id !== remoteHit
      if (isCrossSource) {
        skipped++
        crossSourceSkippedCount++
        continue
      }
    }
    // 非跨源跳过且匹配到本地行：记入本次远端仍存在的源行集合（供可选 pruneMissingToTrash 精确判断远端消失项）
    if (prev && (prev.sourceId === sourceId || targetSid === sourceId)) matchedSourceRowIds.add(prev.id)

    // 未关联条目内容已与远端一致（无需覆盖正文）：仅补齐 sourceId/remoteId 归属关联并计一次更新
    if (prev && prev.sourceId == null && targetSid != null && !newRowIds.has(prev.id)) {
      const clsLink = classifyImport(prev, lookupHash, title, r)
      if (clsLink.action === 'skip') {
        const linkRow: Prompt = {
          ...prev,
          sourceId: targetSid,
          remoteId: r.remoteId ?? prev.remoteId,
        }
        pendingWrites.set(linkRow.id, linkRow)
        maps.byHash.set(linkRow.contentHash, linkRow)
        if (conflictGuardKey) delete nextGuard[linkRow.id]
        continue
      }
    }

    const cls = classifyImport(prev, lookupHash, title, r)
    if (cls.action === 'skip' && prev) {
      if (conflictGuardKey && prev.id in nextGuard) delete nextGuard[prev.id]
      skipped++
      continue
    }
    const groupId = resolveGroupIdSync(r)
    if (cls.action === 'update' && prev) {
      if (!newRowIds.has(prev.id)) {
        if (consumedUpdateIds.has(prev.id)) {
          conflictedSet.add(prev.id)
          continue
        }
        // 只对「同属当前源」的条目套用本源 lastSyncAt 基线与冲突登记；
        // 未关联（sourceId=null）或其它源条目首次被本源认领时不按本源基线误判冲突（PM-11）。
        const belongsToThisSource = prev.sourceId != null && prev.sourceId === targetSid
        if (belongsToThisSource && ((conflictGuardKey && prev.id in nextGuard) || isLocallyEdited(prev, lastSyncAt))) {
          conflictedSet.add(prev.id)
          if (conflictGuardKey) nextGuard[prev.id] = prev.updatedAt || now
          continue
        }
        consumedUpdateIds.add(prev.id)
        if (cls.revived && !reviveSet.has(prev.id)) {
          reviveSet.add(prev.id)
          revived++
        }
      }
      const row = buildUpdatePrompt(prev, r, makeCtx(title, content, groupId, lookupHash))
      row.contentHash = promptHashOf(row)
      pendingWrites.set(row.id, row)
      maps.byHash.set(lookupHash, row)
      maps.byHash.set(row.contentHash, row)
      continue
    }

    const p = buildNewPrompt(r, makeCtx(title, content, groupId, lookupHash), tags, opts.markFavorite)
    p.contentHash = promptHashOf(p)
    pendingWrites.set(p.id, p)
    newRowIds.add(p.id)
    maps.byHash.set(lookupHash, p)
    maps.byHash.set(p.contentHash, p)
  }

  let prunedCount = 0
  const allPending = [...pendingWrites.values()]
  const toAdd = allPending.filter((p) => newRowIds.has(p.id))
  const toUpdate = allPending.filter((p) => !newRowIds.has(p.id))
  if (conflictGuardKey) {
    for (const row of allPending) delete nextGuard[row.id]
  }
  const tagNamesArr = [...tagNames]
  const result: ImportResult = {
    added: toAdd.length,
    updated: toUpdate.length,
    skipped,
    conflicted: conflictedSet.size,
    revived,
    ids: [...toAdd.map((p) => p.id), ...toUpdate.map((p) => p.id)],
  }

  // M-057/F-15 原子提交：分组创建、标签补齐、prompts 增改、sources 状态全部在同一事务内提交。
  // 事务内只用普通非 async 回调返回 Dexie Promise 链（.then 微任务保留 psd），不 await 任何原生 Promise/原生 async 函数，
  // 彻底杜绝真实浏览器 IndexedDB 的 PrematureCommitError（Transaction committed too early）。
  await db.transaction('rw', db.prompts, db.groups, db.tags, db.sources, db.settings, () => {
    const missingTagsOut: Tag[] = []
    return db.tags
      .count()
      .then((total) =>
        db.tags
          .where('name')
          .anyOf(tagNamesArr)
          .toArray()
          .then((existingTagRows) => {
            const have = new Set(existingTagRows.map((t) => t.name))
            const missing = tagNamesArr.filter((n) => !have.has(n))
            missing.forEach((name, i) => {
              missingTagsOut.push({
                id: uid('tag_'),
                name,
                color: TAG_COLORS[(total + i) % TAG_COLORS.length],
                createdAt: now,
                updatedAt: now,
              })
            })
            return missingTagsOut.length ? db.tags.bulkPut(missingTagsOut) : undefined
          }),
      )
      .then(() => (newGroups.length ? db.groups.bulkPut(newGroups) : undefined))
      .then(() => (toAdd.length ? db.prompts.bulkPut(toAdd) : undefined))
      .then(() => (toUpdate.length ? db.prompts.bulkPut(toUpdate) : undefined))
      .then(() => {
        if (!sourceId || !opts.pruneMissingToTrash) return [] as Prompt[]
        return db.prompts.where('sourceId').equals(sourceId).toArray()
      })
      .then((sourceRows) => {
        // 仅把「当前仍归属本源、本次远端未下发、非已删/冲突保护」的 active 行移入回收站（可恢复，绝不硬删）
        const toTrash = sourceRows.filter(
          (p) => p.status === 'active' && p.sourceId === sourceId && !matchedSourceRowIds.has(p.id),
        )
        prunedCount = toTrash.length
        return toTrash.length
          ? db.prompts.bulkPut(toTrash.map((p) => ({ ...p, status: 'trashed' as const, updatedAt: now })))
          : undefined
      })
      .then(() => {
        if (!sourceId) return undefined
        return db.sources.get(sourceId).then((s) => {
          if (!s) return undefined
          return db.prompts
            .where('sourceId')
            .equals(sourceId)
            .count()
            .then((itemCount) => {
              const sp: SourceSyncStatsParams = {
                added: toAdd.length,
                updated: toUpdate.length,
                skipped,
                conflicted: conflictedSet.size,
                parseNote: opts.parseNote ?? '',
                ...(prunedCount > 0 ? { pruned: prunedCount } : {}),
                ...(crossSourceSkippedCount > 0 ? { crossSkipped: crossSourceSkippedCount } : {}),
              }
              const langNow = getLang()
              const tNow: TFunction = (k, p) => translate(langNow, k, p)
              return db.sources.put({
                ...s,
                itemCount,
                lastSyncAt: now,
                lastSyncStatus: 'ok',
                lastSyncAdded: toAdd.length,
                lastSyncUpdated: toUpdate.length,
                lastSyncKey: SOURCE_SYNC_STATS_KEY,
                lastSyncParams: sp,
                lastSyncMessage: formatSourceSyncMessage(tNow, langNow, sp),
              })
            })
        })
      })
      .then(() => {
        if (!conflictGuardKey) return undefined
        // 统一写对象（空对象表示无登记），保持 Dexie PromiseExtended<string> 类型一致且不引入原生 Promise
        return db.settings.put({ key: conflictGuardKey, value: nextGuard })
      })
      .then(() => result)
  })

  if (prunedCount > 0) result.pruned = prunedCount
  if (crossSourceSkippedCount > 0) result.crossSourceSkipped = crossSourceSkippedCount
  // 大批量写入：请求一次全量重载（事务提交后再触发 UI 刷新）
  if (result.added || result.updated || prunedCount > 0) requestReload()
  return result
}

/* ---------------- 源同步 ---------------- */

// 同源 single-flight：同一 sourceId 并发触发共享同一 Promise，避免重复下载与并发重复入库（M-058）
const sourceSyncFlights = new Map<string, Promise<ImportResult>>()

export interface SyncSourceOptions {
  proxy?: ProxyMode
  groupId?: string | null
  groupMode?: 'fixed' | 'auto' | 'none'
  silent?: boolean
  signal?: AbortSignal
  /** 覆盖全局 settings 的 pruneMissingToTrash 开关（不传则读 settings 默认 false） */
  pruneMissingToTrash?: boolean
}

export function syncSource(sourceId: string, opts: SyncSourceOptions = {}): Promise<ImportResult> {
  const inflight = sourceSyncFlights.get(sourceId)
  if (inflight) return inflight
  const p = runSyncSource(sourceId, opts).finally(() => {
    if (sourceSyncFlights.get(sourceId) === p) sourceSyncFlights.delete(sourceId)
  })
  sourceSyncFlights.set(sourceId, p)
  return p
}

async function runSyncSource(sourceId: string, opts: SyncSourceOptions): Promise<ImportResult> {
  const s = await db.sources.get(sourceId)
  if (!s) throw new Error('源不存在')
  try {
    const proxy = opts.proxy ?? (await getSetting<ProxyMode>('proxy', 'direct'))
    const pruneMissingToTrash =
      opts.pruneMissingToTrash ?? (await getSetting<boolean>('sources:pruneMissingToTrash', false)) === true
    const signalOpt = opts.signal ? { signal: opts.signal } : {}
    let text: string
    if (HAS_SECRET_VAULT) {
      // 桌面安全凭据库：headers 不再解密到前端；请求由 pf_fetch 按绑定来源注入
      const st = await resolveSourceHeaders(s)
      if (st.failed) {
        throw new Error(
          '已保存的源请求头无法迁移或解密（可能来自其他设备/用户账户，或迁移未确认），请在源管理中重新输入',
        )
      }
      const authArg =
        st.authRefs.length || opts.signal
          ? { ...(st.authRefs.length ? { authRefs: st.authRefs } : {}), ...signalOpt }
          : undefined
      text = await fetchText(s.url, undefined, proxy, authArg)
    } else {
      // 浏览器 / 非 Windows 降级路径保持不变
      const headers = s.headers ? await openFromStorage(s.headers) : undefined
      if (headers && s.headersOrigin) {
        const norm = normalizeUrl(s.url)
        const curOrigin = norm ? originOfUrl(norm) : null
        if (!curOrigin || curOrigin !== s.headersOrigin) {
          throw new Error('源链接来源已变更，为防止私有请求头外泄已停止同步；请重新核对并填写请求头')
        }
      }
      text = await fetchText(s.url, headers, proxy, opts.signal ? signalOpt : undefined)
    }
    // 非 JSONL 走标准数组接口 parsePrompts；JSONL 需行级失败计数走 parsePromptsDetailed（M-062）
    const detailed = s.format === 'jsonl' ? await parsePromptsDetailed(text, s.format, s.name) : null
    const raws = detailed ? detailed.prompts : await parsePrompts(text, s.format, s.name)
    const parseErrors = detailed?.parseErrors
    if (!raws.length) throw new Error('没有解析到任何条目，请检查格式或链接')
    const lang = getLang()
    const badLines = parseErrors ? parseErrors.syntax + parseErrors.invalidItem : 0
    const res = await importRawPrompts(raws, {
      sourceId: s.id,
      groupId: opts.groupId !== undefined ? opts.groupId : (s.groupId ?? null),
      groupMode: opts.groupMode ?? (s.groupId ? 'fixed' : 'none'),
      dedupe: true,
      // 三态基线：本次同步之前的时间点，用于识别「本地已改」的条目
      lastSyncAt: s.lastSyncAt,
      parseNote: badLines ? translate(lang, 'import.toast.parseSkippedLines', { count: badLines }) : undefined,
      pruneMissingToTrash,
    })
    // syncAll 批量同步传 silent 抑制逐源 toast，由调用方只弹一次汇总提示（M-041）
    if (!opts.silent) {
      toast(
        translate(lang, 'domain.toast.syncDone', {
          added: res.added,
          updated: res.updated,
          skipped: res.skipped,
        }) +
          (res.conflicted ? translate(lang, 'domain.toast.syncDoneConflicts', { count: res.conflicted }) : '') +
          (res.crossSourceSkipped
            ? translate(lang, 'sources.lastSyncCrossSkipped', { count: res.crossSourceSkipped })
            : ''),
      )
    }
    return res
  } catch (e) {
    // 失败不得推进 lastSyncAt：它是三态冲突判定基线，提前推进会令下次成功同步把
    // 「失败前本地已改」误判为未改而静默覆盖；同时用 update 局部更新，避免整行回写
    // 覆盖同步期间对源名称/URL/请求头的并发修改。
    await db.sources.update(sourceId, {
      lastSyncStatus: 'error',
      lastSyncMessage: String((e as Error).message),
      lastSyncKey: null,
      lastSyncParams: null,
    })
    throw e
  }
}

/* ---------------- PM-23 源同步策略设置与定时自动同步（跨标签互斥） ---------------- */

export interface SourcePolicySettings {
  autoSyncEnabled: boolean
  autoSyncIntervalMin: number
  pruneMissingToTrash: boolean
}

export async function getSourcePolicySettings(): Promise<SourcePolicySettings> {
  const auto = await getSetting<{ enabled?: unknown; intervalMin?: unknown }>('sources:autoSync', {
    enabled: false,
    intervalMin: 15,
  })
  const prune = await getSetting<boolean>('sources:pruneMissingToTrash', false)
  const rawMin = typeof auto?.intervalMin === 'number' && Number.isFinite(auto.intervalMin) ? auto.intervalMin : 15
  return {
    autoSyncEnabled: auto?.enabled === true,
    autoSyncIntervalMin: Math.max(1, Math.min(24 * 60, Math.floor(rawMin))),
    pruneMissingToTrash: prune === true,
  }
}

export async function saveSourcePolicySettings(patch: {
  autoSyncEnabled?: boolean
  autoSyncIntervalMin?: number
  pruneMissingToTrash?: boolean
}): Promise<SourcePolicySettings> {
  const cur = await getSourcePolicySettings()
  const next: SourcePolicySettings = {
    autoSyncEnabled: patch.autoSyncEnabled ?? cur.autoSyncEnabled,
    autoSyncIntervalMin: Math.max(
      1,
      Math.min(24 * 60, Math.floor(patch.autoSyncIntervalMin ?? cur.autoSyncIntervalMin) || cur.autoSyncIntervalMin),
    ),
    pruneMissingToTrash: patch.pruneMissingToTrash ?? cur.pruneMissingToTrash,
  }
  await setSetting('sources:autoSync', { enabled: next.autoSyncEnabled, intervalMin: next.autoSyncIntervalMin })
  await setSetting('sources:pruneMissingToTrash', next.pruneMissingToTrash)
  return next
}

/** 纯判定：距上次自动同步是否已达到间隔（间隔最小 60s） */
export function shouldRunSourceAutoSync(lastAt: number, intervalMs: number, now = Date.now()): boolean {
  const minMs = Math.max(60_000, intervalMs)
  const last = Number.isFinite(lastAt) ? lastAt : 0
  return now - last >= minMs
}

let sourceAutoTimer: ReturnType<typeof setInterval> | null = null
let sourceAutoInFlight = false

/**
 * 单次源自动同步 tick：先读设置开关与间隔节流，再通过 Web Locks 命名锁 `pf:source-auto-sync`
 * 跨标签互斥（拿不到锁直接 ran:false 不执行），锁内二次核对时间戳后按 3 路有界并发同步启用中的远端源。
 */
export async function runSourceAutoSyncTick(): Promise<{ ran: boolean; count: number }> {
  if (sourceAutoInFlight) return { ran: false, count: 0 }
  const cfg = await getSourcePolicySettings()
  if (!cfg.autoSyncEnabled) return { ran: false, count: 0 }
  const intervalMs = cfg.autoSyncIntervalMin * 60_000
  const last = await getSetting<number>('sources:lastAutoSyncAt', 0)
  if (!shouldRunSourceAutoSync(last, intervalMs, Date.now())) return { ran: false, count: 0 }

  const locked = await runExclusive('pf:source-auto-sync', async () => {
    const lastInside = await getSetting<number>('sources:lastAutoSyncAt', 0)
    if (!shouldRunSourceAutoSync(lastInside, intervalMs, Date.now())) return { did: false, count: 0 }
    await setSetting('sources:lastAutoSyncAt', Date.now())
    sourceAutoInFlight = true
    try {
      const targets = (await db.sources.toArray()).filter((s) => s.enabled === 1 && s.kind === 'remote')
      let cursor = 0
      let doneCount = 0
      const worker = async () => {
        while (cursor < targets.length) {
          const s = targets[cursor++]
          try {
            await syncSource(s.id, { silent: true })
          } catch {
            /* 单源失败已由 runSyncSource 写入 lastSyncStatus=error，不阻断其余源 */
          }
          doneCount++
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, targets.length) }, () => worker()))
      return { did: true, count: doneCount }
    } finally {
      sourceAutoInFlight = false
    }
  })
  if (!locked.ran || !locked.value) return { ran: false, count: 0 }
  return { ran: locked.value.did, count: locked.value.count }
}

export function startSourceAutoSync(): void {
  if (sourceAutoTimer !== null) return
  const timer = setInterval(() => {
    void runSourceAutoSyncTick().catch(() => {})
  }, 60_000)
  timer.unref?.()
  sourceAutoTimer = timer
  void runSourceAutoSyncTick().catch(() => {})
}

export function stopSourceAutoSync(): void {
  if (sourceAutoTimer !== null) {
    clearInterval(sourceAutoTimer)
    sourceAutoTimer = null
  }
}
