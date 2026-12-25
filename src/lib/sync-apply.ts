/**
 * 同步合并/整库还原的本地写入（applyBundle）：全部 DB 变更在单一事务内完成。
 * 从 sync.ts 拆出；外部调用方经 sync.ts 门面导入。
 */
import { db } from './db.ts'
import type { PromptVersion, Shot, SyncBundle } from './types.ts'
import { preferFresher, rowsToDelete } from './syncguard.ts'
import { clearProjectAssets, deleteAssetFile } from './assets.ts'
import { requestReload } from './uibridge.ts'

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
  opts?: { mergeVersions?: boolean },
) {
  const projectBundles = bundle.projects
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
    if (t.deletedAt > (m.get(t.id) ?? 0)) m.set(t.id, t.deletedAt)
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
        return at !== undefined && at > (r.updatedAt || r.createdAt || 0)
      })
      .map((r) => r.id)
  }

  // 项目删除：项目 + 镜头 + 资产行一起清；文件在事务提交后再删
  const deletedProjectIds = new Set<string>()
  const droppedAssetUris: string[] = []
  const removeProjects = async (ids: string[]): Promise<void> => {
    if (!ids.length) return
    // 批量删除：按 id 集合 anyOf 一次捞出，避免每个项目 4 次串行查询（N×4 次 IO）
    const [assets, shotKeys] = await Promise.all([
      db.assets.where('projectId').anyOf(ids).toArray(),
      db.shots.where('projectId').anyOf(ids).primaryKeys(),
    ])
    for (const a of assets) if (a.uri.startsWith('opfs:/')) droppedAssetUris.push(a.uri)
    if (shotKeys.length) await db.shots.bulkDelete(shotKeys)
    if (assets.length) await db.assets.bulkDelete(assets.map((a) => a.id))
    await db.projects.bulkDelete(ids)
    for (const id of ids) deletedProjectIds.add(id)
  }

  // 整个写入序列包进一个事务：原来每步独立事务、墓碑「先清后写」，
  // 中途异常（quota/页面被杀）会丢光墓碑 → 已删数据下次同步复活
  await db.transaction(
    'rw',
    [db.prompts, db.groups, db.tags, db.sources, db.tombstones, db.projects, db.shots, db.assets, db.versions],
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
      const sourcesToPut = bundle.sources.map((s) => {
        const headers = localSourceById.get(s.id)?.headers
        return headers ? { ...s, headers } : s
      })
      // 同步合并：写入前用事务内的最新行覆盖 t0 快照，保护同步往返期间的编辑。
      // 整库还原（authoritative）语义就是全量替换，不做这层保护。
      if (!authoritative && snapshotAt > 0) {
        const [fp, fg, ft, fs] = await Promise.all([
          db.prompts.bulkGet(bundle.prompts.map((x) => x.id)),
          db.groups.bulkGet(bundle.groups.map((x) => x.id)),
          db.tags.bulkGet(bundle.tags.map((x) => x.id)),
          db.sources.bulkGet(sourcesToPut.map((x) => x.id)),
        ])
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
        for (const b of projectBundles) {
          const local = localById.get(b.project.id)
          if (!authoritative && local && local.updatedAt > b.project.updatedAt) continue
          const old = localShots.get(b.project.id) ?? []
          const keep = new Set(b.shots.map((s) => s.id))
          if (old.length) {
            const orphanAssets = (
              await db.assets
                .where('shotId')
                .anyOf(old.map((s) => s.id))
                .toArray()
            ).filter((a) => !keep.has(a.shotId!))
            if (orphanAssets.length) {
              for (const a of orphanAssets) if (a.uri.startsWith('opfs:/')) droppedAssetUris.push(a.uri)
              await db.assets.bulkDelete(orphanAssets.map((a) => a.id))
            }
            await db.shots.bulkDelete(old.map((s) => s.id))
          }
          if (b.shots.length) await db.shots.bulkPut(b.shots)
          await db.projects.put(b.project)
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

      const newTombs = bundle.tombstones ?? []
      if (newTombs.length) await db.tombstones.bulkPut(newTombs)

      if (authoritative) {
        // 还原语义：包里的墓碑就是全部，其余清掉
        const keep = new Set(newTombs.map((t) => t.id))
        const stale = await db.tombstones.toArray()
        await db.tombstones.bulkDelete(stale.filter((t) => !keep.has(t.id)).map((t) => t.id))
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
