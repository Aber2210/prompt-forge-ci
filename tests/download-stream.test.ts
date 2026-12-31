import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DOWNLOAD_CHUNK_BYTES,
  downloadFileInfo,
  isPrivateOrLocalHost,
  isValidDownloadName,
  normalizeDownloadChunk,
  pickFileNameFromUrl,
  readDownloadChunk,
  removeDownloadFile,
  sanitizeDownloadFileName,
  STREAM_CANCELED_ERROR,
  streamDownloadToDisk,
} from '../src/lib/download-stream.ts'
import { AssetChip } from '../src/components/studio/ShotEditor.tsx'
import { useUI } from '../src/store.ts'
import type { ProjectAsset } from '../src/lib/types.ts'

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))
vi.mock('../src/lib/platform.ts', () => ({ IS_TAURI: true, RUNTIME: 'tauri' }))

const NOW = 1_700_000_000_000

function makeAsset(over: Partial<ProjectAsset> = {}): ProjectAsset {
  return {
    id: 'a1',
    projectId: 'p1',
    shotId: 's1',
    kind: 'clip',
    uri: 'https://cdn.example.com/clip.mp4',
    mime: 'video/mp4',
    createdAt: NOW,
    meta: { name: 'clip.mp4' },
    ...over,
  }
}

function clearToasts() {
  const state = useUI.getState()
  for (const toast of state.toasts) state.dismissToast(toast.id)
}

beforeEach(() => {
  invokeMock.mockReset()
  clearToasts()
})

afterEach(() => {
  cleanup()
  clearToasts()
  vi.restoreAllMocks()
})

describe('download-stream 纯逻辑', () => {
  it('文件名白名单与 Rust 一致；清洗与 URL 推导保持合法单段名', () => {
    for (const ok of ['clip.mp4', 'a', 'A_b-c.1.final', 'a.b.mp4', `${'a'.repeat(76)}.mp4`]) {
      expect(isValidDownloadName(ok), ok).toBe(true)
    }
    for (const bad of [
      '',
      '.hidden',
      '.',
      '..',
      'a..mp4',
      'a/b.mp4',
      'a\\b.mp4',
      'a b.mp4',
      '../evil.mp4',
      'trailing.',
      '中文.mp4',
      'a;rm -rf',
      `${'a'.repeat(77)}.mp4`,
    ]) {
      expect(isValidDownloadName(bad), bad).toBe(false)
    }

    expect(sanitizeDownloadFileName('../ev il.mp4')).toBe('evil.mp4')
    expect(sanitizeDownloadFileName('.a..b.')).toBe('a.b')
    expect(sanitizeDownloadFileName('中文/乱码')).toBe('download.bin')
    expect(sanitizeDownloadFileName('')).toBe('download.bin')
    const cleanedLong = sanitizeDownloadFileName(`${'x'.repeat(120)}.mp4`)
    expect(cleanedLong.length).toBeLessThanOrEqual(80)
    expect(isValidDownloadName(cleanedLong)).toBe(true)

    expect(pickFileNameFromUrl('https://cdn.example.com/a/b/clip.mp4?token=x#t')).toBe('clip.mp4')
    expect(pickFileNameFromUrl('https://cdn.example.com/files/视频.mp4')).toBe('E8A786E9A291.mp4')
    expect(pickFileNameFromUrl('https://cdn.example.com/a/')).toBe('download.bin')
    expect(pickFileNameFromUrl('https://cdn.example.com/')).toBe('download.bin')
    expect(pickFileNameFromUrl('not a url')).toBe('download.bin')
    expect(pickFileNameFromUrl('https://cdn.example.com/..secret')).toBe('secret')
  })

  it('私网/环回/链路本地主机分类（仅用于决定是否走原生确认，最终由 Rust 校验）', () => {
    for (const p of [
      'http://localhost:8191/x',
      'http://foo.localhost/x',
      'http://127.0.0.1:8191/asset.mp4',
      'http://10.0.0.5/x',
      'http://192.168.1.20:5006/x',
      'http://172.16.0.1/x',
      'http://172.31.255.255/x',
      'http://[::1]:8191/x',
      'http://[fe80::1]/x',
      'http://[fd00::1]/x',
      'http://169.254.169.254/x',
    ]) {
      expect(isPrivateOrLocalHost(p), p).toBe(true)
    }
    for (const pub of [
      'https://cdn.example.com/clip.mp4',
      'https://8.8.8.8/x',
      'http://172.32.0.1/x',
      'http://192.169.0.1/x',
      'not a url',
      '',
    ]) {
      expect(isPrivateOrLocalHost(pub), pub).toBe(false)
    }
  })
})

