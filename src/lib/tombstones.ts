/**
 * 删除墓碑的跨 kind 身份不变量与存储/线格式转换（F-02 / M-068）。
 *
 * 背景：Dexie `tombstones` 表主键是 `id`（不能通过 modify 改主键，Dexie 也不支持 recreate 改 PK），
 * 而外部包里的墓碑 `id` 是「裸实体 id」，不同 kind 可能共用同一裸 id（如手工构造或历史数据）。
 * 方案：本地存储行使用复合键 `id = ${kind}\u0000${rawId}` 并附 `entityId = rawId`（无需改 Dexie schema）；
 * - `tombRawId` 同时兼容新复合行与旧裸 id 行；
 * - `toWireTomb` 输出线格式（裸 `id`，剥离 `entityId`），保证 `SyncBundle` 与签名/合并格式不变；
 * - `writeTombstonesToTable` 在同一事务内先删同键旧行再 `bulkPut` 复合键行，绝不删其它 kind 的同裸 id 墓碑。
 *
 * 本模块零 DB/store 运行时依赖（Table 仅以结构接口传入），不会给纯合并逻辑引入循环依赖。
 */
import type { EntityKind, Tombstone } from './types.ts'

const SEP = '\u0000'

export interface TombTableLike {
  toArray(): Promise<Tombstone[]>
  bulkGet(keys: string[]): Promise<(Tombstone | undefined)[]>
  bulkDelete(keys: string[]): Promise<unknown>
  bulkPut(items: Tombstone[]): Promise<unknown>
}

/** 取墓碑对应的裸实体 id：优先 entityId，其次剥复合前缀，兼容旧裸 id 行。 */
export function tombRawId(t: { id: string; entityId?: string }): string {
  if (typeof t.entityId === 'string' && t.entityId.length > 0) return t.entityId
  const idx = t.id.indexOf(SEP)
  return idx >= 0 ? t.id.slice(idx + 1) : t.id
}

/** 跨 kind 唯一的墓碑逻辑键（merge 的 alive 集与 (kind, rawId) 对账使用）。 */
export function tombKey(kind: EntityKind | string, rawId: string): string {
  return `${kind}${SEP}${rawId}`
}

/** 转线格式：还原裸 `id`、剥离存储专用 `entityId`，字段形状与旧 SyncBundle 墓碑一致。 */
export function toWireTomb(t: Tombstone): Tombstone {
  const out: Tombstone = { id: tombRawId(t), kind: t.kind, deletedAt: t.deletedAt }
  if (t.deviceId !== undefined) out.deviceId = t.deviceId
  return out
}

function toStoredTomb(t: Tombstone): Tombstone {
  const raw = tombRawId(t)
  return { ...t, id: tombKey(t.kind, raw), entityId: raw }
}

/**
 * 把墓碑写入本地表（调用方传入当前事务内的 `db.tombstones` 时自动并入该事务）：
 * 1. 按 (kind, rawId) 合并入参本身（同键取最大 deletedAt），避免同批重复键互相覆盖；
 * 2. 删除对应复合键与同 kind 的旧裸 id 行后 bulkPut 复合键行；
 * 3. 若裸 id 位置上残留的是其它 kind 的旧行，绝不清除它。
 */
export async function writeTombstonesToTable(table: TombTableLike, entries: Tombstone[]): Promise<void> {
  if (!entries.length) return
  const byKey = new Map<string, Tombstone>()
  for (const e of entries) {
    const k = tombKey(e.kind, tombRawId(e))
    const cur = byKey.get(k)
    if (!cur || e.deletedAt > cur.deletedAt) byKey.set(k, e)
  }
  const stored = [...byKey.values()].map(toStoredTomb)
  const compKeys = stored.map((s) => s.id)
  const bareKeys = stored.map((s) => tombRawId(s))
  const looked = await table.bulkGet([...compKeys, ...bareKeys])
  const toDelete = new Set<string>(compKeys)
  for (let i = 0; i < stored.length; i++) {
    const s = stored[i]
    const bareRow = looked[i + compKeys.length]
    if (bareRow && bareRow.kind === s.kind) toDelete.add(bareRow.id)
  }
  if (toDelete.size) await table.bulkDelete([...toDelete])
  await table.bulkPut(stored)
}

/** 按 (kind, 裸 id) 精确删除墓碑（撤销路径专用），新旧存储格式均兼容且不跨 kind 误删。 */
export async function removeTombstonesFromTable(
  table: TombTableLike,
  refs: { kind: EntityKind; id: string }[],
): Promise<void> {
  if (!refs.length) return
  const keys = new Set(refs.map((r) => tombKey(r.kind, r.id)))
  const all = await table.toArray()
  const toDel = all.filter((t) => keys.has(tombKey(t.kind, tombRawId(t)))).map((t) => t.id)
  if (toDel.length) await table.bulkDelete(toDel)
}
