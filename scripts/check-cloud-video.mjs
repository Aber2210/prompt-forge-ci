/**
 * 云端视频异步代理桥接检查（自动纳入 npm run check，独立运行 < 10s）。
 *
 * 结构：
 *   - 纯逻辑断言：bridge/cloud-video/lib.mjs（URL / id 白名单 / size & seconds 映射 / prompt / 校验 /
 *     载荷 / 上游状态解析 / 错误脱敏 / MIME 魔数 / 计费提取 / 配置默认值 / Provider 预设）；
 *   - 端到端：本进程起 mock OpenAI 兼容 /videos 上游 HTTP server，in-process 创建真实桥接
 *     （createCloudVideoServer + 随机端口 0），通过真实 HTTP/fetch 覆盖：
 *     鉴权 401、Origin/CORS、/health、提交 pending（含同源 cancelUrl）、幂等（顺序/并发/错误）、
 *     轮询 pending→done、资产下载与 MIME、立即 done、超限、上游失败脱敏、上游 429/5xx/4xx 映射、
 *     非法响应、body 413 / 非法 JSON / 校验 400、404/405、超时、客户端取消、
 *     取消端点（POST /promptforge/jobs/:jobId/cancel → 上游 DELETE /videos/:id、幂等、done/error 不删资产、
 *     上游 404/5xx/4xx 映射与脱敏、鉴权/Origin/405/404、maxPending 释放与 maxJobs 淘汰）、
 *     并发/任务数上限与 LRU 淘汰、TTL 过期、CLI --check 与缺少 API key 启动失败。
 *
 * 用法：node --experimental-strip-types scripts/check-cloud-video.mjs
 */
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import {
  CAPABILITIES,
  DEFAULT_ALLOWED_SECONDS,
  DEFAULT_MODEL,
  MAX_BODY_BYTES,
  MAX_PROMPT_CHARS,
  MAX_VIDEO_BYTES_HARD_LIMIT,
  aspectToVideoSize,
  bridgeHttpStatusForUpstream,
  buildPrompt,
  buildUpstreamPayload,
  extractUpstreamCost,
  isSafeUpstreamId,
  mapUpstreamError,
  mimeFromVideoBytes,
  normalizeBaseUrl,
  parseAllowedSeconds,
  parseUpstreamVideo,
  parseVideoSize,
  pickVideoSeconds,
  sanitizeText,
  validateGenerateRequest,
  videoContentUrl,
  videoStatusUrl,
  videosUrl,
} from '../bridge/cloud-video/lib.mjs'
import { configFromEnv, createCloudVideoServer, defaultConfig } from '../bridge/cloud-video/server.mjs'
import { PROVIDER_PRESETS } from '../src/lib/providerpresets.ts'
import { createChecker } from './_harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_ENTRY = path.join(ROOT, 'bridge', 'cloud-video', 'server.mjs')
const { check, summary } = createChecker()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TOKEN = 'pf-test-video-token'
const API_KEY = 'sk-test-video-secret-123456'
const MODEL = 'sora-mock-1'
const MAX_VIDEO_BYTES = 2048

const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('isomiso2avc1mp41', 'ascii'),
  Buffer.alloc(32, 0x11),
])
const WEBM_BYTES = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(24, 0x22)])
const QT_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x14]),
  Buffer.from('ftypqt  ', 'ascii'),
  Buffer.alloc(12),
])
const BIG_BYTES = Buffer.concat([MP4_BYTES, Buffer.alloc(4096, 0x44)])

function makeReq(over = {}) {
  return {
    format: 'prompt-forge-generation-request',
    version: 1,
    requestId: over.requestId || `run_${Math.random().toString(36).slice(2, 8)}`,
    kind: over.kind || 'clip',
    project: { id: 'p1', title: 'T', logline: '', style: 'noir', aspect: '16:9', ...(over.project || {}) },
    shot: {
      id: 's1',
      index: 1,
      durationSec: 8,
      camera: '中景',
      action: 'walk',
      prompt: 'a cat',
      negative: 'blur',
      ...(over.shot || {}),
    },
    assets: over.assets || [],
  }
}

/* ---------------- 纯逻辑 ---------------- */

check(
  'lib：base URL 归一化与 /videos URL 构造（去尾斜杠 / 不重复拼接）',
  normalizeBaseUrl(' https://api.openai.com/v1/ ') === 'https://api.openai.com/v1' &&
    normalizeBaseUrl('https://api.openai.com/v1///') === 'https://api.openai.com/v1' &&
    normalizeBaseUrl('ftp://x/v1') === null &&
    normalizeBaseUrl('https://u:p@x/v1') === null &&
    normalizeBaseUrl('') === null &&
    videosUrl('https://api.openai.com/v1') === 'https://api.openai.com/v1/videos' &&
    videosUrl('https://proxy.example.com/openai/v1/') === 'https://proxy.example.com/openai/v1/videos' &&
    videosUrl('https://x/v1/videos') === 'https://x/v1/videos',
)

check(
  'lib：上游 id 白名单（状态/内容 URL 与拒绝路径注入）',
  (() => {
    const base = 'https://api.openai.com/v1'
    const ok =
      isSafeUpstreamId('video_abc-123') &&
      isSafeUpstreamId('vid.1') &&
      !isSafeUpstreamId('../x') &&
      !isSafeUpstreamId('a/b') &&
      !isSafeUpstreamId('..') &&
      !isSafeUpstreamId('a b') &&
      !isSafeUpstreamId('') &&
      !isSafeUpstreamId('a'.repeat(129)) &&
      videoStatusUrl(base, 'video_abc-123') === `${base}/videos/video_abc-123` &&
      videoContentUrl(`${base}/`, 'vid_1') === `${base}/videos/vid_1/content`
    let threw = false
    try {
      videoStatusUrl(base, '../x')
    } catch {
      threw = true
    }
    let threw2 = false
    try {
      videoContentUrl(base, 'a/b')
    } catch {
      threw2 = true
    }
    return ok && threw && threw2
  })(),
)

check(
  'lib：宽高比 → 参考 size（横 / 纵 / 方 / 未知 / 显式 width-height 优先 / 校验）',
  aspectToVideoSize('16:9') === '1280x720' &&
    aspectToVideoSize('9:16') === '720x1280' &&
    aspectToVideoSize('1:1') === '720x720' &&
    aspectToVideoSize('4:3') === '1280x720' &&
    aspectToVideoSize('3:4') === '720x1280' &&
    aspectToVideoSize('unknown') === '1280x720' &&
    aspectToVideoSize('16:9', { width: 720, height: 1280 }) === '720x1280' &&
    aspectToVideoSize('9:16', { width: 1920, height: 1080 }) === '1280x720' &&
    parseVideoSize('1280x720') === '1280x720' &&
    parseVideoSize('big') === null &&
    parseVideoSize('1280x99999') === null,
)

check(
  'lib：秒数映射（最近值 / 等距取小 / 缺省 8 / 允许列表覆盖 / 字符串输出）',
  (() => {
    const s = (durationSec, extra = {}) => pickVideoSeconds({ shot: { durationSec, ...extra } })
    return (
      s(5) === '4' &&
      s(6) === '4' &&
      s(7) === '8' &&
      s(10) === '8' &&
      s(12) === '12' &&
      s(30) === '12' &&
      pickVideoSeconds({ shot: {} }) === '8' &&
      pickVideoSeconds({ shot: { durationSec: 0, params: { seconds: 11 } } }) === '12' &&
      pickVideoSeconds({ shot: { durationSec: 7 } }, { allowedSeconds: ['5', '10'] }) === '5' &&
      pickVideoSeconds({ shot: { durationSec: 8 } }, { allowedSeconds: ['5', '10'] }) === '10' &&
      pickVideoSeconds({ shot: {} }, { allowedSeconds: ['5', '10'] }) === '10' &&
      typeof s(8) === 'string' &&
      parseAllowedSeconds('4, 8,12').join(',') === '4,8,12' &&
      parseAllowedSeconds('').join(',') === DEFAULT_ALLOWED_SECONDS.join(',') &&
      (() => {
        let threw = 0
        for (const bad of ['abc', '0', '4,x']) {
          try {
            parseAllowedSeconds(bad)
          } catch {
            threw++
          }
        }
        return threw === 3
      })()
    )
  })(),
)

check(
  'lib：prompt 拼接风格前缀与负向词（已带风格不重复 / prompt 空时回退 action）',
  buildPrompt({ project: { style: 'noir' }, shot: { prompt: 'a cat', negative: 'blur' } }) ===
    'noir. a cat\n\nNegative prompt: blur' &&
    buildPrompt({ project: { style: 'noir' }, shot: { prompt: 'noir. a cat' } }) === 'noir. a cat' &&
    buildPrompt({ shot: { action: 'walk' } }) === 'walk' &&
    buildPrompt({ project: { style: 'noir' }, shot: { prompt: '', action: 'walk' } }) === 'noir. walk',
)

