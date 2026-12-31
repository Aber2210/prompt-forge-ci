/**
 * 同步合并/整库还原的本地写入（applyBundle）：全部 DB 变更在单一事务内完成。
 * 从 sync.ts 拆出；外部调用方经 sync.ts 门面导入。
 */
import { db } from './db.ts'
import type { EntityKind, PromptVersion, Shot, Source, SyncBundle } from './types.ts'
import { clampTs, preferFresher, rowsToDelete } from './syncguard.ts'
import { originOfUrl } from './secret-vault.ts'
import { normalizeUrl } from './importers.ts'
import { clearProjectAssets, deleteAssetFile } from './assets.ts'
import { requestReload } from './uibridge.ts'
import { removeTombstonesFromTable, tombKey, tombRawId, writeTombstonesToTable } from './tombstones.ts'

/**
 * 把同步结果写入本地。
 *
 * @param snapshotAt     快照时间（仅 authoritative 模式使用）：保护同步期间新写入的行
 * @param authoritative  true = 整库还原语义（删除包里没有的行）；false = 同步合并语义
 *
 * 同步合并模式下**「包里没有」不等于删除**：删除只能由墓碑显式表达。
 * 这是 v3 的核心语义——不再用「差集」推断删除，也就不会因为一份不完整的包、
 * 或同步窗口内的并发写入，安静地删掉用户数据。
 */
