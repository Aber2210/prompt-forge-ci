import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseGenerationReply,
  parseRetryAfterMs,
  type GenerationRequest,
  type StudioProvider,
} from '../src/lib/generation.ts'

const { httpFetchMock, allowHostMock } = vi.hoisted(() => ({
  httpFetchMock: vi.fn(),
  allowHostMock: vi.fn(async (_url: string) => {}),
}))

vi.mock('../src/lib/http.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http.ts')>()
  return {
    ...actual,
    httpFetch: httpFetchMock,
    allowHostForTrustedEndpoint: allowHostMock,
  }
})

import { callProvider, GenerationCanceledError, GenerationError } from '../src/lib/runner.ts'

const TOKEN = 'pf-test-cancel-token'
const ENDPOINT = 'http://127.0.0.1:8191/promptforge/generate'
const STATUS_URL = 'http://127.0.0.1:8191/promptforge/jobs/job-1'
const CANCEL_URL = `${STATUS_URL}/cancel`

function makeCfg(over: Partial<StudioProvider> = {}): StudioProvider {
  return {
    id: 'prov_1',
    name: '云端视频代理',
    endpoint: ENDPOINT,
    token: TOKEN,
    timeoutMs: 5000,
    capabilities: ['clip'],
    ...over,
  }
}

function makeReq(): GenerationRequest {
  return {
    format: 'prompt-forge-generation-request',
    version: 1,
    requestId: 'run_test',
    kind: 'clip',
    project: { id: 'p1', title: 'T', logline: '', aspect: '16:9', style: '' },
    shot: { id: 's1', index: 1, durationSec: 5, camera: '', action: 'walk', prompt: 'a cat' },
    assets: [],
  }
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

const pendingBody = (cancelUrl?: string) => ({
  pending: {
    statusUrl: STATUS_URL,
    ...(cancelUrl ? { cancelUrl } : {}),
    pollMs: 200,
  },
})

const assetBody = {
  ok: true,
  kind: 'asset',
  asset: { url: 'http://127.0.0.1:8191/promptforge/assets/job-1', mime: 'video/mp4' },
}

interface Call {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
  signal?: AbortSignal
  authRefs?: string[]
}

function record(
  input: string | URL | Request,
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: unknown
    signal?: AbortSignal
    authRefs?: string[]
  },
): Call {
  return {
    url: String(input),
    method: init?.method,
    headers: init?.headers,
    body: init?.body,
    signal: init?.signal,
    authRefs: init?.authRefs,
  }
}

beforeEach(() => {
  httpFetchMock.mockReset()
  allowHostMock.mockClear()
})

describe('parseRetryAfterMs', () => {
  it('解析整数秒并夹紧到 60s', () => {
    expect(parseRetryAfterMs('2')).toBe(2000)
    expect(parseRetryAfterMs('0')).toBe(0)
    expect(parseRetryAfterMs(' 3 ')).toBe(3000)
    expect(parseRetryAfterMs('120')).toBe(60_000)
    expect(parseRetryAfterMs('999999999')).toBe(60_000)
  })

  it('解析 HTTP-date（未来/过去）', () => {
    const at = Date.parse('2015-10-21T07:28:00Z')
    expect(parseRetryAfterMs('Wed, 21 Oct 2015 07:28:00 GMT', at - 5000)).toBe(5000)
    expect(parseRetryAfterMs('Wed, 21 Oct 2015 07:28:00 GMT', at + 5000)).toBe(0)
    expect(parseRetryAfterMs('Wed, 21 Oct 2015 07:28:00 GMT', at - 120_000)).toBe(60_000)
  })

  it('缺失或非法值返回 undefined', () => {
    expect(parseRetryAfterMs(undefined)).toBeUndefined()
    expect(parseRetryAfterMs(null)).toBeUndefined()
    expect(parseRetryAfterMs('')).toBeUndefined()
    expect(parseRetryAfterMs('not-a-date')).toBeUndefined()
    expect(parseRetryAfterMs('-1')).toBeUndefined()
    expect(parseRetryAfterMs('2.5')).toBeUndefined()
  })
})

