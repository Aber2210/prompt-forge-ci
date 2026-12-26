/**
 * 项目资产存储：文件进 OPFS，数据库只存引用。
 *
 * 为什么不放 IndexedDB：视频片段动辄几十 MB，base64/Blob 入库会让事务、导出、
 * 同步和内存全部变重；IndexedDB 适合元数据，不适合媒体二进制。
 *
 * URI 形如 `opfs:/assets/<projectId>/<assetId>.<ext>`，可被 manifest 原样导出；
 * 外部资产（https / file）不经过这里，直接存 uri。
 */

import { db } from './db.ts'
import type { ProjectAsset } from './types.ts'
import { uid } from './utils.ts'

const ROOT = 'prompt-forge'
const ASSETS = 'assets'
/** 单文件上限：再大就不该走浏览器存储，应交给本地文件/对象存储 */
export const MAX_ASSET_BYTES = 200 * 1024 * 1024

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
}

/** 资产扩展名规则：优先 MIME 映射，其次文件名后缀（≤5 位字母数字），否则 `bin` */
export function assetExtension(name: string | undefined, mime: string | undefined): string {
  if (mime && EXT_BY_MIME[mime]) return EXT_BY_MIME[mime]
  const fromName = name?.split('.').pop()?.toLowerCase()
  if (fromName && /^[a-z0-9]{1,5}$/.test(fromName)) return fromName
  return 'bin'
}

/** 资产 MIME 规则：显式 MIME 优先，否则按文件名后缀查表，未知为 undefined */
export function assetMime(name: string | undefined, mime: string | undefined): string | undefined {
  if (mime) return mime
  return name ? MIME_BY_EXT[assetExtension(name, undefined)] : undefined
}

/** 统一构造 `ProjectAsset` 记录（OPFS 路径/MIME/大小/meta 规则与 `saveProjectAsset` 同构） */
export function buildProjectAsset(input: {
  projectId: string
  shotId?: string
  kind: ProjectAsset['kind']
  filename: string
  mime?: string
  size: number
  name?: string
}): ProjectAsset {
  return {
    id: input.filename.replace(/\.[^.]+$/, ''),
    projectId: input.projectId,
    shotId: input.shotId,
    kind: input.kind,
    uri: `opfs:/assets/${input.projectId}/${input.filename}`,
    mime: input.mime,
    size: input.size,
    createdAt: Date.now(),
    meta: { name: input.name ?? input.filename, size: input.size },
  }
}

async function rootDir(create: boolean): Promise<FileSystemDirectoryHandle> {
  if (!navigator.storage?.getDirectory) {
    throw new Error('当前环境不支持 OPFS，无法保存媒体资产')
  }
  const root = await navigator.storage.getDirectory()
  return root.getDirectoryHandle(ROOT, { create })
}

export async function projectDir(projectId: string, create: boolean): Promise<FileSystemDirectoryHandle> {
  const root = await rootDir(create)
  const assets = await root.getDirectoryHandle(ASSETS, { create })
  return assets.getDirectoryHandle(projectId, { create })
}

function parseUri(uri: string): { projectId: string; filename: string } | null {
  const m = uri.match(/^opfs:\/assets\/([^/]+)\/([^/]+)$/)
  return m ? { projectId: m[1], filename: m[2] } : null
}

export function isOpfsUri(uri: string): boolean {
  return uri.startsWith('opfs:/assets/')
}

export async function saveProjectAsset(input: {
  projectId: string
  shotId?: string
  kind: ProjectAsset['kind']
  file: Blob
  name?: string
}): Promise<ProjectAsset> {
  if (input.file.size > MAX_ASSET_BYTES) {
    throw new Error(`文件超过 ${Math.round(MAX_ASSET_BYTES / 1024 / 1024)}MB 上限`)
  }
  const mime = assetMime(input.name, input.file.type || undefined)
  const filename = `${uid('ast_')}.${assetExtension(input.name, mime)}`
  const dir = await projectDir(input.projectId, true)
  const handle = await dir.getFileHandle(filename, { create: true })
  const writable = await handle.createWritable()
  await writable.write(input.file)
  await writable.close()

  const asset = buildProjectAsset({
    projectId: input.projectId,
    shotId: input.shotId,
    kind: input.kind,
    filename,
    mime,
    size: input.file.size,
    name: input.name,
  })
  await db.assets.put(asset)
  return asset
}

/** 项目资产总体积；旧资产回退读 meta.size，再不行按 0 计 */
export async function projectAssetBytes(projectId: string): Promise<number> {
  const assets = await db.assets.where('projectId').equals(projectId).toArray()
  return assets.reduce((n, a) => {
    if (typeof a.size === 'number') return n + a.size
    const legacy = a.meta?.size
    return n + (typeof legacy === 'number' ? legacy : 0)
  }, 0)
}

export async function readProjectAsset(uri: string): Promise<File | null> {
  const parsed = parseUri(uri)
  if (!parsed) return null
  try {
    const dir = await projectDir(parsed.projectId, false)
    const handle = await dir.getFileHandle(parsed.filename)
    return await handle.getFile()
  } catch {
    return null
  }
}

/** 只删文件，不动数据库行（批量清理时先删行、再统一清文件） */
export async function deleteAssetFile(uri: string): Promise<void> {
  const parsed = parseUri(uri)
  if (!parsed) return
  try {
    const dir = await projectDir(parsed.projectId, false)
    await dir.removeEntry(parsed.filename)
  } catch {
    /* 文件已不在，忽略 */
  }
}

/** 删除单个资产：先删行，再尽力删文件（文件缺失不算失败） */
export async function deleteProjectAsset(id: string): Promise<void> {
  const asset = await db.assets.get(id)
  if (!asset) return
  await db.assets.delete(id)
  await deleteAssetFile(asset.uri)
}

/** 生成可直接放进 <img>/<video> 的临时 URL；调用方负责 revokeObjectURL */
export async function assetObjectUrl(uri: string): Promise<string | null> {
  if (!isOpfsUri(uri)) return uri
  const file = await readProjectAsset(uri)
  return file ? URL.createObjectURL(file) : null
}

/** 清空所有资产文件（清库时调用；失败不阻断清库） */
export async function clearAssetStore(): Promise<void> {
  try {
    const root = await rootDir(false)
    await root.removeEntry(ASSETS, { recursive: true })
  } catch {
    /* 目录本来就不存在 */
  }
}

/** 删除项目目录（项目删除时调用；失败不阻断） */
export async function clearProjectAssets(projectId: string): Promise<void> {
  try {
    const root = await rootDir(false)
    const assets = await root.getDirectoryHandle(ASSETS, { create: false })
    await assets.removeEntry(projectId, { recursive: true })
  } catch {
    /* 目录不存在 */
  }
}