check(
  'lib：校验仅 clip（keyframe 明确拒绝 / format & version / 缺 prompt / 超长）',
  (() => {
    const k = validateGenerateRequest(makeReq({ kind: 'keyframe' }))
    return (
      CAPABILITIES.join(',') === 'clip' &&
      MAX_BODY_BYTES === 1024 * 1024 &&
      k.includes('仅支持片段') &&
      k.includes('不支持关键帧') &&
      validateGenerateRequest(makeReq({ kind: 'other' })).includes('kind') &&
      validateGenerateRequest({ ...makeReq(), format: 'other' }).includes('format') &&
      validateGenerateRequest({ ...makeReq(), version: 2 }).includes('version') &&
      validateGenerateRequest(makeReq({ shot: { prompt: '', action: 'walk' } })) === '' &&
      validateGenerateRequest(makeReq({ shot: { prompt: '   ', action: '' } })).includes('prompt') &&
      validateGenerateRequest(
        makeReq({ project: { style: '' }, shot: { prompt: 'a'.repeat(MAX_PROMPT_CHARS + 1), negative: '' } }),
      ).includes(String(MAX_PROMPT_CHARS)) &&
      validateGenerateRequest(
        makeReq({ project: { style: '' }, shot: { prompt: 'a'.repeat(MAX_PROMPT_CHARS), negative: '' } }),
      ) === '' &&
      validateGenerateRequest(null).includes('对象') &&
      validateGenerateRequest({ ...makeReq(), shot: null }).includes('shot')
    )
  })(),
)

check(
  'lib：上游载荷 { model, prompt, size, seconds }（字符串秒数 / env 覆盖参数）',
  (() => {
    const base = buildUpstreamPayload(makeReq(), {})
    const withOpts = buildUpstreamPayload(makeReq({ shot: { durationSec: 9 } }), {
      model: 'my-video-model',
      size: '640x360',
      allowedSeconds: ['5', '10'],
    })
    return (
      JSON.stringify(base) ===
        JSON.stringify({
          model: DEFAULT_MODEL,
          prompt: 'noir. a cat\n\nNegative prompt: blur',
          size: '1280x720',
          seconds: '8',
        }) &&
      typeof base.seconds === 'string' &&
      JSON.stringify(withOpts) ===
        JSON.stringify({
          model: 'my-video-model',
          prompt: 'noir. a cat\n\nNegative prompt: blur',
          size: '640x360',
          seconds: '10',
        })
    )
  })(),
)

check(
  'lib：parseUpstreamVideo 状态映射（pending / done / error / 未知形状）与 id 提取',
  (() => {
    const pending = ['queued', 'in_progress', 'processing', 'pending'].every((status) => {
      const r = parseUpstreamVideo({ id: 'vid_1', status, progress: 42 })
      return r.status === 'pending' && r.upstreamId === 'vid_1' && r.progress === 42
    })
    const done = ['completed', 'succeeded', 'success'].every((status) => {
      const r = parseUpstreamVideo({ id: 'vid_2', status })
      return r.status === 'done' && r.upstreamId === 'vid_2' && r.upstreamId === 'vid_2'
    })
    const failed = parseUpstreamVideo({
      id: 'vid_3',
      status: 'failed',
      error: { message: `boom ${API_KEY} Authorization: Bearer ${API_KEY}` },
    })
    const errors = ['failed', 'cancelled', 'canceled', 'expired'].every(
      (status) => parseUpstreamVideo({ id: 'vid_4', status }).status === 'error',
    )
    const nested = parseUpstreamVideo({ data: { id: 'vid_data', status: 'queued' } })
    const unknownStatus = parseUpstreamVideo({ id: 'vid_5', status: 'weird_state' })
    const missingStatus = parseUpstreamVideo({ id: 'vid_6' })
    const badShape = parseUpstreamVideo({ foo: 1 })
    const unsafeId = parseUpstreamVideo({ id: '../evil', status: 'queued' })
    const clamped = parseUpstreamVideo({ id: 'vid_7', status: 'pending', progress: 250 })
    return (
      pending &&
      done &&
      errors &&
      failed.status === 'error' &&
      failed.error.includes('上游视频生成失败') &&
      failed.error.includes('***') &&
      !failed.error.includes(API_KEY) &&
      failed.error.length < 400 &&
      nested.status === 'pending' &&
      nested.upstreamId === 'vid_data' &&
      unknownStatus.status === 'error' &&
      unknownStatus.error.includes('无法识别') &&
      missingStatus.status === 'error' &&
      badShape.status === 'error' &&
      unsafeId.upstreamId === undefined &&
      clamped.progress === 100 &&
      parseUpstreamVideo(null).status === 'error'
    )
  })(),
)

check(
  'lib：mapUpstreamError / sanitizeText / 重试语义映射（脱敏 + 截断）',
  (() => {
    const text = sanitizeText(`Authorization: Bearer ${API_KEY} key=${API_KEY} sk-abcdef123`, API_KEY)
    const mapped500 = mapUpstreamError(500, JSON.stringify({ error: { message: `boom ${API_KEY}` } }), API_KEY)
    const mapped401 = mapUpstreamError(401, '{"error":{"message":"bad key"}}', API_KEY)
    const mapped429 = mapUpstreamError(429, '{"error":{"message":"slow down"}}', API_KEY)
    const long = mapUpstreamError(500, JSON.stringify({ error: { message: 'x'.repeat(1000) } }), API_KEY)
    return (
      !text.includes(API_KEY) &&
      !text.includes('sk-abcdef123') &&
      text.includes('Bearer ***') &&
      mapped500.includes('上游视频接口返回 500') &&
      mapped500.includes('***') &&
      !mapped500.includes(API_KEY) &&
      mapped401.includes('鉴权失败') &&
      mapped401.includes('PF_CLOUD_VIDEO_API_KEY') &&
      mapped429.includes('限流') &&
      long.length < 340 &&
      bridgeHttpStatusForUpstream(429) === 502 &&
      bridgeHttpStatusForUpstream(500) === 502 &&
      bridgeHttpStatusForUpstream(408) === 502 &&
      bridgeHttpStatusForUpstream(400) === 400 &&
      bridgeHttpStatusForUpstream(401) === 400 &&
      bridgeHttpStatusForUpstream(404) === 400
    )
  })(),
)

check(
  'lib：MIME 魔数（mp4 / quicktime / webm / 未知回退 video/mp4）',
  mimeFromVideoBytes(MP4_BYTES) === 'video/mp4' &&
    mimeFromVideoBytes(QT_BYTES) === 'video/quicktime' &&
    mimeFromVideoBytes(WEBM_BYTES) === 'video/webm' &&
    mimeFromVideoBytes(Buffer.from('not a video', 'ascii')) === 'video/mp4' &&
    mimeFromVideoBytes(Buffer.alloc(0)) === 'video/mp4',
)

check(
  'lib：extractUpstreamCost（顶层 / 嵌套 / 非法值）',
  extractUpstreamCost({ cost: 0.25 }) === 0.25 &&
    extractUpstreamCost({ data: { cost: 1 } }) === 1 &&
    extractUpstreamCost({ usage: { total_cost: 2.5 } }) === 2.5 &&
    extractUpstreamCost({ cost: 'free' }) === undefined &&
    extractUpstreamCost({ cost: -1 }) === undefined &&
    extractUpstreamCost(null) === undefined,
)

check(
  'lib：configFromEnv 映射与端口优先级（无默认常量污染 / 覆盖 undefined）',
  (() => {
    const empty = configFromEnv({})
    const p1 = configFromEnv({ PF_CLOUD_VIDEO_PORT: '9001', PF_PORT: '9002', PORT: '9003' })
    const p2 = configFromEnv({ PF_PORT: '9002', PORT: '9003' })
    const p3 = configFromEnv({ PORT: '9003' })
    const full = configFromEnv({
      PF_CLOUD_VIDEO_HOST: '127.0.0.1',
      PF_CLOUD_VIDEO_PORT: '9100',
      PF_CLOUD_VIDEO_BASE_URL: 'https://video.example.com/v1',
      PF_CLOUD_VIDEO_API_KEY: 'sk-env',
      PF_CLOUD_VIDEO_MODEL: 'veo-mock',
      PF_TOKEN: 'tok-env',
      PF_CLOUD_VIDEO_TIMEOUT_MS: '5000',
      PF_CLOUD_VIDEO_POLL_MS: '1500',
      PF_CLOUD_VIDEO_MAX_BYTES: '1024',
      PF_CLOUD_VIDEO_JOB_TTL_MS: '60000',
      PF_CLOUD_VIDEO_MAX_JOBS: '4',
      PF_CLOUD_VIDEO_MAX_PENDING: '2',
      PF_CLOUD_VIDEO_MAX_STORED_BYTES: '4096',
      PF_CLOUD_VIDEO_SIZE: '640x360',
      PF_CLOUD_VIDEO_SECONDS: '5,10',
    })
    return (
      empty.port === undefined &&
      empty.apiKey === '' &&
      empty.token === '' &&
      empty.baseUrl === undefined &&
      empty.videoSize === undefined &&
      empty.allowedSeconds === undefined &&
      p1.port === 9001 &&
      p2.port === 9002 &&
      p3.port === 9003 &&
      full.host === '127.0.0.1' &&
      full.port === 9100 &&
      full.baseUrl === 'https://video.example.com/v1' &&
      full.apiKey === 'sk-env' &&
      full.model === 'veo-mock' &&
      full.token === 'tok-env' &&
      full.timeoutMs === 5000 &&
      full.pollMs === 1500 &&
      full.maxVideoBytes === 1024 &&
      full.jobTtlMs === 60000 &&
      full.maxJobs === 4 &&
      full.maxPending === 2 &&
      full.maxStoredBytes === 4096 &&
      full.videoSize === '640x360' &&
      full.allowedSeconds === '5,10'
    )
  })(),
)

