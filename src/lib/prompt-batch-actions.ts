/**
 * 提示词批量操作、冲突逐条改判、试跑预设与快捷键绑定。
 * 从 actions.ts 拆出；外部调用方仍经由 actions.ts 门面导入。
 */
import { db, getSetting, setSetting } from './db.ts'
import type { EntityKind, ProjectBundle, Prompt, Shot, VideoProject } from './types.ts'
import { batchPatchOf, mergeTags, type BatchEditForm } from './batch.ts'
import { isPrompt, isGroup, isTag, isSource } from './prompt-meta.ts'
import { mergeTagArrays } from './tagmanage.ts'
import { clonePromptAsCopy } from './importdecision.ts'
import type { SyncConflict } from './merge.ts'
import type { RunValues } from './run.ts'
import { resolveBindings } from './shortcuts.ts'
import { requestReload, setShortcutBindings, toast } from './uibridge.ts'
import { getLang, translate } from './i18n.ts'
import { commit, pushUndoToast } from './actions-core.ts'
import { clearConflict } from './sync-run.ts'
import { removeTombstonesFromTable } from './tombstones.ts'

export async function batchPatch(
  ids: string[],
  patch: Partial<Prompt>,
  opts?: { message?: string; undoable?: boolean },
) {
  const now = Date.now()
  const { before, next } = await db.transaction('rw', db.prompts, async () => {
    const items = await db.prompts.bulkGet(ids)
    const before = items.filter(Boolean) as Prompt[]
    const next = before.map((p) => ({ ...p, ...patch, updatedAt: now }))
    await db.prompts.bulkPut(next)
    return { before, next }
  })
  commit(next)
  // undoable:false 供「一次用户操作拆成多次调用」的场景（如逐条并标签）合并成单个撤销事件
  if (opts?.undoable !== false) {
    pushUndoToast(before, opts?.message ?? translate(getLang(), 'domain.toast.updated', { count: next.length }))
  }
}

/**
 * 批量编辑工作台的执行入口：uniform 字段走整体 patch，标签逐条合并，
 * 全程只弹一个撤销事件（逐条调 batchPatch 时关掉各自的 undoable）。
 * 空计划直接 no-op，返回 0。
 */
export async function applyBatchEdit(ids: string[], form: BatchEditForm): Promise<number> {
  if (!ids.length) return 0
  const patch = batchPatchOf(form)
  const hasTags = form.tagsAdd.length > 0 || form.tagsRemove.length > 0
  const patchKeys = Object.keys(patch)
  if (!patchKeys.length && !hasTags) return 0
  if (!hasTags) {
    const items = (await db.prompts.bulkGet(ids)).filter(Boolean) as Prompt[]
    if (!items.length) return 0
    // 无逐条差异，一次 batchPatch（自带撤销 toast）
    await batchPatch(ids, patch, {
      message: translate(getLang(), 'domain.toast.batchEdited', { count: items.length }),
    })
    return items.length
  }
  const now = Date.now()
  const { before, next } = await db.transaction('rw', db.prompts, async () => {
    const items = (await db.prompts.bulkGet(ids)).filter(Boolean) as Prompt[]
    const before = items.map((p) => ({ ...p }))
    const next = items.map((p) => ({
      ...p,
      ...patch,
      // 展开 patch 里的显式 undefined（清空模型）会覆盖旧值，符合 clear 语义
      tags: mergeTags(p.tags, form.tagsAdd, form.tagsRemove),
      updatedAt: now,
    }))
    if (next.length) await db.prompts.bulkPut(next)
    return { before, next }
  })
  if (!next.length) return 0
  commit(next)
  pushUndoToast(before, translate(getLang(), 'domain.toast.batchEdited', { count: next.length }))
  return next.length
}

/**
 * 批量追加标签：在事务内重新读取目标行再合并，避免用调用方渲染闭包里的旧快照
 * 覆盖并发自动保存/计数等更新；返回实际更新条数。
 */
