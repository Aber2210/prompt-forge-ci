import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/lib/db.ts'
import { MAX_ASSET_BYTES } from '../src/lib/assets.ts'
import { providerTokenRef } from '../src/lib/secret-vault.ts'
import type { Shot, VideoProject } from '../src/lib/types.ts'
import { installFakeOpfs, type FakeOpfs } from './helpers/fake-opfs.ts'

const { invokeMock, httpFetchMock, allowHostMock, providerState } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  httpFetchMock: vi.fn(),
  allowHostMock: vi.fn(async (_url: string) => {}),
  providerState: {
    cfg: {} as {
      id: string
      name: string
      endpoint: string
      token?: string
      hasToken?: boolean
      timeoutMs: number
      capabilities: ('keyframe' | 'clip')[]
    },
  },
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))
vi.mock('../src/lib/platform.ts', () => ({ IS_TAURI: true, RUNTIME: 'tauri' }))
vi.mock('../src/lib/http.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http.ts')>()
  return {
    ...actual,
    httpFetch: httpFetchMock,
    allowHostForTrustedEndpoint: allowHostMock,
  }
})
vi.mock('../src/lib/providers.ts', () => ({
  loadProviderStore: async () => ({ version: 1, providers: [providerState.cfg] }),
  resolveProviders: () => [providerState.cfg],
}))

import { runShot } from '../src/lib/runner.ts'

const NOW = 1_700_000_000_000
const ENDPOINT = 'http://127.0.0.1:8191/promptforge/generate'
const ASSET_URL = 'http://127.0.0.1:8191/promptforge/assets/job-1'
const CONTENT = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
const CHUNK_SPLIT = 4

const PROJECT: VideoProject = {
  id: 'p1',
  title: '测试项目',
  logline: '',
  targetDurationSec: 10,
  aspect: '16:9',
  style: '',
  status: 'draft',
  createdAt: NOW,
  updatedAt: NOW,
}
const SHOT: Shot = {
  id: 's1',
  projectId: 'p1',
  order: 0,
  durationSec: 5,
  camera: '',
  action: 'walk',
  prompt: 'a cat',
  status: 'draft',
  createdAt: NOW,
  updatedAt: NOW,
}

let opfs: FakeOpfs

interface StreamInvokeState {
  args?: Record<string, unknown>
  removed: string[]
  aborted: string[]
  chunkCalls: number
  removedNames: string[]
}

type InvokeOverride = (payload: any, state: StreamInvokeState) => unknown

function installInvoke(overrides: Partial<Record<string, InvokeOverride>> = {}) {
  const state: StreamInvokeState = {
    args: undefined,
    removed: [],
    aborted: [],
    chunkCalls: 0,
    removedNames: [],
  }
  invokeMock.mockImplementation(async (cmd: string, payload?: any) => {
    if (overrides[cmd]) return overrides[cmd]!(payload, state)
    if (cmd === 'pf_fetch_stream') {
      state.args = payload.args
      return {
        path: `C:\\data\\downloads\\${payload.args.fileName}`,
        fileName: payload.args.fileName,
        bytes: CONTENT.byteLength,
        contentType: 'video/mp4',
        url: payload.args.url,
      }
    }
    if (cmd === 'pf_download_info') {
      return { name: payload.fileName, bytes: CONTENT.byteLength }
    }
    if (cmd === 'pf_read_download_chunk') {
      state.chunkCalls++
      const offset = Number(payload.offset)
      return CONTENT.slice(offset, offset + Math.min(CHUNK_SPLIT, Number(payload.len))).buffer
    }
    if (cmd === 'pf_remove_download') {
      state.removed.push(String(payload.fileName))
      state.removedNames.push(String(payload.fileName))
      return true
    }
    if (cmd === 'pf_abort') {
      state.aborted.push(String(payload.requestId))
      return undefined
    }
    throw new Error(`unexpected invoke ${cmd}`)
  })
  return state
}

