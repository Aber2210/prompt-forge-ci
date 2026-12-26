import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/lib/db.ts'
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
import { IS_TAURI } from '../src/lib/platform.ts'

const NOW = 1_700_000_000_000
const ENDPOINT = 'http://127.0.0.1:8191/promptforge/generate'
const ASSET_URL = 'http://127.0.0.1:8191/promptforge/assets/job-1'
const CONTENT = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])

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

beforeEach(async () => {
  invokeMock.mockReset()
  httpFetchMock.mockReset()
  allowHostMock.mockClear()
  providerState.cfg = {
    id: 'prov_1',
    name: '云端视频代理',
    endpoint: ENDPOINT,
    hasToken: false,
    token: 'browser-token',
    timeoutMs: 5000,
    capabilities: ['clip'],
  }
  httpFetchMock.mockImplementation(async (input: string | URL | Request) => {
    const url = String(input)
    if (url === ENDPOINT) {
      return new Response(
        JSON.stringify({
          ok: true,
          kind: 'asset',
          asset: { url: ASSET_URL, mime: 'video/mp4' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url === ASSET_URL) {
      return new Response(CONTENT.slice().buffer, {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(CONTENT.byteLength) },
      })
    }
    throw new Error(`unexpected httpFetch ${url}`)
  })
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

describe('runner 非桌面端保持原路径', () => {
  it('非 Tauri：reply.url 仍经 replyToBlob(httpFetch) + saveProjectAsset，不调用 pf_fetch_stream', async () => {
    expect(IS_TAURI).toBe(false)
    const run = await runShot('p1', 's1', 'clip')
    expect(run.status).toBe('ok')
    const asset = await db.assets.get(run.outputAssetId!)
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

    expect(invokeMock).not.toHaveBeenCalled()
    expect(httpFetchMock).toHaveBeenCalledTimes(2)
    expect(String(httpFetchMock.mock.calls[0][0])).toBe(ENDPOINT)
    expect(String(httpFetchMock.mock.calls[1][0])).toBe(ASSET_URL)
    const assetInit = httpFetchMock.mock.calls[1][1] as { headers?: Record<string, string> }
    expect(assetInit.headers?.authorization).toBe('Bearer browser-token')
  })
})