export async function addTagToPrompts(
  ids: string[],
  addTags: string[],
  message?: (count: number) => string,
): Promise<number> {
  const clean = [...new Set(addTags.map((t) => t.trim()).filter(Boolean))]
  if (!ids.length || !clean.length) return 0
  const now = Date.now()
  const { before, next } = await db.transaction('rw', db.prompts, async () => {
    const items = (await db.prompts.bulkGet(ids)).filter(Boolean) as Prompt[]
    const before = items.filter((p) => !clean.every((t) => p.tags.includes(t)))
    const next = before.map((p) => ({
      ...p,
      tags: mergeTagArrays(p.tags, clean),
      updatedAt: now,
    }))
    if (next.length) await db.prompts.bulkPut(next)
    return { before, next }
  })
  if (!next.length) return 0
  commit(next)
  pushUndoToast(
    before,
    message ? message(next.length) : translate(getLang(), 'domain.toast.tagged', { count: next.length }),
  )
  return next.length
}

/* ---------------- 同步冲突逐条改判 ---------------- */

export type ConflictChoice = 'keepLocal' | 'takeRemote' | 'keepBoth'

/**
 * 对一次同分冲突做逐条改判。
 * 合并时本地版已胜出并随合并结果推回远端，「远端版」只留档在冲突记录里：
 * - keepLocal：本地版已是现状，无需写库，仅从面板消失；
 * - takeRemote：把留档的远端版写回本地（updatedAt 提升到此刻，下次同步以此为准并推送）；
 * - keepBoth：仅 prompt——远端版以新 id 另存（标题加「（远端版）」），本地版保留。
 * 返回 'unchanged' 表示无需/无法写库（keepLocal，或非 prompt 的 keepBoth）。
 */
export async function resolveConflict(cf: SyncConflict, choice: ConflictChoice): Promise<'unchanged' | 'applied'> {
  if (choice === 'keepLocal') return 'unchanged'
  if (choice === 'takeRemote') {
    const raw = cf.remoteEntity
    const now = Date.now()

    if (cf.kind === 'prompt') {
      if (!isPrompt(raw)) return 'unchanged'
      const next: Prompt = { ...raw, updatedAt: now }
      const entityId = next.id
      const before = (await db.prompts.get(entityId)) ?? null
      await db.transaction('rw', db.prompts, db.tombstones, async () => {
        await db.prompts.put(next)
        await removeTombstonesFromTable(db.tombstones, [{ kind: 'prompt', id: entityId }])
      })
      commit([next])
      if (before) pushUndoToast([before], translate(getLang(), 'domain.toast.takeRemote'))
      else toast(translate(getLang(), 'domain.toast.takeRemote'))
      return 'applied'
    }

    if (cf.kind === 'group' || cf.kind === 'tag' || cf.kind === 'source') {
      const kind: EntityKind = cf.kind
      if (kind === 'group' && !isGroup(raw)) return 'unchanged'
      if (kind === 'tag' && !isTag(raw)) return 'unchanged'
      if (kind === 'source' && !isSource(raw)) return 'unchanged'
      const next: Record<string, unknown> = { ...(raw as Record<string, unknown>), updatedAt: now }
      const entityId = typeof next.id === 'string' && next.id ? next.id : cf.id
      await db.transaction('rw', db.groups, db.tags, db.sources, db.tombstones, async () => {
        if (kind === 'group') await db.groups.put(next as never)
        if (kind === 'tag') await db.tags.put(next as never)
        if (kind === 'source') await db.sources.put(next as never)
        await removeTombstonesFromTable(db.tombstones, [{ kind, id: entityId }])
      })
      requestReload()
      toast(translate(getLang(), 'domain.toast.takeRemote'))
      return 'applied'
    }

    if (cf.kind === 'project') {
      // merge.ts mergeProjects 留档 remoteEntity 是 ProjectBundle { project, shots }；兼容裸 VideoProject
      const pb = raw as ProjectBundle | undefined
      const projRaw = pb && typeof pb === 'object' && 'project' in pb ? pb.project : raw
      const proj = projRaw as VideoProject | undefined
      if (!proj || typeof proj !== 'object' || typeof proj.id !== 'string' || typeof proj.title !== 'string') {
        return 'unchanged'
      }
      const nextProj: VideoProject = { ...proj, updatedAt: now }
      const shots: Shot[] | null = pb && Array.isArray(pb.shots) ? pb.shots : null
      const pid = nextProj.id
      await db.transaction('rw', db.projects, db.shots, db.tombstones, async () => {
        await db.projects.put(nextProj)
        if (shots) {
          const oldKeys = await db.shots.where('projectId').equals(pid).primaryKeys()
          if (oldKeys.length) await db.shots.bulkDelete(oldKeys)
          if (shots.length) await db.shots.bulkPut(shots.map((s) => ({ ...s, projectId: pid })))
        }
        await removeTombstonesFromTable(db.tombstones, [{ kind: 'project', id: pid }])
      })
      requestReload()
      toast(translate(getLang(), 'domain.toast.takeRemote'))
      return 'applied'
    }

    return 'unchanged'
  }
  // keepBoth：同 id 实体不能并存两条，仅 prompt 有意义
  if (cf.kind !== 'prompt') return 'unchanged'
  const remote = cf.remoteEntity
  if (!isPrompt(remote)) return 'unchanged'
  const copy = clonePromptAsCopy(remote, '（远端版）', Date.now())
  await db.prompts.put(copy)
  commit([copy])
  toast(translate(getLang(), 'domain.toast.keepBoth'))
  return 'applied'
}