describe('streamDownloadToDisk 封装', () => {
  it('非桌面端直接返回错误且不调用 invoke', async () => {
    const res = await streamDownloadToDisk({ url: 'https://cdn.example.com/clip.mp4' }, { isTauri: false })
    expect(res).toEqual({ ok: false, error: '仅桌面版支持下载到本地' })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('非法 URL/协议/文件名/maxBytes 返回结构化错误，不触发 IPC', async () => {
    expect(await streamDownloadToDisk({ url: 'not a url' })).toEqual({ ok: false, error: '下载地址无效' })
    expect(await streamDownloadToDisk({ url: 'file:///etc/passwd' })).toEqual({
      ok: false,
      error: '仅支持 http/https 下载地址',
    })
    const badName = await streamDownloadToDisk({ url: 'https://cdn.example.com/a.mp4', fileName: '../evil.mp4' })
    expect(badName.ok).toBe(false)
    expect(!badName.ok && badName.error).toContain('下载文件名非法')
    const badMax = await streamDownloadToDisk({ url: 'https://cdn.example.com/a.mp4', maxBytes: 0 })
    expect(badMax.ok).toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('成功：调用 pf_fetch_stream 传正确 args，返回结构化结果并回调总字节', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'pf_fetch_stream') {
        return {
          path: 'D:\\data\\downloads\\clip.mp4',
          fileName: 'clip.mp4',
          bytes: 2048,
          contentType: 'video/mp4',
          url: 'https://cdn.example.com/clip.mp4',
        }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    const progress: number[] = []
    const res = await streamDownloadToDisk({
      url: 'https://cdn.example.com/clip.mp4',
      headers: { accept: 'video/mp4' },
      fileName: 'clip.mp4',
      requestId: 'req_stream_unit_ok',
      maxBytes: 1024 * 1024,
      onProgress: (n) => progress.push(n),
    })
    expect(res).toEqual({
      ok: true,
      path: 'D:\\data\\downloads\\clip.mp4',
      fileName: 'clip.mp4',
      bytes: 2048,
      contentType: 'video/mp4',
      url: 'https://cdn.example.com/clip.mp4',
    })
    expect(progress).toEqual([2048])
    expect(invokeMock).toHaveBeenCalledTimes(1)
    const [cmd, payload] = invokeMock.mock.calls[0]
    expect(cmd).toBe('pf_fetch_stream')
    expect(payload).toEqual({
      args: {
        url: 'https://cdn.example.com/clip.mp4',
        headers: [['accept', 'video/mp4']],
        requestId: 'req_stream_unit_ok',
        fileName: 'clip.mp4',
        maxBytes: 1024 * 1024,
      },
    })
  })

  it('未指定 fileName 时按 URL 取默认名；未指定 requestId 时自动生成', async () => {
    invokeMock.mockResolvedValueOnce({
      path: 'D:\\data\\downloads\\video.mp4',
      fileName: 'video.mp4',
      bytes: 5,
      contentType: null,
      url: 'https://cdn.example.com/video.mp4',
    })
    const res = await streamDownloadToDisk({ url: 'https://cdn.example.com/dir/video.mp4?sig=1' })
    expect(res).toEqual({
      ok: true,
      path: 'D:\\data\\downloads\\video.mp4',
      fileName: 'video.mp4',
      bytes: 5,
      url: 'https://cdn.example.com/video.mp4',
    })
    const args = (invokeMock.mock.calls[0][1] as { args: Record<string, unknown> }).args
    expect(args.fileName).toBe('video.mp4')
    expect(args.requestId).toMatch(/^pf_stream_/)
    expect(args).not.toHaveProperty('maxBytes')
    expect(args).not.toHaveProperty('authRefs')
  })

  it('Rust 错误原文透传（字符串与 Error 形态）', async () => {
    invokeMock.mockRejectedValueOnce('下载失败（HTTP 404）：not found')
    expect(await streamDownloadToDisk({ url: 'https://cdn.example.com/missing.mp4' })).toEqual({
      ok: false,
      error: '下载失败（HTTP 404）：not found',
    })
    invokeMock.mockRejectedValueOnce(new Error('目标地址被拦截（环回/私网/链路本地）：127.0.0.1'))
    const res = await streamDownloadToDisk({ url: 'https://cdn.example.com/x.mp4' })
    expect(res.ok).toBe(false)
    expect(!res.ok && res.error).toContain('目标地址被拦截')
  })

  it('预取消信号：立即返回取消结果，不触发 IPC', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    expect(await streamDownloadToDisk({ url: 'https://cdn.example.com/a.mp4', signal: ctrl.signal })).toEqual({
      ok: false,
      error: STREAM_CANCELED_ERROR,
      canceled: true,
    })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('AbortSignal 取消：调用 pf_abort(requestId) 并返回 canceled 结果', async () => {
    let rejectStream: (e: unknown) => void = () => {}
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'pf_fetch_stream') {
        return new Promise((_, reject) => {
          rejectStream = reject
        })
      }
      if (cmd === 'pf_abort') {
        rejectStream('PF_FETCH_CANCELED')
        return Promise.resolve()
      }
      throw new Error(`unexpected ${cmd}`)
    })
    const ctrl = new AbortController()
    const pending = streamDownloadToDisk({ url: 'https://cdn.example.com/big.mp4', signal: ctrl.signal })
    await vi.waitFor(() => expect(invokeMock.mock.calls.some((c) => c[0] === 'pf_fetch_stream')).toBe(true))
    const requestId = (invokeMock.mock.calls[0][1] as { args: { requestId: string } }).args.requestId
    ctrl.abort()
    const res = await pending
    expect(res).toEqual({ ok: false, error: STREAM_CANCELED_ERROR, canceled: true })
    expect(invokeMock.mock.calls.some((c) => c[0] === 'pf_abort' && c[1]?.requestId === requestId)).toBe(true)
    const abortCalls = invokeMock.mock.calls.filter((c) => c[0] === 'pf_abort').length
    expect(abortCalls).toBe(1)
  })

  it('私网目标先按既有规则登记主机（原生确认由 Rust 处理），再调用流式下载', async () => {
    const calls: { cmd: string; args: unknown }[] = []
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      calls.push({ cmd, args })
      if (cmd === 'pf_set_allowed_hosts') return undefined
      if (cmd === 'pf_fetch_stream') {
        return {
          path: 'D:\\data\\downloads\\asset.mp4',
          fileName: 'asset.mp4',
          bytes: 10,
          url: 'http://127.0.0.1:8191/promptforge/assets/job1',
        }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    const res = await streamDownloadToDisk({
      url: 'http://127.0.0.1:8191/promptforge/assets/job1',
    })
    expect(res.ok).toBe(true)
    expect(calls.map((c) => c.cmd)).toEqual(['pf_set_allowed_hosts', 'pf_fetch_stream'])
    expect(calls[0].args).toEqual({ hosts: ['127.0.0.1:8191'] })
  })
})

describe('已落盘下载文件分块读取 / 清理封装', () => {
  it('normalizeDownloadChunk 兼容 ArrayBuffer / ArrayBufferView / number[] 并拒绝非法形态', () => {
    expect([...normalizeDownloadChunk(new Uint8Array([1, 2, 3]).buffer)]).toEqual([1, 2, 3])
    const whole = new Uint8Array([9, 4, 5, 6, 9])
    const view = new Uint8Array(whole.buffer, 1, 3)
    const fromView = normalizeDownloadChunk(view)
    expect([...fromView]).toEqual([4, 5, 6])
    expect(fromView.buffer).not.toBe(whole.buffer)
    fromView[0] = 99
    expect(whole[1]).toBe(4)
    expect([...normalizeDownloadChunk([7, 8])]).toEqual([7, 8])
    expect([...normalizeDownloadChunk(new Uint8Array(0))]).toEqual([])
    for (const bad of [null, undefined, 'x', { length: 1 }, [256], [-1], [1.5], ['1']]) {
      expect(() => normalizeDownloadChunk(bad), String(bad)).toThrow('下载分块返回格式非法')
    }
  })

  it('info / chunk / remove：调用对应命令、默认 8MB 分块并透传 Rust 错误原文', async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'pf_download_info') return { name: 'tmp.bin', bytes: 12 }
      if (cmd === 'pf_read_download_chunk') return new Uint8Array([3, 4, 5, 6])
      if (cmd === 'pf_remove_download') return true
      throw new Error(`unexpected ${cmd}`)
    })
    await expect(downloadFileInfo('tmp.bin', { invoke })).resolves.toEqual({ name: 'tmp.bin', bytes: 12 })
    expect(invoke).toHaveBeenLastCalledWith('pf_download_info', { fileName: 'tmp.bin' })

    const chunk = await readDownloadChunk('tmp.bin', 2, 4, { invoke })
    expect([...chunk]).toEqual([3, 4, 5, 6])
    expect(invoke).toHaveBeenLastCalledWith('pf_read_download_chunk', {
      fileName: 'tmp.bin',
      offset: 2,
      len: 4,
    })

    await readDownloadChunk('tmp.bin', 0, undefined, { invoke })
    expect(invoke).toHaveBeenLastCalledWith('pf_read_download_chunk', {
      fileName: 'tmp.bin',
      offset: 0,
      len: DOWNLOAD_CHUNK_BYTES,
    })

    await expect(removeDownloadFile('tmp.bin', { invoke })).resolves.toBe(true)
    expect(invoke).toHaveBeenLastCalledWith('pf_remove_download', { fileName: 'tmp.bin' })

    await expect(
      downloadFileInfo('a.bin', {
        invoke: async () => {
          throw '下载文件不存在'
        },
      }),
    ).rejects.toThrow('下载文件不存在')
    await expect(
      readDownloadChunk('a.bin', 0, 4, {
        invoke: async () => {
          throw '单次读取长度超过上限（8388608 字节）'
        },
      }),
    ).rejects.toThrow('单次读取长度超过上限')
  })

  it('参数/返回形态校验与非桌面端拒绝（不触发 IPC）', async () => {
    const invoke = vi.fn(async () => 'unused')
    await expect(downloadFileInfo('a.bin', { isTauri: false, invoke })).rejects.toThrow('仅桌面版支持下载到本地')
    await expect(readDownloadChunk('a.bin', 0, 1, { isTauri: false, invoke })).rejects.toThrow('仅桌面版支持下载到本地')
    await expect(removeDownloadFile('a.bin', { isTauri: false, invoke })).rejects.toThrow('仅桌面版支持下载到本地')
    await expect(downloadFileInfo('../x', { invoke })).rejects.toThrow('下载文件名非法')
    await expect(readDownloadChunk('a/b', 0, 4, { invoke })).rejects.toThrow('下载文件名非法')
    await expect(readDownloadChunk('a.bin', -1, 4, { invoke })).rejects.toThrow('偏移')
    await expect(readDownloadChunk('a.bin', 1.5, 4, { invoke })).rejects.toThrow('偏移')
    await expect(readDownloadChunk('a.bin', 0, DOWNLOAD_CHUNK_BYTES + 1, { invoke })).rejects.toThrow('单次读取长度')
    await expect(readDownloadChunk('a.bin', 0, -1, { invoke })).rejects.toThrow('单次读取长度')
    await expect(removeDownloadFile('a..b', { invoke })).rejects.toThrow('下载文件名非法')
    expect(invoke).not.toHaveBeenCalled()

    await expect(downloadFileInfo('a.bin', { invoke: async () => ({ name: 'b.bin', bytes: 1 }) })).rejects.toThrow(
      '下载信息返回格式非法',
    )
    await expect(downloadFileInfo('a.bin', { invoke: async () => ({ name: 'a.bin', bytes: -1 }) })).rejects.toThrow(
      '下载信息返回格式非法',
    )
    await expect(readDownloadChunk('a.bin', 0, 4, { invoke: async () => 'bad' })).rejects.toThrow(
      '下载分块返回格式非法',
    )
    await expect(removeDownloadFile('a.bin', { invoke: async () => 'yes' })).rejects.toThrow('删除下载文件返回格式非法')
  })
})

