/**
 * 导入与源同步：importRawPrompts（新增/更新/跳过/三态冲突）与 syncSource。
 * 从 actions.ts 拆出；外部调用方仍经由 actions.ts 门面导入。
 */
import { db, getSetting } from './db.ts'
import type { Prompt, PromptType, RawPrompt } from './types.ts'
import { extractVariables, promptHashOf, uid } from './utils.ts'
import { mergeVariables } from './editorlogic.ts'
import { classifyImport, mergeRawTags, isLocallyEdited } from './importdecision.ts'
import { MAX_IMPORT_GROUPS, MAX_IMPORT_TAGS } from './syncguard.ts'
import { fetchText, parsePrompts, type ProxyMode } from './importers.ts'
import { openFromStorage } from './secrets.ts'
import { HAS_SECRET_VAULT } from './secret-vault.ts'
import { requestReload, toast } from './uibridge.ts'
import { getLang, translate } from './i18n.ts'
import {
  ensureTags,
  groupKey,
  insertGroup,
  loadGroupCache,
  resolveSourceHeaders,
  type GroupCache,
} from './organize-actions.ts'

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
  /** 进度回调（每处理 100 条一次）：超大文件导入向导用它渲染进度条 */
  onProgress?: (done: number, total: number) => void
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
}

/**
 * 按名称查找或创建分组（自动模式下使用）。
 * 传入缓存后整个过程零次额外全表扫描——原来每条都 toArray 一次，
 * 导入 1000 条就是 1000 次全表扫描。
 */
async function ensureGroupByName(name: string, parentId: string | null, cache: GroupCache): Promise<string> {
  const key = groupKey(name, parentId)
  const hit = cache.byKey.get(key)
  if (hit) return hit
  const g = await insertGroup(name, parentId, cache.all)
  cache.byKey.set(key, g.id)
  return g.id
}

/* ------- 导入匹配：importRawPrompts 与备份包体检（previewBundle）共用同一套判定，防两处漂移 ------- */

export interface MatchMaps {
  byRemote: Map<string, Prompt>
  byHash: Map<string, Prompt>
  /** 源内标题唯一的条目：内容指纹会随本地编辑变化，标题是此时唯一稳定的线索 */
  byTitle: Map<string, Prompt>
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
  const hashes = raws.map((r) =>
    promptHashOf({
      title: r.title || '未命名',
      content: r.content || '',
      negative: r.negative,
      messages: r.messages,
    }),
  )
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

  const { maps, hashes } = await buildMatchMaps(raws, opts)

  // 规模上限：坏包或异常源不该把分组表/标签表刷爆（写库前一次性拒绝，避免半截数据）
  if (groupMode === 'auto') {
    const names = new Set(raws.map((r) => r.group).filter((g): g is string => !!g))
    if (names.size > MAX_IMPORT_GROUPS) {
      throw new Error(`本次导入声明了 ${names.size} 个分组，超过 ${MAX_IMPORT_GROUPS} 个上限，已中止`)
    }
  }
  const allTags = new Set<string>(opts.extraTags ?? [])
  for (const r of raws) for (const t of r.tags ?? []) allTags.add(t)
  if (allTags.size > MAX_IMPORT_TAGS) {
    throw new Error(`本次导入声明了 ${allTags.size} 个标签，超过 ${MAX_IMPORT_TAGS} 个上限，已中止`)
  }

  const toAdd: Prompt[] = []
  const toUpdate: Prompt[] = []
  const skipped: string[] = []
  const conflicted: string[] = []
  const ids: string[] = []
  let revived = 0
  const lastSyncAt = opts.lastSyncAt ?? 0
  const tagNames = new Set<string>(opts.extraTags ?? [])

  const parentGroupId = opts.groupId ?? null
  // 只有自动分组模式才需要建组，缓存也就只在那时才加载
  const groupCache = groupMode === 'auto' ? await loadGroupCache() : null

