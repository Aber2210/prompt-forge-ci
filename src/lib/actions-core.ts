/**
 * 领域动作共享内核：变更广播、单条读改写、撤销事件与删除墓碑。
 * 从 actions.ts 拆出，供各 actions-* 模块共用（不反向依赖）。
 */
import { db, notifyPromptsChanged } from './db.ts'
import type { EntityKind, Group, Prompt, PromptVersion } from './types.ts'
import { uid } from './utils.ts'
import { getDeviceIdSync } from './device.ts'
import { getLang, translate } from './i18n.ts'
import { pushUndo, removeUndo, toast, type UndoEvent } from './uibridge.ts'
import { removeTombstonesFromTable, tombKey, tombRawId, writeTombstonesToTable } from './tombstones.ts'

/**
 * 提交一次变更：只广播增量给 UI 层。
 *
 * 检索索引已改为由 DB 表钩子维护（见 db.ts installIndexHooks），
 * 领域层不再需要「写完库顺手更新索引」——这条人工契约正是索引漂移的来源。
 * store.prompts 仍经 notifyPromptsChanged 交给组装层同步（依赖反转 P2-1）。
 */
export function commit(upserts: Prompt[] = [], drops: string[] = []) {
  notifyPromptsChanged(upserts, drops)
}

/**
 * 单条读改写的唯一入口。
 *
 * 直接 `get → await ... → put(整行)` 时，两次 await 之间会让出事件循环：
 * 自动保存（1.4s 防抖）、记使用次数、收藏/置顶交错执行，后写者会拿旧快照
 * 覆盖先写者，表现为「刚打的字被回退」且没有任何报错（ENG-02）。
 * 读与写放进同一事务后，Dexie 会串行化这两个操作。
 */
export async function mutatePrompt(id: string, fn: (cur: Prompt) => Prompt | null): Promise<Prompt | null> {
  return db.transaction('rw', db.prompts, async () => {
    const cur = await db.prompts.get(id)
    if (!cur) return null
    const next = fn(cur)
    if (!next) return null
    await db.prompts.put(next)
    return next
  })
}

/* ---------------- 撤销（全局撤销栈，toast 带撤销按钮） ---------------- */

/**
 * 捕获修改前快照并弹「带撤销按钮」的 toast。
 * 快照式撤销的取舍：undo 回写 before，若同一行随后又被改过，撤销会覆盖为旧快照——
 * 对删除/移动/归档/打标这类离散操作可接受，不适合连续文本编辑（编辑器有自己的版本历史）。
 */
export function pushUndoToast(
  before: Prompt[],
  message: string,
  extra?: {
    versions?: PromptVersion[]
    tombstoneIds?: string[]
    tombstoneRefs?: { kind: EntityKind; id: string }[]
    runPresets?: Record<string, unknown>[]
    groups?: Group[]
    tagMutated?: Prompt[]
  },
) {
  const hasExtra = Boolean(
    extra?.versions?.length ||
    extra?.tagMutated?.length ||
    extra?.groups?.length ||
    extra?.tombstoneIds?.length ||
    extra?.tombstoneRefs?.length ||
    extra?.runPresets?.length,
  )
  if (!before.length && !hasExtra) return
  const ev: UndoEvent = { id: uid('undo_'), before, ...extra }
  pushUndo(ev)
  toast(message, 'ok', {
    label: translate(getLang(), 'domain.toast.undo'),
    onClick: () => {
      void undoEvent(ev)
    },
  })
}

/** 撤销一次变更：回写修改前快照（含被彻底删除的行与版本），并清掉该操作的删除墓碑 */
export async function undoEvent(ev: UndoEvent) {
  const now = Date.now()
  const isDeleteUndo = Boolean(ev.tombstoneRefs?.length || ev.tombstoneIds?.length)
  const refKeys = new Set((ev.tombstoneRefs ?? []).map((r) => tombKey(r.kind, r.id)))
  // DEV-08：撤销恢复行与清本地墓碑放进同一事务；恢复行 updatedAt 提升到 now（且超过被删墓碑 deletedAt），
  // 防止对端仍残留旧墓碑（deletedAt > 旧 updatedAt）在下次 mergeBundles 时把恢复行再次删掉。
  const result = await db.transaction(
    'rw',
    [db.prompts, db.versions, db.tombstones, db.settings, db.groups],
    async () => {
      let maxRemovedTombAt = 0
      if (refKeys.size) {
        const tombs = await db.tombstones.toArray()
        for (const t of tombs) {
          if (refKeys.has(tombKey(t.kind, tombRawId(t)))) maxRemovedTombAt = Math.max(maxRemovedTombAt, t.deletedAt)
        }
      }
      const floorTs = Math.max(now, maxRemovedTombAt + 1)
      const restoreBefore = isDeleteUndo
        ? ev.before.map((b) => ({ ...b, updatedAt: Math.max(b.updatedAt ?? 0, floorTs) }))
        : ev.before

      if (restoreBefore.length) await db.prompts.bulkPut(restoreBefore)
      if (ev.versions?.length) await db.versions.bulkPut(ev.versions)
      if (ev.tombstoneRefs?.length) {
        await removeTombstonesFromTable(db.tombstones, ev.tombstoneRefs)
      } else if (ev.tombstoneIds?.length) {
        await db.tombstones.bulkDelete(ev.tombstoneIds)
      }
      if (ev.runPresets?.length) {
        for (const rp of ev.runPresets) {
          await db.settings.put({ key: String(rp.key), value: rp.value })
        }
      }
      if (ev.groups?.length) await db.groups.bulkPut(ev.groups)
      if (ev.tagMutated?.length) await db.prompts.bulkPut(ev.tagMutated)
      return restoreBefore
    },
  )
  commit([...result, ...(ev.tagMutated ?? [])])
  removeUndo(ev.id)
  toast(translate(getLang(), 'domain.toast.undone'))
}

/** 写入删除墓碑，让「删除」能在多设备同步中传播而不被对端复活 */
export async function addTombstones(ids: string[], kind: EntityKind) {
  if (!ids.length) return
  const now = Date.now()
  const deviceId = getDeviceIdSync()
  const rows = ids.map((id) => ({ id, kind, deletedAt: now, deviceId }))
  await db.transaction('rw', db.tombstones, () => writeTombstonesToTable(db.tombstones, rows))
}
