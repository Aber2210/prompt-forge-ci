/**
 * 组织与来源管理：分组树、标签与订阅源（含凭证密封）。
 * 从 actions.ts 拆出；外部调用方仍经由 actions.ts 门面导入。
 */
import { db } from './db.ts'
import type { Group, Prompt, Source, Tag } from './types.ts'
import { uid } from './utils.ts'
import { TAG_COLORS, planTagMerge, removeTag } from './tagmanage.ts'
import { planReorder } from './dnd.ts'
import { markOpenFailure, sealForStorage } from './secrets.ts'
import { requestReload } from './uibridge.ts'
import { addTombstones, commit, pushUndoToast } from './actions-core.ts'
import { normalizeUrl } from './importers.ts'
import {
  HAS_SECRET_VAULT,
  migrateVaultCredential,
  originOfUrl,
  planVaultSecretSave,
  sourceHeadersRef,
  validateVaultHeadersInput,
  vaultOps,
  vaultStatusMatches,
  type VaultOps,
} from './secret-vault.ts'

/* ---------------- 分组 ---------------- */

/**
 * 只写库、不触发 UI 刷新的建组。
 * 批量建组（导入 / 还原备份）时用，避免每建一个就 bump 一次导致界面反复重渲染；
 * 传入的 all 数组会被同步更新，供后续查重用。
 */
