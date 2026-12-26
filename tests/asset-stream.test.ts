import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saveProjectAssetFromDownload } from '../src/lib/asset-stream.ts'
import { db } from '../src/lib/db.ts'
import { DOWNLOAD_CHUNK_BYTES, type StreamInvoke } from '../src/lib/download-stream.ts'
import { MAX_ASSET_BYTES } from '../src/lib/assets.ts'
import { installFakeOpfs, type FakeOpfs } from './helpers/fake-opfs.ts'

const DOWNLOAD_NAME = 'gen-run-1-clip-abc123.bin'

let opfs: FakeOpfs

interface InvokeRecord {
  cmd: string
  args: Record<string, unknown>
}

function makeInvoke(opts: {
  content?: Uint8Array
  infoBytes?: number
  infoError?: unknown
  read?: (offset: number, len: number, index: number) => unknown
  removeResult?: boolean
}): { invoke: StreamInvoke; calls: InvokeRecord[]; removed: string[] } {
  const calls: InvokeRecord[] = []
  const removed: string[] = []
  let readIndex = 0
  const invoke: StreamInvoke = async (cmd: string, args?: Record<string, unknown>) => {
    const record = { cmd, args: args ?? {} }
    calls.push(record)
    if (cmd === 'pf_download_info') {
      if (opts.infoError !== undefined) throw opts.infoError
      return { name: args?.fileName, bytes: opts.infoBytes ?? opts.content?.byteLength ?? 0 }
    }
    if (cmd === 'pf_read_download_chunk') {
      const offset = Number(args?.offset ?? 0)
      const len = Number(args?.len ?? 0)
      const idx = readIndex++
      if (opts.read) return opts.read(offset, len, idx)
      const content = opts.content ?? new Uint8Array(0)
      return content.slice(offset, offset + Math.min(len, DOWNLOAD_CHUNK_BYTES)).buffer
    }
    if (cmd === 'pf_remove_download') {
      removed.push(String(args?.fileName ?? ''))
      return opts.removeResult ?? true
    }
    throw new Error(`unexpected invoke ${cmd}`)
  }
  return { invoke, calls, removed }
}

beforeEach(async () => {
  opfs = installFakeOpfs()
  await db.open()
  await db.assets.clear()
})

afterEach(() => {
  opfs.restore()
  vi.restoreAllMocks()
})

