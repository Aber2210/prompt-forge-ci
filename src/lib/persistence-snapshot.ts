import { db, getSetting, setSetting } from './db.ts'
import { applyBundle, buildBundle, parseSyncBundleDetailed } from './sync.ts'
import { parseExportedVersions } from './importdecision.ts'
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

/** 廉价指纹：用于判断「数据变了没」，没变就不写盘 */
async function fingerprint(): Promise<string> {
  // prompts 是万级大表，用 updatedAt 索引取 max + count，避免整表装载 content；
  // groups/tags/sources 是小表（updatedAt 无索引），保持 toArray 取 count + max。
  const [pMax, pCount, g, t, s] = await Promise.all([
    db.prompts
      .orderBy('updatedAt')
      .last()
      .then((p) => p?.updatedAt ?? 0),
    db.prompts.count(),
    db.groups.toArray(),
    db.tags.toArray(),
    db.sources.toArray(),
  ])
  const mx = (arr: { updatedAt?: number }[]) => arr.reduce((m, x) => Math.max(m, x.updatedAt ?? 0), 0)
  // sources 也要参与 max(updatedAt)：只算 count 的话，改 URL/请求头（行数不变）会被误判「没变」跳写快照
  return [pCount, pMax, g.length, mx(g), t.length, mx(t), s.length, mx(s)].join(':')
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
  if (!force) {
    const last = await getSetting<string>(K_FP, '')
    if (last === fp) return { ok: true, target: 'none', bytes: 0, at: Date.now(), skipped: true }
  }

  const bundle = await buildBundle()
  const json = JSON.stringify(bundle)
  const bytes = new Blob([json]).size

  let target: SnapTarget = 'none'
  let fileOk = false

  // ① 本地镜像文件（句柄读写封装在 persistence-core）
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
  return { ok: true, target, bytes, at }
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
    // 走 parseSyncBundle 做字段级校验 + contentHash 归一化，不裸 JSON.parse
    const { bundle, raw } = parseSyncBundleDetailed(json)
    // 整库还原（含版本历史，同一事务）：带 versions 字段才动版本表，不带则保留现有历史
    const versionsToRestore = Object.prototype.hasOwnProperty.call(raw, 'versions')
      ? parseExportedVersions(raw.versions, new Set(bundle.prompts.map((p) => p.id)))
      : undefined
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
