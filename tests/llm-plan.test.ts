import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../src/lib/db.ts'
import {
  applyLlmPlanDraft,
  generateLlmPlanDraft,
  loadLlmSettings,
  saveLlmSettings,
} from '../src/lib/llm-plan-actions.ts'
import { createVaultOps, LLM_API_KEY_REF, type VaultStatus } from '../src/lib/secret-vault.ts'
import { clearLlmSessionKey } from '../src/lib/llm-key-session.ts'
import {
  DEFAULT_LLM_BASE_URL,
  DEFAULT_LLM_MODEL,
  DEFAULT_LLM_TIMEOUT_MS,
  LlmPlanError,
  MAX_LLM_PLAN_SHOTS,
  MAX_LLM_REPLY_BYTES,
  MAX_LLM_RESPONSE_CHARS,
  buildChatRequest,
  buildPlanPrompt,
  llmChatCompletionsUrl,
  normalizeLlmBaseUrl,
  parseChatCompletion,
  parseLlmConfig,
  parsePlanResponse,
} from '../src/lib/llm-plan.ts'
import { callLlmChat, generateLlmPlan } from '../src/lib/llm-client.ts'
import type { FetchLike, HttpInit } from '../src/lib/http.ts'
import type { Shot, VideoProject } from '../src/lib/types.ts'
import { planIdFor } from '../src/lib/planmodel.ts'

const project: VideoProject = {
  id: 'prj_llm',
  title: '雨夜归途',
  logline: '外卖员在暴雨夜找回丢失的怀表',
  targetDurationSec: 30,
  aspect: '16:9',
  style: '冷色 noir 胶片颗粒',
  anchors: { characters: '短发青年、黄色雨衣', scenes: '霓虹街道、旧天桥', style: '雨夜反光' },
  status: 'storyboard',
  createdAt: 1,
  updatedAt: 1,
}

const priorShot: Shot = {
  id: 'shot_prior',
  projectId: 'prj_llm',
  order: 0,
  durationSec: 5,
  camera: '远景',
  action: '雨中城市天际线',
  prompt: '暴雨夜空，霓虹倒影',
  status: 'draft',
  createdAt: 1,
  updatedAt: 1,
}

const okChatBody = (content: string) => ({
  id: 'chatcmpl_test',
  model: 'gpt-4o-mini',
  choices: [{ index: 0, message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 10, completion_tokens: 20 },
})

const planJson = JSON.stringify({
  shots: [
    {
      title: '雨夜开场',
      durationSec: 5,
      camera: '中景，缓慢推近',
      action: '外卖员推门走进暴雨街道',
      dialogue: '今晚必须找到它。',
      prompt: '雨夜霓虹街道，穿黄色雨衣的短发青年推门而出，镜头缓慢推近，冷色胶片颗粒',
      negative: '低清晰度，多余手指',
      junk: 'ignore-me',
    },
    {
      title: '天桥回望',
      durationSec: 6,
      camera: '近景',
      action: '青年在天桥上回头',
      prompt: '旧天桥近景，青年回头，雨水顺脸颊滑落，霓虹散景',
    },
  ],
})

function makeFakeVault() {
  const entries = new Map<string, VaultStatus>()
  const calls: unknown[][] = []
  const ops = createVaultOps({
    async set(id, value, mode, origin) {
      calls.push(['set', id, value, mode, origin])
      const st: VaultStatus = { id, mode, origin, updatedAt: 1, broken: false }
      entries.set(id, st)
      return st
    },
    async importLegacy(id, cipherHex, mode, origin) {
      calls.push(['importLegacy', id, cipherHex, mode, origin])
      const st: VaultStatus = { id, mode, origin, updatedAt: 1, broken: false }
      entries.set(id, st)
      return st
    },
    async remove(id) {
      calls.push(['remove', id])
      entries.delete(id)
    },
    async status(id) {
      const s = entries.get(id)
      return s ? { ...s } : null
    },
    async clear() {
      calls.push(['clear'])
      entries.clear()
    },
  })
  return { entries, calls, ops }
}

interface Captured {
  url: string
  init?: HttpInit
}

function fakeFetch(
  handler: (url: string, init?: HttpInit) => Response | Promise<Response>,
  capture?: Captured[],
): FetchLike {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    capture?.push({ url, init })
    return handler(url, init)
  }
}

function jsonFetch(status: number, body: unknown, capture?: Captured[]): FetchLike {
  return fakeFetch(
    () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    capture,
  )
}