function installGenerateReply() {
  httpFetchMock.mockImplementation(async (input: string | URL | Request) => {
    const url = String(input)
    if (url === ENDPOINT) {
      return new Response(
        JSON.stringify({
          ok: true,
          kind: 'asset',
          asset: { url: ASSET_URL, mime: 'video/mp4' },
          cost: 0.25,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    throw new Error(`不应通过 httpFetch 下载资产：${url}`)
  })
}

beforeEach(async () => {
  invokeMock.mockReset()
  httpFetchMock.mockReset()
  allowHostMock.mockClear()
  providerState.cfg = {
    id: 'prov_1',
    name: '云端视频代理',
    endpoint: ENDPOINT,
    hasToken: true,
    timeoutMs: 5000,
    capabilities: ['clip'],
  }
  installGenerateReply()
  opfs = installFakeOpfs()
  await db.open()
  await db.projects.clear()
  await db.shots.clear()
  await db.runs.clear()
  await db.assets.clear()
  await db.projects.put(PROJECT)
  await db.shots.put(SHOT)
})

afterEach(() => {
  opfs.restore()
  vi.restoreAllMocks()
})

describe('runner 桌面端流式资产管线', () => {
  it('reply.url：pf_fetch_stream 落盘 → 分块写 OPFS → 保存资产；不通过 pf_fetch/httpFetch 下载大响应', async () => {
    const state = installInvoke()
    const run = await runShot('p1', 's1', 'clip')

    expect(run.status).toBe('ok')
    expect(run.outputAssetId).toBeTruthy()
    expect(run.attempts).toBe(1)

    const asset = await db.assets.get(run.outputAssetId!)
    expect(asset).toBeTruthy()
    expect(asset).toMatchObject({
      projectId: 'p1',
      shotId: 's1',
      kind: 'clip',
      mime: 'video/mp4',
      size: CONTENT.byteLength,
      meta: { name: 's1-clip', size: CONTENT.byteLength },
    })
    expect(asset!.uri).toMatch(/^opfs:\/assets\/p1\/ast_[A-Za-z0-9_-]+\.mp4$/)
    expect(opfs.getBytes('p1', asset!.uri.split('/').pop()!)).toEqual(CONTENT)
    expect(opfs.listFiles('p1')).toHaveLength(1)
    // 分块读取至 EOF（空块）为止：4 + 4 + 2 字节 + 1 次空块
    expect(state.chunkCalls).toBe(4)
    expect(state.removed).toEqual([state.args!.fileName as string])
    expect(state.removedNames[0]).toMatch(/^[A-Za-z0-9._-]{1,80}$/)

    // 参数与鉴权：vault 路径只传 authRefs，不携带明文 Authorization
    expect(state.args).toBeTruthy()
    expect(state.args!.url).toBe(ASSET_URL)
    expect(state.args!.maxBytes).toBe(MAX_ASSET_BYTES)
    expect(state.args!.fileName).toMatch(/^gen-run_[a-f0-9]+-clip-[a-z0-9]+-[a-z0-9]+$/)
    expect(state.args!.authRefs).toEqual([providerTokenRef('prov_1')])
    expect(state.args!.headers).toEqual([])
    expect(JSON.stringify(state.args)).not.toContain('authorization')

    // 仅生成端点经过 httpFetch（未用 pf_fetch/httpFetch 下载资产）
    expect(httpFetchMock).toHaveBeenCalledTimes(1)
    expect(String(httpFetchMock.mock.calls[0][0])).toBe(ENDPOINT)
    expect(invokeMock.mock.calls.some((c) => c[0] === 'pf_fetch')).toBe(false)
    expect(allowHostMock).toHaveBeenCalledWith(ENDPOINT)

    const savedRun = await db.runs.get(run.id)
    expect(savedRun?.status).toBe('ok')
    expect(savedRun?.outputAssetId).toBe(asset!.id)
  })

  it('明文 token 配置：授权头经 headers 传给 pf_fetch_stream（不拼进 authRefs）', async () => {
    providerState.cfg = {
      ...providerState.cfg,
      hasToken: false,
      token: 'plain-bridge-token',
    }
    const state = installInvoke()
    const run = await runShot('p1', 's1', 'clip')
    expect(run.status).toBe('ok')
    expect(state.args!.headers).toEqual([['authorization', 'Bearer plain-bridge-token']])
    expect(state.args!.authRefs).toBeUndefined()
  })

  it('流式下载进行中取消：调用 pf_abort、不写 OPFS/数据库，run 记录 canceled', async () => {
    const ctrl = new AbortController()
    let resolveStream: (v: unknown) => void = () => {}
    const state = installInvoke({
      pf_fetch_stream: (payload: any, st) => {
        st.args = payload.args
        return new Promise((resolve) => {
          resolveStream = resolve
        })
      },
      pf_abort: (payload: any, st) => {
        st.aborted.push(String(payload.requestId))
        resolveStream({
          path: `C:\\data\\downloads\\${st.args!.fileName}`,
          fileName: st.args!.fileName,
          bytes: CONTENT.byteLength,
          contentType: 'video/mp4',
          url: st.args!.url,
        })
        return undefined
      },
    })

    const pending = runShot('p1', 's1', 'clip', { signal: ctrl.signal })
    await vi.waitFor(() => expect(state.args).toBeTruthy())
    const requestId = state.args!.requestId as string
    ctrl.abort()
    await expect(pending).rejects.toThrow('已取消')

    expect(state.aborted).toEqual([requestId])
    expect(state.chunkCalls).toBe(0)
    expect(state.removed).toEqual([])
    expect(opfs.listFiles('p1')).toEqual([])
    expect(await db.assets.count()).toBe(0)
    const runs = await db.runs.toArray()
    expect(runs).toHaveLength(1)
    expect(runs[0].status).toBe('canceled')
  })

  it('分块写入阶段取消：中止/清理不完整 OPFS 文件与临时下载，run 记录 canceled', async () => {
    const ctrl = new AbortController()
    let first = true
    const state = installInvoke({
      pf_read_download_chunk: (_payload: any, st) => {
        st.chunkCalls++
        if (first) {
          first = false
          ctrl.abort()
          return Uint8Array.from([1, 2, 3]).buffer
        }
        return new Uint8Array(0).buffer
      },
    })
    await expect(runShot('p1', 's1', 'clip', { signal: ctrl.signal })).rejects.toThrow('已取消')
    expect(opfs.listFiles('p1')).toEqual([])
    expect(opfs.aborted.some((p) => p.includes('/assets/p1/ast_'))).toBe(true)
    expect(state.removed).toHaveLength(1)
    expect(await db.assets.count()).toBe(0)
    const runs = await db.runs.toArray()
    expect(runs[0].status).toBe('canceled')
  })

  it('流式下载失败：Rust 错误进入 failed run，不落库/不残留文件', async () => {
    const state = installInvoke({
      pf_fetch_stream: () => {
        throw '下载失败（HTTP 404）：not found'
      },
    })
    await expect(runShot('p1', 's1', 'clip')).rejects.toThrow('所有生成服务均失败')
    const runs = await db.runs.toArray()
    expect(runs).toHaveLength(1)
    expect(runs[0].status).toBe('failed')
    expect(runs[0].error).toContain('下载失败（HTTP 404）：not found')
    expect(state.chunkCalls).toBe(0)
    expect(state.removed).toEqual([])
    expect(opfs.listFiles('p1')).toEqual([])
    expect(await db.assets.count()).toBe(0)
  })
})
