import { db, getSetting, setSetting, notifyPromptsChanged, migrateLegacyVideoProjects } from './db.ts'
import { boolOr, numOr } from './utils.ts'
import { getDeviceIdSync } from './device.ts'
import { normalizeMergeWindow } from './timeline.ts'
import { writeTombstonesToTable } from './tombstones.ts'

/**
 * 存储维护：解决「数据只增不减」。
 *
 * 三样东西会无限增长，且没有任何清理入口：
 *   1. 版本历史：只有 60 秒合并窗口防抖，没有条数 / 时间上限
 *   2. 回收站：拖进去就永远留着
 *   3. 墓碑不在其中：删除记录必须长期保留（见上方说明）
 *
 * 默认开机自动跑一次（24 小时节流），也可以在「数据安全」里手动触发。
 */

const DAY = 86_400_000
const THROTTLE = 24 * 3600_000

export interface RetentionSettings {
  /** 是否开机自动清理 */
  enabled: boolean
  /** 每条提示词最多保留多少个版本 */
  versionKeep: number
  /** 版本保留天数 */
  versionDays: number
  /** 回收站条目保留天数 */
  trashDays: number
  /** 版本快照合并窗口（秒）：窗口内的连续改动合并进同一条版本；0 = 关闭合并 */
  versionMergeSec: number
}

export const DEFAULT_RETENTION: RetentionSettings = {
  enabled: true,
  versionKeep: 20,
  versionDays: 180,
  trashDays: 30,
  versionMergeSec: 60,
}

export async function getRetention(): Promise<RetentionSettings> {
  const saved = await getSetting<Partial<RetentionSettings>>('retention', {})
  // 字段级清洗：spread 合并会让坏值（字符串天数、NaN）盖掉默认值，这里逐字段回退
  return {
    enabled: boolOr(saved.enabled, DEFAULT_RETENTION.enabled),
    versionKeep: numOr(saved.versionKeep, DEFAULT_RETENTION.versionKeep, 0),
    versionDays: numOr(saved.versionDays, DEFAULT_RETENTION.versionDays, 0),
    trashDays: numOr(saved.trashDays, DEFAULT_RETENTION.trashDays, 0),
    versionMergeSec: normalizeMergeWindow(saved.versionMergeSec),
  }
}

export async function saveRetention(patch: Partial<RetentionSettings>) {
  await setSetting('retention', { ...(await getRetention()), ...patch })
}

export interface MaintenanceStat {
  versions: number
  trashed: number
  orphans: number
  runPresets: number
  at: number
  skipped?: boolean
}

const EMPTY: MaintenanceStat = { versions: 0, trashed: 0, orphans: 0, runPresets: 0, at: 0 }

export async function getLastMaintenanceAt(): Promise<number> {
  return getSetting<number>('lastMaintenanceAt', 0)
}

/**
 * 墓碑不做自动清理。
 *
 * 同步的删除语义完全依赖墓碑：包里的「缺失」不再代表删除。一旦按时间清掉墓碑，
 * 离线超过保留期的设备下次同步时看不到删除记录，就会把条目原样推回来（复活）。
 * 墓碑每条只有几十字节，保留成本远低于一次误复活。
 * （旧实现在此处保留了未使用的 tombstoneDays/tombstoneCutoff/pruneTombstones 死链，已移除。）
 */

/**
 * 裁剪版本历史：每条提示词只留最新的 keep 条，且不留超过 days 天的。
 * 走 createdAt 索引升序扫一遍（旧的在前），先数总量再决定哪些超编，
 * 避免对每个 promptId 各查一次。
 */
async function pruneVersions(cutoff: number, keep: number): Promise<number> {
  // 单遍 orderBy('createdAt') 升序扫描并按 promptId 收集轻量 (id, createdAt)，替代两遍全表逐行扫描（M-064）；
  // 决策与原先完全一致：升序前 (total - keep) 条超编删除，其余 createdAt < cutoff 也删除。
  const byPrompt = new Map<string, { id: string; createdAt: number }[]>()
  await db.versions.orderBy('createdAt').each((v) => {
    let list = byPrompt.get(v.promptId)
    if (!list) {
      list = []
      byPrompt.set(v.promptId, list)
    }
    list.push({ id: v.id, createdAt: v.createdAt })
  })

  const doomed: string[] = []
  for (const list of byPrompt.values()) {
    const excess = list.length - keep
    for (let i = 0; i < list.length; i++) {
      if (i < excess || list[i].createdAt < cutoff) doomed.push(list[i].id)
    }
  }

  if (doomed.length) await db.versions.bulkDelete(doomed)
  return doomed.length
}

