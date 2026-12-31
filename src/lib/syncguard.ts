/**
 * 同步/备份包的外部输入守卫（纯函数，Node 可断言）
 *
 * 这里的判断全部服务于一个前提：远端 WebDAV 文件、导入的备份包都是**外部输入**，
 * 不能因为"格式对得上"就相信其中的时间戳与文件名。
 */

/**
 * 允许的时钟超前上限。
 *
 * 多设备之间的时钟漂移通常在秒级；超过 24 小时的"未来时间"只可能来自
 * 坏设备或伪造包。墓碑一旦带上未来时间，会在每次合并中压过所有本地修改，
 * 等于把条目永久钉死为"已删除"且无法通过编辑救回。
 */
export const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000

/* ---------------- 外部数据的规模上限 ---------------- */

/** 单次同步包 / 导入的条目上限。超过按异常数据处理，而不是尝试加载。 */
export const MAX_IMPORT_ITEMS = 50_000

/** 单次导入允许声明的分组名上限（防一条坏包把分组表刷爆、主线程冻结） */
export const MAX_IMPORT_GROUPS = 2_000

/** 单次导入允许声明的标签数上限 */
export const MAX_IMPORT_TAGS = 20_000

/* ---------------- 大批量删除保护 ---------------- */

/** 删除保护的最小条数：少量删除不打扰用户 */
export const BULK_DELETE_MIN = 20

/** 删除保护的比例阈值：净删除超过本地 30% 视为异常 */
export const BULK_DELETE_RATIO = 0.3

/**
 * 单次同步的净删除是否应被拦下。
 *
 * 旧计数型 `checkBulkDeletion(localCount, nextCount)` 已删除：它只看净数量差，
 * 无法发现"等量假条目换掉全部 id"的整库替换，且边界语义与新版相反。
 * 生产与断言统一走 `checkBulkDeletionByIds`。
 */

/** 时间戳是否可信：正数、有限、且不超前于 now + 允许漂移 */
export function isPlausibleTs(ts: unknown, now = Date.now()): ts is number {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 && ts <= now + MAX_CLOCK_SKEW_MS
}

/** 不可信时间戳归零：调用方据此丢弃该墓碑，或让它不参与 LWW 比较 */
export function sanitizeTs(ts: unknown, now = Date.now()): number {
  return isPlausibleTs(ts, now) ? ts : 0
}

/**
 * 备份文件名白名单。
 *
 * 只允许「字母数字开头 + 字母数字/点/下划线/连字符 + .json 结尾」。
 * 显式拒绝 `.` 与 `..`：字符类本身会放行它们，拼进 URL 后
 * `DELETE /PromptForge/backups/..` 会被服务端路径规范化成上级目录，
 * 等于递归删掉整个远端目录（PROPFIND 返回的名字同样不可信）。
 */
export function isSafeBackupName(name: string): boolean {
  if (!name.endsWith('.json')) return false
  if (name === '.' || name === '..') return false
  if (name.includes('..')) return false
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
}

/**
 * 同步写入时应删除的本地行。
 *
 * 只删「远端包没有」且「未被本次同步开始后的写入触碰过」的行。
 * 后者指同步网络往返期间新建/修改的条目——远端包不可能包含它们，
 * 若按"不在包里就删"处理，用户刚建的条目会在同步完成后凭空消失。
 *
 * snapshotAt <= 0 表示不做保护（整库还原场景，语义就是全量替换）。
 */
export function rowsToDelete<T extends { id: string; updatedAt?: number; createdAt?: number }>(
  rows: T[],
  keep: Set<string>,
  snapshotAt: number,
): string[] {
  const out: string[] = []
  for (const r of rows) {
    if (keep.has(r.id)) continue
    const ts = r.updatedAt ?? r.createdAt
    // 时间戳未知的行不能按 0 处理：那会让一次普通合并把它们当“快照前旧行”删掉。
    // 只有整库还原（snapshotAt=0）才按“远端没有就删”处理。
    if (snapshotAt > 0 && (ts === undefined || ts > snapshotAt)) continue
    out.push(r.id)
  }
  return out
}

