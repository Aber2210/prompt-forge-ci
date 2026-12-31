import { db, getSetting, setSetting } from './db.ts'
import { applyBundle, buildBundle } from './sync.ts'
import { parseBackupSmart } from './worker-client.ts'
import { runExclusive } from './cross-tab.ts'
import {
  fsAccessSupported,
  getSafetySettings,
  getSnapshotFileName,
  getStorageInfo,
  persistSupported,
  snapshotPermission,
  writeMirrorFile,
  type FSDirectoryHandle,
  type FSFileHandle,
  type SafetyStatus,
  type SnapTarget,
} from './persistence-core.ts'

const K_LAST_AT = 'safety:lastSnapshotAt'
const K_LAST_BYTES = 'safety:lastSnapshotBytes'
const K_FP = 'safety:lastFingerprint'
const K_FP_TARGETS = 'safety:lastFingerprintsByTarget'
const OPFS_DIR = 'prompt-forge'

/* ------------------------------------------------------------------ */
/* 3. OPFS 轮转快照（全浏览器可用）                                      */
/* ------------------------------------------------------------------ */

function opfsSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.storage &&
    typeof (navigator.storage as unknown as { getDirectory?: () => Promise<FSDirectoryHandle> }).getDirectory ===
      'function'
  )
}

async function opfsDir(create: boolean): Promise<FSDirectoryHandle | null> {
  if (!opfsSupported()) return null
  try {
    const root = await (
      navigator.storage as unknown as { getDirectory: () => Promise<FSDirectoryHandle> }
    ).getDirectory()
    return await root.getDirectoryHandle(OPFS_DIR, { create })
  } catch {
    return null
  }
}

export interface OpfsSnapshot {
  name: string
  at: number
  bytes: number
}

export async function listOpfsSnapshots(): Promise<OpfsSnapshot[]> {
  const dir = await opfsDir(false)
  if (!dir) return []
  const out: OpfsSnapshot[] = []
  try {
    for await (const h of dir.values()) {
      if (h.kind !== 'file' || !h.name.startsWith('snapshot-')) continue
      try {
        const f = await (h as FSFileHandle).getFile()
        out.push({ name: h.name, at: f.lastModified, bytes: f.size })
      } catch {
        /* 忽略读不到的条目 */
      }
    }
  } catch {
    /* 目录为空 */
  }
  return out.sort((a, b) => b.at - a.at)
}

async function writeOpfsSnapshot(json: string, keep: number): Promise<boolean> {
  const dir = await opfsDir(true)
  if (!dir) return false
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const name = `snapshot-${stamp}.json`
  try {
    const fh = await dir.getFileHandle(name, { create: true })
    const w = await fh.createWritable({ keepExistingData: false })
    await w.write(json)
    await w.close()

    // 轮转：只保留最近 keep 份
    const all = await listOpfsSnapshots()
    for (const old of all.slice(keep)) {
      try {
        await dir.removeEntry(old.name)
      } catch {
        /* 已删就算了 */
      }
    }
    return true
  } catch {
    return false
  }
}