check(
  'lib：defaultConfig 默认值 / 夹紧 / 覆盖（8191、sora-2、100MB≤200MB 硬上限、30min TTL、200–60000 pollMs）',
  (() => {
    const d = defaultConfig(configFromEnv({}))
    const accepted100 = defaultConfig(configFromEnv({ PF_CLOUD_VIDEO_MAX_BYTES: String(100 * 1024 * 1024) }))
    const clamped = defaultConfig(
      configFromEnv({
        PF_CLOUD_VIDEO_POLL_MS: '10',
        PF_CLOUD_VIDEO_MAX_BYTES: String(999 * 1024 * 1024),
        PF_CLOUD_VIDEO_TIMEOUT_MS: '99999999',
        PF_CLOUD_VIDEO_JOB_TTL_MS: '1',
        PF_CLOUD_VIDEO_MAX_JOBS: '-5',
        PF_CLOUD_VIDEO_MAX_PENDING: '-5',
      }),
    )
    const overridden = defaultConfig(
      configFromEnv({
        PF_CLOUD_VIDEO_SIZE: '640x360',
        PF_CLOUD_VIDEO_SECONDS: '5,10',
        PF_CLOUD_VIDEO_POLL_MS: '999999',
        PF_CLOUD_VIDEO_MODEL: 'custom-video',
        PF_CLOUD_VIDEO_BASE_URL: 'https://video.example.com/v1/',
      }),
    )
    let badSeconds = false
    try {
      defaultConfig({ allowedSeconds: 'abc' })
    } catch {
      badSeconds = true
    }
    let badSize = false
    try {
      defaultConfig({ videoSize: 'big' })
    } catch {
      badSize = true
    }
    return (
      d.host === '127.0.0.1' &&
      d.port === 8191 &&
      d.baseUrl === 'https://api.openai.com/v1' &&
      d.model === 'sora-2' &&
      d.timeoutMs === 120_000 &&
      d.pollMs === 2000 &&
      d.maxVideoBytes === 100 * 1024 * 1024 &&
      MAX_VIDEO_BYTES_HARD_LIMIT === 200 * 1024 * 1024 &&
      accepted100.maxVideoBytes === 100 * 1024 * 1024 &&
      d.jobTtlMs === 30 * 60 * 1000 &&
      d.maxJobs === 32 &&
      d.maxPending === 8 &&
      d.maxStoredBytes === 256 * 1024 * 1024 &&
      d.videoSize === '' &&
      d.allowedSeconds.join(',') === '4,8,12' &&
      clamped.pollMs === 200 &&
      clamped.maxVideoBytes === MAX_VIDEO_BYTES_HARD_LIMIT &&
      clamped.timeoutMs === 600_000 &&
      clamped.jobTtlMs === 100 &&
      clamped.maxJobs === 1 &&
      clamped.maxPending === 1 &&
      overridden.videoSize === '640x360' &&
      overridden.allowedSeconds.join(',') === '5,10' &&
      overridden.pollMs === 60_000 &&
      overridden.model === 'custom-video' &&
      overridden.baseUrl === 'https://video.example.com/v1' &&
      badSeconds &&
      badSize
    )
  })(),
)

check(
  '预设：cloud-video 指向 8191 桥接、仅 clip、requiresBridge 与 bridgeHint',
  (() => {
    const p = PROVIDER_PRESETS.find((x) => x.id === 'cloud-video')
    return (
      !!p &&
      p.name === '云端视频代理（OpenAI 兼容）' &&
      p.endpoint === 'http://127.0.0.1:8191/promptforge/generate' &&
      p.healthUrl === 'http://127.0.0.1:8191/health' &&
      p.capabilities.join(',') === 'clip' &&
      p.requiresBridge === true &&
      typeof p.bridgeHint === 'string' &&
      p.bridgeHint.includes('bridge:cloud-video') &&
      typeof p.description === 'string' &&
      p.description.includes('/videos') &&
      typeof p.tokenLabel === 'string' &&
      p.tokenLabel.includes('PF_TOKEN')
    )
  })(),
)

/* ---------------- 端到端 ---------------- */

const mockState = { posts: [], jobs: new Map(), downloads: [], deletes: [], polls: 0, nextId: 1, aborted: 0 }
let mock
let mockBase = ''
let bridge
let bridgeBase = ''
let bridgePort = 0
const extraBridges = []

function startMock() {
  mock = http.createServer(async (req, res) => {
    res.on('error', () => {})
    const url = new URL(req.url || '/', 'http://localhost')
    const send = (status, body, type = 'application/json') => {
      if (res.writableEnded) return
      const buf = Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
      try {
        res.writeHead(status, { 'content-type': type, 'content-length': buf.length })
        res.end(buf)
      } catch {
        /* 客户端可能已中止 */
      }
    }

    if (url.pathname === '/v1/videos' && req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      let body = null
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        /* 保留 null */
      }
      const call = { body, auth: req.headers.authorization || '', id: '', aborted: false }
      mockState.posts.push(call)
      res.on('close', () => {
        if (!res.writableEnded) {
          call.aborted = true
          mockState.aborted++
        }
      })
      const prompt = String(body?.prompt || '')
      if (prompt.includes('HANG')) return // 永不响应，等待超时或客户端取消
      if (prompt.includes('FAIL500')) {
        return send(500, {
          error: { message: `mock upstream exploded key=${API_KEY} Authorization: Bearer ${API_KEY}` },
        })
      }
      if (prompt.includes('FAIL429')) return send(429, { error: { message: 'mock rate limited' } })
      if (prompt.includes('FAIL401')) return send(401, { error: { message: 'invalid api key' } })
      if (prompt.includes('FAIL400')) {
        return send(400, { error: { message: `invalid seconds value key=${API_KEY}` } })
      }
      if (prompt.includes('BADSHAPE')) return send(200, { foo: 'bar' })

      const id = `vid_${mockState.nextId++}`
      call.id = id
      const content = prompt.includes('WEBM') ? WEBM_BYTES : prompt.includes('BIG') ? BIG_BYTES : MP4_BYTES
      const cancelMode = prompt.includes('CANCEL_500')
        ? 'fail500'
        : prompt.includes('CANCEL_400')
          ? 'fail400'
          : prompt.includes('CANCEL_404')
            ? 'notfound'
            : ''
      const entry = { id, prompt, status: 'queued', content, cost: undefined, error: '', cancelMode }
      if (prompt.includes('DONE_NOW')) {
        entry.status = 'completed'
        entry.cost = 0.1
      }
      if (prompt.includes('FAILED_NOW')) {
        entry.status = 'failed'
        entry.error = `mock render failed ${API_KEY}`
      }
      mockState.jobs.set(id, entry)
      if (entry.status === 'completed') {
        return send(200, { id, status: 'completed', progress: 100, cost: entry.cost })
      }
      if (entry.status === 'failed') {
        return send(200, { id, status: 'failed', error: { message: entry.error } })
      }
      return send(200, { id, status: 'queued', progress: 0 })
    }

    const contentMatch = url.pathname.match(/^\/v1\/videos\/([^/]+)\/content$/)
    if (contentMatch && req.method === 'GET') {
      const id = decodeURIComponent(contentMatch[1])
      const job = mockState.jobs.get(id)
      mockState.downloads.push({ id, auth: req.headers.authorization || '' })
      if (!job || job.status !== 'completed') return send(404, { error: { message: 'content not ready' } })
      return send(200, job.content, 'application/octet-stream')
    }

    const statusMatch = url.pathname.match(/^\/v1\/videos\/([^/]+)$/)
    if (statusMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(statusMatch[1])
      const job = mockState.jobs.get(id)
      mockState.deletes.push({ id, auth: req.headers.authorization || '' })
      if (job?.cancelMode === 'fail500') {
        return send(500, {
          error: { message: `cancel exploded key=${API_KEY} Authorization: Bearer ${API_KEY}` },
        })
      }
      if (job?.cancelMode === 'fail400') {
        return send(400, { error: { message: `cancel unsupported key=${API_KEY}` } })
      }
      if (job?.cancelMode === 'notfound') {
        mockState.jobs.delete(id)
        return send(404, { error: { message: 'video not found' } })
      }
      if (job) job.status = 'canceled'
      res.writeHead(204)
      res.end()
      return
    }
    if (statusMatch && req.method === 'GET') {
      const id = decodeURIComponent(statusMatch[1])
      const job = mockState.jobs.get(id)
      mockState.polls++
      if (!job) return send(404, { error: { message: 'video not found' } })
      if (job.status === 'completed') {
        return send(200, {
          id,
          status: 'completed',
          progress: 100,
          ...(job.cost !== undefined ? { cost: job.cost } : {}),
        })
      }
      if (job.status === 'failed') return send(200, { id, status: 'failed', error: { message: job.error } })
      return send(200, { id, status: 'queued', progress: 25 })
    }

    send(404, { error: 'not found' })
  })
  return new Promise((resolve, reject) => {
    mock.once('error', reject)
    mock.listen(0, '127.0.0.1', () => {
      mockBase = `http://127.0.0.1:${mock.address().port}`
      resolve()
    })
  })
}