describe('parseGenerationReply cancelUrl', () => {
  it('保留合法 cancelUrl 且不改变 pollMs 夹紧', () => {
    const ok = parseGenerationReply(pendingBody(CANCEL_URL))
    expect(ok.kind).toBe('pending')
    if (ok.kind === 'pending') {
      expect(ok.cancelUrl).toBe(CANCEL_URL)
      expect(ok.pollMs).toBe(200)
    }
    const missing = parseGenerationReply({ pending: { statusUrl: STATUS_URL, pollMs: 999_999 } })
    expect(missing.kind).toBe('pending')
    if (missing.kind === 'pending') {
      expect(missing.cancelUrl).toBeUndefined()
      expect(missing.pollMs).toBe(60_000)
    }
  })

  it('非法 cancelUrl 忽略为 undefined，非法 statusUrl 仍报错', () => {
    for (const bad of ['javascript:alert(1)', 'ftp://x/cancel', 'not a url', 123, null]) {
      const r = parseGenerationReply({ pending: { statusUrl: STATUS_URL, cancelUrl: bad } })
      expect(r.kind).toBe('pending')
      if (r.kind === 'pending') expect(r.cancelUrl).toBeUndefined()
    }
    expect(parseGenerationReply({ pending: { statusUrl: 'ftp://x/s' } }).kind).toBe('error')
  })
})