const hangingFetch: FetchLike = (_input, init) =>
  new Promise<Response>((_resolve, reject) => {
    const sig = init?.signal
    const fail = () => reject(new DOMException('The operation was aborted.', 'AbortError'))
    if (sig?.aborted) return fail()
    sig?.addEventListener('abort', fail, { once: true })
  })

async function seedProject(id = 'prj_llm'): Promise<void> {
  await db.projects.put({ ...project, id })
}

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.settings.clear()
  await db.projects.clear()
  await db.shots.clear()
  await db.plans.clear()
  await db.assets.clear()
  await db.runs.clear()
  await db.projectVersions.clear()
  clearLlmSessionKey()
})

describe('LLM 规划纯逻辑：地址归一与请求构造', () => {
  it('归一 baseUrl：去尾斜杠、补 https、拒绝非法协议/凭据/查询', () => {
    expect(normalizeLlmBaseUrl(' https://api.openai.com/v1/// ')).toBe('https://api.openai.com/v1')
    expect(normalizeLlmBaseUrl('api.openai.com/v1')).toBe('https://api.openai.com/v1')
    expect(normalizeLlmBaseUrl('http://127.0.0.1:11434/v1/')).toBe('http://127.0.0.1:11434/v1')
    expect(normalizeLlmBaseUrl('ftp://api.example.com/v1')).toBeNull()
    expect(normalizeLlmBaseUrl('https://user:pass@api.example.com/v1')).toBeNull()
    expect(normalizeLlmBaseUrl('https://api.example.com/v1?x=1')).toBeNull()
    expect(normalizeLlmBaseUrl('   ')).toBeNull()
    expect(llmChatCompletionsUrl('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1/chat/completions')
    expect(llmChatCompletionsUrl('https://api.openai.com/v1/chat/completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    )
    expect(llmChatCompletionsUrl('not a url ::')).toBeNull()
  })

  it('buildChatRequest：默认不带 response_format，带 apiKey 才拼 Bearer，非法输入抛可读错误', () => {
    const req = buildChatRequest({
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: '你是导演' },
        { role: 'user', content: '拆三镜' },
      ],
    })
    expect(req.url).toBe('https://api.openai.com/v1/chat/completions')
    expect(req.headers.authorization).toBeUndefined()
    expect(req.headers['content-type']).toBe('application/json')
    const body = JSON.parse(req.body) as Record<string, unknown>
    expect(body.model).toBe('gpt-4o-mini')
    expect(body.temperature).toBe(0.4)
    expect(body.response_format).toBeUndefined()
    expect(body.messages).toHaveLength(2)

    const withKey = buildChatRequest({
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
      apiKey: 'sk-test-secret',
      jsonMode: true,
      temperature: 9,
    })
    expect(withKey.headers.authorization).toBe('Bearer sk-test-secret')
    const keyBody = JSON.parse(withKey.body) as Record<string, unknown>
    expect(keyBody.response_format).toEqual({ type: 'json_object' })
    expect(keyBody.temperature).toBe(2)

    const expectConfigError = (fn: () => unknown, includes: string) => {
      try {
        fn()
        throw new Error('expected throw')
      } catch (e) {
        expect(e).toBeInstanceOf(LlmPlanError)
        expect((e as LlmPlanError).code).toBe('config')
        expect((e as LlmPlanError).message).toContain(includes)
      }
    }
    expectConfigError(
      () => buildChatRequest({ baseUrl: 'ftp://x', model: 'm', messages: [{ role: 'user', content: 'x' }] }),
      'http(s)',
    )
    expectConfigError(
      () => buildChatRequest({ baseUrl: 'https://x/v1', model: ' ', messages: [{ role: 'user', content: 'x' }] }),
      '模型名称',
    )
    expectConfigError(() => buildChatRequest({ baseUrl: 'https://x/v1', model: 'm', messages: [] }), '请求消息')
    expectConfigError(
      () =>
        buildChatRequest({
          baseUrl: 'https://x/v1',
          model: 'm',
          messages: [{ role: 'user', content: 'x' }],
          apiKey: 'line1\nline2',
        }),
      'API Key',
    )
  })

  it('parseLlmConfig：坏值回退默认、超时夹紧、baseUrl 归一', () => {
    expect(parseLlmConfig(null)).toEqual({
      baseUrl: DEFAULT_LLM_BASE_URL,
      model: DEFAULT_LLM_MODEL,
      timeoutMs: DEFAULT_LLM_TIMEOUT_MS,
    })
    expect(parseLlmConfig('bad')).toEqual({
      baseUrl: DEFAULT_LLM_BASE_URL,
      model: DEFAULT_LLM_MODEL,
      timeoutMs: DEFAULT_LLM_TIMEOUT_MS,
    })
    expect(parseLlmConfig({ baseUrl: 'https://example.com/v1/', model: '  qwen-plus  ', timeoutMs: 1 })).toEqual({
      baseUrl: 'https://example.com/v1',
      model: 'qwen-plus',
      timeoutMs: 5_000,
    })
    expect(parseLlmConfig({ baseUrl: 'https://example.com/v1', timeoutMs: 9_999_999 }).timeoutMs).toBe(180_000)
  })
})

describe('LLM 规划纯逻辑：中文提示词与响应解析', () => {
  it('buildPlanPrompt 包含项目设定、已有镜头、补充要求与严格 JSON schema 约束', () => {
    const p = buildPlanPrompt({
      project,
      shots: [priorShot],
      brief: '突出雨夜霓虹',
      context: '主角名叫阿明，怀表里有母亲照片',
    })
    for (const kw of ['JSON', 'shots', 'durationSec', 'camera', 'action', 'prompt', 'negative', '24']) {
      expect(p.system).toContain(kw)
    }
    for (const kw of [
      '雨夜归途',
      '外卖员在暴雨夜找回丢失的怀表',
      '30 秒',
      '16:9',
      '冷色 noir 胶片颗粒',
      '短发青年',
      '雨中城市天际线',
      '突出雨夜霓虹',
      '怀表里有母亲照片',
    ]) {
      expect(p.user).toContain(kw)
    }
  })

  it('parseChatCompletion：读取 choices[0].message.content（字符串/分块）并拒绝坏形状', () => {
    const ok = parseChatCompletion({
      choices: [{ message: { content: '  {"ok":true}  ' } }],
      model: ' m1 ',
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    })
    expect(ok).toEqual({
      content: '{"ok":true}',
      model: 'm1',
      usage: { promptTokens: 3, completionTokens: 4 },
    })
    const parts = parseChatCompletion({
      choices: [
        {
          message: {
            content: [
              { type: 'text', text: 'a' },
              { type: 'text', text: 'b' },
            ],
          },
        },
      ],
    })
    expect(parts.content).toBe('ab')
    for (const bad of [
      null,
      [],
      {},
      { choices: [] },
      { choices: [{}] },
      { choices: [{ message: {} }] },
      { choices: [{ message: { content: '   ' } }] },
    ]) {
      try {
        parseChatCompletion(bad)
        throw new Error('expected throw')
      } catch (e) {
        expect(e).toBeInstanceOf(LlmPlanError)
        expect((e as LlmPlanError).code).toBe('parse')
        expect((e as LlmPlanError).message.length).toBeGreaterThan(0)
      }
    }
  })

  it('parsePlanResponse：容忍代码块/前后说明，映射到 Shot 草稿并忽略未知字段', () => {
    const text = `这是计划：\n\`\`\`json\n${planJson}\n\`\`\`\n请查收。`
    const draft = parsePlanResponse(text)
    expect(draft.truncated).toBe(false)
    expect(draft.warnings).toEqual([])
    expect(draft.shots).toHaveLength(2)
    expect(draft.shots[0]).toEqual({
      title: '雨夜开场',
      durationSec: 5,
      camera: '中景，缓慢推近',
      action: '外卖员推门走进暴雨街道',
      dialogue: '今晚必须找到它。',
      prompt: '雨夜霓虹街道，穿黄色雨衣的短发青年推门而出，镜头缓慢推近，冷色胶片颗粒',
      negative: '低清晰度，多余手指',
    })
    expect(draft.shots[1].title).toBe('天桥回望')
    expect('junk' in draft.shots[0]).toBe(false)
  })

  it('parsePlanResponse：兼容 steps 别名、action 回退、时长夹紧、可选 planSteps 映射', () => {
    const draft = parsePlanResponse(
      JSON.stringify({
        steps: [
          { action: '只有动作描述', durationSec: 999 },
          { prompt: '只有提示词', durationSec: '8' },
          { title: '空镜头' },
          'not-an-object',
        ],
        planSteps: [
          { title: '生成关键帧', kind: 'skill', skill: 'keyframes.generate', scope: 'missing' },
          { title: '审核关键帧', kind: 'checkpoint' },
          { title: '坏技能', kind: 'skill', skill: 'evil.skill' },
        ],
      }),
    )
    expect(draft.shots).toHaveLength(2)
    expect(draft.shots[0]).toMatchObject({
      title: '镜头 1',
      durationSec: 60,
      action: '只有动作描述',
      prompt: '只有动作描述',
    })
    expect(draft.shots[1]).toMatchObject({
      title: '镜头 2',
      durationSec: 8,
      prompt: '只有提示词',
      action: '只有提示词',
    })
    expect(draft.warnings.some((w) => w.includes('已忽略'))).toBe(true)
    expect(draft.steps).toEqual([
      { id: 'step_1', kind: 'skill', skill: 'keyframes.generate', title: '生成关键帧', scope: 'missing' },
      { id: 'chk_2', kind: 'checkpoint', title: '审核关键帧' },
    ])
    // 时长边界
    const bounded = parsePlanResponse(JSON.stringify({ shots: [{ prompt: 'p', durationSec: 0 }, { prompt: 'p2' }] }))
    expect(bounded.shots[0].durationSec).toBe(1)
    expect(bounded.shots[1].durationSec).toBe(5)
  })

  it('parsePlanResponse：非法 JSON / 缺 shots / 全部无效都给出可读中文错误', () => {
    const cases: [string, string][] = [
      ['不是 JSON', '不是合法 JSON'],
      ['{', '不是合法 JSON'],
      ['{"shots": "not-array"}', '缺少 shots'],
      ['{"shots": [{"title":"x"}, 3]}', '没有返回可用的分镜'],
      ['{}', '缺少 shots'],
    ]
    for (const [text, hint] of cases) {
      try {
        parsePlanResponse(text)
        throw new Error('expected throw')
      } catch (e) {
        expect(e).toBeInstanceOf(LlmPlanError)
        expect((e as LlmPlanError).code).toBe('parse')
        expect((e as LlmPlanError).message).toContain(hint)
      }
    }
  })

  it('parsePlanResponse：镜头数量与字段长度按上限截断并给出提示', () => {
    const many = { shots: Array.from({ length: MAX_LLM_PLAN_SHOTS + 6 }, (_, i) => ({ prompt: `p${i}` })) }
    const capped = parsePlanResponse(JSON.stringify(many))
    expect(capped.shots).toHaveLength(MAX_LLM_PLAN_SHOTS)
    expect(capped.truncated).toBe(true)
    expect(capped.warnings.some((w) => w.includes('超过'))).toBe(true)

    const longPrompt = '雨'.repeat(5000)
    const clipped = parsePlanResponse(JSON.stringify({ shots: [{ prompt: longPrompt, negative: 'n'.repeat(1500) }] }))
    expect(clipped.shots[0].prompt).toHaveLength(4000)
    expect(clipped.shots[0].negative).toHaveLength(1000)
    expect(clipped.truncated).toBe(true)

    const huge = 'x'.repeat(MAX_LLM_RESPONSE_CHARS + 1)
    expect(() => parsePlanResponse(huge)).toThrowError(/过长/)
  })
})

describe('LLM 客户端：统一 httpFetch、鉴权引用、超时/取消与错误分类', () => {
  it('apiKey 路径拼 Authorization；vault authRefs 路径不出现 Authorization/明文', async () => {
    const captured: Captured[] = []
    const fetch = jsonFetch(200, okChatBody('{"shots":[{"prompt":"p"}]}'), captured)
    const base = {
      baseUrl: 'https://api.openai.com/v1/',
      model: 'gpt-4o-mini',
      prompt: '拆三镜',
      system: '你是导演',
    } as const
    const r1 = await callLlmChat({ ...base, apiKey: 'sk-inline-secret' }, { fetch })
    expect(r1.content).toBe('{"shots":[{"prompt":"p"}]}')
    expect(r1.model).toBe('gpt-4o-mini')
    expect(r1.usage).toEqual({ promptTokens: 10, completionTokens: 20 })
    expect(captured[0].url).toBe('https://api.openai.com/v1/chat/completions')
    expect(captured[0].init?.method).toBe('POST')
    expect((captured[0].init?.headers as Record<string, string>).authorization).toBe('Bearer sk-inline-secret')
    expect(captured[0].init?.authRefs).toBeUndefined()
    const body = JSON.parse(String(captured[0].init?.body)) as { messages: { role: string; content: string }[] }
    expect(body.messages.map((m) => m.role)).toEqual(['system', 'user'])

    captured.length = 0
    await callLlmChat({ ...base, authRefs: [LLM_API_KEY_REF] }, { fetch })
    expect(captured[0].init?.authRefs).toEqual([LLM_API_KEY_REF])
    const headers = captured[0].init?.headers as Record<string, string>
    expect(headers.authorization).toBeUndefined()
    expect(String(captured[0].init?.body)).not.toContain('sk-')
  })

  it('同时给 apiKey 与 authRefs、空提示词、非法地址均拒绝且不发请求', async () => {
    let called = 0
    const fetch: FetchLike = async () => {
      called++
      return new Response('{}')
    }
    const base = { baseUrl: 'https://api.openai.com/v1', model: 'm', prompt: 'p' }
    await expect(callLlmChat({ ...base, apiKey: 'k', authRefs: [LLM_API_KEY_REF] }, { fetch })).rejects.toMatchObject({
      code: 'config',
    })
    await expect(callLlmChat({ ...base, prompt: '  ' }, { fetch })).rejects.toMatchObject({ code: 'config' })
    await expect(callLlmChat({ ...base, baseUrl: 'ftp://x' }, { fetch })).rejects.toMatchObject({ code: 'config' })
    expect(called).toBe(0)
  })

  it('错误分类可读：401/403 鉴权、404 地址、429 限流、5xx 不可用、400 脱敏密钥、非 JSON/缺字段', async () => {
    const base = { baseUrl: 'https://api.example.com/v1', model: 'm', prompt: 'p' }
    const check = async (status: number, body: unknown, code: string, includes: string, leaks?: string) => {
      try {
        await callLlmChat({ ...base, apiKey: leaks }, { fetch: jsonFetch(status, body) })
        throw new Error('expected throw')
      } catch (e) {
        expect(e).toBeInstanceOf(LlmPlanError)
        const err = e as LlmPlanError
        expect(err.code).toBe(code)
        expect(err.status).toBe(status)
        expect(err.message).toContain(includes)
        if (leaks) expect(err.message).not.toContain(leaks)
      }
    }
    await check(401, { error: { message: 'bad key' } }, 'auth', '鉴权失败')
    await check(403, 'nope', 'auth', '鉴权失败')
    await check(404, 'not found', 'http', 'Base URL')
    await check(429, { error: { message: 'slow down' } }, 'rate_limit', '429')
    await check(503, 'down', 'http', '暂时不可用')
    await check(
      400,
      { error: { message: 'invalid key sk-secret-echo' } },
      'http',
      '模型服务拒绝了请求（400）',
      'sk-secret-echo',
    )
    // 400 的错误详情中的密钥被脱敏为 ***
    try {
      await callLlmChat(
        { ...base, apiKey: 'sk-secret-echo' },
        { fetch: jsonFetch(400, { error: { message: 'bad sk-secret-echo' } }) },
      )
    } catch (e) {
      expect((e as LlmPlanError).message).toContain('***')
    }
    // 200 但非 JSON / 缺 choices
    await expect(callLlmChat(base, { fetch: jsonFetch(200, 'not json') })).rejects.toMatchObject({
      code: 'parse',
      status: undefined,
    })
    await expect(callLlmChat(base, { fetch: jsonFetch(200, { choices: [] }) })).rejects.toMatchObject({
      code: 'parse',
    })
  })

  it('响应超过 1MB 上限时报错 response_too_large', async () => {
    const big = 'x'.repeat(MAX_LLM_REPLY_BYTES + 16)
    await expect(
      callLlmChat({ baseUrl: 'https://api.example.com/v1', model: 'm', prompt: 'p' }, { fetch: jsonFetch(200, big) }),
    ).rejects.toMatchObject({ code: 'response_too_large' })
  })

  it('超时与外部取消可区分，网络错误信息脱敏密钥', async () => {
    const base = { baseUrl: 'https://api.example.com/v1', model: 'm', prompt: 'p' }
    // 超时（客户端把过小 timeoutMs 夹到 100ms）
    await expect(callLlmChat({ ...base, timeoutMs: 20 }, { fetch: hangingFetch })).rejects.toMatchObject({
      code: 'timeout',
    })

    // 外部取消
    const ctrl = new AbortController()
    const p = callLlmChat({ ...base, signal: ctrl.signal }, { fetch: hangingFetch })
    setTimeout(() => ctrl.abort(), 20)
    await expect(p).rejects.toMatchObject({ code: 'canceled' })

    // 已取消的 signal 不发请求
    let called = 0
    const aborted = new AbortController()
    aborted.abort()
    await expect(
      callLlmChat(
        { ...base, signal: aborted.signal },
        {
          fetch: async () => {
            called++
            return new Response('{}')
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'canceled' })
    expect(called).toBe(0)

    // 网络错误不泄漏密钥
    const failing: FetchLike = async () => {
      throw new TypeError('fetch failed for sk-net-secret')
    }
    try {
      await callLlmChat({ ...base, apiKey: 'sk-net-secret' }, { fetch: failing })
      throw new Error('expected throw')
    } catch (e) {
      expect(e).toBeInstanceOf(LlmPlanError)
      expect((e as LlmPlanError).code).toBe('network')
      expect((e as LlmPlanError).message).toContain('网络请求失败')
      expect((e as LlmPlanError).message).not.toContain('sk-net-secret')
    }
  })

  it('generateLlmPlan 串联 Chat 调用与响应解析', async () => {
    const fetch = jsonFetch(200, okChatBody(`\`\`\`json\n${planJson}\n\`\`\``))
    const res = await generateLlmPlan(
      { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', prompt: '拆镜' },
      { fetch },
    )
    expect(res.draft.shots).toHaveLength(2)
    expect(res.draft.shots[0].title).toBe('雨夜开场')
    expect(res.model).toBe('gpt-4o-mini')
  })
})

describe('LLM 领域动作：vault 凭据保管与不落盘明文', () => {
  it('vault 路径：Key 写入 bearer + baseUrl 来源，设置与整库均无明文；留空保持、清除删除', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    const saved = await saveLlmSettings(
      { baseUrl: 'https://api.openai.com/v1/', model: 'gpt-4o-mini', timeoutMs: 30_000, apiKey: 'sk-vault-secret' },
      deps,
    )
    expect(vault.calls[0]).toEqual(['set', LLM_API_KEY_REF, 'sk-vault-secret', 'bearer', 'https://api.openai.com:443'])
    expect(saved.config).toEqual({
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      timeoutMs: 30_000,
    })
    expect(saved).toMatchObject({ vault: true, keySaved: true, keyBroken: false, hasSessionKey: false })
    expect('apiKey' in saved).toBe(false)
    const rawSetting = JSON.stringify((await db.settings.get('studio:llm-plan'))?.value ?? null)
    const rawAll = JSON.stringify(await db.settings.toArray())
    expect(rawSetting).not.toContain('sk-vault-secret')
    expect(rawAll).not.toContain('sk-vault-secret')
    expect(rawSetting).toContain('api.openai.com/v1')

    // 留空保存：保持原条目，不重复写入
    const beforeCalls = vault.calls.length
    const kept = await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'm2' }, deps)
    expect(vault.entries.has(LLM_API_KEY_REF)).toBe(true)
    expect(vault.calls.length).toBe(beforeCalls)
    expect(kept.keySaved).toBe(true)
    expect(kept.config.model).toBe('m2')

    // 显式清除
    const cleared = await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'm2', clearKey: true }, deps)
    expect(vault.entries.has(LLM_API_KEY_REF)).toBe(false)
    expect(cleared.keySaved).toBe(false)
  })

  it('vault 路径：切换 baseUrl 主机且未输入新 Key 时删除旧绑定（fail-closed）', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'm', apiKey: 'sk-old-host' }, deps)
    expect(vault.entries.has(LLM_API_KEY_REF)).toBe(true)
    const moved = await saveLlmSettings({ baseUrl: 'https://llm.example.com/v1', model: 'm' }, deps)
    expect(vault.entries.has(LLM_API_KEY_REF)).toBe(false)
    expect(moved.keySaved).toBe(false)
    expect(vault.calls.some((c) => c[0] === 'remove' && c[1] === LLM_API_KEY_REF)).toBe(true)
  })

  it('vault 路径：损坏条目 keySaved=false / keyBroken=true', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'm', apiKey: 'sk-broken' }, deps)
    vault.entries.set(LLM_API_KEY_REF, {
      id: LLM_API_KEY_REF,
      mode: 'bearer',
      origin: 'https://api.openai.com:443',
      updatedAt: 1,
      broken: true,
    })
    const state = await loadLlmSettings(deps)
    expect(state).toMatchObject({ vault: true, keySaved: false, keyBroken: true })
  })

  it('浏览器/非 vault 路径：Key 不写库，只在会话内存；换主机或清除即失效', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: false, ops: vault.ops }
    const saved = await saveLlmSettings(
      { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-browser-secret' },
      deps,
    )
    expect(saved).toMatchObject({ vault: false, keySaved: false, hasSessionKey: true })
    expect(vault.calls).toHaveLength(0)
    expect(JSON.stringify(await db.settings.toArray())).not.toContain('sk-browser-secret')

    // 同来源留空保持
    const kept = await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'm2' }, deps)
    expect(kept.hasSessionKey).toBe(true)

    // 换主机且未输入新 Key：旧会话 Key 清理
    const moved = await saveLlmSettings({ baseUrl: 'https://other.example.com/v1', model: 'm2' }, deps)
    expect(moved.hasSessionKey).toBe(false)

    // 清除
    await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'm', apiKey: 'sk-2' }, deps)
    expect((await loadLlmSettings(deps)).hasSessionKey).toBe(true)
    const cleared = await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'm', clearKey: true }, deps)
    expect(cleared.hasSessionKey).toBe(false)
  })

  it('保存输入校验：非法 URL/空模型/换行 Key 均报可读错误且不写库', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await expect(saveLlmSettings({ baseUrl: 'ftp://x', model: 'm' }, deps)).rejects.toMatchObject({ code: 'config' })
    await expect(saveLlmSettings({ baseUrl: 'https://x/v1', model: '  ' }, deps)).rejects.toMatchObject({
      code: 'config',
    })
    await expect(saveLlmSettings({ baseUrl: 'https://x/v1', model: 'm', apiKey: 'a\nb' }, deps)).rejects.toMatchObject({
      code: 'config',
    })
    expect(await db.settings.count()).toBe(0)
    expect(vault.entries.size).toBe(0)
  })
})

