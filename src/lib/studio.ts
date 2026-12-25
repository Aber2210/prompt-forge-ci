/**
 * Studio 领域操作：视频项目的增删改与分镜顺序维护。
 *
 * 原则：项目只存生产状态；镜头文本可以引用库内 prompt（promptId），
 * 也可以自带 prompt。所有写操作都 touch 项目的 updatedAt，便于列表排序。
 */

import { db } from './db.ts'
import type { Shot, VideoProject } from './types.ts'
import { buildProjectFromLegacyPrompt, projectIdForPrompt } from './project.ts'
import { clearProjectAssets, deleteAssetFile } from './assets.ts'
import { addTombstones } from './actions.ts'
import { saveProjectVersion } from './projectversions.ts'
import { getLang, translate } from './i18n.ts'
import { uid } from './utils.ts'

export async function createProject(init: Partial<VideoProject> = {}): Promise<VideoProject> {
  const at = Date.now()
  const project: VideoProject = {
    id: init.id ?? uid('prj_'),
    title: init.title?.trim() || translate(getLang(), 'studio.project.unnamed'),
    logline: init.logline ?? '',
    targetDurationSec: init.targetDurationSec ?? 60,
    aspect: init.aspect ?? '16:9',
    style: init.style ?? '',
    anchors: init.anchors,
    assembly: init.assembly,
    budget: init.budget && init.budget > 0 ? init.budget : undefined,
    status: init.status ?? 'draft',
    legacyPromptId: init.legacyPromptId,
    createdAt: init.createdAt ?? at,
    updatedAt: at,
  }
  await db.projects.put(project)
  return project
}

export async function updateProject(id: string, patch: Partial<Omit<VideoProject, 'id' | 'createdAt'>>): Promise<void> {
  await db.projects.update(id, { ...patch, updatedAt: Date.now() })
  void saveProjectVersion(id)
}

/** 删除项目并级联清理镜头、资产引用、生成记录与 OPFS 文件 */
export async function deleteProject(id: string): Promise<void> {
  await db.transaction(
    'rw',
    [db.projects, db.shots, db.assets, db.runs, db.projectVersions, db.plans, db.tombstones],
    async () => {
      await db.shots
        .where('projectId')
        .equals(id)
        .primaryKeys()
        .then((ids) => db.shots.bulkDelete(ids))
      await db.assets
        .where('projectId')
        .equals(id)
        .primaryKeys()
        .then((ids) => db.assets.bulkDelete(ids))
      await db.runs
        .where('projectId')
        .equals(id)
        .primaryKeys()
        .then((ids) => db.runs.bulkDelete(ids))
      // 版本快照与执行计划同项目主键关联：不删会留下永久孤儿行
      await db.projectVersions
        .where('projectId')
        .equals(id)
        .primaryKeys()
        .then((ids) => db.projectVersions.bulkDelete(ids))
      await db.plans
        .where('projectId')
        .equals(id)
        .primaryKeys()
        .then((ids) => db.plans.bulkDelete(ids))
      await db.projects.delete(id)
      // 项目删除必须留墓碑，否则其他设备下次同步会把项目推回来
      await addTombstones([id], 'project')
    },
  )
  // 行已删，再整目录清理；文件删失败不影响项目删除
  await clearProjectAssets(id)
}

export async function addShot(projectId: string, init: Partial<Shot> = {}): Promise<Shot> {
  const at = Date.now()
  let shot!: Shot
  await db.transaction('rw', db.shots, db.projects, async () => {
    // 读最大 order 与写入必须在同一事务内，否则并发 addShot 会拿到相同 order
    const existing = await db.shots.where('projectId').equals(projectId).toArray()
    const order = existing.reduce((n, s) => Math.max(n, s.order), -1) + 1
    shot = {
      id: init.id ?? uid('shot_'),
      projectId,
      order,
      durationSec: init.durationSec ?? 5,
      camera: init.camera ?? '',
      action: init.action ?? '',
      dialogue: init.dialogue,
      promptId: init.promptId,
      prompt: init.prompt ?? '',
      negative: init.negative,
      status: init.status ?? 'draft',
      params: init.params,
      createdAt: at,
      updatedAt: at,
    }
    await db.shots.put(shot)
    await db.projects.update(projectId, { updatedAt: at })
  })
  void saveProjectVersion(projectId)
  return shot
}