describe('AssetChip 远程资产下载入口', () => {
  it('非 http(s) 资产不显示「下载到本地」', async () => {
    render(createElement(AssetChip, { asset: makeAsset({ uri: 'opfs:/assets/p1/a1.mp4' }), onDelete: () => {} }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByRole('button', { name: /下载到本地/ })).toBeNull()
  })

  it('桌面端远程 https 资产：显示按钮，成功 toast 显示路径与大小', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'pf_fetch_stream') {
        return {
          path: 'D:\\data\\downloads\\clip.mp4',
          fileName: 'clip.mp4',
          bytes: 2048,
          contentType: 'video/mp4',
          url: 'https://cdn.example.com/clip.mp4',
        }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    render(createElement(AssetChip, { asset: makeAsset(), onDelete: () => {} }))
    const btn = await screen.findByRole('button', { name: /下载到本地/ })
    await act(async () => {
      fireEvent.click(btn)
    })
    await waitFor(() => expect(useUI.getState().toasts).toHaveLength(1))
    const toast = useUI.getState().toasts[0]
    expect(toast.kind).toBe('ok')
    expect(toast.message).toContain('D:\\data\\downloads\\clip.mp4')
    expect(toast.message).toContain('2.0 KB')
    const call = invokeMock.mock.calls.find((c) => c[0] === 'pf_fetch_stream')
    expect((call?.[1] as { args: { url: string } }).args.url).toBe('https://cdn.example.com/clip.mp4')
  })

  it('下载失败：toast 显示 Rust 错误原文', async () => {
    invokeMock.mockRejectedValueOnce('下载失败（HTTP 403）：forbidden')
    render(createElement(AssetChip, { asset: makeAsset(), onDelete: () => {} }))
    const btn = await screen.findByRole('button', { name: /下载到本地/ })
    await act(async () => {
      fireEvent.click(btn)
    })
    await waitFor(() => expect(useUI.getState().toasts).toHaveLength(1))
    expect(useUI.getState().toasts[0].kind).toBe('error')
    expect(useUI.getState().toasts[0].message).toBe('下载失败（HTTP 403）：forbidden')
  })

  it('下载中显示状态与取消按钮；取消调用 pf_abort 并提示已取消', async () => {
    let rejectStream: (e: unknown) => void = () => {}
    let capturedRequestId = ''
    invokeMock.mockImplementation((cmd: string, payload?: { args?: { requestId?: string } }) => {
      if (cmd === 'pf_fetch_stream') {
        capturedRequestId = payload?.args?.requestId ?? ''
        return new Promise((_, reject) => {
          rejectStream = reject
        })
      }
      if (cmd === 'pf_abort') {
        rejectStream('PF_FETCH_CANCELED')
        return Promise.resolve()
      }
      throw new Error(`unexpected ${cmd}`)
    })
    render(
      createElement(AssetChip, { asset: makeAsset({ uri: 'https://cdn.example.com/slow.mp4' }), onDelete: () => {} }),
    )
    const btn = await screen.findByRole('button', { name: /下载到本地/ })
    await act(async () => {
      fireEvent.click(btn)
    })
    const cancelBtn = await screen.findByRole('button', { name: '取消下载' })
    expect(screen.getByText('下载中…')).toBeTruthy()
    await act(async () => {
      fireEvent.click(cancelBtn)
    })
    await waitFor(() => expect(useUI.getState().toasts).toHaveLength(1))
    expect(useUI.getState().toasts[0].message).toBe('已取消下载')
    expect(invokeMock.mock.calls.some((c) => c[0] === 'pf_abort' && c[1]?.requestId === capturedRequestId)).toBe(true)
    await screen.findByRole('button', { name: /下载到本地/ })
  })
})