describe('LLM 领域动作：生成与写入项目闭环', () => {
  it('vault 生成：使用 authRefs 且请求头无明文 Key；新输入 Key 先入 vault 再走引用', async () => {
    await seedProject()
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-vault-gen' }, deps)
    const captured: Captured[] = []
    const fetch = jsonFetch(200, okChatBody(planJson), captured)
    const res = await generateLlmPlanDraft('prj_llm', { brief: '突出雨夜霓虹' }, { vault: deps, chat: { fetch } })
    expect(res.draft.shots).toHaveLength(2)
    const init = captured[0].init
    expect(init?.authRefs).toEqual([LLM_API_KEY_REF])
    expect((init?.headers as Record<string, string>).authorization).toBeUndefined()
    const req = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }
    expect(req.messages[0].role).toBe('system')
    expect(req.messages[1].content).toContain('雨夜归途')
    expect(req.messages[1].content).toContain('突出雨夜霓虹')

    // 尚未保存 Key 时传入新 Key：先写入 vault，再用 authRefs（前端头仍无明文）
    const vault2 = makeFakeVault()
    const deps2 = { useVault: true, ops: vault2.ops }
    await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }, deps2)
    const captured2: Captured[] = []
    await generateLlmPlanDraft(
      'prj_llm',
      { apiKey: 'sk-typed-new' },
      { vault: deps2, chat: { fetch: jsonFetch(200, okChatBody(planJson), captured2) } },
    )
    expect(vault2.entries.has(LLM_API_KEY_REF)).toBe(true)
    expect(vault2.calls.some((c) => c[0] === 'set' && c[2] === 'sk-typed-new' && c[3] === 'bearer')).toBe(true)
    expect(captured2[0].init?.authRefs).toEqual([LLM_API_KEY_REF])
    expect((captured2[0].init?.headers as Record<string, string>).authorization).toBeUndefined()
  })

  it('vault 生成：损坏条目且未重输 Key 时拒绝请求', async () => {
    await seedProject()
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'm', apiKey: 'sk-b' }, deps)
    vault.entries.set(LLM_API_KEY_REF, {
      id: LLM_API_KEY_REF,
      mode: 'bearer',
      origin: 'https://api.openai.com:443',
      updatedAt: 1,
      broken: true,
    })
    let called = 0
    await expect(
      generateLlmPlanDraft(
        'prj_llm',
        {},
        {
          vault: deps,
          chat: {
            fetch: async () => {
              called++
              return new Response('{}')
            },
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'config' })
    expect(called).toBe(0)
  })

  it('非 vault 生成：会话内存/输入框 Key 拼 Bearer，不写库', async () => {
    await seedProject()
    const vault = makeFakeVault()
    const deps = { useVault: false, ops: vault.ops }
    await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-session' }, deps)
    const captured: Captured[] = []
    await generateLlmPlanDraft(
      'prj_llm',
      { context: '主角叫阿明' },
      { vault: deps, chat: { fetch: jsonFetch(200, okChatBody(planJson), captured) } },
    )
    const init = captured[0].init
    expect(init?.authRefs).toBeUndefined()
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer sk-session')
    const req = JSON.parse(String(init?.body)) as { messages: { content: string }[] }
    expect(req.messages[1].content).toContain('主角叫阿明')
    expect(JSON.stringify(await db.settings.toArray())).not.toContain('sk-session')

    // 输入框新 Key 优先
    const captured2: Captured[] = []
    await generateLlmPlanDraft(
      'prj_llm',
      { apiKey: 'sk-typed-inline' },
      { vault: deps, chat: { fetch: jsonFetch(200, okChatBody(planJson), captured2) } },
    )
    expect((captured2[0].init?.headers as Record<string, string>).authorization).toBe('Bearer sk-typed-inline')
  })

  it('生成前取消信号透传并拒绝，不发送请求', async () => {
    await seedProject()
    const deps = { useVault: false, ops: makeFakeVault().ops }
    await saveLlmSettings({ baseUrl: 'https://api.openai.com/v1', model: 'm' }, deps)
    const ctrl = new AbortController()
    ctrl.abort()
    let called = 0
    await expect(
      generateLlmPlanDraft(
        'prj_llm',
        { signal: ctrl.signal },
        {
          vault: deps,
          chat: {
            fetch: async () => {
              called++
              return new Response('{}')
            },
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'canceled' })
    expect(called).toBe(0)
  })

  it('applyLlmPlanDraft：追加镜头写入现有表，按草稿更新 Agent 计划；可关闭步骤更新', async () => {
    await seedProject('prj_apply')
    const draft = parsePlanResponse(
      JSON.stringify({
        shots: [
          { title: '一', prompt: 'p1', action: 'a1', camera: 'c1', durationSec: 5, dialogue: 'd1', negative: 'n1' },
          { title: '二', prompt: 'p2', action: 'a2', durationSec: 7 },
        ],
        planSteps: [
          { title: '生成关键帧', kind: 'skill', skill: 'keyframes.generate', scope: 'missing' },
          { title: '审核', kind: 'checkpoint' },
        ],
      }),
    )
    const res1 = await applyLlmPlanDraft('prj_apply', draft, { applySteps: true })
    expect(res1).toEqual({ shotsAdded: 2, stepsUpdated: true })
    const shots = await db.shots.where('projectId').equals('prj_apply').sortBy('order')
    expect(shots.map((s) => [s.order, s.action, s.prompt, s.durationSec])).toEqual([
      [0, 'a1', 'p1', 5],
      [1, 'a2', 'p2', 7],
    ])
    expect(shots[0]).toMatchObject({ camera: 'c1', dialogue: 'd1', negative: 'n1', status: 'draft' })
    const plan = await db.plans.get(planIdFor('prj_apply'))
    expect(plan?.steps.map((s) => s.title)).toEqual(['生成关键帧', '审核'])

    // 再追加并关闭步骤更新：原有计划不变、镜头追加到末尾
    const res2 = await applyLlmPlanDraft(
      'prj_apply',
      parsePlanResponse(
        JSON.stringify({
          shots: [{ prompt: 'p3' }],
          planSteps: [{ title: '快照', kind: 'skill', skill: 'project.snapshot' }],
        }),
      ),
      { applySteps: false },
    )
    expect(res2).toEqual({ shotsAdded: 1, stepsUpdated: false })
    const shots2 = await db.shots.where('projectId').equals('prj_apply').sortBy('order')
    expect(shots2.map((s) => s.prompt)).toEqual(['p1', 'p2', 'p3'])
    expect((await db.plans.get(planIdFor('prj_apply')))?.steps.map((s) => s.title)).toEqual(['生成关键帧', '审核'])

    // 计划步骤无效时拒绝且不写镜头
    const invalid = {
      ...draft,
      steps: [{ id: 'x', kind: 'skill', skill: 'keyframes.generate', title: '缺范围' }],
    } as typeof draft
    await expect(applyLlmPlanDraft('prj_apply', invalid, { applySteps: true })).rejects.toThrow(/计划步骤无效/)
    const after = await db.shots.where('projectId').equals('prj_apply').count()
    expect(after).toBe(3)

    // 空镜头拒绝
    await expect(
      applyLlmPlanDraft('prj_apply', { shots: [], steps: [], warnings: [], truncated: false }),
    ).rejects.toThrow(/没有可写入的镜头/)
  })
})