  for (let i = 0; i < raws.length; i++) {
    // 进度回调：每 100 条报一次（收尾的 100% 由调用方在 bulkPut 后自行补）
    if (opts.onProgress && (i % 100 === 0 || i === raws.length - 1)) opts.onProgress(i, raws.length)
    const r = raws[i]
    const content = (r.content ?? '').trim()
    const title = (r.title ?? '').trim() || (content ? content.slice(0, 40).replace(/\s+/g, ' ') : `导入条目 ${i + 1}`)
    if (!content && !r.messages?.length) continue

    const hash = hashes[i]
    let groupId: string | null = parentGroupId
    if (groupMode === 'auto' && r.group && groupCache) {
      groupId = await ensureGroupByName(r.group, parentGroupId, groupCache)
    }

    const tags = [...new Set([...(r.tags ?? []), ...(opts.extraTags ?? [])])]
    tags.forEach((t) => tagNames.add(t))
    const typeOverride = opts.typeOverride ?? null
    const rowCtx: RowContext = {
      now,
      hash,
      sourceId,
      groupId,
      groupMode: groupMode as RowContext['groupMode'],
      title,
      content,
      typeOverride,
    }

    // 与备份包体检共用判定（classifyImport）：状态/置顶差异也算待更新，否则还原救不回回收站条目
    const prev = pickPrev(r, hash, title, content, maps, opts.dedupe)
    const cls = classifyImport(prev, hash, title, r)

    if (cls.action === 'skip' && prev) {
      // 完全没变
      if (sourceId && prev.sourceId !== sourceId) {
        const upd = { ...prev, sourceId, remoteId: r.remoteId ?? prev.remoteId, updatedAt: now }
        toUpdate.push(upd)
      } else {
        skipped.push(prev.id)
      }
      continue
    }
    if (cls.action === 'update' && prev) {
      // 三态判定：本地在上次同步后被改过 → 远端这次的变化不静默覆盖，
      // 保留本地版本并计入冲突，由用户在主端处理（面板/桌面）。
      // 没有这一层时，用户改完导入条目再同步，改动会被远端原文覆盖且不可撤销。
      if (isLocallyEdited(prev, lastSyncAt)) {
        conflicted.push(prev.id)
        continue
      }
      if (cls.revived) revived++
      toUpdate.push(buildUpdatePrompt(prev, r, rowCtx))
      continue
    }

    const p = buildNewPrompt(r, rowCtx, tags, opts.markFavorite)
    toAdd.push(p)
    ids.push(p.id)
  }

  if (toAdd.length) await db.prompts.bulkPut(toAdd)
  if (toUpdate.length) await db.prompts.bulkPut(toUpdate)
  await ensureTags([...tagNames])

  const all = [...toAdd, ...toUpdate]

  if (sourceId) {
    const s = await db.sources.get(sourceId)
    if (s) {
      await db.sources.put({
        ...s,
        itemCount: await db.prompts.where('sourceId').equals(sourceId).count(),
        lastSyncAt: now,
        lastSyncStatus: 'ok',
        lastSyncAdded: toAdd.length,
        lastSyncUpdated: toUpdate.length,
        lastSyncMessage: `新增 ${toAdd.length}，更新 ${toUpdate.length}，跳过 ${skipped.length}${conflicted.length ? `，本地已改保留 ${conflicted.length}` : ''}`,
      })
    }
  }

  // 大批量写入：请求一次全量重载，比把上万条逐条 patch 进内存更省
  if (all.length) requestReload()
  return {
    added: toAdd.length,
    updated: toUpdate.length,
    skipped: skipped.length,
    conflicted: conflicted.length,
    revived,
    ids: [...ids, ...toUpdate.map((p) => p.id)],
  }
}

export async function syncSource(
  sourceId: string,
  opts: { proxy?: ProxyMode; groupId?: string | null; groupMode?: 'fixed' | 'auto' | 'none' } = {},
) {
  const s = await db.sources.get(sourceId)
  if (!s) throw new Error('源不存在')
  try {
    const proxy = opts.proxy ?? (await getSetting<ProxyMode>('proxy', 'direct'))
    let text: string
    if (HAS_SECRET_VAULT) {
      // 桌面安全凭据库：headers 不再解密到前端；请求由 pf_fetch 按绑定来源注入
      const st = await resolveSourceHeaders(s)
      if (st.failed) {
        throw new Error(
          '已保存的源请求头无法迁移或解密（可能来自其他设备/用户账户，或迁移未确认），请在源管理中重新输入',
        )
      }
      text = await fetchText(s.url, undefined, proxy, st.authRefs.length ? { authRefs: st.authRefs } : undefined)
    } else {
      // 浏览器 / 非 Windows 降级路径保持不变
      const headers = s.headers ? await openFromStorage(s.headers) : undefined
      text = await fetchText(s.url, headers, proxy)
    }
    const raws = await parsePrompts(text, s.format, s.name)
    if (!raws.length) throw new Error('没有解析到任何条目，请检查格式或链接')
    const res = await importRawPrompts(raws, {
      sourceId: s.id,
      groupId: opts.groupId !== undefined ? opts.groupId : (s.groupId ?? null),
      groupMode: opts.groupMode ?? (s.groupId ? 'fixed' : 'none'),
      dedupe: true,
      // 三态基线：本次同步之前的时间点，用于识别「本地已改」的条目
      lastSyncAt: s.lastSyncAt,
    })
    const lang = getLang()
    toast(
      translate(lang, 'domain.toast.syncDone', {
        added: res.added,
        updated: res.updated,
        skipped: res.skipped,
      }) + (res.conflicted ? translate(lang, 'domain.toast.syncDoneConflicts', { count: res.conflicted }) : ''),
    )
    return res
  } catch (e) {
    // 失败不得推进 lastSyncAt：它是三态冲突判定基线，提前推进会令下次成功同步把
    // 「失败前本地已改」误判为未改而静默覆盖；同时用 update 局部更新，避免整行回写
    // 覆盖同步期间对源名称/URL/请求头的并发修改。
    await db.sources.update(sourceId, {
      lastSyncStatus: 'error',
      lastSyncMessage: String((e as Error).message),
    })
    throw e
  }
}