const baseBridgeConfig = () => ({
  host: '127.0.0.1',
  port: 0,
  baseUrl: `${mockBase}/v1`,
  apiKey: API_KEY,
  model: MODEL,
  token: TOKEN,
  timeoutMs: 600,
  pollMs: 200,
  maxVideoBytes: MAX_VIDEO_BYTES,
  jobTtlMs: 60_000,
  maxJobs: 32,
  maxPending: 8,
  maxStoredBytes: 16 * 1024 * 1024,
})

async function startBridge() {
  bridge = createCloudVideoServer(baseBridgeConfig())
  bridgePort = await bridge.listen(0)
  bridgeBase = `http://127.0.0.1:${bridgePort}`
}

async function startExtraBridge(overrides = {}) {
  const b = createCloudVideoServer({ ...baseBridgeConfig(), ...overrides })
  const port = await b.listen(0)
  extraBridges.push(b)
  return { bridge: b, port, base: `http://127.0.0.1:${port}` }
}

function jsonFetch(url, { method = 'GET', token = TOKEN, origin, headers: extraHeaders = {}, body, signal } = {}) {
  const headers = { ...extraHeaders }
  if (token !== null) headers.authorization = `Bearer ${token}`
  if (origin) headers.origin = origin
  let payload = body
  if (body !== undefined && typeof body !== 'string') {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  return fetch(url, { method, headers, body: payload, signal })
}

async function parseRes(res) {
  const text = await res.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    /* 保留 null */
  }
  return { status: res.status, body, text, headers: res.headers }
}

async function postGenerate(base, body, opts = {}) {
  const headers = {}
  if (opts.key) headers['idempotency-key'] = opts.key
  if (opts.origin) headers.origin = opts.origin
  const res = await jsonFetch(`${base}/promptforge/generate`, {
    method: 'POST',
    token: opts.token === undefined ? TOKEN : opts.token,
    headers,
    body,
    signal: opts.signal || AbortSignal.timeout(8000),
  })
  return parseRes(res)
}

async function getJson(url, opts = {}) {
  const res = await jsonFetch(url, {
    token: opts.token === undefined ? TOKEN : opts.token,
    origin: opts.origin,
    signal: opts.signal || AbortSignal.timeout(8000),
  })
  return parseRes(res)
}

async function postCancel(url, opts = {}) {
  const res = await jsonFetch(url, {
    method: 'POST',
    token: opts.token === undefined ? TOKEN : opts.token,
    origin: opts.origin,
    headers: opts.headers,
    body: opts.body,
    signal: opts.signal || AbortSignal.timeout(8000),
  })
  return parseRes(res)
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(20)
  }
  return predicate()
}