export async function readOpfsSnapshot(name: string): Promise<string | null> {
  const dir = await opfsDir(false)
  if (!dir) return null
  try {
    const fh = await dir.getFileHandle(name)
    return await (await fh.getFile()).text()
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 4. 快照编排                                                          */
/* ------------------------------------------------------------------ */

/** FNV-1a 32 位滚动哈希：只把不可逆哈希写进 settings，不落任何原始正文/URL/凭据文本 */
function mixStr(h: number, s: string): number {
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}
type HashPart = string | number | undefined | null
const mixRow = (h: number, parts: HashPart[]): number =>
  mixStr(h, parts.map((p) => (p === undefined || p === null ? '' : String(p))).join('\u001f') + '\u001e')

/** 内容感知指纹：判断「数据变了没」，没变就不写盘 */
async function fingerprint(): Promise<string> {
  // 旧指纹只拼 count + max(updatedAt)：漏掉 Studio projects/shots，也漏掉「保留原时间戳/未超最大值」的写入（F-21）。
  // 改为各表 count + 轻量字段行哈希（prompts 用 contentHash 与长度而非逐字哈希长正文），覆盖快照 bundle 全部组成表。
  const [prompts, g, t, s, tombs, projs, shots] = await Promise.all([
    db.prompts.toArray(),
    db.groups.toArray(),
    db.tags.toArray(),
    db.sources.toArray(),
    db.tombstones.toArray(),
    db.projects.toArray(),
    db.shots.toArray(),
  ])
  let hp = 0x811c9dc5
  for (const p of prompts) {
    hp = mixRow(hp, [
      p.id,
      p.updatedAt,
      p.contentHash,
      p.title?.length,
      p.content?.length,
      p.negative?.length,
      p.status,
      p.favorite,
      p.pinned,
      p.rating,
      p.groupId,
      p.tags?.length,
    ])
  }
  let hg = 0x811c9dc5
  for (const x of g) hg = mixRow(hg, [x.id, x.name, x.parentId, x.order, x.updatedAt, x.sourceId])
  let ht = 0x811c9dc5
  for (const x of t) ht = mixRow(ht, [x.id, x.name, x.color, x.updatedAt])
  let hs = 0x811c9dc5
  for (const x of s) {
    // 仅纳入「是否有 headers」布尔位，不把任何 Token/密文派生值写进指纹
    hs = mixRow(hs, [
      x.id,
      x.name,
      x.url,
      x.format,
      x.enabled,
      x.itemCount,
      x.lastSyncAt,
      x.updatedAt,
      x.headers ? 1 : 0,
    ])
  }
  let htb = 0x811c9dc5
  for (const x of tombs) htb = mixRow(htb, [x.id, x.kind, x.deletedAt])
  let hpj = 0x811c9dc5
  for (const x of projs) hpj = mixRow(hpj, [x.id, x.title, x.status, x.targetDurationSec, x.updatedAt])
  let hsh = 0x811c9dc5
  for (const x of shots) {
    hsh = mixRow(hsh, [
      x.id,
      x.projectId,
      x.order,
      x.durationSec,
      x.status,
      x.camera,
      x.prompt,
      x.negative,
      x.updatedAt,
    ])
  }
  return [
    prompts.length,
    hp,
    g.length,
    hg,
    t.length,
    ht,
    s.length,
    hs,
    tombs.length,
    htb,
    projs.length,
    hpj,
    shots.length,
    hsh,
  ]
    .map((n) => (n >>> 0).toString(16))
    .join(':')
}

export interface SnapshotResult {
  ok: boolean
  target: SnapTarget
  bytes: number
  at: number
  skipped?: boolean
  error?: string
}

/**
 * 写一次快照：优先写用户选定的本地文件，退化到 OPFS。
 * force = true 时忽略指纹直接写。
 */
/** 快照操作串行队列：自动定时、手动强制、恢复互不重叠（后到者排队等前一个完成） */
let snapshotQueue: Promise<unknown> = Promise.resolve()
function enqueueSnapshot<T>(task: () => Promise<T>): Promise<T> {
  const run = snapshotQueue.then(task, task)
  snapshotQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

export function takeSnapshot(force = false): Promise<SnapshotResult> {
  return enqueueSnapshot(() => takeSnapshotNow(force))
}

async function takeSnapshotNow(force: boolean): Promise<SnapshotResult> {
  const fp = await fingerprint()
  // PM-09：单独记录「镜像文件最后成功写入的指纹」，只当 fileOk 时才推进它。
  // 镜像已绑定但其指纹落后（例如上次镜像写失败而 OPFS 成功、共享 K_FP 已推进）时，
  // 非 force 快照也不得跳过；未绑定镜像时跳过语义与原 K_FP 完全一致。
  const rawFpMap = await getSetting<Record<string, unknown>>(K_FP_TARGETS, {})
  const prevFileFp =
    rawFpMap && typeof rawFpMap === 'object' && !Array.isArray(rawFpMap) && typeof rawFpMap.file === 'string'
      ? rawFpMap.file
      : ''
  const mirrorBound = (await getSnapshotFileName()) !== null
  const lastAnyFp = await getSetting<string>(K_FP, '')

  if (!force) {
    if (!mirrorBound && lastAnyFp === fp) {
      return { ok: true, target: 'none', bytes: 0, at: Date.now(), skipped: true }
    }
    if (mirrorBound && prevFileFp === fp && lastAnyFp === fp) {
      return { ok: true, target: 'none', bytes: 0, at: Date.now(), skipped: true }
    }
  }

  const bundle = await buildBundle()
  const json = JSON.stringify(bundle)
  const bytes = new Blob([json]).size

  let target: SnapTarget = 'none'
  let fileOk = false

  // ① 本地镜像文件（句柄读写封装在 persistence-core；未绑定/未授权时它自身快速返回 false）
  if (await writeMirrorFile(json)) {
    fileOk = true
    target = 'file'
  }

  // ② OPFS 兜底（同时充当历史）
  const settings = await getSafetySettings()
  const opfsOk = await writeOpfsSnapshot(json, settings.keepOpfs)
  if (!fileOk && opfsOk) target = 'opfs'

  if (!fileOk && !opfsOk) {
    return { ok: false, target: 'none', bytes: 0, at: Date.now(), error: '本地文件与 OPFS 均不可写' }
  }

  const at = Date.now()
  await setSetting(K_LAST_AT, at)
  await setSetting(K_LAST_BYTES, bytes)
  await setSetting(K_FP, fp)
  await setSetting(K_FP_TARGETS, { file: fileOk ? fp : prevFileFp || undefined })
  return { ok: true, target, bytes, at }
}

/**
 * LR-06：恢复快照 dry-run 预览——按与 applyBundle(bundle, 0, true) 中 rowsToDelete(lp, keep, 0) 完全相同的
 * 谓词（快照 prompt id 集合之外的本地行）预估将永久删除的本地提示词条数；解析失败原样抛错供 UI 提示。
 */
export async function countSnapshotLocalPromptDeletions(json: string): Promise<number> {
  const { bundle } = await parseBackupSmart(json)
  await db.open()
  const localPrompts = await db.prompts.toArray()
  const keep = new Set(bundle.prompts.map((p) => p.id))
  return localPrompts.filter((p) => !keep.has(p.id)).length
}

/** 从本地镜像文件 / OPFS 快照恢复（会覆盖当前数据）；与快照写入共用串行队列 */
export function restoreSnapshot(
  json: string,
): Promise<{ ok: boolean; error?: string; imported?: number; versions?: number }> {
  return enqueueSnapshot(() => restoreSnapshotNow(json))
}

async function restoreSnapshotNow(
  json: string,
): Promise<{ ok: boolean; error?: string; imported?: number; versions?: number }> {
  try {
    // 走 parseSyncBundleDetailed（大快照自动在 Worker 中执行）做字段级校验 + contentHash 归一化，不裸 JSON.parse
    // 整库还原（含版本历史，同一事务）：带 versions 字段才动版本表，不带则保留现有历史
    const { bundle, versions: versionsToRestore } = await parseBackupSmart(json)
    await applyBundle(bundle, 0, true, versionsToRestore)
    return { ok: true, imported: bundle.prompts?.length ?? 0, versions: versionsToRestore?.length ?? 0 }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

/* ------------------------------------------------------------------ */
/* 5. 定时器                                                            */
/* ------------------------------------------------------------------ */

let timer: ReturnType<typeof setInterval> | null = null
/** 启动代数：stop/restart 后旧的异步初始化 .then 到期时据此作废 */
let autoSnapGeneration = 0

export function startAutoSnapshot() {
  stopAutoSnapshot()
  const gen = autoSnapGeneration
  const tick = async () => {
    const s = await getSafetySettings()
    if (!s.auto) return
    try {
      // 跨标签页互斥：多标签页同时起定时器时只让拿到锁的标签页写快照
      await runExclusive('pf:auto-snapshot', async () => {
        await takeSnapshot()
      })
    } catch {
      /* 静默失败，不打扰用户 */
    }
  }
  const s0 = getSafetySettings()
  void s0.then((s) => {
    if (gen !== autoSnapGeneration) return
    timer = setInterval(
      () => {
        void tick()
      },
      Math.max(1, s.intervalMin) * 60_000,
    )
  })
}

export function stopAutoSnapshot() {
  autoSnapGeneration++
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

/** 供设置面板调用：改了间隔后重启定时器 */
export function restartAutoSnapshot() {
  startAutoSnapshot()
}

/* ------------------------------------------------------------------ */
/* 6. 汇总状态                                                          */
/* ------------------------------------------------------------------ */

export async function getSafetyStatus(): Promise<SafetyStatus> {
  const [storage, settings, fileName, permission, lastAt, lastBytes, opfs] = await Promise.all([
    getStorageInfo(),
    getSafetySettings(),
    getSnapshotFileName(),
    snapshotPermission(),
    getSetting<number>(K_LAST_AT, 0),
    getSetting<number>(K_LAST_BYTES, 0),
    listOpfsSnapshots(),
  ])
  const hasHandle = fileName !== null
  return {
    persistSupported: persistSupported(),
    persisted: storage.persisted,
    usage: storage.usage,
    quota: storage.quota,
    fsAccess: fsAccessSupported(),
    target: permission === 'granted' && hasHandle ? 'file' : opfs.length > 0 ? 'opfs' : 'none',
    fileName,
    permission,
    lastSnapshotAt: lastAt,
    lastSnapshotBytes: lastBytes,
    opfsCount: opfs.length,
    auto: settings.auto,
    intervalMin: settings.intervalMin,
  }
}

export function formatBytes(n: number): string {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)))
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}