export async function updateShot(id: string, patch: Partial<Omit<Shot, 'id' | 'projectId'>>): Promise<void> {
  const at = Date.now()
  const shot = await db.shots.get(id)
  if (!shot) return
  await db.transaction('rw', db.shots, db.projects, async () => {
    await db.shots.update(id, { ...patch, updatedAt: at })
    await db.projects.update(shot.projectId, { updatedAt: at })
  })
  void saveProjectVersion(shot.projectId)
}

export async function deleteShot(id: string): Promise<void> {
  const at = Date.now()
  const shot = await db.shots.get(id)
  if (!shot) return
  const assets = await db.assets.where('shotId').equals(id).toArray()
  await db.transaction('rw', db.shots, db.projects, db.assets, db.runs, async () => {
    await db.shots.delete(id)
    await db.assets
      .where('shotId')
      .equals(id)
      .primaryKeys()
      .then((ids) => db.assets.bulkDelete(ids))
    await db.runs
      .where('shotId')
      .equals(id)
      .primaryKeys()
      .then((ids) => db.runs.bulkDelete(ids))
    await db.projects.update(shot.projectId, { updatedAt: at })
  })
  for (const a of assets) await deleteAssetFile(a.uri)
  void saveProjectVersion(shot.projectId)
}

/** 交换相邻镜头的 order（上移/下移） */
export async function moveShot(projectId: string, shotId: string, dir: -1 | 1): Promise<void> {
  const shots = await db.shots.where('projectId').equals(projectId).sortBy('order')
  const i = shots.findIndex((s) => s.id === shotId)
  const j = i + dir
  if (i < 0 || j < 0 || j >= shots.length) return
  const a = shots[i]
  const b = shots[j]
  const at = Date.now()
  await db.transaction('rw', db.shots, db.projects, async () => {
    await db.shots.update(a.id, { order: b.order, updatedAt: at })
    await db.shots.update(b.id, { order: a.order, updatedAt: at })
    await db.projects.update(projectId, { updatedAt: at })
  })
  void saveProjectVersion(projectId)
}

/**
 * 打开某条 video prompt 对应的 Studio 项目：
 *   - 已有迁移项目 → 直接返回；
 *   - 有 pipeline → 按同一映射建项目；
 *   - 没有 pipeline（v4 之后新建的 video prompt）→ 建一个单镜头项目，镜头提示词取正文。
 * 返回项目 id；类型不是 video 时返回 null。
 */
export async function ensureProjectForPrompt(promptId: string): Promise<string | null> {
  const p = await db.prompts.get(promptId)
  if (!p || p.type !== 'video') return null

  const existing = await db.projects.where('legacyPromptId').equals(p.id).first()
  if (existing) return existing.id

  const built = buildProjectFromLegacyPrompt(p)
  if (built) {
    await db.transaction('rw', db.projects, db.shots, async () => {
      await db.projects.put(built.project)
      if (built.shots.length) await db.shots.bulkPut(built.shots)
    })
    return built.project.id
  }

  const project: VideoProject = {
    id: projectIdForPrompt(p.id),
    title: p.title,
    logline: p.description ?? '',
    targetDurationSec: 5,
    aspect: '16:9',
    style: '',
    status: 'draft',
    legacyPromptId: p.id,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }
  const shot: Shot = {
    id: `${project.id}_shot_1`,
    projectId: project.id,
    order: 0,
    durationSec: 5,
    camera: '',
    action: '',
    prompt: p.content,
    negative: p.negative,
    status: 'draft',
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }
  await db.transaction('rw', db.projects, db.shots, async () => {
    await db.projects.put(project)
    await db.shots.put(shot)
  })
  return project.id
}

/** 项目总时长（秒） */
export function shotsDuration(shots: Pick<Shot, 'durationSec'>[]): number {
  return shots.reduce((n, s) => n + (Number(s.durationSec) || 0), 0)
}

/** 供列表展示的简短状态文案 */
export function projectStatusLabel(s: VideoProject['status']): string {
  const key = (
    {
      draft: 'labels.projectStatus.draft',
      storyboard: 'labels.projectStatus.storyboard',
      generating: 'labels.projectStatus.generating',
      review: 'labels.projectStatus.review',
      done: 'labels.projectStatus.done',
    } as const
  )[s]
  return translate(getLang(), key)
}