async function main() {
  await startMock()
  await startBridge()

  /* ---- 鉴权与 Origin ---- */
  await runCheck('鉴权：/health、generate、jobs、assets 无令牌或错误令牌均 401', async () => {
    const hNone = await getJson(`${bridgeBase}/health`, { token: null })
    assert.equal(hNone.status, 401)
    const hWrong = await getJson(`${bridgeBase}/health`, { token: 'wrong-token' })
    assert.equal(hWrong.status, 401)
    const postNone = await postGenerate(bridgeBase, makeReq({ requestId: 'noauth_post' }), {
      token: null,
      key: 'noauth_post',
    })
    assert.equal(postNone.status, 401)
    const jobNone = await getJson(`${bridgeBase}/promptforge/jobs/nope`, { token: null })
    assert.equal(jobNone.status, 401)
    const assetNone = await getJson(`${bridgeBase}/promptforge/assets/nope`, { token: null })
    assert.equal(assetNone.status, 401)
    const cancelNone = await postCancel(`${bridgeBase}/promptforge/jobs/nope/cancel`, { token: null })
    assert.equal(cancelNone.status, 401)
    assert.equal(mockState.posts.length, 0, '未鉴权请求不得到达上游')
  })

  await runCheck('Origin：恶意来源预检/请求 403；localhost / Tauri / IPv6 环回预检 204 + CORS 头', async () => {
    const evilPre = await fetch(`${bridgeBase}/promptforge/generate`, {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.example.com' },
    })
    assert.equal(evilPre.status, 403)
    assert.equal(evilPre.headers.get('access-control-allow-origin'), null)

    const evilPost = await postGenerate(bridgeBase, makeReq({ requestId: 'evil' }), {
      key: 'evil',
      origin: 'http://evil.example.com',
    })
    assert.equal(evilPost.status, 403)
    assert.equal(evilPost.body.ok, false)

    const evilCancel = await postCancel(`${bridgeBase}/promptforge/jobs/nope/cancel`, {
      origin: 'http://evil.example.com',
    })
    assert.equal(evilCancel.status, 403)
    assert.equal(evilCancel.body.ok, false)

    const localPre = await fetch(`${bridgeBase}/promptforge/generate`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5173' },
    })
    assert.equal(localPre.status, 204)
    assert.equal(localPre.headers.get('access-control-allow-origin'), 'http://localhost:5173')
    assert.match(localPre.headers.get('access-control-allow-headers') || '', /idempotency-key/)
    assert.match(localPre.headers.get('access-control-allow-headers') || '', /authorization/)

    const tauriPre = await fetch(`${bridgeBase}/promptforge/generate`, {
      method: 'OPTIONS',
      headers: { origin: 'tauri://localhost' },
    })
    assert.equal(tauriPre.status, 204)

    const ipv6Pre = await fetch(`${bridgeBase}/promptforge/generate`, {
      method: 'OPTIONS',
      headers: { origin: 'http://[::1]:5173' },
    })
    assert.equal(ipv6Pre.status, 204)
    assert.equal(ipv6Pre.headers.get('access-control-allow-origin'), 'http://[::1]:5173')
  })

  await runCheck('health：ok / capabilities=[clip] / model / 不回显 token 与 API key', async () => {
    const r = await getJson(`${bridgeBase}/health`)
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.equal(r.body.service, 'promptforge-cloud-video')
    assert.deepEqual(r.body.capabilities, ['clip'])
    assert.equal(r.body.model, MODEL)
    assert.equal(r.body.token, undefined)
    assert.equal(r.body.apiKey, undefined)
    assert.ok(!r.text.includes(TOKEN), 'health 不得回显桥接 token')
    assert.ok(!r.text.includes(API_KEY), 'health 不得回显上游 API key')
  })

  /* ---- 提交 / 幂等 / 轮询 / 下载 ---- */
  let jobA = null
  let mockJobA = null
  await runCheck(
    '提交 clip：返回 pending.statusUrl（同桥接源）+ pollMs；上游收到 {model,prompt,size,seconds} 与 Bearer',
    async () => {
      const before = mockState.posts.length
      const r = await postGenerate(bridgeBase, makeReq({ requestId: 'run_pending_a' }), { key: 'run_pending_a' })
      assert.equal(r.status, 200, r.text)
      assert.ok(r.body.pending && typeof r.body.pending.statusUrl === 'string')
      assert.match(
        r.body.pending.statusUrl,
        new RegExp(`^http://127\\.0\\.0\\.1:${bridgePort}/promptforge/jobs/[a-zA-Z0-9-]+$`),
      )
      assert.equal(r.body.pending.cancelUrl, `${r.body.pending.statusUrl}/cancel`)
      assert.equal(r.body.pending.pollMs, 200)
      assert.ok(!r.text.includes(API_KEY) && !r.text.includes(TOKEN))
      assert.equal(mockState.posts.length, before + 1)
      const call = mockState.posts.at(-1)
      assert.equal(call.auth, `Bearer ${API_KEY}`)
      assert.deepEqual(call.body, {
        model: MODEL,
        prompt: 'noir. a cat\n\nNegative prompt: blur',
        size: '1280x720',
        seconds: '8',
      })
      jobA = { statusUrl: r.body.pending.statusUrl, id: call.id }
      mockJobA = mockState.jobs.get(call.id)
    },
  )

  await runCheck('幂等：相同 Idempotency-Key 顺序重试复用同一 pending job，不重复提交上游', async () => {
    const before = mockState.posts.length
    const first = await postGenerate(bridgeBase, makeReq({ requestId: 'run_idem_seq' }), { key: 'idem-seq' })
    const second = await postGenerate(bridgeBase, makeReq({ requestId: 'run_idem_seq' }), { key: 'idem-seq' })
    assert.equal(first.status, 200, first.text)
    assert.equal(second.status, 200, second.text)
    assert.match(first.body.pending.statusUrl, /\/promptforge\/jobs\//)
    assert.equal(second.body.pending.statusUrl, first.body.pending.statusUrl)
    assert.equal(second.headers.get('x-idempotent-replay'), '1')
    assert.equal(mockState.posts.length, before + 1)
  })

  await runCheck('幂等：同 key 并发请求只提交一次上游并返回同一 statusUrl', async () => {
    const before = mockState.posts.length
    const body = makeReq({ requestId: 'run_idem_conc' })
    const [c1, c2] = await Promise.all([
      postGenerate(bridgeBase, body, { key: 'idem-conc' }),
      postGenerate(bridgeBase, body, { key: 'idem-conc' }),
    ])
    assert.equal(c1.status, 200, c1.text)
    assert.equal(c2.status, 200, c2.text)
    assert.equal(c1.body.pending.statusUrl, c2.body.pending.statusUrl)
    assert.equal(mockState.posts.length, before + 1)
  })

  await runCheck('轮询：pending → 上游 completed → 下载内容返回 asset（含 cost / providerRunId）', async () => {
    const pollBefore = mockState.polls
    const r1 = await getJson(jobA.statusUrl)
    assert.equal(r1.status, 200, r1.text)
    assert.equal(r1.body.pending.statusUrl, jobA.statusUrl)
    assert.equal(r1.body.pending.cancelUrl, `${jobA.statusUrl}/cancel`)
    assert.equal(r1.body.pending.pollMs, 200)
    assert.ok(mockState.polls > pollBefore)

    mockJobA.status = 'completed'
    mockJobA.cost = 0.25
    const dlBefore = mockState.downloads.length
    await sleep(150) // 超过轮询节流窗口（pollMs/2=100ms）
    const r2 = await getJson(jobA.statusUrl)
    assert.equal(r2.status, 200, r2.text)
    assert.equal(r2.body.ok, true)
    assert.equal(r2.body.kind, 'asset')
    assert.equal(r2.body.asset.mime, 'video/mp4')
    assert.equal(r2.body.asset.url, `${bridgeBase}/promptforge/assets/${r2.body.asset.url.split('/').pop()}`)
    assert.match(r2.body.asset.url, new RegExp(`^http://127\\.0\\.0\\.1:${bridgePort}/promptforge/assets/`))
    assert.equal(r2.body.providerRunId, jobA.id)
    assert.equal(r2.body.cost, 0.25)
    assert.equal(mockState.downloads.length, dlBefore + 1)
    assert.equal(mockState.downloads.at(-1).auth, `Bearer ${API_KEY}`)
    jobA.assetUrl = r2.body.asset.url

    const r3 = await getJson(jobA.statusUrl)
    assert.equal(r3.status, 200)
    assert.equal(r3.body.asset.url, r2.body.asset.url)
    assert.equal(mockState.downloads.length, dlBefore + 1, 'done 后再轮询不应重复下载')
  })

  await runCheck('资产下载：Bearer 访问返回原视频字节与 MIME / Content-Length；未授权 401', async () => {
    const res = await jsonFetch(jobA.assetUrl, { token: TOKEN, origin: 'http://localhost:5173' })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'video/mp4')
    assert.equal(res.headers.get('content-length'), String(MP4_BYTES.length))
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:5173')
    const bytes = Buffer.from(await res.arrayBuffer())
    assert.ok(bytes.equals(MP4_BYTES), '资产字节应与上游内容一致')

    const noAuth = await fetch(jobA.assetUrl)
    assert.equal(noAuth.status, 401)
    const wrong = await fetch(jobA.assetUrl, { headers: { authorization: 'Bearer wrong' } })
    assert.equal(wrong.status, 401)
  })

  await runCheck('MIME 魔数：上游返回 application/octet-stream 的 webm 内容识别为 video/webm', async () => {
    const r = await postGenerate(bridgeBase, makeReq({ requestId: 'run_webm', shot: { prompt: 'a clip WEBM' } }), {
      key: 'run_webm',
    })
    assert.equal(r.status, 200, r.text)
    const mockJob = mockState.jobs.get(mockState.posts.at(-1).id)
    mockJob.status = 'completed'
    await sleep(150)
    const polled = await getJson(r.body.pending.statusUrl)
    assert.equal(polled.status, 200, polled.text)
    assert.equal(polled.body.asset.mime, 'video/webm')
    const assetRes = await jsonFetch(polled.body.asset.url)
    assert.equal(assetRes.status, 200)
    assert.equal(assetRes.headers.get('content-type'), 'video/webm')
    assert.ok(Buffer.from(await assetRes.arrayBuffer()).equals(WEBM_BYTES))
  })

  await runCheck('提交响应直接 completed：立即下载并返回 asset（无需轮询）', async () => {
    const r = await postGenerate(
      bridgeBase,
      makeReq({ requestId: 'run_done_now', shot: { prompt: 'DONE_NOW clip' } }),
      {
        key: 'run_done_now',
      },
    )
    assert.equal(r.status, 200, r.text)
    assert.equal(r.body.kind, 'asset')
    assert.equal(r.body.asset.mime, 'video/mp4')
    assert.equal(r.body.cost, 0.1)
    assert.match(r.body.asset.url, /\/promptforge\/assets\//)
    const bytesRes = await jsonFetch(r.body.asset.url)
    assert.equal(bytesRes.status, 200)
    assert.ok(Buffer.from(await bytesRes.arrayBuffer()).equals(MP4_BYTES))
  })

  await runCheck(
    '内容超限：超过 PF_CLOUD_VIDEO_MAX_BYTES → 标记 job error，状态端点 200 {ok:false} 且不重复下载',
    async () => {
      const r = await postGenerate(bridgeBase, makeReq({ requestId: 'run_big', shot: { prompt: 'RETURN_BIG clip' } }), {
        key: 'run_big',
      })
      assert.equal(r.status, 200, r.text)
      const mockJob = mockState.jobs.get(mockState.posts.at(-1).id)
      mockJob.status = 'completed'
      await sleep(150)
      const dlBefore = mockState.downloads.length
      const polled = await getJson(r.body.pending.statusUrl)
      assert.equal(polled.status, 200, polled.text)
      assert.equal(polled.body.ok, false)
      assert.match(polled.body.error, /超过/)
      assert.equal(mockState.downloads.length, dlBefore + 1)
      const again = await getJson(r.body.pending.statusUrl)
      assert.equal(again.status, 200)
      assert.equal(again.body.ok, false)
      assert.equal(again.body.error, polled.body.error)
      assert.equal(mockState.downloads.length, dlBefore + 1)
    },
  )

  await runCheck('轮询上游 failed：状态端点 200 {ok:false,error}，错误脱敏（不含 API key）且不重复查上游', async () => {
    const r = await postGenerate(bridgeBase, makeReq({ requestId: 'run_fail_poll', shot: { prompt: 'fail later' } }), {
      key: 'run_fail_poll',
    })
    assert.equal(r.status, 200, r.text)
    const mockJob = mockState.jobs.get(mockState.posts.at(-1).id)
    mockJob.status = 'failed'
    mockJob.error = `render boom ${API_KEY}`
    await sleep(150)
    const polled = await getJson(r.body.pending.statusUrl)
    assert.equal(polled.status, 200, polled.text)
    assert.equal(polled.body.ok, false)
    assert.match(polled.body.error, /上游视频生成失败/)
    assert.match(polled.body.error, /\*\*\*/)
    assert.ok(!polled.text.includes(API_KEY), '错误响应不得泄漏 API key')
    const pollsBefore = mockState.polls
    const again = await getJson(r.body.pending.statusUrl)
    assert.equal(again.status, 200)
    assert.equal(again.body.error, polled.body.error)
    assert.equal(mockState.polls, pollsBefore, '已失败 job 不应继续轮询上游')
  })

  await runCheck('提交即 failed：POST 返回 400 {ok:false,error} 脱敏；同幂等键重放不重复提交上游', async () => {
    const before = mockState.posts.length
    const body = makeReq({ requestId: 'run_failed_now', shot: { prompt: 'FAILED_NOW clip' } })
    const r1 = await postGenerate(bridgeBase, body, { key: 'failed-now-key' })
    assert.equal(r1.status, 400, r1.text)
    assert.equal(r1.body.ok, false)
    assert.match(r1.body.error, /上游视频生成失败/)
    assert.match(r1.body.error, /\*\*\*/)
    assert.ok(!r1.text.includes(API_KEY))
    assert.equal(mockState.posts.length, before + 1)

    const r2 = await postGenerate(bridgeBase, body, { key: 'failed-now-key' })
    assert.equal(r2.status, 400, r2.text)
    assert.equal(r2.body.error, r1.body.error)
    assert.equal(r2.headers.get('x-idempotent-replay'), '1')
    assert.equal(mockState.posts.length, before + 1, '错误 job 重放不得重复提交上游')
  })

  await runCheck('上游 500 → 502 明确错误，响应不泄漏 API key / Authorization', async () => {
    const r = await postGenerate(bridgeBase, makeReq({ requestId: 'run_fail500', shot: { prompt: 'FAIL500 clip' } }), {
      key: 'run_fail500',
    })
    assert.equal(r.status, 502, r.text)
    assert.equal(r.body.ok, false)
    assert.match(r.body.error, /上游视频接口返回 500/)
    assert.ok(!r.text.includes(API_KEY), '错误响应不得包含 API key')
    assert.ok(!r.text.includes(`Bearer ${API_KEY}`), '错误响应不得包含 Authorization')
  })

  await runCheck('上游 429/401/400 映射：429→502 限流；401→400 鉴权失败；400→400（均脱敏）', async () => {
    const r429 = await postGenerate(
      bridgeBase,
      makeReq({ requestId: 'run_fail429', shot: { prompt: 'FAIL429 clip' } }),
      {
        key: 'run_fail429',
      },
    )
    assert.equal(r429.status, 502, r429.text)
    assert.match(r429.body.error, /限流/)
    assert.ok(!r429.text.includes(API_KEY))

    const r401 = await postGenerate(
      bridgeBase,
      makeReq({ requestId: 'run_fail401', shot: { prompt: 'FAIL401 clip' } }),
      {
        key: 'run_fail401',
      },
    )
    assert.equal(r401.status, 400, r401.text)
    assert.match(r401.body.error, /鉴权失败/)
    assert.ok(!r401.text.includes(API_KEY))

    const r400 = await postGenerate(
      bridgeBase,
      makeReq({ requestId: 'run_fail400', shot: { prompt: 'FAIL400 clip' } }),
      {
        key: 'run_fail400',
      },
    )
    assert.equal(r400.status, 400, r400.text)
    assert.match(r400.body.error, /上游视频接口返回 400/)
    assert.match(r400.body.error, /\*\*\*/)
    assert.ok(!r400.text.includes(API_KEY))
  })

  await runCheck('上游 2xx 未知形状 → 400 脱敏错误并绑定幂等键（重放不重复打上游）', async () => {
    const before = mockState.posts.length
    const body = makeReq({ requestId: 'run_badshape', shot: { prompt: 'BADSHAPE clip' } })
    const r1 = await postGenerate(bridgeBase, body, { key: 'badshape-key' })
    assert.equal(r1.status, 400, r1.text)
    assert.equal(r1.body.ok, false)
    assert.match(r1.body.error, /status/)
    assert.equal(mockState.posts.length, before + 1)
    const r2 = await postGenerate(bridgeBase, body, { key: 'badshape-key' })
    assert.equal(r2.status, 400, r2.text)
    assert.equal(r2.headers.get('x-idempotent-replay'), '1')
    assert.equal(mockState.posts.length, before + 1)
  })

  /* ---- 请求校验 / 路由 ---- */
  await runCheck('body 超 1MB → 413；非法 JSON → 400；均不触发上游', async () => {
    const before = mockState.posts.length
    const big = JSON.stringify({ ...makeReq({ requestId: 'run_bigbody' }), padding: 'x'.repeat(MAX_BODY_BYTES + 64) })
    const r413 = await postGenerate(bridgeBase, big, { key: 'run_bigbody' })
    assert.equal(r413.status, 413, r413.text)
    assert.equal(r413.body.ok, false)
    assert.match(r413.body.error, /超过/)
    const r400 = await postGenerate(bridgeBase, '{not-json', { key: 'run_badjson' })
    assert.equal(r400.status, 400)
    assert.match(r400.body.error, /JSON/)
    assert.equal(mockState.posts.length, before)
  })

  await runCheck(
    '校验：keyframe → 400 明确不支持；缺 prompt/action、非法 kind/format/version → 400；不触发上游',
    async () => {
      const before = mockState.posts.length
      const cases = [
        [makeReq({ kind: 'keyframe' }), /仅支持片段/],
        [makeReq({ kind: 'keyframe' }), /不支持关键帧/],
        [makeReq({ kind: 'other' }), /kind/],
        [{ ...makeReq(), format: 'bad' }, /format/],
        [{ ...makeReq(), version: 2 }, /version/],
        [makeReq({ shot: { prompt: '  ', action: '' } }), /prompt/],
        [{ ...makeReq(), shot: null }, /shot/],
      ]
      for (let i = 0; i < cases.length; i++) {
        const r = await postGenerate(bridgeBase, cases[i][0], { key: `validate-${i}` })
        assert.equal(r.status, 400, r.text)
        assert.match(r.body.error, cases[i][1])
      }
      assert.equal(mockState.posts.length, before)
    },
  )

  await runCheck('路由：未知路径 404；已存在路径错误方法 405；未知/未完成 job 与 asset 404', async () => {
    const notFound = await getJson(`${bridgeBase}/nope`)
    assert.equal(notFound.status, 404)
    assert.equal(notFound.body.ok, false)
    const wrongMethod = await getJson(`${bridgeBase}/promptforge/generate`)
    assert.equal(wrongMethod.status, 405)
    const healthPostRes = await jsonFetch(`${bridgeBase}/health`, { method: 'POST', body: {} })
    const healthPost = await parseRes(healthPostRes)
    assert.equal(healthPost.status, 405)
    const unknownJob = await getJson(`${bridgeBase}/promptforge/jobs/does-not-exist`)
    assert.equal(unknownJob.status, 404)
    const unknownAsset = await getJson(`${bridgeBase}/promptforge/assets/does-not-exist`)
    assert.equal(unknownAsset.status, 404)
    const pendingStatus = await postGenerate(bridgeBase, makeReq({ requestId: 'run_pending_asset404' }), {
      key: 'run_pending_asset404',
    })
    const jobId = pendingStatus.body.pending.statusUrl.split('/').pop()
    const notReady = await getJson(`${bridgeBase}/promptforge/assets/${jobId}`)
    assert.equal(notReady.status, 404)
  })

  /* ---- 超时 / 取消 ---- */
  await runCheck('超时：上游挂起超过 timeoutMs → 504 并中止上游连接', async () => {
    const t0 = Date.now()
    const r = await postGenerate(bridgeBase, makeReq({ requestId: 'run_timeout', shot: { prompt: 'HANG timeout' } }), {
      key: 'run_timeout',
    })
    const elapsed = Date.now() - t0
    assert.equal(r.status, 504, r.text)
    assert.equal(r.body.ok, false)
    assert.match(r.body.error, /超时/)
    assert.ok(elapsed >= 500, `超时过短：${elapsed}ms`)
    assert.ok(elapsed < 5000, `超时过长：${elapsed}ms`)
    const call = mockState.posts.find((c) => String(c.body?.prompt || '').includes('HANG timeout'))
    assert.ok(call, 'mock 应收到挂起请求')
    assert.equal(await waitFor(() => call.aborted, 1500), true, '超时后应中止上游连接')
  })

  await runCheck('取消：客户端中止请求后桥接中止上游，且服务仍可用', async () => {
    const abortedBefore = mockState.aborted
    const marker = 'HANG cancel me'
    const ac = new AbortController()
    const p = postGenerate(bridgeBase, makeReq({ requestId: 'run_cancel', shot: { prompt: marker } }), {
      key: 'run_cancel',
      signal: ac.signal,
    })
    assert.equal(
      await waitFor(() => mockState.posts.some((c) => String(c.body?.prompt || '').includes(marker)), 3000),
      true,
      'mock 应收到取消测试请求',
    )
    ac.abort()
    let rejected = false
    try {
      await p
    } catch {
      rejected = true
    }
    assert.equal(rejected, true)
    assert.equal(await waitFor(() => mockState.aborted > abortedBefore, 2000), true, '客户端取消应传播到上游')
    const health = await getJson(`${bridgeBase}/health`)
    assert.equal(health.status, 200)
    assert.equal(health.body.ok, true)
  })

  /* ---- 取消端点（C2 Phase 3 契约扩展 cancelUrl） ---- */
  await runCheck(
    '取消：POST cancel 带 Bearer → 上游 DELETE /videos/:id；job 标已取消、状态查询/幂等回放确定结果、重复取消幂等',
    async () => {
      const r = await postGenerate(
        bridgeBase,
        makeReq({ requestId: 'run_cancel_job', shot: { prompt: 'cancel pending job' } }),
        { key: 'run_cancel_job' },
      )
      assert.equal(r.status, 200, r.text)
      const statusUrl = r.body.pending.statusUrl
      const cancelUrl = r.body.pending.cancelUrl
      assert.equal(cancelUrl, `${statusUrl}/cancel`)
      const jobId = statusUrl.split('/').pop()
      const upstreamId = mockState.posts.at(-1).id
      const delBefore = mockState.deletes.length
      const canceled = await postCancel(cancelUrl, { origin: 'http://localhost:5173' })
      assert.equal(canceled.status, 200, canceled.text)
      assert.deepEqual(canceled.body, { ok: true, canceled: true })
      assert.equal(mockState.deletes.length, delBefore + 1)
      assert.equal(mockState.deletes.at(-1).id, upstreamId)
      assert.equal(mockState.deletes.at(-1).auth, `Bearer ${API_KEY}`)
      assert.ok(!canceled.text.includes(API_KEY) && !canceled.text.includes(TOKEN))

      const status = await getJson(statusUrl)
      assert.equal(status.status, 200, status.text)
      assert.equal(status.body.ok, false)
      assert.equal(status.body.error, '任务已取消')
      const pollsBefore = mockState.polls
      const statusAgain = await getJson(statusUrl)
      assert.equal(statusAgain.status, 200)
      assert.equal(statusAgain.body.error, '任务已取消')
      assert.equal(mockState.polls, pollsBefore, '已取消 job 不应再轮询上游')

      const again = await postCancel(cancelUrl)
      assert.equal(again.status, 200, again.text)
      assert.deepEqual(again.body, { ok: true, canceled: true })
      assert.equal(mockState.deletes.length, delBefore + 1, '重复取消不应再次调用上游 DELETE')

      // 幂等回放：相同 Idempotency-Key 返回已取消结果，不重新提交上游
      const postsBefore = mockState.posts.length
      const replay = await postGenerate(
        bridgeBase,
        makeReq({ requestId: 'run_cancel_job', shot: { prompt: 'cancel pending job' } }),
        { key: 'run_cancel_job' },
      )
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.body.ok, false)
      assert.equal(replay.body.error, '任务已取消')
      assert.equal(replay.headers.get('x-idempotent-replay'), '1')
      assert.equal(mockState.posts.length, postsBefore)

      const asset = await getJson(`${bridgeBase}/promptforge/assets/${jobId}`)
      assert.equal(asset.status, 404, '已取消 job 不应有资产')
    },
  )

  await runCheck('取消后释放 pending 名额（maxPending=1 可继续提交）；已取消 job 在 maxJobs 满时被淘汰', async () => {
    const small = await startExtraBridge({ maxPending: 1, maxJobs: 1, jobTtlMs: 60_000 })
    const r1 = await postGenerate(small.base, makeReq({ requestId: 'cancel_slot_1', shot: { prompt: 'slot job 1' } }), {
      key: 'cancel_slot_1',
    })
    assert.equal(r1.status, 200, r1.text)
    const full = await postGenerate(
      small.base,
      makeReq({ requestId: 'cancel_slot_2', shot: { prompt: 'slot job 2' } }),
      {
        key: 'cancel_slot_2',
      },
    )
    assert.equal(full.status, 429, full.text)
    assert.match(full.body.error, /已满/)

    const c = await postCancel(r1.body.pending.cancelUrl)
    assert.equal(c.status, 200, c.text)
    assert.deepEqual(c.body, { ok: true, canceled: true })

    const r2 = await postGenerate(small.base, makeReq({ requestId: 'cancel_slot_2', shot: { prompt: 'slot job 2' } }), {
      key: 'cancel_slot_2',
    })
    assert.equal(r2.status, 200, r2.text)
    assert.ok(r2.body.pending && r2.body.pending.statusUrl)
    const oldStatus = await getJson(r1.body.pending.statusUrl)
    assert.equal(oldStatus.status, 404, '已取消旧 job 应被 maxJobs 淘汰')
  })

  await runCheck(
    '已 done / error job 取消：不调上游 DELETE、保留资产；分别返回 completed(error) 与 canceled:false',
    async () => {
      const r = await postGenerate(
        bridgeBase,
        makeReq({ requestId: 'cancel_done_now', shot: { prompt: 'DONE_NOW cancel done' } }),
        { key: 'cancel_done_now' },
      )
      assert.equal(r.status, 200, r.text)
      assert.equal(r.body.kind, 'asset')
      const assetUrl = r.body.asset.url
      const jobId = assetUrl.split('/').pop()
      const cancelUrl = `${bridgeBase}/promptforge/jobs/${jobId}/cancel`
      const delBefore = mockState.deletes.length
      const c = await postCancel(cancelUrl)
      assert.equal(c.status, 200, c.text)
      assert.deepEqual(c.body, { ok: true, canceled: false, status: 'completed' })
      assert.equal(mockState.deletes.length, delBefore, '已完成 job 取消不调用上游 DELETE')
      const assetRes = await jsonFetch(assetUrl)
      assert.equal(assetRes.status, 200)
      assert.ok(Buffer.from(await assetRes.arrayBuffer()).equals(MP4_BYTES), 'done job 取消后资产仍可下载')

      const errRun = await postGenerate(
        bridgeBase,
        makeReq({ requestId: 'cancel_after_fail', shot: { prompt: 'fail later cancel' } }),
        { key: 'cancel_after_fail' },
      )
      assert.equal(errRun.status, 200, errRun.text)
      const mockErrJob = mockState.jobs.get(mockState.posts.at(-1).id)
      mockErrJob.status = 'failed'
      await sleep(150)
      const failedPoll = await getJson(errRun.body.pending.statusUrl)
      assert.equal(failedPoll.status, 200, failedPoll.text)
      assert.equal(failedPoll.body.ok, false)
      const delBeforeErr = mockState.deletes.length
      const cancelErr = await postCancel(errRun.body.pending.cancelUrl)
      assert.equal(cancelErr.status, 200, cancelErr.text)
      assert.deepEqual(cancelErr.body, { ok: true, canceled: false, status: 'error' })
      assert.equal(mockState.deletes.length, delBeforeErr, 'error job 取消不调用上游 DELETE')
    },
  )

  await runCheck('取消端点鉴权/路由：无令牌/错误令牌 401、恶意 Origin 403、非 POST 405、未知 job 404', async () => {
    const noToken = await postCancel(`${bridgeBase}/promptforge/jobs/nope/cancel`, { token: null })
    assert.equal(noToken.status, 401)
    const wrongToken = await postCancel(`${bridgeBase}/promptforge/jobs/nope/cancel`, { token: 'wrong-token' })
    assert.equal(wrongToken.status, 401)
    const evil = await postCancel(`${bridgeBase}/promptforge/jobs/nope/cancel`, {
      origin: 'http://evil.example.com',
    })
    assert.equal(evil.status, 403)
    const getMethod = await getJson(`${bridgeBase}/promptforge/jobs/nope/cancel`)
    assert.equal(getMethod.status, 405)
    assert.equal(getMethod.headers.get('allow'), 'POST')
    const delBefore = mockState.deletes.length
    const unknown = await postCancel(`${bridgeBase}/promptforge/jobs/does-not-exist/cancel`)
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.ok, false)
    assert.match(unknown.body.error, /不存在|过期/)
    assert.equal(mockState.deletes.length, delBefore, '未知 job 取消不应调用上游 DELETE')
  })

  await runCheck('上游取消失败：5xx→502、4xx→400 且错误脱敏；job 保持 pending 可重试取消', async () => {
    const r500 = await postGenerate(
      bridgeBase,
      makeReq({ requestId: 'cancel_fail500', shot: { prompt: 'CANCEL_500 clip' } }),
      { key: 'cancel_fail500' },
    )
    assert.equal(r500.status, 200, r500.text)
    const mockJob500 = mockState.jobs.get(mockState.posts.at(-1).id)
    const delBefore = mockState.deletes.length
    const c500 = await postCancel(r500.body.pending.cancelUrl)
    assert.equal(c500.status, 502, c500.text)
    assert.equal(c500.body.ok, false)
    assert.match(c500.body.error, /取消上游视频任务失败/)
    assert.match(c500.body.error, /上游视频接口返回 500/)
    assert.ok(c500.body.error.includes('***'))
    assert.ok(!c500.text.includes(API_KEY), '取消失败响应不得泄漏 API key')
    assert.ok(!c500.text.includes(`Bearer ${API_KEY}`), '取消失败响应不得泄漏 Authorization')
    assert.equal(mockState.deletes.length, delBefore + 1)
    assert.equal(mockState.deletes.at(-1).auth, `Bearer ${API_KEY}`)

    const stillPending = await getJson(r500.body.pending.statusUrl)
    assert.equal(stillPending.status, 200, stillPending.text)
    assert.ok(stillPending.body.pending, '上游取消失败后 job 应保持 pending')
    assert.equal(stillPending.body.pending.cancelUrl, r500.body.pending.cancelUrl)

    mockJob500.cancelMode = ''
    const retry = await postCancel(r500.body.pending.cancelUrl)
    assert.equal(retry.status, 200, retry.text)
    assert.deepEqual(retry.body, { ok: true, canceled: true })
    assert.equal(mockState.deletes.length, delBefore + 2)

    const r400 = await postGenerate(
      bridgeBase,
      makeReq({ requestId: 'cancel_fail400', shot: { prompt: 'CANCEL_400 clip' } }),
      { key: 'cancel_fail400' },
    )
    assert.equal(r400.status, 200, r400.text)
    const c400 = await postCancel(r400.body.pending.cancelUrl)
    assert.equal(c400.status, 400, c400.text)
    assert.equal(c400.body.ok, false)
    assert.match(c400.body.error, /取消上游视频任务失败/)
    assert.match(c400.body.error, /上游视频接口返回 400/)
    assert.ok(!c400.text.includes(API_KEY))
    const status400 = await getJson(r400.body.pending.statusUrl)
    assert.equal(status400.status, 200)
    assert.ok(status400.body.pending, '取消 4xx 不应误标已取消')
  })

  await runCheck('上游取消 404：视为任务已不存在，仍标记 canceled 并返回 {ok:true,canceled:true}', async () => {
    const r = await postGenerate(
      bridgeBase,
      makeReq({ requestId: 'cancel_404', shot: { prompt: 'CANCEL_404 clip' } }),
      { key: 'cancel_404' },
    )
    assert.equal(r.status, 200, r.text)
    const delBefore = mockState.deletes.length
    const c = await postCancel(r.body.pending.cancelUrl)
    assert.equal(c.status, 200, c.text)
    assert.deepEqual(c.body, { ok: true, canceled: true })
    assert.equal(mockState.deletes.length, delBefore + 1)
    const status = await getJson(r.body.pending.statusUrl)
    assert.equal(status.status, 200)
    assert.equal(status.body.ok, false)
    assert.equal(status.body.error, '任务已取消')
  })

  /* ---- 上限 / 淘汰 / TTL ---- */
  await runCheck('并发与任务上限：maxPending 超限 429 + Retry-After；完成后新任务淘汰旧 done job', async () => {
    const small = await startExtraBridge({ maxPending: 1, maxJobs: 1 })
    const before = mockState.posts.length
    const r1 = await postGenerate(small.base, makeReq({ requestId: 'limit_a', shot: { prompt: 'limit job' } }), {
      key: 'limit_a',
    })
    assert.equal(r1.status, 200, r1.text)
    assert.equal(mockState.posts.length, before + 1)

    const r2 = await postGenerate(small.base, makeReq({ requestId: 'limit_b', shot: { prompt: 'limit job 2' } }), {
      key: 'limit_b',
    })
    assert.equal(r2.status, 429, r2.text)
    assert.equal(r2.body.ok, false)
    assert.match(r2.body.error, /已满/)
    assert.equal(r2.headers.get('retry-after'), '2')
    assert.equal(mockState.posts.length, before + 1, '超限请求不得触发上游')

    // 让第一个 job 完成，随后新提交应淘汰旧的 done job（maxJobs=1）
    const firstMockJob = mockState.jobs.get(mockState.posts.at(-1).id)
    firstMockJob.status = 'completed'
    await sleep(150)
    const done = await getJson(r1.body.pending.statusUrl)
    assert.equal(done.status, 200, done.text)
    assert.equal(done.body.kind, 'asset')
    const oldAssetUrl = done.body.asset.url
    const oldStatusUrl = r1.body.pending.statusUrl

    const r3 = await postGenerate(small.base, makeReq({ requestId: 'limit_c', shot: { prompt: 'limit job 3' } }), {
      key: 'limit_c',
    })
    assert.equal(r3.status, 200, r3.text)
    assert.ok(r3.body.pending && r3.body.pending.statusUrl)
    const oldAsset = await getJson(oldAssetUrl)
    assert.equal(oldAsset.status, 404, '旧 done job 应被淘汰')
    const oldStatus = await getJson(oldStatusUrl)
    assert.equal(oldStatus.status, 404)
  })

  await runCheck('TTL：job 过期后状态/资产端点 404（惰性清理）', async () => {
    // 原实现 jobTtlMs: 250 + 仅 sleep(330) 隐含「生成完成时未超 TTL」的墙钟上界假设：
    // 在 CI 高负载下 POST /generate 本身耗时可达 428ms（run 52912814999 quality-gate 实测），job 在返回前已过期，
    // 导致 before.status 断言期望 200 实际 404。现改为 60s 充足余量保证生成与未过期读取期间绝不过期，
    // 过期验证用进程内受控 Date.now 偏移推进（server cleanupExpired 默认参数每次调用 Date.now() 动态读取），
    // finally 恢复原 Date.now；不推进时钟时 404 断言必失败，因此该用例仍真实验证 TTL 惰性清理而非放宽语义。
    const tiny = await startExtraBridge({ jobTtlMs: 60_000 })
    const realNow = Date.now
    try {
      const r = await postGenerate(tiny.base, makeReq({ requestId: 'ttl_done', shot: { prompt: 'DONE_NOW ttl' } }), {
        key: 'ttl_done',
      })
      assert.equal(r.status, 200, r.text)
      assert.equal(r.body.kind, 'asset')
      const assetUrl = r.body.asset.url
      const statusUrl = assetUrl.replace('/promptforge/assets/', '/promptforge/jobs/')
      const before = await jsonFetch(assetUrl)
      assert.equal(before.status, 200)
      await before.arrayBuffer()
      Date.now = () => realNow() + 120_000
      const expiredAsset = await getJson(assetUrl)
      assert.equal(expiredAsset.status, 404)
      const expiredStatus = await getJson(statusUrl)
      assert.equal(expiredStatus.status, 404)
    } finally {
      Date.now = realNow
    }
  })

  /* ---- CLI ---- */
  await runCheck('CLI：缺少 PF_CLOUD_VIDEO_API_KEY 启动失败；--check 通过且不回显 API key / token', async () => {
    let threw = false
    try {
      createCloudVideoServer({ ...baseBridgeConfig(), apiKey: '' })
    } catch (e) {
      threw = /PF_CLOUD_VIDEO_API_KEY/.test(e instanceof Error ? e.message : String(e))
    }
    assert.equal(threw, true, 'createCloudVideoServer 缺少 API key 应抛错')

    const env = { ...process.env }
    for (const k of Object.keys(env)) {
      if (k.startsWith('PF_CLOUD_') || k === 'PF_TOKEN' || k === 'PF_PORT' || k === 'PORT') delete env[k]
    }

    const missing = spawnSync(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env: { ...env, PF_CLOUD_VIDEO_PORT: '0' },
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.notEqual(missing.status, 0, '缺少 PF_CLOUD_VIDEO_API_KEY 应退出非 0')
    assert.match(String(missing.stderr || ''), /PF_CLOUD_VIDEO_API_KEY/)

    const okRun = spawnSync(process.execPath, [SERVER_ENTRY, '--check'], {
      cwd: ROOT,
      env: {
        ...env,
        PF_CLOUD_VIDEO_API_KEY: API_KEY,
        PF_TOKEN: TOKEN,
        PF_CLOUD_VIDEO_MODEL: MODEL,
        PF_CLOUD_VIDEO_BASE_URL: `${mockBase}/v1`,
        PF_CLOUD_VIDEO_SIZE: '640x360',
        PF_CLOUD_VIDEO_SECONDS: '5,10',
      },
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.equal(okRun.status, 0, String(okRun.stderr || ''))
    const out = `${okRun.stdout || ''}${okRun.stderr || ''}`
    assert.match(out, /配置检查通过/)
    assert.match(out, /仅片段，不支持关键帧/)
    assert.ok(!out.includes(API_KEY), '--check 输出不得包含 API key')
    assert.ok(!out.includes(TOKEN), '--check 输出不得包含桥接 token')
  })
}

async function runCheck(name, fn) {
  let ok = false
  let detail = ''
  try {
    const r = await fn()
    if (r === true || r === undefined) ok = true
    else if (typeof r === 'string') detail = r
  } catch (e) {
    detail = e instanceof Error ? e.message : String(e)
  }
  check(name, ok, detail)
}

try {
  await main()
} catch (e) {
  check('测试环境启动', false, e instanceof Error ? e.stack || e.message : String(e))
} finally {
  for (const b of [bridge, ...extraBridges]) {
    if (!b) continue
    try {
      await b.close()
    } catch {
      /* ignore */
    }
  }
  if (mock) {
    mock.closeAllConnections?.()
    await new Promise((r) => mock.close(() => r()))
  }
}

summary()