/** 逐条改判冲突并同步清除留档：keepLocal 为明确保留决策可清；其余只有真正写库成功才清除（PM-04） */
export async function resolveSyncConflict(cf: SyncConflict, choice: ConflictChoice): Promise<'unchanged' | 'applied'> {
  const result = await resolveConflict(cf, choice)
  if (choice === 'keepLocal' || result === 'applied') await clearConflict(cf.id)
  return result
}

/* ---------------- 试跑预设（本地 settings，不入同步包） ---------------- */

export interface RunPreset {
  name: string
  values: RunValues
  createdAt: number
}

const RUN_PRESET_CAP = 20
const runPresetKey = (promptId: string) => `runPresets:${promptId}`

export async function listRunPresets(promptId: string): Promise<RunPreset[]> {
  return getSetting<RunPreset[]>(runPresetKey(promptId), [])
}

/** 保存（同名覆盖）；超出上限从最旧裁剪 */
export async function saveRunPreset(promptId: string, name: string, values: RunValues): Promise<RunPreset[]> {
  const clean = name.trim()
  const all = await getSetting<RunPreset[]>(runPresetKey(promptId), [])
  if (!clean) return all
  const next = [...all.filter((p) => p.name !== clean), { name: clean, values, createdAt: Date.now() }]
  const capped = next.slice(-RUN_PRESET_CAP)
  await setSetting(runPresetKey(promptId), capped)
  return capped
}

export async function deleteRunPreset(promptId: string, name: string): Promise<RunPreset[]> {
  const all = await getSetting<RunPreset[]>(runPresetKey(promptId), [])
  const next = all.filter((p) => p.name !== name)
  await setSetting(runPresetKey(promptId), next)
  return next
}

/* ---------------- 快捷键绑定（本地 settings，不入同步包） ---------------- */

const SHORTCUTS_KEY = 'shortcutBindings'

/** 读取用户覆盖并解析成生效绑定（坏值回退默认）；启动与设置变更后各调一次 */
export async function loadShortcutBindings(): Promise<Record<string, string[]>> {
  const saved = await getSetting<Record<string, string[]>>(SHORTCUTS_KEY, {})
  return resolveBindings(saved ?? {})
}

/** 持久化用户覆盖（只存与出厂不同的动作，保持 settings 精简） */
export async function saveShortcutBindings(bindings: Record<string, string[]>): Promise<void> {
  await setSetting(SHORTCUTS_KEY, bindings)
  setShortcutBindings(await loadShortcutBindings())
}

/** 恢复出厂：清掉用户覆盖并广播默认绑定 */
export async function resetShortcutBindings(): Promise<Record<string, string[]>> {
  await setSetting(SHORTCUTS_KEY, {})
  const defaults = resolveBindings({})
  setShortcutBindings(defaults)
  return defaults
}

export async function movePromptToGroup(ids: string[], groupId: string | null) {
  await batchPatch(ids, { groupId }, { message: translate(getLang(), 'domain.toast.moved', { count: ids.length }) })
}
