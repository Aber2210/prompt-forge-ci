/**
 * 批量编辑：纯计划层。
 *
 * 设计要点：
 * - 所有字段都是「三态」（不修改 / 设为 / 清空），批量编辑不覆盖用户未动的字段；
 * - 标签是逐条合并的（add / remove 各自集合），因此不进 uniform patch，由 applyBatchEdit 逐条套用；
 * - planBatchEdit 只描述「将要做什么」，UI 预览与实际执行共用 batchPatchOf/mergeTags，防摘要与执行漂移。
 */
import type { Prompt, PromptType } from './types.ts'
import { getLang, translate, type I18nKey } from './i18n.ts'

/** 可空字段的三态（清空仅对 model 有意义） */
export type Tri<T> = { mode: 'keep' } | { mode: 'set'; value: T } | { mode: 'clear' }
/** 非空字段的二态（无「清空」） */
export type SetOrKeep<T> = { mode: 'keep' } | { mode: 'set'; value: T }

export interface BatchEditForm {
  status: SetOrKeep<Prompt['status']>
  favorite: SetOrKeep<0 | 1>
  pinned: SetOrKeep<0 | 1>
  type: SetOrKeep<PromptType>
  model: Tri<string>
  groupId: SetOrKeep<string | null>
  tagsAdd: string[]
  tagsRemove: string[]
}

export const STATUS_LABEL: Record<Prompt['status'], string> = {
  active: '启用',
  archived: '归档',
  trashed: '回收站',
}

const STATUS_KEYS: Record<Prompt['status'], I18nKey> = {
  active: 'batchPreview.status.active',
  archived: 'batchPreview.status.archived',
  trashed: 'batchPreview.status.trashed',
}

const batchCopy = (key: I18nKey): string => translate(getLang(), key)

/** 当前界面语言下的批量编辑状态展示标签（STATUS_LABEL 保留原始中文数据） */
export function batchStatusLabel(status: Prompt['status']): string {
  const key = STATUS_KEYS[status]
  return key ? batchCopy(key) : (STATUS_LABEL[status] ?? status)
}

export type BatchOp =
  | {
      kind: 'field'
      key: 'status' | 'favorite' | 'pinned' | 'type' | 'model' | 'groupId'
      label: string
      detail: string
    }
  | { kind: 'tagsAdd'; tags: string[] }
  | { kind: 'tagsRemove'; tags: string[] }

/**
 * 标签合并：先移除后追加，同名冲突时「移除」优先（撤销误打标签时行为可预期）。
 * 保序：保留原有顺序，新标签按 add 的顺序追加在尾部。
 */
export function mergeTags(existing: string[], add: string[], remove: string[]): string[] {
  const rm = new Set(remove)
  const out: string[] = []
  for (const t of existing) if (!rm.has(t) && !out.includes(t)) out.push(t)
  for (const t of add) if (!rm.has(t) && !out.includes(t)) out.push(t)
  return out
}

/** uniform 字段补丁：标签不在此列（逐条合并），由调用方套 mergeTags */
export function batchPatchOf(form: BatchEditForm): Partial<Prompt> {
  const patch: Partial<Prompt> = {}
  if (form.status.mode === 'set') patch.status = form.status.value
  if (form.favorite.mode === 'set') patch.favorite = form.favorite.value
  if (form.pinned.mode === 'set') patch.pinned = form.pinned.value
  if (form.type.mode === 'set') patch.type = form.type.value
  // 显式写 undefined：对象展开会覆盖旧值，用于「清空模型」
  if (form.model.mode === 'set') patch.model = form.model.value
  if (form.model.mode === 'clear') patch.model = undefined
  if (form.groupId.mode === 'set') patch.groupId = form.groupId.value
  return patch
}

export function planBatchEdit(
  form: BatchEditForm,
  opts?: { typeLabel?: (t: PromptType) => string; groupLabel?: (id: string | null) => string },
): { ops: BatchOp[]; isEmpty: boolean } {
  const ops: BatchOp[] = []
  const tl = opts?.typeLabel ?? ((t: PromptType) => t)
  const gl =
    opts?.groupLabel ?? ((id: string | null) => (id === null ? batchCopy('batchPreview.detail.ungrouped') : id))
  if (form.status.mode === 'set') {
    ops.push({
      kind: 'field',
      key: 'status',
      label: batchCopy('batchPreview.label.status'),
      detail: batchStatusLabel(form.status.value),
    })
  }
  if (form.favorite.mode === 'set') {
    ops.push({
      kind: 'field',
      key: 'favorite',
      label: batchCopy('batchPreview.label.favorite'),
      detail: batchCopy(form.favorite.value ? 'batchPreview.detail.setFavorite' : 'batchPreview.detail.unfavorite'),
    })
  }
  if (form.pinned.mode === 'set') {
    ops.push({
      kind: 'field',
      key: 'pinned',
      label: batchCopy('batchPreview.label.pinned'),
      detail: batchCopy(form.pinned.value ? 'batchPreview.detail.pin' : 'batchPreview.detail.unpin'),
    })
  }
  if (form.type.mode === 'set') {
    ops.push({ kind: 'field', key: 'type', label: batchCopy('batchPreview.label.type'), detail: tl(form.type.value) })
  }
  if (form.model.mode === 'set') {
    ops.push({ kind: 'field', key: 'model', label: batchCopy('batchPreview.label.model'), detail: form.model.value })
  }
  if (form.model.mode === 'clear') {
    ops.push({
      kind: 'field',
      key: 'model',
      label: batchCopy('batchPreview.label.model'),
      detail: batchCopy('batchPreview.detail.clear'),
    })
  }
  if (form.groupId.mode === 'set') {
    ops.push({
      kind: 'field',
      key: 'groupId',
      label: batchCopy('batchPreview.label.groupId'),
      detail: gl(form.groupId.value),
    })
  }
  if (form.tagsAdd.length) ops.push({ kind: 'tagsAdd', tags: form.tagsAdd })
  if (form.tagsRemove.length) ops.push({ kind: 'tagsRemove', tags: form.tagsRemove })
  return { ops, isEmpty: ops.length === 0 }
}
