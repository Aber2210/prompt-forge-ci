/**
 * 数据固化（防丢失）层
 *
 * 浏览器里的 IndexedDB 不是「持久存储」——磁盘紧张时浏览器可以静默清掉它。
 * 这一层做三件事：
 *   1. 申请持久化配额（navigator.storage.persist）
 *   2. 把全量快照写进用户自己磁盘上的一个真实文件（File System Access）
 *   3. 不支持 FS Access 的浏览器退化为 OPFS 轮转快照
 *
 * 设计原则：本地文件是「镜像」不是「历史」，只保留最新一份；
 * 历史由 OPFS 轮转承担，避免把用户磁盘塞满。
 */
import { getSetting, setSetting } from './db.ts'
import { boolOr, numOr } from './utils.ts'

/* ------------------------------------------------------------------ */
/* 最小类型声明                                                         */
/* lib.dom 各版本对 File System Access API 的覆盖不一致，这里自己声明，   */
/* 避免换 TS 版本就编译不过。                                            */
/* ------------------------------------------------------------------ */

interface FSPermissionDescriptor {
  mode?: 'read' | 'readwrite'
}

interface FSHandle {
  name: string
  kind: 'file' | 'directory'
  queryPermission?(d?: FSPermissionDescriptor): Promise<PermissionState>
  requestPermission?(d?: FSPermissionDescriptor): Promise<PermissionState>
}

export interface FSFileHandle extends FSHandle {
  kind: 'file'
  getFile(): Promise<File>
  createWritable(opts?: { keepExistingData?: boolean }): Promise<FSWritable>
}

export interface FSDirectoryHandle extends FSHandle {
  kind: 'directory'
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FSFileHandle>
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FSDirectoryHandle>
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>
  values(): AsyncIterableIterator<FSHandle>
}

interface FSWritable {
  write(data: string | Blob | ArrayBuffer | ArrayBufferView): Promise<void>
  close(): Promise<void>
  abort(reason?: unknown): Promise<void>
}

type SavePicker = (opts?: {
  suggestedName?: string
  types?: { description: string; accept: Record<string, string[]> }[]
  excludeAcceptAllOption?: boolean
  id?: string
  startIn?: string
}) => Promise<FSFileHandle>

/* ------------------------------------------------------------------ */
/* 常量与设置                                                           */
/* ------------------------------------------------------------------ */

const K_HANDLE = 'safety:fileHandle'
const K_NAME = 'safety:fileName'
const K_SETTINGS = 'safety:settings'

/** OPFS 里的快照目录与保留份数上限 */
const OPFS_KEEP_DEFAULT = 7

export interface SafetySettings {
  /** 是否开启定时快照 */
  auto: boolean
  /** 快照间隔（分钟） */
  intervalMin: number
  /** OPFS 保留份数 */
  keepOpfs: number
}

export const DEFAULT_SAFETY: SafetySettings = {
  auto: true,
  intervalMin: 30,
  keepOpfs: OPFS_KEEP_DEFAULT,
}

export type SnapTarget = 'none' | 'file' | 'opfs'

export interface SafetyStatus {
  persistSupported: boolean
  persisted: boolean
  usage: number
  quota: number
  fsAccess: boolean
  target: SnapTarget
  fileName: string | null
  permission: 'granted' | 'prompt' | 'denied' | 'unsupported'
  lastSnapshotAt: number
  lastSnapshotBytes: number
  opfsCount: number
  auto: boolean
  intervalMin: number
}

export async function getSafetySettings(): Promise<SafetySettings> {
  const s = await getSetting<Partial<SafetySettings>>(K_SETTINGS, {})
  // 字段级清洗：intervalMin 必须是 ≥1 的有限数字，脏值回退默认
  return {
    auto: boolOr(s.auto, DEFAULT_SAFETY.auto),
    intervalMin: numOr(s.intervalMin, DEFAULT_SAFETY.intervalMin, 1),
    keepOpfs: numOr(s.keepOpfs, DEFAULT_SAFETY.keepOpfs, 1),
  }
}

export async function saveSafetySettings(patch: Partial<SafetySettings>) {
  const cur = await getSafetySettings()
  await setSetting(K_SETTINGS, { ...cur, ...patch })
}

/* ------------------------------------------------------------------ */
/* 1. 持久化配额                                                        */
/* ------------------------------------------------------------------ */

export function persistSupported(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.storage && typeof navigator.storage.persist === 'function'
}