describe('callProvider：取消传播到 cancelUrl', () => {
  it('pending → 外部 signal abort → POST cancelUrl（带同源 Bearer、无 body）并抛 GenerationCanceledError', async () => {
    const ac = new AbortController()
    const calls: Call[] = []
    let polls = 0
    httpFetchMock.mockImplementation(async (input: string, init?: Parameters<typeof record>[1]) => {
      const call = record(input, init)
      calls.push(call)
      if (call.url === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
      if (call.url === CANCEL_URL) return new Response(null, { status: 200 })
      if (call.url === STATUS_URL) {
        polls++
        expect(call.headers).toEqual({ authorization: `Bearer ${TOKEN}` })
        // 第一次轮询仍 pending，稍后取消（位于轮询间隔等待期间）
        setTimeout(() => ac.abort(), 10)
        return jsonResponse(200, pendingBody(CANCEL_URL))
      }
      throw new Error(`unexpected url ${call.url}`)
    })

    await expect(callProvider(makeCfg(), makeReq(), ac.signal)).rejects.toBeInstanceOf(GenerationCanceledError)
    expect(polls).toBe(1)
    const cancelCalls = calls.filter((c) => c.url === CANCEL_URL)
    expect(cancelCalls).toHaveLength(1)
    expect(cancelCalls[0].method).toBe('POST')
    expect(cancelCalls[0].body).toBeUndefined()
    expect(cancelCalls[0].headers).toEqual({ authorization: `Bearer ${TOKEN}` })
    // 取消请求使用独立超时控制器，不会被已中止的父 signal 直接打断
    expect(cancelCalls[0].signal?.aborted).toBe(false)
    expect(ac.signal.aborted).toBe(true)
  })

  it('取消端点失败（500）仍抛 GenerationCanceledError，且只尝试一次取消', async () => {
    const ac = new AbortController()
    const calls: Call[] = []
    httpFetchMock.mockImplementation(async (input: string, init?: Parameters<typeof record>[1]) => {
      const call = record(input, init)
      calls.push(call)
      if (call.url === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
      if (call.url === STATUS_URL) {
        setTimeout(() => ac.abort(), 10)
        return jsonResponse(200, pendingBody(CANCEL_URL))
      }
      if (call.url === CANCEL_URL) return jsonResponse(500, { ok: false, error: 'cancel failed' })
      throw new Error(`unexpected url ${call.url}`)
    })

    await expect(callProvider(makeCfg(), makeReq(), ac.signal)).rejects.toBeInstanceOf(GenerationCanceledError)
    expect(calls.filter((c) => c.url === CANCEL_URL)).toHaveLength(1)
  })

  it('取消端点网络异常也静默忽略并抛 GenerationCanceledError', async () => {
    const ac = new AbortController()
    const calls: Call[] = []
    httpFetchMock.mockImplementation(async (input: string, init?: Parameters<typeof record>[1]) => {
      const call = record(input, init)
      calls.push(call)
      if (call.url === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
      if (call.url === STATUS_URL) {
        setTimeout(() => ac.abort(), 10)
        return jsonResponse(200, pendingBody(CANCEL_URL))
      }
      if (call.url === CANCEL_URL) throw new Error('network down')
      throw new Error(`unexpected url ${call.url}`)
    })

    await expect(callProvider(makeCfg(), makeReq(), ac.signal)).rejects.toBeInstanceOf(GenerationCanceledError)
    expect(calls.filter((c) => c.url === CANCEL_URL)).toHaveLength(1)
  })

  it('取消端点无响应时最多等待 5s 即放弃，仍抛 GenerationCanceledError', async () => {
    vi.useFakeTimers()
    try {
      const ac = new AbortController()
      const calls: Call[] = []
      httpFetchMock.mockImplementation(async (input: string, init?: Parameters<typeof record>[1]) => {
        const call = record(input, init)
        calls.push(call)
        if (call.url === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
        if (call.url === STATUS_URL) {
          setTimeout(() => ac.abort(), 10)
          return jsonResponse(200, pendingBody(CANCEL_URL))
        }
        if (call.url === CANCEL_URL) return new Promise<Response>(() => {})
        throw new Error(`unexpected url ${call.url}`)
      })

      const pending = callProvider(makeCfg(), makeReq(), ac.signal)
      const assertion = expect(pending).rejects.toBeInstanceOf(GenerationCanceledError)
      await vi.advanceTimersByTimeAsync(200)
      await vi.advanceTimersByTimeAsync(10)
      await vi.advanceTimersByTimeAsync(5000)
      await assertion
      expect(calls.filter((c) => c.url === CANCEL_URL)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('无 cancelUrl 时取消不发任何取消请求', async () => {
    const ac = new AbortController()
    const calls: Call[] = []
    httpFetchMock.mockImplementation(async (input: string, init?: Parameters<typeof record>[1]) => {
      const call = record(input, init)
      calls.push(call)
      if (call.url === ENDPOINT) return jsonResponse(200, pendingBody())
      if (call.url === STATUS_URL) {
        setTimeout(() => ac.abort(), 10)
        return jsonResponse(200, pendingBody())
      }
      throw new Error(`unexpected url ${call.url}`)
    })

    await expect(callProvider(makeCfg(), makeReq(), ac.signal)).rejects.toBeInstanceOf(GenerationCanceledError)
    expect(calls.map((c) => c.url)).toEqual([ENDPOINT, STATUS_URL])
    expect(calls.some((c) => c.method === 'POST' && c.url !== ENDPOINT)).toBe(false)
  })
})

describe('callProvider：429 + Retry-After 轮询重试', () => {
  it('429 带合法 Retry-After 时重试同一 statusUrl，随后成功返回 asset', async () => {
    const calls: Call[] = []
    let statusPolls = 0
    httpFetchMock.mockImplementation(async (input: string, init?: Parameters<typeof record>[1]) => {
      const call = record(input, init)
      calls.push(call)
      if (call.url === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
      if (call.url === STATUS_URL) {
        statusPolls++
        if (statusPolls === 1) {
          return jsonResponse(429, { ok: false, error: 'slow down' }, { 'retry-after': '0' })
        }
        return jsonResponse(200, assetBody)
      }
      throw new Error(`unexpected url ${call.url}`)
    })

    const reply = await callProvider(makeCfg(), makeReq())
    expect(reply.kind).toBe('asset')
    expect(calls.filter((c) => c.url === ENDPOINT)).toHaveLength(1)
    expect(calls.filter((c) => c.url === STATUS_URL)).toHaveLength(2)
    expect(calls.some((c) => c.url === CANCEL_URL)).toBe(false)
  })

  it('429 缺少/非法 Retry-After 时按可重试错误抛出（保持既有 4xx/5xx 语义）', async () => {
    httpFetchMock.mockImplementation(async (input: string) => {
      if (String(input) === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
      return jsonResponse(429, { ok: false, error: 'slow down' })
    })
    const err = await callProvider(makeCfg(), makeReq()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GenerationError)
    expect((err as GenerationError).retryable).toBe(true)
    expect((err as GenerationError).status).toBe(429)
    expect((err as GenerationError).message).toContain('轮询失败 429')
  })

  it('连续 429 达到重试上限后抛可重试错误（同一 statusUrl 共请求 6 次）', async () => {
    let statusPolls = 0
    httpFetchMock.mockImplementation(async (input: string) => {
      if (String(input) === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
      statusPolls++
      return jsonResponse(429, { ok: false, error: 'slow down' }, { 'retry-after': '0' })
    })
    const err = await callProvider(makeCfg(), makeReq()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GenerationError)
    expect((err as GenerationError).retryable).toBe(true)
    expect(statusPolls).toBe(6)
  })

  it('Retry-After 等待超过总 timeoutMs 时立即抛可重试错误', async () => {
    httpFetchMock.mockImplementation(async (input: string) => {
      if (String(input) === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
      return jsonResponse(429, { ok: false, error: 'slow down' }, { 'retry-after': '3' })
    })
    const err = await callProvider(makeCfg({ timeoutMs: 1000 }), makeReq()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GenerationError)
    expect((err as GenerationError).retryable).toBe(true)
    expect((err as GenerationError).message).toContain('总超时')
  })

  it('轮询等待期间取消：不重试 429，触发 cancelUrl 并抛取消错误', async () => {
    const ac = new AbortController()
    const calls: Call[] = []
    httpFetchMock.mockImplementation(async (input: string, init?: Parameters<typeof record>[1]) => {
      const call = record(input, init)
      calls.push(call)
      if (call.url === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
      if (call.url === STATUS_URL) {
        setTimeout(() => ac.abort(), 10)
        return jsonResponse(429, { ok: false, error: 'slow down' }, { 'retry-after': '1' })
      }
      if (call.url === CANCEL_URL) return new Response(null, { status: 200 })
      throw new Error(`unexpected url ${call.url}`)
    })

    await expect(callProvider(makeCfg(), makeReq(), ac.signal)).rejects.toBeInstanceOf(GenerationCanceledError)
    expect(calls.filter((c) => c.url === STATUS_URL)).toHaveLength(1)
    expect(calls.filter((c) => c.url === CANCEL_URL)).toHaveLength(1)
  })
})

describe('callProvider：正常流程不调用取消', () => {
  it('同步返回 asset 时只发一次提交请求', async () => {
    const calls: Call[] = []
    httpFetchMock.mockImplementation(async (input: string, init?: Parameters<typeof record>[1]) => {
      const call = record(input, init)
      calls.push(call)
      if (call.url === ENDPOINT) return jsonResponse(200, assetBody)
      throw new Error(`unexpected url ${call.url}`)
    })
    const reply = await callProvider(makeCfg(), makeReq())
    expect(reply.kind).toBe('asset')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(ENDPOINT)
    expect(calls[0].method).toBe('POST')
  })

  it('轮询返回 ok:false error 时由调用方按非重试错误处理，且不调用取消', async () => {
    const calls: Call[] = []
    httpFetchMock.mockImplementation(async (input: string, init?: Parameters<typeof record>[1]) => {
      const call = record(input, init)
      calls.push(call)
      if (call.url === ENDPOINT) return jsonResponse(200, pendingBody(CANCEL_URL))
      return jsonResponse(200, { ok: false, error: '内容被拒绝' })
    })
    const reply = await callProvider(makeCfg(), makeReq())
    expect(reply.kind).toBe('error')
    if (reply.kind === 'error') expect(reply.error).toContain('内容被拒绝')
    expect(calls.some((c) => c.url === CANCEL_URL)).toBe(false)
  })
})
