/**
 * 项目版本：整项目（项目 + 全部镜头）的快照，用于分镜改坏后的回滚。
 *
 * 与提示词版本的区别：
 *   - 粒度是项目聚合，不是单条文本；
 *   - 快照存 JSON 副本，恢复时整组替换，避免"项目新、镜头旧"的错位；
 *   - 30 秒合并窗口：连续拖拽/打字只记一条，手动保存可强制。
 */

import { db } from './db.ts'
import type { ProjectAsset, ProjectVersion } from './types.ts'
import { deleteAssetFile } from './assets.ts'

export const MAX_PROJECT_VERSIONS = 20

/** 同一项目 30 秒内只自动记一条，避免每次按键都生成快照 */
const MERGE_WINDOW_MS = 30_000
const lastSavedAt = new Map<string, number>()

export async function saveProjectVersion(
  projectId: string,
  note?: string,
  force = false,
): Promise<ProjectVersion | null> {
  const now = Date.now()
  const prev = lastSavedAt.get(projectId) ?? 0
  if (!force && now - prev < MERGE_WINDOW_MS) return null
  // 同步占位：并发调用在第一个 await 之前就被节流挡住；失败/无项目时回滚占位
  lastSavedAt.set(projectId, now)
  const rollback = () => {
    if (lastSavedAt.get(projectId) === now) lastSavedAt.delete(projectId)
  }
  try {
    const project = await db.projects.get(projectId)
    if (!project) {
      rollback()
      return null
    }
    const shots = await db.shots.where('projectId').equals(projectId).sortBy('order')
    const version: ProjectVersion = {
      id: `pv_${crypto.randomUUID().slice(0, 8)}`,
      projectId,
      createdAt: now,
      note,
      project: { ...project },
      shots: shots.map((s) => ({ ...s })),
    }
    await db.transaction('rw', db.projectVersions, async () => {
      await db.projectVersions.put(version)
      // 先 count() 再决定是否裁剪：未超限的常规快照不必把全部版本 JSON 读进内存
      const count = await db.projectVersions.where('projectId').equals(projectId).count()
      if (count > MAX_PROJECT_VERSIONS) {
        const excess = count - MAX_PROJECT_VERSIONS
        const doomed = await db.projectVersions.where('projectId').equals(projectId).sortBy('createdAt')
        await db.projectVersions.bulkDelete(doomed.slice(0, excess).map((v) => v.id))
      }
    })
    return version
  } catch (e) {
    rollback()
    throw e
  }
}

/**
 * 恢复项目版本：先把当前状态存为「恢复前自动快照」，再整组替换。
 * 恢复后的项目 updatedAt 置为当前时间，确保同步能把回滚传播出去。
 */
export async function restoreProjectVersion(versionId: string): Promise<boolean> {
  const v = await db.projectVersions.get(versionId)
  if (!v) return false
  const current = await db.projects.get(v.projectId)
  if (current) await saveProjectVersion(v.projectId, '恢复前自动快照', true)
  const now = Date.now()
  const restoredIds = new Set(v.shots.map((s) => s.id))
  let orphanAssets: ProjectAsset[] = []
  await db.transaction('rw', db.projects, db.shots, db.assets, async () => {
    // 回滚会替换整组镜头：被删镜头的资产行随之清理，避免 OOM 级孤儿行与文件
    const assets = await db.assets.where('projectId').equals(v.projectId).toArray()
    orphanAssets = assets.filter((a) => a.shotId !== undefined && !restoredIds.has(a.shotId))
    if (orphanAssets.length) await db.assets.bulkDelete(orphanAssets.map((a) => a.id))
    await db.shots
      .where('projectId')
      .equals(v.projectId)
      .primaryKeys()
      .then((ids) => db.shots.bulkDelete(ids))
    if (v.shots.length) {
      await db.shots.bulkPut(v.shots.map((s) => ({ ...s, projectId: v.projectId })))
    }
    await db.projects.put({ ...v.project, updatedAt: now })
  })
  for (const a of orphanAssets) {
    try {
      await deleteAssetFile(a.uri)
    } catch {
      /* 文件删除失败不影响回滚结果 */
    }
  }
  lastSavedAt.delete(v.projectId)
  return true
}

export async function listProjectVersions(projectId: string): Promise<ProjectVersion[]> {
  return db.projectVersions.where('projectId').equals(projectId).reverse().sortBy('createdAt')
}