/**
 * 清理孤儿版本：promptId 不在 prompts 表中的版本行。
 * 同步删除传播（applyBundle 删 prompt 不删 versions）会让版本表持续膨胀。
 */
export async function pruneOrphanVersions(sharedPromptIds?: ReadonlySet<string>): Promise<number> {
  const promptIds = sharedPromptIds ?? new Set(await db.prompts.toCollection().primaryKeys())
  const doomed: string[] = []
  await db.versions.each((v) => {
    if (!promptIds.has(v.promptId)) doomed.push(v.id)
  })
  if (doomed.length) await db.versions.bulkDelete(doomed)
  return doomed.length
}

/**
 * 清理孤儿 runPresets 设置键：`runPresets:<promptId>` 中 promptId 不在 prompts 表的。
 * deleteForever/purgeTrash/deleteSource 删条目时不清这些键，settings 表永久膨胀。
 */
export async function pruneRunPresetKeys(sharedPromptIds?: ReadonlySet<string>): Promise<number> {
  const promptIds = sharedPromptIds ?? new Set(await db.prompts.toCollection().primaryKeys())
  const allKeys = await db.settings.toCollection().primaryKeys()
  const doomed = allKeys.filter((k) => {
    const s = String(k)
    return s.startsWith('runPresets:') && !promptIds.has(s.slice('runPresets:'.length))
  })
  if (doomed.length) await db.settings.bulkDelete(doomed)
  return doomed.length
}

/** 清空回收站里超期的条目（同时删掉它的版本历史，并写墓碑让删除能同步出去） */
async function purgeTrash(cutoff: number): Promise<number> {
  const ids = await db.prompts
    .where('status')
    .equals('trashed')
    .filter((p) => (p.updatedAt ?? p.createdAt) < cutoff)
    .primaryKeys()
  if (!ids.length) return 0

  const deviceId = getDeviceIdSync()
  // 行删除 + 墓碑写入 + 版本清理同事务：中途失败会留下「行没了、墓碑没写」，
  // 下一轮同步对端就会把条目推回来。
  await db.transaction('rw', db.prompts, db.tombstones, db.versions, async () => {
    await db.prompts.bulkDelete(ids)
    await writeTombstonesToTable(
      db.tombstones,
      ids.map((id) => ({ id, kind: 'prompt' as const, deletedAt: Date.now(), deviceId })),
    )
    // 一次 anyOf 捞出所有待删条目的版本主键，逐个 id 查是 N+1
    const vs = await db.versions.where('promptId').anyOf(ids).primaryKeys()
    if (vs.length) await db.versions.bulkDelete(vs)
  })

  // 检索索引由 DB 删除钩子维护；这里只把变化推给 UI 列表，避免幽灵条目
  notifyPromptsChanged([], ids)
  return ids.length
}

/**
 * 跑一次维护。
 * @param force  true = 忽略「已启用 / 24 小时节流」直接跑（手动点击用）
 */
export async function runMaintenance(force = false): Promise<MaintenanceStat> {
  const s = await getRetention()
  // 先判开关与 24h 节流：未启用或节流窗口内直接返回，不先跑全表旧视频迁移写事务（M-065）
  if (!force) {
    if (!s.enabled) return { ...EMPTY, skipped: true }
    const last = await getLastMaintenanceAt()
    if (last && Date.now() - last < THROTTLE) return { ...EMPTY, at: last, skipped: true }
  }

  // 通过节流/手动触发后：幂等补跑旧版内嵌分镜 → 视频项目迁移（内部已去 N+1）
  await migrateLegacyVideoProjects()

  const now = Date.now()
  // 0/非法值按「不清理」处理：避免 versionKeep=0 或 versionDays=0/trashDays=0 时
  // 退化为清空全部版本/回收站（并写墓碑传播删除）的灾难性语义反转
  const versions =
    s.versionKeep > 0 && s.versionDays > 0 ? await pruneVersions(now - s.versionDays * DAY, s.versionKeep) : 0
  const trashed = s.trashDays > 0 ? await purgeTrash(now - s.trashDays * DAY) : 0
  // 孤儿版本与孤儿预设键共享同一份 prompts 主键快照，只读一次主键集合（M-064）
  const promptIds = new Set(await db.prompts.toCollection().primaryKeys())
  const orphans = await pruneOrphanVersions(promptIds)
  const runPresets = await pruneRunPresetKeys(promptIds)

  await setSetting('lastMaintenanceAt', now)
  return { versions, trashed, orphans, runPresets, at: now }
}