export async function applyBundle(
  bundle: SyncBundle,
  snapshotAt = 0,
  authoritative = false,
  restoreVersions?: PromptVersion[] | null,
  opts?: { mergeVersions?: boolean; backupMerge?: boolean },
) {
  const projectBundles = bundle.projects
  const now = Date.now()
  const nowIds = {
    prompts: new Set(bundle.prompts.map((p) => p.id)),
    groups: new Set(bundle.groups.map((g) => g.id)),
    tags: new Set(bundle.tags.map((t) => t.id)),
    sources: new Set(bundle.sources.map((s) => s.id)),
    projects: new Set((projectBundles ?? []).map((p) => p.project.id)),
  }

  // 墓碑按 kind 建索引：id → 最晚删除时间
  const tombByKind = new Map<string, Map<string, number>>()
  for (const t of bundle.tombstones ?? []) {
    let m = tombByKind.get(t.kind)
    if (!m) {
      m = new Map()
      tombByKind.set(t.kind, m)
    }
    const at = clampTs(t.deletedAt)
    const rawId = tombRawId(t)
    if (at > (m.get(rawId) ?? 0)) m.set(rawId, at)
  }
  /**
   * 同步模式下的删除集：只删「墓碑明确覆盖」且「墓碑时间晚于本地最后修改」的行。
   * 本地在删除之后又改过（updatedAt 更新）→ 视为编辑复活，保留。
   */
  const byTombstone = <T extends { id: string; updatedAt?: number; createdAt?: number }>(
    rows: T[],
    kind: string,
  ): string[] => {
    const m = tombByKind.get(kind)
    if (!m) return []
    return rows
      .filter((r) => {
        const at = m.get(r.id)
        return at !== undefined && at > clampTs(r.updatedAt ?? r.createdAt ?? 0)
      })
      .map((r) => r.id)
  }

  // 项目删除：项目 + 镜头 + 资产行一起清；文件在事务提交后再删
  const deletedProjectIds = new Set<string>()
  const droppedAssetUris: string[] = []
  const removeProjects = async (ids: string[]): Promise<void> => {
    if (!ids.length) return
    // 批量删除：按 id 集合 anyOf 一次捞出，避免每个项目 4 次串行查询（N×4 次 IO）
    // DEV-06：与本地 deleteProject 对齐，同一事务内连带清理 runs / projectVersions / plans，杜绝孤儿行继续计预算
    const [assets, shotKeys, runKeys, pvKeys, planKeys] = await Promise.all([
      db.assets.where('projectId').anyOf(ids).toArray(),
      db.shots.where('projectId').anyOf(ids).primaryKeys(),
      db.runs.where('projectId').anyOf(ids).primaryKeys(),
      db.projectVersions.where('projectId').anyOf(ids).primaryKeys(),
      db.plans.where('projectId').anyOf(ids).primaryKeys(),
    ])
    for (const a of assets) if (a.uri.startsWith('opfs:/')) droppedAssetUris.push(a.uri)
    if (shotKeys.length) await db.shots.bulkDelete(shotKeys)
    if (assets.length) await db.assets.bulkDelete(assets.map((a) => a.id))
    if (runKeys.length) await db.runs.bulkDelete(runKeys)
    if (pvKeys.length) await db.projectVersions.bulkDelete(pvKeys)
    if (planKeys.length) await db.plans.bulkDelete(planKeys)
    await db.projects.bulkDelete(ids)
    for (const id of ids) deletedProjectIds.add(id)
  }

  // 整个写入序列包进一个事务：原来每步独立事务、墓碑「先清后写」，
  // 中途异常（quota/页面被杀）会丢光墓碑 → 已删数据下次同步复活
  await db.transaction(
    'rw',
    [
      db.prompts,
      db.groups,
      db.tags,
      db.sources,
      db.tombstones,
      db.projects,
      db.shots,
      db.assets,
      db.runs,
      db.projectVersions,
      db.plans,
      db.versions,
    ],
    async () => {
      // O-04：prompts/groups/tags/sources/projects/shots 的读取都必须在本事务内，
      // 避免“读取后、事务提交前”的并发写入被 rowsToDelete / byTombstone 误删
      const [lp, lg, lt, ls, lprj, lshots] = await Promise.all([
        db.prompts.toArray(),
        db.groups.toArray(),
        db.tags.toArray(),
        db.sources.toArray(),
        db.projects.toArray(),
        db.shots.toArray(),
      ])
      // 远端包不含 headers（buildBundle 已剥离），合并时只允许从本机继承，
      // 不能让远端数据给 Source 注入请求头（会被当成 Token 发出去）；须用事务内的最新行
      const localSourceById = new Map(ls.map((s) => [s.id, s]))
      const sourceOrigin = (u: string): string | null => {
        const norm = normalizeUrl(u)
        return norm ? originOfUrl(norm) : null
      }
      const sourcesToPut = bundle.sources.map((s): Source => {
        // 永远丢弃远端包内自带的 headers（防远端注入）；仅从本机同源来源继承私有 headers，
        // 若远端改写了源 origin（跨域/新域）则不继承，阻断 Token 被发往攻击者主机（F-01）。
        const { headers: _remoteHeaders, headersOrigin: _remoteOrigin, ...clean } = s
        const prev = localSourceById.get(s.id)
        const localOrigin = prev ? sourceOrigin(prev.url) : null
        const incomingOrigin = sourceOrigin(s.url)
        const sameOrigin = Boolean(localOrigin && incomingOrigin && localOrigin === incomingOrigin)
        return prev?.headers && sameOrigin && localOrigin
          ? { ...clean, headers: prev.headers, headersOrigin: localOrigin }
          : clean
      })
      // 同步合并：写入前用事务内的最新行覆盖 t0 快照，保护同步往返期间的编辑。
      // 整库还原（authoritative）语义就是全量替换，不做这层保护。
      // 备份合并还原（backupMerge）：与 WebDAV 同步区分——不做「同步期间编辑」的 snapshotAt 保护，
      // 而是按「备份时间戳较新或本地不存在才写入」合并，绝不用旧备份静默覆盖较新的本地行（PM-02）。
      const backupLocalTombs = opts?.backupMerge && !authoritative ? await db.tombstones.toArray() : null
      if (backupLocalTombs) {
        const tombAtByKey = new Map<string, number>()
        for (const t of backupLocalTombs) {
          const k = tombKey(t.kind, tombRawId(t))
          if (t.deletedAt > (tombAtByKey.get(k) ?? 0)) tombAtByKey.set(k, t.deletedAt)
        }
        const pickBackupWrites = <T extends { id: string; updatedAt?: number; createdAt?: number }>(
          incoming: T[],
          kind: EntityKind,
          localMap: Map<string, T>,
        ): T[] => {
          const out: T[] = []
          for (const rawRow of incoming) {
            const l = localMap.get(rawRow.id)
            const lt = l ? (l.updatedAt ?? l.createdAt ?? 0) : 0
            const rt = rawRow.updatedAt ?? rawRow.createdAt ?? 0
            if (l && lt > rt) continue // 本地较新保留
            const tDeletedAt = tombAtByKey.get(tombKey(kind, rawRow.id)) ?? 0
            // 若本地存在旧删除墓碑，提升复活行 updatedAt 到当前时间，避免对端残留旧墓碑在下次同步再删它
            out.push(tDeletedAt > 0 ? { ...rawRow, updatedAt: Math.max(rt, now) } : rawRow)
          }
          return out
        }
        const promptRows = pickBackupWrites(bundle.prompts, 'prompt', new Map(lp.map((x) => [x.id, x])))
        const groupRows = pickBackupWrites(bundle.groups, 'group', new Map(lg.map((x) => [x.id, x])))
        const tagRows = pickBackupWrites(bundle.tags, 'tag', new Map(lt.map((x) => [x.id, x])))
        const sourceRows = pickBackupWrites(sourcesToPut, 'source', new Map(ls.map((x) => [x.id, x])))
        if (promptRows.length) await db.prompts.bulkPut(promptRows)
        if (groupRows.length) await db.groups.bulkPut(groupRows)
        if (tagRows.length) await db.tags.bulkPut(tagRows)
        if (sourceRows.length) await db.sources.bulkPut(sourceRows)
      } else if (!authoritative && snapshotAt > 0) {
        // 复用本事务内已读出的 lp/lg/lt/ls 构建索引，避免 toArray 后又重复 bulkGet 同一批行
        const localPromptById = new Map(lp.map((x) => [x.id, x]))
        const localGroupById = new Map(lg.map((x) => [x.id, x]))
        const localTagById = new Map(lt.map((x) => [x.id, x]))
        const fp = bundle.prompts.map((x) => localPromptById.get(x.id))
        const fg = bundle.groups.map((x) => localGroupById.get(x.id))
        const ft = bundle.tags.map((x) => localTagById.get(x.id))
        const fs = sourcesToPut.map((x) => localSourceById.get(x.id))
        await db.prompts.bulkPut(preferFresher(bundle.prompts, fp, snapshotAt))
        await db.groups.bulkPut(preferFresher(bundle.groups, fg, snapshotAt))
        await db.tags.bulkPut(preferFresher(bundle.tags, ft, snapshotAt))
        await db.sources.bulkPut(preferFresher(sourcesToPut, fs, snapshotAt))
      } else {
        await db.prompts.bulkPut(bundle.prompts)
        await db.groups.bulkPut(bundle.groups)
        await db.tags.bulkPut(bundle.tags)
        await db.sources.bulkPut(sourcesToPut)
      }

      // 项目聚合：同步模式下项目较新才覆盖其全部镜头；整库还原无条件覆盖
      if (projectBundles) {
        const localById = new Map(lprj.map((p) => [p.id, p]))
        const localShots = new Map<string, Shot[]>()
        for (const s of lshots) {
          const list = localShots.get(s.projectId) ?? []
          list.push(s)
          localShots.set(s.projectId, list)
        }
        // 先筛出需要写入的项目，再一次性批量查询/写入，避免循环内逐项目串行查询与多次 bulk 操作（N+1）
        const toApply = projectBundles.filter((b) => {
          const local = localById.get(b.project.id)
          return !(!authoritative && local && local.updatedAt > b.project.updatedAt)
        })
        const keepShotIds = new Set(toApply.flatMap((b) => b.shots.map((s) => s.id)))
        const oldShotIds = [...new Set(toApply.flatMap((b) => (localShots.get(b.project.id) ?? []).map((s) => s.id)))]
        if (oldShotIds.length) {
          const orphanAssets = (await db.assets.where('shotId').anyOf(oldShotIds).toArray()).filter(
            (a) => !keepShotIds.has(a.shotId!),
          )
          if (orphanAssets.length) {
            for (const a of orphanAssets) if (a.uri.startsWith('opfs:/')) droppedAssetUris.push(a.uri)
            await db.assets.bulkDelete(orphanAssets.map((a) => a.id))
          }
          // DEV-06：只删除「本次被移除（不在 keepShotIds 中）」镜头的 runs；仍保留镜头的历史花费记录不动
          const removedShotIds = oldShotIds.filter((id) => !keepShotIds.has(id))
          if (removedShotIds.length) {
            const runKeys = await db.runs.where('shotId').anyOf(removedShotIds).primaryKeys()
            if (runKeys.length) await db.runs.bulkDelete(runKeys)
          }
          await db.shots.bulkDelete(oldShotIds)
        }
        const allNewShots = toApply.flatMap((b) => b.shots)
        if (allNewShots.length) await db.shots.bulkPut(allNewShots)
        const backupProjTombs = backupLocalTombs?.filter((t) => t.kind === 'project').map((t) => tombRawId(t)) ?? []
        const projectTombSet = new Set(backupProjTombs)
        if (toApply.length) {
          await db.projects.bulkPut(
            toApply.map((b) =>
              projectTombSet.has(b.project.id)
                ? { ...b.project, updatedAt: Math.max(b.project.updatedAt ?? 0, now) }
                : b.project,
            ),
          )
        }
      }

      if (authoritative) {
        // 整库还原：包里没有的行就是要删的行（仍保护快照之后的新写入）
        const promptDel = rowsToDelete(lp, nowIds.prompts, snapshotAt)
        const groupDel = rowsToDelete(lg, nowIds.groups, snapshotAt)
        const tagDel = rowsToDelete(lt, nowIds.tags, snapshotAt)
        const sourceDel = rowsToDelete(ls, nowIds.sources, snapshotAt)
        if (promptDel.length) await db.prompts.bulkDelete(promptDel)
        if (groupDel.length) await db.groups.bulkDelete(groupDel)
        if (tagDel.length) await db.tags.bulkDelete(tagDel)
        if (sourceDel.length) await db.sources.bulkDelete(sourceDel)
        // 旧包没有 projects 字段 → 不推断删除，避免用旧备份清空项目
        if (projectBundles) await removeProjects(rowsToDelete(lprj, nowIds.projects, snapshotAt))
      } else {
        // 同步合并：只执行显式墓碑。缺行不删——这是「不丢数据」的关键约束。
        const promptDel = byTombstone(lp, 'prompt')
        const groupDel = byTombstone(lg, 'group')
        const tagDel = byTombstone(lt, 'tag')
        const sourceDel = byTombstone(ls, 'source')
        if (promptDel.length) await db.prompts.bulkDelete(promptDel)
        if (groupDel.length) await db.groups.bulkDelete(groupDel)
        if (tagDel.length) await db.tags.bulkDelete(tagDel)
        if (sourceDel.length) await db.sources.bulkDelete(sourceDel)
        await removeProjects(byTombstone(lprj, 'project'))
      }

      // 备份还原的实体在本地已作为活行存在/保留：清掉针对这些 id 的本地墓碑，避免状态自相矛盾与二次删除（PM-02）
      if (opts?.backupMerge && !authoritative) {
        const clearRefs: { kind: EntityKind; id: string }[] = [
          ...bundle.prompts.map((p) => ({ kind: 'prompt' as EntityKind, id: p.id })),
          ...bundle.groups.map((g) => ({ kind: 'group' as EntityKind, id: g.id })),
          ...bundle.tags.map((t) => ({ kind: 'tag' as EntityKind, id: t.id })),
          ...bundle.sources.map((s) => ({ kind: 'source' as EntityKind, id: s.id })),
          ...(projectBundles ?? []).map((b) => ({ kind: 'project' as EntityKind, id: b.project.id })),
        ]
        await removeTombstonesFromTable(db.tombstones, clearRefs)
      }

      const newTombs = bundle.tombstones ?? []
      if (newTombs.length) await writeTombstonesToTable(db.tombstones, newTombs)

      if (authoritative) {
        // 还原语义：包里的墓碑就是全部，其余清掉（按 kind+裸 id 逻辑键比对，跨 kind 同裸 id 互不覆盖）
        const keep = new Set(newTombs.map((t) => tombKey(t.kind, tombRawId(t))))
        const stale = await db.tombstones.toArray()
        const stalePks = stale.filter((t) => !keep.has(tombKey(t.kind, tombRawId(t)))).map((t) => t.id)
        if (stalePks.length) await db.tombstones.bulkDelete(stalePks)
      }
      // 同步模式：墓碑只增不减。删除记录是跨设备传播的唯一依据，
      // 按「远端没有就删」清理会让离线设备下次同步时把已删条目推回来。

      // 版本历史与提示词在同一事务里还原（undefined=旧包不动版本表；数组=清空重写）
      if (restoreVersions !== undefined) {
        if (opts?.mergeVersions) {
          // 备份包合并还原：只补写/更新包内版本，不清空本地其它条目的历史
          if (restoreVersions && restoreVersions.length) await db.versions.bulkPut(restoreVersions)
        } else {
          await db.versions.clear()
          if (restoreVersions && restoreVersions.length) await db.versions.bulkPut(restoreVersions)
        }
      }
    },
  )

  // 事务提交后再删文件：DB 回滚时不会留下"行还在、文件没了"
  for (const uri of droppedAssetUris) await deleteAssetFile(uri)
  for (const id of deletedProjectIds) await clearProjectAssets(id)

  // 同步拉取是任意规模的增删改，直接请求一次全量重载
  requestReload()
}
