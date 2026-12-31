import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/lib/db.ts'
import type { Shot, VideoProject } from '../src/lib/types.ts'

const { httpFetchMock, allowHostMock, streamDownloadMock, saveFromDownloadMock, providerState } = vi.hoisted(() => ({
  httpFetchMock: vi.fn(),
  allowHostMock: vi.fn(async (_url: string) => {}),
  streamDownloadMock: vi.fn(),
  saveFromDownloadMock: vi.fn(),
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

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({})) }))
vi.mock('../src/lib/platform.ts', () => ({ IS_TAURI: true, RUNTIME: 'tauri' }))
vi.mock('../src/lib/http.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http.ts')>()
  return { ...actual, httpFetch: httpFetchMock, allowHostForTrustedEndpoint: allowHostMock }
})
vi.mock('../src/lib/download-stream.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/download-stream.ts')>()
  return { ...actual, streamDownloadToDisk: streamDownloadMock }
})
vi.mock('../src/lib/asset-stream.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/asset-stream.ts')>()
  return { ...actual, saveProjectAssetFromDownload: saveFromDownloadMock }
})
vi.mock('../src/lib/providers.ts', () => ({
  loadProviderStore: async () => ({ version: 1, providers: [providerState.cfg] }),
  resolveProviders: () => [providerState.cfg],
}))

import { runShot } from '../src/lib/runner.ts'