/**
 * 申请持久化存储。
 * Chrome / Edge：只要站点有一定交互就会直接授予，返回 true。
 * Firefox：会弹一个权限确认条。
 * Safari：无此 API，返回 false（此时必须依赖文件 / OPFS 快照）。
 */
export async function requestPersistence(): Promise<boolean> {
  if (!persistSupported()) return false
  try {
    if (await navigator.storage.persisted()) return true
    return await navigator.storage.persist()
  } catch {
    return false
  }
}

export async function getStorageInfo(): Promise<{ persisted: boolean; usage: number; quota: number }> {
  if (!navigator.storage) return { persisted: false, usage: 0, quota: 0 }
  try {
    const [persisted, est] = await Promise.all([
      navigator.storage.persisted?.() ?? Promise.resolve(false),
      navigator.storage.estimate?.() ?? Promise.resolve({ usage: 0, quota: 0 }),
    ])
    return { persisted, usage: est.usage ?? 0, quota: est.quota ?? 0 }
  } catch {
    return { persisted: false, usage: 0, quota: 0 }
  }
}

/* ------------------------------------------------------------------ */
/* 2. 本地文件快照（File System Access）                                 */
/* ------------------------------------------------------------------ */

export function fsAccessSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker === 'function'
  )
}

async function getHandle(): Promise<FSFileHandle | null> {
  return (await getSetting<FSFileHandle | null>(K_HANDLE, null)) ?? null
}

export async function getSnapshotFileName(): Promise<string | null> {
  return (await getSetting<string | null>(K_NAME, null)) ?? null
}

/** 权限状态：handle 存过但会话重启后需要重新授权 */
export async function snapshotPermission(): Promise<SafetyStatus['permission']> {
  if (!fsAccessSupported()) return 'unsupported'
  const h = await getHandle()
  if (!h) return 'prompt'
  if (!h.queryPermission) return 'unsupported'
  try {
    return await h.queryPermission({ mode: 'readwrite' })
  } catch {
    return 'prompt'
  }
}

/** 必须在用户手势里调用（点击按钮），否则抛 SecurityError */
export async function requestSnapshotPermission(): Promise<SafetyStatus['permission']> {
  const h = await getHandle()
  if (!h?.requestPermission) return 'unsupported'
  try {
    return await h.requestPermission({ mode: 'readwrite' })
  } catch {
    return 'denied'
  }
}

/**
 * 让用户挑一个文件作为「本地镜像」。之后可静默覆盖写。
 * 建议文件名固定，例如 prompt-forge-mirror.json。
 */
export async function pickSnapshotFile(): Promise<{ ok: boolean; name?: string; error?: string }> {
  if (!fsAccessSupported())
    return { ok: false, error: '当前浏览器不支持 File System Access（Safari / Firefox 请用 OPFS 快照）' }
  const picker = (window as unknown as { showSaveFilePicker: SavePicker }).showSaveFilePicker
  try {
    const handle = await picker({
      suggestedName: 'prompt-forge-mirror.json',
      id: 'pf-mirror',
      types: [{ description: 'PromptForge 备份', accept: { 'application/json': ['.json'] } }],
    })
    await setSetting(K_HANDLE, handle)
    await setSetting(K_NAME, handle.name)
    return { ok: true, name: handle.name }
  } catch (e) {
    const name = (e as Error).name
    if (name === 'AbortError') return { ok: false, error: '已取消' }
    return { ok: false, error: (e as Error).message }
  }
}

export async function clearSnapshotFile() {
  await setSetting(K_HANDLE, null)
  await setSetting(K_NAME, null)
}

/**
 * 把快照文本原子写入用户选定的本地镜像文件（未授权/句柄失效/不可写返回 false）。
 * 句柄读写细节封装在本模块，快照层只关心写入结果。
 */
export async function writeMirrorFile(json: string): Promise<boolean> {
  const perm = await snapshotPermission()
  if (perm !== 'granted') return false
  const h = await getHandle()
  if (!h) return false
  try {
    const w = await h.createWritable({ keepExistingData: false })
    await w.write(json)
    await w.close() // 原子提交：先写临时文件再 rename，中途崩溃也不损坏原文件
    return true
  } catch {
    return false
  }
}

/** 读取本地镜像文件文本；未授权或不可读返回 null */
export async function readMirrorFile(): Promise<string | null> {
  const perm = await snapshotPermission()
  if (perm !== 'granted') return null
  const h = await getHandle()
  if (!h) return null
  try {
    return await (await h.getFile()).text()
  } catch {
    return null
  }
}