/**
 * 按 id 集合判断批量删除。
 *
 * 为什么不能只看净数量：远端把 100 条本地条目替换成 100 条同数量、不同 id 的
 * 伪造条目时，净删除为 0，数量差守卫完全失效。删除必须按「本地有、合并结果没有」
 * 的 id 计算，且覆盖 prompts / groups / tags / sources / projects 五类。
 */
export function checkBulkDeletionByIds(
  localIds: Iterable<string>,
  nextIds: Iterable<string>,
  min = BULK_DELETE_MIN,
  ratio = BULK_DELETE_RATIO,
): { blocked: boolean; deleted: number; threshold: number; ratio: number } {
  const local = new Set(localIds)
  const next = new Set(nextIds)
  let deleted = 0
  for (const id of local) if (!next.has(id)) deleted++
  const threshold = Math.max(min, Math.floor(local.size * ratio))
  // PM-18：min（默认 20）下限只豁免「部分删除」，绝不豁免「整库清空」——
  // ≥2 条的库被一次删到 0 条始终拦截（哪怕本地只有 10 条）；仅 1 条的单条删除不算批量。
  const fullWipe = local.size > 1 && next.size === 0
  return {
    // 恰好等于阈值也要拦：100 条删 30 条与 20 条全删都不该被当成"少量删除"
    blocked: deleted >= threshold || fullWipe,
    deleted,
    threshold,
    ratio: local.size > 0 ? deleted / local.size : 0,
  }
}

/**
 * 合并写入前，用事务内的最新行覆盖过期的合并结果。
 *
 * 合并基于同步开始时的 t0 快照；网络往返期间用户仍可编辑。若直接 bulkPut，
 * 会把 t1 保存的新版本静默改回 t0 的旧版本。这里只让「快照之后被改过」且
 * 「不比合并结果旧」的现行行胜出；snapshotAt<=0（整库还原）时不做保护。
 */
export function preferFresher<T extends { id: string; updatedAt?: number; createdAt?: number }>(
  merged: T[],
  fresh: (T | undefined)[],
  snapshotAt: number,
): T[] {
  if (snapshotAt <= 0) return merged
  const byId = new Map<string, T>()
  for (const row of fresh) if (row) byId.set(row.id, row)
  return merged.map((m) => {
    const f = byId.get(m.id)
    if (!f) return m
    const ft = f.updatedAt ?? f.createdAt ?? 0
    const mt = m.updatedAt ?? m.createdAt ?? 0
    return ft > snapshotAt && ft >= mt ? f : m
  })
}

/** 把任意时间戳收口到 [0, now+允许漂移]；用于实体时间戳，避免未来值永久赢下 LWW */
export function clampTs(ts: unknown, now = Date.now()): number {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return 0
  return ts > now + MAX_CLOCK_SKEW_MS ? now : ts
}

/** 对同步包内所有实体与墓碑时间戳做钳制；合并两端都先过这一步 */
export function clampBundleTs<
  T extends {
    updatedAt?: number
    prompts: { updatedAt?: number; createdAt?: number }[]
    groups: { updatedAt?: number; createdAt?: number }[]
    tags: { updatedAt?: number; createdAt?: number }[]
    sources: { updatedAt?: number; createdAt?: number }[]
    tombstones: { deletedAt: number }[]
    projects?: {
      project: { updatedAt?: number; createdAt?: number }
      shots: { updatedAt?: number; createdAt?: number }[]
    }[]
  },
>(bundle: T, now = Date.now()): T {
  const row = <R extends { updatedAt?: number; createdAt?: number }>(r: R): R => ({
    ...r,
    ...(typeof r.updatedAt === 'number' ? { updatedAt: clampTs(r.updatedAt, now) } : {}),
    ...(typeof r.createdAt === 'number' ? { createdAt: clampTs(r.createdAt, now) } : {}),
  })
  return {
    ...bundle,
    ...(typeof bundle.updatedAt === 'number' ? { updatedAt: clampTs(bundle.updatedAt, now) } : {}),
    prompts: bundle.prompts.map(row),
    groups: bundle.groups.map(row),
    tags: bundle.tags.map(row),
    sources: bundle.sources.map(row),
    tombstones: bundle.tombstones.map((t) => ({ ...t, deletedAt: clampTs(t.deletedAt, now) })),
    ...(bundle.projects
      ? { projects: bundle.projects.map((p) => ({ project: row(p.project), shots: p.shots.map(row) })) }
      : {}),
  } as T
}
