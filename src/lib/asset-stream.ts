/**
 * 桌面端生成资产流式落盘：`pf_fetch_stream` 已把远程大文件写入 `<data>/downloads/`，
 * 这里通过 `pf_download_info` / `pf_read_download_chunk` 分块读入并写入 OPFS 资产库，
 * 避免整块响应进入 WebView 内存（支持 >64MB 直至 200MB 上限的云端视频）。
 *
 * 约束：
 *   - 仅桌面 Tauri（IPC 由 `download-stream.ts` 封装）；
 *   - 与 `saveProjectAsset` 共用上限（`MAX_ASSET_BYTES`=200MB）、扩展名/MIME 与 `ProjectAsset` 记录规则；
 *   - 无论成功/失败/取消，`finally` 尽力删除 `<data>/downloads/` 临时下载；失败时中止写入并删除不完整 OPFS 文件、不写数据库；
 *   - `AbortSignal` 在分块间检查，取消时抛 name=`AbortError` 的错误由调用方按取消处理。
 */

import { db } from './db.ts'
import { MAX_ASSET_BYTES, assetExtension, assetMime, buildProjectAsset, projectDir } from './assets.ts'
import {
  DOWNLOAD_CHUNK_BYTES,
  downloadFileInfo,
  readDownloadChunk,
  removeDownloadFile,
  type StreamDownloadDeps,
} from './download-stream.ts'
import type { ProjectAsset } from './types.ts'
import { uid } from './utils.ts'

export interface SaveProjectAssetFromDownloadInput {
  projectId: string
  shotId?: string
  kind: ProjectAsset['kind']
  /** `<data>/downloads/` 中的临时下载文件名（Rust 白名单内） */
  downloadName: string
  mime?: string
  /** 展示名（决定 meta.name；缺省用 OPFS 文件名）；扩展名优先按 mime 决定 */
  name?: string
  /** 单文件上限，缺省且最多 200MB（`MAX_ASSET_BYTES`） */
  maxBytes?: number
  signal?: AbortSignal
}

function abortError(): Error {
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

/**
 * 把桌面端临时下载文件分块写入 OPFS 并写入 `assets` 表。
 * 成功后删除临时下载文件；失败/取消时删除不完整 OPFS 文件与临时下载（清理失败忽略），不写数据库。
 */
export async function saveProjectAssetFromDownload(
  input: SaveProjectAssetFromDownloadInput,
  deps: StreamDownloadDeps = {},
): Promise<ProjectAsset> {
  const signal = input.signal
  const throwIfAborted = () => {
    if (signal?.aborted) throw abortError()
  }
  const requested = input.maxBytes ?? MAX_ASSET_BYTES
  if (!Number.isFinite(requested) || requested <= 0) throw new Error('文件大小上限非法')
  const limit = Math.min(Math.floor(requested), MAX_ASSET_BYTES)
  const overLimitError = () => new Error(`文件超过 ${Math.round(limit / 1024 / 1024)}MB 上限`)

  const nameForRules = input.name ?? input.downloadName
  const ext = assetExtension(nameForRules, input.mime)
  const mime = assetMime(nameForRules, input.mime)
  const filename = `${uid('ast_')}.${ext}`

  let dir: FileSystemDirectoryHandle | null = null
  let writable: FileSystemWritableFileStream | null = null
  let closed = false
  try {
    throwIfAborted()
    const info = await downloadFileInfo(input.downloadName, deps)
    throwIfAborted()
    if (info.bytes > limit) throw overLimitError()

    dir = await projectDir(input.projectId, true)
    const handle = await dir.getFileHandle(filename, { create: true })
    writable = await handle.createWritable()
    let offset = 0
    let written = 0
    for (;;) {
      throwIfAborted()
      const chunk = await readDownloadChunk(input.downloadName, offset, DOWNLOAD_CHUNK_BYTES, deps)
      throwIfAborted()
      if (chunk.byteLength === 0) break
      written += chunk.byteLength
      if (written > limit) throw overLimitError()
      offset += chunk.byteLength
      await writable.write(chunk)
    }
    await writable.close()
    closed = true

    const asset = buildProjectAsset({
      projectId: input.projectId,
      shotId: input.shotId,
      kind: input.kind,
      filename,
      mime,
      size: written,
      name: input.name,
    })
    await db.assets.put(asset)
    return asset
  } catch (e) {
    if (writable && !closed) {
      try {
        await (writable as FileSystemWritableFileStream & { abort?: () => Promise<void> }).abort?.()
      } catch {
        /* 中止写入失败不覆盖原始错误 */
      }
    }
    if (dir) {
      try {
        await dir.removeEntry(filename)
      } catch {
        /* 不完整 OPFS 文件清理失败忽略 */
      }
    }
    throw e
  } finally {
    try {
      await removeDownloadFile(input.downloadName, deps)
    } catch {
      /* 临时下载清理失败忽略（不掩盖主结果） */
    }
  }
}