const NOW = 1_700_000_000_000
const ENDPOINT = 'http://127.0.0.1:8191/promptforge/generate'
const PROJECT: VideoProject = {
  id: 'p1',
  title: 'N88项目',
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

function jsonRes(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

const base64AssetReply = () => jsonRes(200, { ok: true, asset: { base64: 'AQIDBA==', mime: 'image/png' }, cost: 0.1 })

beforeEach(async () => {
  httpFetchMock.mockReset()
  streamDownloadMock.mockReset()
  saveFromDownloadMock.mockReset()
  allowHostMock.mockClear()
  providerState.cfg = {
    id: 'prov_1',
    name: 'N88测试服务',
    endpoint: ENDPOINT,
    token: 'tok',
    timeoutMs: 10_000,
    capabilities: ['keyframe', 'clip'],
  }
  await db.open()
  await db.projects.clear()
  await db.shots.clear()
  await db.runs.clear()
  await db.assets.clear()
  await db.projects.put(PROJECT)
  await db.shots.put(SHOT)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('M-049 流式落盘完成后中止不遗留 downloads 孤儿临时文件', () => {
  it('streamDownloadToDisk 已 ok 落盘但紧接 signal abort：不进入 OPFS 保存且清理临时下载文件', async () => {
    const ctrl = new AbortController()
    const fileName = 'gen-test-run-clip-orphan.bin'
    streamDownloadMock.mockImplementation(async () => {
      // 在 mock resolve 之前排队微任务 abort：abort 微任务先于 streamReplyToAsset 的 await 恢复执行
      queueMicrotask(() => ctrl.abort())
      return { ok: true as const, path: `C:\\data\\downloads\\${fileName}`, fileName, bytes: 10 }
    })
    saveFromDownloadMock.mockResolvedValue({ id: 'should_not_save' })
    httpFetchMock.mockResolvedValue(
      jsonRes(200, { ok: true, asset: { url: 'http://127.0.0.1:8191/a.mp4', mime: 'video/mp4' } }),
    )

    await expect(runShot('p1', 's1', 'clip', { signal: ctrl.signal })).rejects.toThrow('已取消')

    expect(saveFromDownloadMock).not.toHaveBeenCalled()
    const removedCalls = streamDownloadMock.mock.calls.length
    expect(removedCalls).toBe(1)
    // 通过 @tauri-apps/api/core 的 invoke 调 pf_remove_download（download-stream removeDownloadFile 默认走 invoke）
    const { invoke } = await import('@tauri-apps/api/core')
    const invokeMock = vi.mocked(invoke)
    const removeCalls = invokeMock.mock.calls.filter((c) => c[0] === 'pf_remove_download')
    expect(removeCalls.map((c) => (c[1] as { fileName: string }).fileName)).toContain(fileName)
    expect(await db.assets.count()).toBe(0)
    const runs = await db.runs.toArray()
    expect(runs[0]?.status).toBe('canceled')
  })
})

describe('M-075 / F-24 callWithRetry 可中断退避与 429 Retry-After 透传', () => {
  it('退避期间用户 abort 立即结束（不睡满整段 1s 退避），且不发起第 2 次请求', async () => {
    let calls = 0
    httpFetchMock.mockImplementation(async () => {
      calls++
      return jsonRes(503, { error: 'busy' })
    })
    const ctrl = new AbortController()
    const t0 = Date.now()
    const timer = setTimeout(() => ctrl.abort(), 40)
    try {
      await expect(runShot('p1', 's1', 'keyframe', { signal: ctrl.signal })).rejects.toThrow('已取消')
    } finally {
      clearTimeout(timer)
    }
    const elapsed = Date.now() - t0
    expect(elapsed).toBeLessThan(600)
    expect(calls).toBe(1)
  })

  it('429 Retry-After 窗口未满时不提前重试，窗口满后再重试成功', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    let calls = 0
    httpFetchMock.mockImplementation(async () => {
      calls++
      if (calls === 1) {
        return jsonRes(429, { error: 'rate limited' }, { 'retry-after': '2' })
      }
      return base64AssetReply()
    })
    // 非桌面流式保存路径（无 url 只有 base64）：replyToBlob + saveProjectAsset 走最小 OPFS mock
    const fakeWritable = { write: async () => {}, close: async () => {}, abort: async () => {} }
    const fakeDir: Record<string, unknown> = {
      getDirectoryHandle: async () => fakeDir,
      getFileHandle: async () => ({ createWritable: async () => fakeWritable }),
      removeEntry: async () => {},
    }
    Object.defineProperty(navigator, 'storage', { value: { getDirectory: async () => fakeDir }, configurable: true })

    let done = false
    let finalRun: { status: string; attempts?: number } | undefined
    let failure: unknown
    const p = runShot('p1', 's1', 'keyframe').then(
      (r) => {
        finalRun = r
        done = true
      },
      (e) => {
        failure = e
        done = true
      },
    )

    // 推进 fake timers 直到首次 429 请求发出并进入退避（fake-indexeddb 的 setImmediate 也会被推进）
    for (let i = 0; i < 100 && calls === 0; i++) {
      await vi.advanceTimersByTimeAsync(10)
    }
    expect(calls).toBe(1)
    // 多推进一小段让 429 响应体读取与 GenerationError 抛出完成（尚未到 1000ms 普通退避点）
    await vi.advanceTimersByTimeAsync(50)

    // 普通退避 1000ms 已过（累计约 1600ms），但 Retry-After=2s 未满：不得发出第 2 次请求
    await vi.advanceTimersByTimeAsync(1500)
    expect(calls).toBe(1)

    // 再推进 700ms（距退避起点 > 2000ms）：应已发起第 2 次并最终成功
    for (let i = 0; i < 100 && !done; i++) {
      await vi.advanceTimersByTimeAsync(50)
    }
    expect(failure).toBeUndefined()
    expect(calls).toBe(2)
    expect(finalRun?.status).toBe('ok')
    expect(finalRun?.attempts).toBe(2)
    await p
  })
})

describe('M-076 完整熵 run id 与 M-077 inFlight 释放保护', () => {
  it('run id 使用完整 UUID 熵（32 位十六进制，无截断）且作为 requestId 传递', async () => {
    httpFetchMock.mockImplementation(async () => base64AssetReply())
    const fakeWritable = { write: async () => {}, close: async () => {}, abort: async () => {} }
    const fakeDir: Record<string, unknown> = {
      getDirectoryHandle: async () => fakeDir,
      getFileHandle: async () => ({ createWritable: async () => fakeWritable }),
      removeEntry: async () => {},
    }
    Object.defineProperty(navigator, 'storage', { value: { getDirectory: async () => fakeDir }, configurable: true })

    const r1 = await runShot('p1', 's1', 'keyframe')
    const r2 = await runShot('p1', 's1', 'clip')
    expect(r1.id).toMatch(/^run_[a-f0-9]{32}$/)
    expect(r2.id).toMatch(/^run_[a-f0-9]{32}$/)
    expect(r1.id).not.toBe(r2.id)
    const bodies = httpFetchMock.mock.calls.map((c) => JSON.parse(String((c[1] as RequestInit).body)))
    expect(bodies[0].requestId).toBe(r1.id)
    expect(bodies[1].requestId).toBe(r2.id)
  })

  it('首次 db.runs.put(run) 抛错时释放 inFlight 占位，后续同镜头生成不再报「正在生成中」', async () => {
    const putSpy = vi.spyOn(db.runs, 'put').mockRejectedValueOnce(new Error('quota boom on initial put'))
    await expect(runShot('p1', 's1', 'keyframe')).rejects.toThrow()
    putSpy.mockRestore()

    httpFetchMock.mockImplementation(async () => base64AssetReply())
    const fakeWritable = { write: async () => {}, close: async () => {}, abort: async () => {} }
    const fakeDir: Record<string, unknown> = {
      getDirectoryHandle: async () => fakeDir,
      getFileHandle: async () => ({ createWritable: async () => fakeWritable }),
      removeEntry: async () => {},
    }
    Object.defineProperty(navigator, 'storage', { value: { getDirectory: async () => fakeDir }, configurable: true })

    const run = await runShot('p1', 's1', 'keyframe')
    expect(run.status).toBe('ok')
    expect(httpFetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('N110 LR-19 / DEV-04 runner 504 与超时不再整请求重复 POST', () => {
  it('桥接返回 504 时 runShot 只发 1 次上游 POST、attempts=1 并写 1 条 failed run', async () => {
    httpFetchMock.mockImplementation(async () => jsonRes(504, { ok: false, error: '上游图像接口超时（>120s）' }))
    const err = await runShot('p1', 's1', 'keyframe').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('生成服务返回 504')
    const endpointCalls = httpFetchMock.mock.calls.filter((c) => String(c[0]) === ENDPOINT)
    expect(endpointCalls.length).toBe(1)
    const failedRuns = (await db.runs.toArray()).filter((r) => r.status === 'failed')
    expect(failedRuns.length).toBe(1)
    expect(failedRuns[0].attempts).toBe(1)
  }, 20_000)

  it('桥接 502 上游故障仍按既有契约可重试（M-006 回归对照：达到 MAX_ATTEMPTS=3 次尝试）', async () => {
    httpFetchMock.mockImplementation(async () => jsonRes(502, { ok: false, error: 'upstream 500 mapped 502' }))
    const err = await runShot('p1', 's1', 'keyframe').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('生成服务返回 502')
    const endpointCalls = httpFetchMock.mock.calls.filter((c) => String(c[0]) === ENDPOINT)
    expect(endpointCalls.length).toBe(3)
    const failedRuns = (await db.runs.toArray()).filter((r) => r.status === 'failed')
    expect(failedRuns.length).toBe(1)
    expect(failedRuns[0].attempts).toBe(3)
  }, 20_000)

  it('客户端 cfg.timeoutMs 计时器中止在途请求时抛「可能已提交/计费」且 retryable=false（不自动整请求重发）', async () => {
    const { callProvider } = await import('../src/lib/runner.ts')
    httpFetchMock.mockImplementation(
      (_input: string, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal
          sig?.addEventListener('abort', () => {
            const e = new Error('The operation was aborted due to timeout')
            e.name = 'AbortError'
            reject(e)
          })
        }),
    )
    const err = await callProvider({ ...providerState.cfg, timeoutMs: 80 }, {
      format: 'prompt-forge-generation-request',
      version: 1,
      requestId: 'req_timeout_n110',
      kind: 'keyframe',
      project: { id: 'p1', title: 't', logline: '', style: '', aspect: '16:9' },
      shot: { id: 's1', index: 1, durationSec: 5, camera: '', action: '', prompt: 'cat' },
      assets: [],
    } as never).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).name).toBe('GenerationError')
    expect((err as Error).message).toContain('生成超时')
    expect((err as { retryable?: boolean }).retryable).toBe(false)
    expect(httpFetchMock).toHaveBeenCalledTimes(1)
  }, 10_000)
})