export async function insertGroup(name: string, parentId: string | null, all: Group[]): Promise<Group> {
  const siblings = all.filter((g) => (g.parentId ?? null) === (parentId ?? null))
  const g: Group = {
    id: uid('grp_'),
    name: name.trim() || '新分组',
    parentId,
    order: siblings.length,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  await db.groups.put(g)
  all.push(g)
  return g
}

export async function createGroup(name: string, parentId: string | null = null): Promise<Group> {
  const all = await db.groups.toArray()
  const g = await insertGroup(name, parentId, all)
  return g
}

/** 分组查重缓存：一次 toArray 建好索引，避免导入时每条都全表扫描 */
export interface GroupCache {
  all: Group[]
  byKey: Map<string, string>
}

export const groupKey = (name: string, parentId: string | null) => `${parentId ?? '__root__'}|${name.trim()}`

export async function loadGroupCache(): Promise<GroupCache> {
  const all = await db.groups.toArray()
  const byKey = new Map<string, string>()
  for (const g of all) byKey.set(groupKey(g.name, g.parentId ?? null), g.id)
  return { all, byKey }
}

export async function renameGroup(id: string, name: string) {
  const g = await db.groups.get(id)
  if (g) await db.groups.put({ ...g, name, updatedAt: Date.now() })
}

/** 调整分组在同层兄弟中的位置（上移/下移一位） */
export async function reorderGroup(id: string, dir: 'up' | 'down') {
  const g = await db.groups.get(id)
  if (!g) return
  // 一次 toArray 后按父级过滤：根分组（parentId=null）用索引等值查 '' 匹配不到，旧实现会多一次无效查询再全表重查
  const parentId = g.parentId ?? null
  const all = (await db.groups.toArray())
    .filter((x) => (x.parentId ?? null) === parentId)
    .sort((a, b) => a.order - b.order)
  const idx = all.findIndex((x) => x.id === id)
  if (idx < 0) return
  const plan = planReorder(
    all.map((x) => x.id),
    id,
    dir === 'up' ? idx - 1 : idx + 1,
  )
  if (!plan.changed) return
  const byId = new Map(all.map((x) => [x.id, x]))
  const slotOrder = new Map(plan.order.map((xid, i) => [xid, all[i].order]))
  const now = Date.now()
  await db.groups.bulkPut(plan.order.map((xid) => ({ ...byId.get(xid)!, order: slotOrder.get(xid)!, updatedAt: now })))
  requestReload()
}

/**
 * 删除分组及其所有后代，条目自动移出（移到「未分组」）而不是被删掉。
 *
 * 注意：原实现靠递归下探，逻辑上是对的（每一层都会把自己的子/孙写进墓碑），
 * 但每个节点都要查两次库，深树上是 O(节点数 × 2) 次查询。
 * 改成一次性加载 + 邻接表 DFS，全程 3 次查询；seen 顺带防住脏数据造成的环。
 */
export async function deleteGroup(id: string) {
  const all = await db.groups.toArray()
  const childrenOf = new Map<string, string[]>()
  for (const g of all) {
    const p = g.parentId ?? '__root__'
    const list = childrenOf.get(p)
    if (list) list.push(g.id)
    else childrenOf.set(p, [g.id])
  }

  const removed: string[] = []
  const seen = new Set<string>()
  const stack = [id]
  while (stack.length) {
    const cur = stack.pop()!
    if (seen.has(cur)) continue
    seen.add(cur)
    removed.push(cur)
    for (const c of childrenOf.get(cur) ?? []) stack.push(c)
  }

  const now = Date.now()
  // 读改写同事务：避免改写条目 groupId 时覆盖并发自动保存/计数等字段
  const { beforePrompts, moved, removedGroups } = await db.transaction(
    'rw',
    db.prompts,
    db.groups,
    db.tombstones,
    async () => {
      const beforePrompts = await db.prompts.where('groupId').anyOf(removed).toArray()
      const moved = beforePrompts.map((p) => ({ ...p, groupId: null, updatedAt: now }))
      if (moved.length) await db.prompts.bulkPut(moved)
      // 捕获删除前的分组快照供撤销还原
      const removedGroups = (await db.groups.bulkGet(removed)).filter(Boolean) as Group[]
      // 同 deleteForever：删行与墓碑同事务，避免崩溃后分组在多端复活
      await db.groups.bulkDelete(removed)
      await addTombstones(removed, 'group')
      return { beforePrompts, moved, removedGroups }
    },
  )
  commit(moved)
  // 撤销：还原分组 + 还原条目 groupId + 清墓碑
  pushUndoToast(beforePrompts, `已删除 ${removed.length} 个分组`, {
    tombstoneRefs: removed.map((id) => ({ id, kind: 'group' as const })),
    groups: removedGroups,
  })
}

/* ---------------- 标签 ---------------- */

export async function ensureTags(names: string[]) {
  const clean = [...new Set(names.map((n) => n.trim()).filter(Boolean))]
  if (!clean.length) return
  const existing = await db.tags.where('name').anyOf(clean).toArray()
  const have = new Set(existing.map((t) => t.name))
  const missing = clean.filter((n) => !have.has(n))
  if (!missing.length) return
  const total = await db.tags.count()
  await db.tags.bulkPut(
    missing.map((name, i): Tag => ({
      id: uid('tag_'),
      name,
      color: TAG_COLORS[(total + i) % TAG_COLORS.length],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })),
  )
}

export async function renameTag(oldName: string, newName: string) {
  const now = Date.now()
  const clean = (newName ?? '').trim()
  if (!clean || clean === oldName) return
  const { prompts, renamed } = await db.transaction('rw', db.prompts, db.tags, db.tombstones, async () => {
    const all = await db.prompts.toArray()
    // 标签替换规则与测试共用 tagmanage.planTagMerge（大小写不敏感匹配 + 去重保序）
    const plan = planTagMerge(oldName, clean, all)
    const byId = new Map(all.map((p) => [p.id, p]))
    const prompts = plan.promptIds.map((id) => byId.get(id)).filter((p): p is Prompt => Boolean(p))
    const renamed = prompts.map((p) => ({ ...p, tags: plan.newTags.get(p.id) ?? p.tags, updatedAt: now }))
    if (renamed.length) await db.prompts.bulkPut(renamed)
    // 碰撞处理：目标名已存在 → 合并（删旧 Tag 行，目标 Tag 保留）
    const oldTag = await db.tags.where('name').equals(oldName).first()
    const existingTarget = await db.tags.where('name').equals(clean).first()
    if (oldTag && existingTarget) {
      await db.tags.delete(oldTag.id)
      await addTombstones([oldTag.id], 'tag')
      await db.tags.put({ ...existingTarget, updatedAt: now })
    } else if (oldTag) {
      await db.tags.put({ ...oldTag, name: clean, updatedAt: now })
    }
    return { prompts, renamed }
  })
  commit(renamed)
  // 撤销：还原条目 tags（tagMutated 存修改前快照）
  pushUndoToast([], `已重命名标签「${oldName}」→「${clean}」`, { tagMutated: prompts })
}

export async function deleteTag(name: string) {
  const now = Date.now()
  const { prompts, updated, tombIds } = await db.transaction('rw', db.prompts, db.tags, db.tombstones, async () => {
    const prompts = await db.prompts.where('tags').equals(name).toArray()
    const updated = prompts.map((p) => ({ ...p, tags: removeTag(p.tags, name), updatedAt: now }))
    await db.prompts.bulkPut(updated)
    const tag = await db.tags.where('name').equals(name).first()
    const tombIds: string[] = []
    if (tag) {
      await db.tags.delete(tag.id)
      await addTombstones([tag.id], 'tag')
      tombIds.push(tag.id)
    }
    return { prompts, updated, tombIds }
  })
  commit(updated)
  // 撤销：还原条目 tags + 还原 Tag 行 + 清墓碑
  pushUndoToast([], `已删除标签「${name}」`, {
    tombstoneRefs: tombIds.map((id) => ({ id, kind: 'tag' as const })),
    tagMutated: prompts,
  })
}

/* ---------------- 源 ---------------- */

export interface SourceVaultDeps {
  useVault: boolean
  ops: VaultOps
}

const defaultSourceVaultDeps: SourceVaultDeps = { useVault: HAS_SECRET_VAULT, ops: vaultOps }

/** 源请求头绑定的实际请求来源：与 fetchText 的 normalizeUrl 归一保持一致 */
function sourceHeadersOrigin(url: string): string | null {
  return originOfUrl(normalizeUrl(url))
}

export interface SourceHeadersState {
  hasHeaders: boolean
  /** 桌面安全凭据库路径：交给 pf_fetch 按绑定来源注入的引用 */
  authRefs: string[]
  /** 旧 headers 迁移/解密失败（调用方必须 fail-closed，不得当作无请求头继续） */
  failed: boolean
}

/**
 * 解析源订阅请求头的可用状态：
 * - Tauri + Windows：旧存储值（enc:v1 / plain:v1 / 旧明文）先迁入 Rust 凭据库并擦除旧字段，
 *   之后只查状态返回 authRefs，绝不把明文交给前端请求；
 * - 浏览器 / 非 Windows：仅返回是否存在，明文路径由调用方沿用 openFromStorage。
 */
export async function resolveSourceHeaders(
  source: Source,
  deps: SourceVaultDeps = defaultSourceVaultDeps,
): Promise<SourceHeadersState> {
  if (!deps.useVault) return { hasHeaders: !!source.headers, authRefs: [], failed: false }
  const origin = sourceHeadersOrigin(source.url)
  const ref = sourceHeadersRef(source.id)
  if (source.headers) {
    // 地址尚不完整：不迁移也不回显，保留旧存储等用户填好链接再迁移
    if (!origin) return { hasHeaders: false, authRefs: [], failed: false }
    const r = await migrateVaultCredential(ref, source.headers, 'headers', origin, deps.ops)
    if (r.failed) return { hasHeaders: false, authRefs: [], failed: true }
    if (r.clearStored) {
      try {
        const cur = await db.sources.get(source.id)
        if (cur && cur.headers === source.headers) {
          const { headers: _dropped, ...rest } = cur
          await db.sources.put(rest)
        }
      } catch {
        /* 旧存储清理失败不影响 fail-closed 判定 */
      }
    }
    const status = r.status ?? (await deps.ops.status(ref).catch(() => null))
    if (status?.broken) markOpenFailure()
    const has = vaultStatusMatches(status, origin, 'headers')
    return { hasHeaders: has, authRefs: has ? [ref] : [], failed: false }
  }
  const status = await deps.ops.status(ref).catch(() => null)
  if (status?.broken) markOpenFailure()
  const has = vaultStatusMatches(status, origin, 'headers')
  return { hasHeaders: has, authRefs: has ? [ref] : [], failed: false }
}

export async function addSource(
  init: Partial<Source> & { name: string; url: string },
  deps: SourceVaultDeps = defaultSourceVaultDeps,
): Promise<Source> {
  const id = uid('src_')
  let storedHeaders: string | undefined
  if (deps.useVault) {
    if (init.headers) {
      const error = validateVaultHeadersInput(init.headers)
      if (error) throw new Error(error)
      const origin = sourceHeadersOrigin(init.url)
      if (!origin) throw new Error('源的链接必须是合法的 http(s) 地址才能保存请求头')
      await deps.ops.set(sourceHeadersRef(id), init.headers, 'headers', origin)
    }
  } else {
    // 私有仓库 Token：浏览器/非 Windows 落盘前密封（桌面端走 vault，不落库）
    storedHeaders = init.headers ? await sealForStorage(init.headers) : undefined
  }
  const s: Source = {
    id,
    name: init.name,
    url: init.url,
    format: init.format ?? 'auto',
    kind: init.kind ?? 'remote',
    enabled: 1,
    groupId: init.groupId ?? null,
    itemCount: 0,
    headers: storedHeaders,
    headersOrigin: storedHeaders ? (sourceHeadersOrigin(init.url) ?? undefined) : undefined,
    description: init.description,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  await db.sources.put(s)
  return s
}

export async function updateSource(
  id: string,
  patch: Partial<Source> & { clearHeaders?: boolean },
  deps: SourceVaultDeps = defaultSourceVaultDeps,
): Promise<void> {
  const s = await db.sources.get(id)
  if (!s) return
  if (!deps.useVault) {
    const { clearHeaders, headers: inputHeaders, ...rest } = patch
    const nextUrl = rest.url ?? s.url
    const oldOrigin = sourceHeadersOrigin(s.url)
    const newOrigin = sourceHeadersOrigin(nextUrl)
    const next: Partial<Source> = { ...rest, updatedAt: Date.now() }
    if (clearHeaders === true || (oldOrigin !== newOrigin && inputHeaders === undefined)) {
      // 显式清除或 URL 来源变化（凭据不随来源换主机，与 vault planVaultSecretSave 语义一致）
      next.headers = undefined
      next.headersOrigin = undefined
    } else if (inputHeaders !== undefined) {
      if (inputHeaders) {
        const err = validateVaultHeadersInput(inputHeaders)
        if (err) throw new Error(err)
      }
      next.headers = inputHeaders ? await sealForStorage(inputHeaders) : undefined
      next.headersOrigin = inputHeaders ? (newOrigin ?? undefined) : undefined
    } else if (s.headers && newOrigin) {
      next.headersOrigin = s.headersOrigin ?? newOrigin
    }
    await db.sources.update(id, next)
    return
  }

  const { clearHeaders, headers: inputHeaders, ...rest } = patch
  const nextUrl = rest.url ?? s.url
  const newOrigin = sourceHeadersOrigin(nextUrl)
  const oldOrigin = sourceHeadersOrigin(s.url)
  const ref = sourceHeadersRef(id)
  const input = (inputHeaders ?? '').trim()
  if (input) {
    const error = validateVaultHeadersInput(input)
    if (error) throw new Error(error)
    if (!newOrigin) throw new Error('源的链接必须是合法的 http(s) 地址才能保存请求头')
  }
  // 只有显式传入 headers / 清除标记 / 链接来源变化时才动请求头；仅切换启用状态等不动
  const mutateHeaders = clearHeaders === true || inputHeaders !== undefined || oldOrigin !== newOrigin
  const rowPatch: Partial<Source> = { ...rest, updatedAt: Date.now() }
  if (mutateHeaders) {
    const existing = await deps.ops.status(ref).catch(() => null)
    const plan = planVaultSecretSave({
      mode: 'headers',
      origin: newOrigin,
      input,
      clear: clearHeaders === true,
      existing,
    })
    if (plan.setValue) await deps.ops.set(ref, plan.setValue, 'headers', newOrigin!)
    else if (plan.remove) await deps.ops.remove(ref)
  }
  const merged: Source = { ...s, ...rowPatch }
  // 凭据只在 vault：任何动过请求头的保存都从行里移除旧存储值（sealed/明文）
  if (mutateHeaders) delete merged.headers
  await db.sources.put(merged)
}

export async function deleteSource(
  id: string,
  removePrompts = false,
  deps: SourceVaultDeps = defaultSourceVaultDeps,
): Promise<void> {
  if (deps.useVault) await deps.ops.remove(sourceHeadersRef(id)).catch(() => {})
  if (removePrompts) {
    const ps = await db.prompts.where('sourceId').equals(id).toArray()
    const ids = ps.map((p) => p.id)
    await db.transaction('rw', db.prompts, db.tombstones, db.versions, db.settings, db.sources, async () => {
      await db.prompts.bulkDelete(ids)
      // 删掉的条目必须写墓碑，否则对端会把它们原样推回来
      await addTombstones(ids, 'prompt')
      // 同步清理版本历史和 runPresets 设置键（否则孤儿数据永久膨胀）
      const vs = await db.versions.where('promptId').anyOf(ids).primaryKeys()
      if (vs.length) await db.versions.bulkDelete(vs)
      await db.settings.bulkDelete(ids.map((id) => `runPresets:${id}`))
      await db.sources.delete(id)
      await addTombstones([id], 'source')
    })
    commit([], ids)
    return
  }
  // 读行快照与更新/删源/写墓碑在同一事务内完成，避免事务外旧快照整行覆盖并发编辑（M-071）
  const detached = await db.transaction('rw', db.prompts, db.sources, db.tombstones, async () => {
    const cur = await db.prompts.where('sourceId').equals(id).toArray()
    const now = Date.now()
    const rows = cur.map((p) => ({ ...p, sourceId: null, updatedAt: now }))
    if (rows.length) await db.prompts.bulkPut(rows)
    await db.sources.delete(id)
    await addTombstones([id], 'source')
    return rows
  })
  commit(detached)
}