describe('saveProjectAssetFromDownload', () => {
  it('分块读取写入 OPFS 并落库：多块 / EOF 边界 / 资产字段与 URI 同构', async () => {
    const content = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    const chunks: unknown[] = [
      content.slice(0, 5).buffer,
      content.slice(5, 9),
      content.slice(9),
      new Uint8Array(0).buffer,
    ]
    const { invoke, calls, removed } = makeInvoke({
      infoBytes: content.byteLength,
      read: (_offset, _len, idx) => {
        if (idx >= chunks.length) throw new Error('不应继续读取（应在空块处结束）')
        return chunks[idx]
      },
    })

    const asset = await saveProjectAssetFromDownload(
      {
        projectId: 'p1',
        shotId: 's1',
        kind: 'clip',
        downloadName: DOWNLOAD_NAME,
        mime: 'video/mp4',
        name: 's1-clip',
      },
      { invoke, isTauri: true },
    )

    expect(asset.id).toMatch(/^ast_[A-Za-z0-9_-]+$/)
    const filename = `${asset.id}.mp4`
    expect(asset).toMatchObject({
      projectId: 'p1',
      shotId: 's1',
      kind: 'clip',
      uri: `opfs:/assets/p1/${filename}`,
      mime: 'video/mp4',
      size: content.byteLength,
      meta: { name: 's1-clip', size: content.byteLength },
    })
    expect(typeof asset.createdAt).toBe('number')
    expect(await db.assets.get(asset.id)).toEqual(asset)
    expect(opfs.getBytes('p1', filename)).toEqual(content)
    expect(opfs.listFiles('p1')).toEqual([filename])
    expect(opfs.writeChunks.map((c) => c.bytes)).toEqual([5, 4, 3])

    const reads = calls.filter((c) => c.cmd === 'pf_read_download_chunk').map((c) => c.args)
    expect(reads).toEqual([
      { fileName: DOWNLOAD_NAME, offset: 0, len: DOWNLOAD_CHUNK_BYTES },
      { fileName: DOWNLOAD_NAME, offset: 5, len: DOWNLOAD_CHUNK_BYTES },
      { fileName: DOWNLOAD_NAME, offset: 9, len: DOWNLOAD_CHUNK_BYTES },
      { fileName: DOWNLOAD_NAME, offset: 12, len: DOWNLOAD_CHUNK_BYTES },
    ])
    expect(removed).toEqual([DOWNLOAD_NAME])
    expect(calls[0]).toEqual({ cmd: 'pf_download_info', args: { fileName: DOWNLOAD_NAME } })
  })

  it('扩展名/MIME 规则与 saveProjectAsset 一致：mime 优先、其次名称后缀、未知回退 bin', async () => {
    const content = Uint8Array.from([9, 8, 7])
    const first = makeInvoke({ content })
    const webm = await saveProjectAssetFromDownload(
      {
        projectId: 'p1',
        kind: 'clip',
        downloadName: 'clip.webm',
      },
      { invoke: first.invoke, isTauri: true },
    )
    expect(webm.mime).toBe('video/webm')
    expect(webm.uri).toMatch(/\.webm$/)
    expect(webm.meta?.name).toBe(`${webm.id}.webm`)

    const second = makeInvoke({ content })
    const unknown = await saveProjectAssetFromDownload(
      {
        projectId: 'p1',
        kind: 'clip',
        downloadName: 'rawdownload',
      },
      { invoke: second.invoke, isTauri: true },
    )
    expect(unknown.mime).toBeUndefined()
    expect(unknown.uri).toMatch(/\.bin$/)
    expect(opfs.getBytes('p1', `${unknown.id}.bin`)).toEqual(content)
  })

  it('声明大小超过 200MB 上限：拒绝、不创建资产且清理临时下载', async () => {
    const content = new Uint8Array(0)
    const { invoke, calls, removed } = makeInvoke({ content, infoBytes: MAX_ASSET_BYTES + 1 })
    await expect(
      saveProjectAssetFromDownload(
        { projectId: 'p1', shotId: 's1', kind: 'clip', downloadName: DOWNLOAD_NAME, mime: 'video/mp4' },
        { invoke, isTauri: true },
      ),
    ).rejects.toThrow('文件超过 200MB 上限')
    expect(calls.some((c) => c.cmd === 'pf_read_download_chunk')).toBe(false)
    expect(await db.assets.count()).toBe(0)
    expect(opfs.listFiles('p1')).toEqual([])
    expect(removed).toEqual([DOWNLOAD_NAME])
  })

  it('未超声明大小但实际分块累计超限：中止写入、删除不完整 OPFS 文件并清理临时下载', async () => {
    const limit = 1024 * 1024
    const half = new Uint8Array(600 * 1024).fill(7)
    const { invoke, calls, removed } = makeInvoke({
      infoBytes: limit,
      read: (_offset, _len, idx) => (idx === 0 ? half : half),
    })
    await expect(
      saveProjectAssetFromDownload(
        {
          projectId: 'p1',
          kind: 'clip',
          downloadName: DOWNLOAD_NAME,
          mime: 'video/mp4',
          maxBytes: limit,
        },
        { invoke, isTauri: true },
      ),
    ).rejects.toThrow('文件超过 1MB 上限')
    expect(calls.filter((c) => c.cmd === 'pf_read_download_chunk')).toHaveLength(2)
    expect(opfs.writeChunks.map((c) => c.bytes)).toEqual([half.byteLength])
    expect(opfs.aborted.some((p) => p.endsWith('.mp4'))).toBe(true)
    expect(opfs.listFiles('p1')).toEqual([])
    expect(opfs.removed.some((p) => p.includes('/assets/p1/ast_'))).toBe(true)
    expect(await db.assets.count()).toBe(0)
    expect(removed).toEqual([DOWNLOAD_NAME])
  })

  it('分块读取失败：中止写入、清理 OPFS 与临时下载、不写数据库', async () => {
    const first = Uint8Array.from([1, 2, 3, 4])
    const { invoke, removed } = makeInvoke({
      infoBytes: 100,
      read: (_offset, _len, idx) => {
        if (idx === 0) return first
        throw new Error('读取下载文件失败：boom')
      },
    })
    await expect(
      saveProjectAssetFromDownload(
        { projectId: 'p1', shotId: 's1', kind: 'clip', downloadName: DOWNLOAD_NAME },
        { invoke, isTauri: true },
      ),
    ).rejects.toThrow('读取下载文件失败：boom')
    expect(opfs.aborted.some((p) => p.includes('/assets/p1/ast_'))).toBe(true)
    expect(opfs.listFiles('p1')).toEqual([])
    expect(await db.assets.count()).toBe(0)
    expect(removed).toEqual([DOWNLOAD_NAME])
  })

  it('下载文件不存在 / Rust 错误原文：不创建 OPFS 文件，仍尝试清理临时下载', async () => {
    const { invoke, calls, removed } = makeInvoke({
      infoError: new Error('下载文件不存在'),
    })
    await expect(
      saveProjectAssetFromDownload(
        { projectId: 'p1', kind: 'clip', downloadName: DOWNLOAD_NAME },
        { invoke, isTauri: true },
      ),
    ).rejects.toThrow('下载文件不存在')
    expect(calls.some((c) => c.cmd === 'pf_read_download_chunk')).toBe(false)
    expect(opfs.listFiles('p1')).toEqual([])
    expect(await db.assets.count()).toBe(0)
    expect(removed).toEqual([DOWNLOAD_NAME])
  })

  it('AbortSignal 取消（分块间检查）：中止写入、清理 OPFS 与临时下载、不写数据库', async () => {
    const ctrl = new AbortController()
    const { invoke, removed } = makeInvoke({
      infoBytes: 10,
      read: (_offset, _len, idx) => {
        if (idx === 0) return Uint8Array.from([1, 2, 3])
        ctrl.abort()
        return Uint8Array.from([4, 5, 6])
      },
    })
    let caught: unknown
    try {
      await saveProjectAssetFromDownload(
        {
          projectId: 'p1',
          shotId: 's1',
          kind: 'clip',
          downloadName: DOWNLOAD_NAME,
          signal: ctrl.signal,
        },
        { invoke, isTauri: true },
      )
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).name).toBe('AbortError')
    expect(opfs.aborted.some((p) => p.includes('/assets/p1/ast_'))).toBe(true)
    expect(opfs.listFiles('p1')).toEqual([])
    expect(opfs.writeChunks.map((c) => c.bytes)).toEqual([3])
    expect(await db.assets.count()).toBe(0)
    expect(removed).toEqual([DOWNLOAD_NAME])
  })

  it('数据库写入失败：清理已写入的 OPFS 文件与临时下载', async () => {
    const content = Uint8Array.from([5, 5, 5])
    const { invoke, removed } = makeInvoke({ content })
    vi.spyOn(db.assets, 'put').mockRejectedValueOnce(new Error('db boom'))
    await expect(
      saveProjectAssetFromDownload(
        { projectId: 'p1', kind: 'clip', downloadName: DOWNLOAD_NAME, mime: 'video/mp4' },
        { invoke, isTauri: true },
      ),
    ).rejects.toThrow('db boom')
    expect(await db.assets.count()).toBe(0)
    expect(opfs.listFiles('p1')).toEqual([])
    expect(opfs.removed.some((p) => p.includes('/assets/p1/ast_'))).toBe(true)
    expect(removed).toEqual([DOWNLOAD_NAME])
  })

  it('非桌面环境：拒绝且不调用 IPC（临时下载清理尽力而为）', async () => {
    const { invoke, calls } = makeInvoke({ content: new Uint8Array([1]) })
    await expect(
      saveProjectAssetFromDownload(
        { projectId: 'p1', kind: 'clip', downloadName: DOWNLOAD_NAME },
        { invoke, isTauri: false },
      ),
    ).rejects.toThrow('仅桌面版支持下载到本地')
    expect(calls.every((c) => c.cmd === 'pf_remove_download')).toBe(true)
    expect(await db.assets.count()).toBe(0)
  })
})
