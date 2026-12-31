/**
 * 云端图像代理桥接端到端检查（自动纳入 npm run check，独立运行 < 20s）。
 *
 * 结构：
 *   - 纯逻辑断言：bridge/cloud-images/lib.mjs（base URL / size / prompt / 校验 / URL 白名单 / 脱敏）；
 *   - 端到端：本进程起 mock OpenAI 兼容上游 HTTP server，子进程启动真实桥接入口
 *     bridge/cloud-images/server.mjs（临时随机端口 + 测试环境变量），通过真实 HTTP 覆盖：
 *     401、Origin/CORS、/health、keyframe b64_json 成功、url 分支与下载限制、
 *     上游 500/401 映射与密钥不泄漏、超时、客户端取消、幂等、body 超限、非法 JSON、
 *     clip 拒绝、缺 prompt、--check 与缺少 PF_CLOUD_API_KEY 的启动失败。
 *
 * 用法：node --experimental-strip-types scripts/check-cloud-bridge.mjs
 */
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import {
  MAX_BODY_BYTES,
  MAX_PROMPT_CHARS,
  buildPrompt,
  extractImageResult,
  imagesGenerationsUrl,
  isAllowedDownloadUrl,
  mapUpstreamError,
  mimeFromBytes,
  normalizeBaseUrl,
  pickImageSize,
  sanitizeText,
  validateGenerateRequest,
} from '../bridge/cloud-images/lib.mjs'
import { PROVIDER_PRESETS } from '../src/lib/providerpresets.ts'
import { createChecker } from './_harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE_ENTRY = path.join(ROOT, 'bridge', 'cloud-images', 'server.mjs')
const { check, summary } = createChecker()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const TOKEN = 'pf-test-bridge-token'
const API_KEY = 'sk-test-secret-key-123456'
const MODEL = 'mock-image-1'
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_BYTES = Buffer.from(PNG_B64, 'base64')
const BIG_BYTES = Buffer.alloc(1000, 0x41)

/* ---------------- 纯逻辑 ---------------- */

check(
  'lib：base URL 归一化（去尾斜杠 / 拒绝非 http(s) 与内嵌凭据）',
  normalizeBaseUrl(' https://api.openai.com/v1/ ') === 'https://api.openai.com/v1' &&
    normalizeBaseUrl('https://api.openai.com/v1///') === 'https://api.openai.com/v1' &&
    normalizeBaseUrl('http://127.0.0.1:9000/v1') === 'http://127.0.0.1:9000/v1' &&
    normalizeBaseUrl('ftp://x/v1') === null &&
    normalizeBaseUrl('https://u:p@x/v1') === null &&
    normalizeBaseUrl('') === null,
)
check(
  'lib：/images/generations 拼接（默认 OpenAI base、已带后缀不重复）',
  imagesGenerationsUrl('https://api.openai.com/v1') === 'https://api.openai.com/v1/images/generations' &&
    imagesGenerationsUrl('https://proxy.example.com/openai/v1/') ===
      'https://proxy.example.com/openai/v1/images/generations' &&
    imagesGenerationsUrl('https://x/v1/images/generations') === 'https://x/v1/images/generations',
)
check(
  'lib：宽高比 → size（横 / 纵 / 方 / 未知）',
  pickImageSize({ aspect: '16:9' }) === '1536x1024' &&
    pickImageSize({ aspect: '9:16' }) === '1024x1536' &&
    pickImageSize({ aspect: '4:3' }) === '1536x1024' &&
    pickImageSize({ aspect: '3:4' }) === '1024x1536' &&
    pickImageSize({ aspect: '1:1' }) === '1024x1024' &&
    pickImageSize({ aspect: 'unknown' }) === '1024x1024' &&
    pickImageSize({}) === '1024x1024',
)
check(
  'lib：显式 width/height 优先于 aspect',
  pickImageSize({ aspect: '16:9', width: 512, height: 1024 }) === '1024x1536' &&
    pickImageSize({ aspect: '9:16', width: 1920, height: 1080 }) === '1536x1024',
)
check(
  'lib：prompt 拼接风格前缀与负向词（已带风格不重复）',
  buildPrompt({ project: { style: 'noir' }, shot: { prompt: 'a cat', negative: 'blur' } }) ===
    'noir. a cat\n\nNegative prompt: blur' &&
    buildPrompt({ project: { style: 'noir' }, shot: { prompt: 'noir. a cat' } }) === 'noir. a cat' &&
    buildPrompt({ shot: { action: 'walk' } }) === 'walk',
)
check(
  'lib：校验拒绝 clip / 非法 kind / 空 prompt / 超长 prompt',
  validateGenerateRequest({ kind: 'clip', shot: { prompt: 'x' } }).includes('仅支持关键帧') &&
    validateGenerateRequest({ kind: 'other', shot: { prompt: 'x' } }).includes('kind') &&
    validateGenerateRequest({ kind: 'keyframe', shot: { prompt: '   ' } }).includes('prompt') &&
    validateGenerateRequest({ kind: 'keyframe', shot: { prompt: 'a'.repeat(MAX_PROMPT_CHARS + 1) } }).includes(
      String(MAX_PROMPT_CHARS),
    ) &&
    validateGenerateRequest({ kind: 'keyframe', shot: { prompt: 'a'.repeat(MAX_PROMPT_CHARS) } }) === '',
)
check(
  'lib：解析上游 data[0].b64_json / data[0].url / 缺失',
  (() => {
    const b = extractImageResult({ data: [{ b64_json: 'AAAA' }] })
    const u = extractImageResult({ data: [{ url: 'http://127.0.0.1:1/a.png' }] })
    const n = extractImageResult({ data: [{}] })
    return b?.kind === 'b64' && b.b64 === 'AAAA' && u?.kind === 'url' && n === null
  })(),
)
check(
  'lib：下载 URL 只允许同上游主机的 http(s)',
  isAllowedDownloadUrl('https://api.openai.com/files/a.png', 'https://api.openai.com/v1') === true &&
    isAllowedDownloadUrl('http://127.0.0.1:9000/files/a.png', 'http://127.0.0.1:9000/v1') === true &&
    isAllowedDownloadUrl('https://evil.example.com/a.png', 'https://api.openai.com/v1') === false &&
    isAllowedDownloadUrl('http://127.0.0.1:9001/a.png', 'http://127.0.0.1:9000/v1') === false &&
    isAllowedDownloadUrl('ftp://api.openai.com/a.png', 'https://api.openai.com/v1') === false &&
    isAllowedDownloadUrl('https://u:p@api.openai.com/a.png', 'https://api.openai.com/v1') === false,
)
check(
  'lib：MIME 魔数识别（PNG / JPEG / WEBP）',
  mimeFromBytes(PNG_BYTES) === 'image/png' &&
    mimeFromBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0])) === 'image/jpeg' &&
    mimeFromBytes(Buffer.from('RIFF0000WEBP', 'ascii')) === 'image/webp',
)
check(
  'lib：上游错误与文本脱敏（不泄漏 key / Bearer）',
  (() => {
    const text = sanitizeText(`Authorization: Bearer ${API_KEY} key=${API_KEY}`, API_KEY)
    const mapped = mapUpstreamError(500, JSON.stringify({ error: { message: `boom ${API_KEY}` } }), API_KEY)
    const auth = mapUpstreamError(401, '{"error":{"message":"bad key"}}', API_KEY)
    return (
      !text.includes(API_KEY) &&
      text.includes('***') &&
      mapped.includes('500') &&
      mapped.includes('***') &&
      !mapped.includes(API_KEY) &&
      auth.includes('鉴权失败') &&
      !auth.includes(API_KEY)
    )
  })(),
)
check(
  '预设：cloud-images 指向 8190 桥接、仅 keyframe、requiresBridge',
  (() => {
    const p = PROVIDER_PRESETS.find((x) => x.id === 'cloud-images')
    return (
      !!p &&
      p.endpoint === 'http://127.0.0.1:8190/promptforge/generate' &&
      p.healthUrl === 'http://127.0.0.1:8190/health' &&
      p.capabilities.join(',') === 'keyframe' &&
      p.requiresBridge === true &&
      typeof p.bridgeHint === 'string' &&
      p.bridgeHint.includes('bridge:cloud-images')
    )
  })(),
)

/* ---------------- 端到端 ---------------- */

const mockState = { calls: [], downloads: 0, aborted: 0 }
let mock
let mockBase = ''
let child = null
let childStdout = ''
let childStderr = ''
let base = ''

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function startMock() {
  mock = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const send = (status, body, type = 'application/json') => {
      if (res.writableEnded) return
      const buf = Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
      res.writeHead(status, { 'content-type': type, 'content-length': buf.length })
      res.end(buf)
    }
    if (url.pathname === '/files/ok.png' && req.method === 'GET') {
      mockState.downloads++
      return send(200, PNG_BYTES, 'image/png')
    }
    if (url.pathname === '/files/big.png' && req.method === 'GET') {
      mockState.downloads++
      return send(200, BIG_BYTES, 'image/png')
    }
    if (url.pathname === '/v1/images/generations' && req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      let body = null
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        /* 保留 null */
      }
      const call = { body, auth: req.headers.authorization || '', aborted: false }
      mockState.calls.push(call)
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
          error: { message: `mock upstream exploded key=${API_KEY} header=Bearer ${API_KEY}` },
        })
      }
      if (prompt.includes('FAIL401')) return send(401, { error: { message: 'invalid api key' } })
      if (prompt.includes('RETURN_URL')) return send(200, { data: [{ url: `${mockBase}/files/ok.png` }] })
      if (prompt.includes('RETURN_BIG')) return send(200, { data: [{ url: `${mockBase}/files/big.png` }] })
      if (prompt.includes('RETURN_BADURL')) {
        return send(200, { data: [{ url: 'http://evil.invalid/files/ok.png' }] })
      }
      return send(200, { data: [{ b64_json: PNG_B64 }] })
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

async function startBridge() {
  const port = await getFreePort()
  base = `http://127.0.0.1:${port}`
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('PF_CLOUD_') || k === 'PF_TOKEN' || k === 'PF_PORT') delete env[k]
  child = spawn(process.execPath, [BRIDGE_ENTRY], {
    cwd: ROOT,
    env: {
      ...env,
      PF_CLOUD_HOST: '127.0.0.1',
      PF_CLOUD_PORT: String(port),
      PF_TOKEN: TOKEN,
      PF_CLOUD_API_KEY: API_KEY,
      PF_CLOUD_BASE_URL: `${mockBase}/v1`,
      PF_CLOUD_MODEL: MODEL,
      PF_CLOUD_TIMEOUT_MS: '800',
      PF_CLOUD_MAX_IMAGE_BYTES: '300',
      PF_CLOUD_MAX_CONCURRENT: '4',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => {
    childStdout += d
  })
  child.stderr.on('data', (d) => {
    childStderr += d
  })
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`桥接进程提前退出（code=${child.exitCode}）：${childStderr || childStdout}`)
    }
    try {
      const res = await fetch(`${base}/health`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(500),
      })
      if (res.status === 200) return
    } catch {
      /* 尚未就绪 */
    }
    await sleep(50)
  }
  throw new Error(`桥接未就绪：${childStderr || childStdout}`)
}

const makeReq = (over = {}) => ({
  format: 'prompt-forge-generation-request',
  version: 1,
  requestId: over.requestId || `run_${Math.random().toString(36).slice(2, 8)}`,
  kind: over.kind || 'keyframe',
  project: { id: 'p1', title: 'T', logline: '', style: 'noir', aspect: '16:9', ...(over.project || {}) },
  shot: {
    id: 's1',
    index: 1,
    durationSec: 5,
    camera: '中景',
    action: 'walk',
    prompt: 'a cat',
    negative: 'blur',
    ...(over.shot || {}),
  },
  assets: over.assets || [],
})

async function postJson(body, opts = {}) {
  const headers = { 'content-type': 'application/json' }
  if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? TOKEN}`
  if (opts.key) headers['idempotency-key'] = opts.key
  if (opts.origin) headers.origin = opts.origin
  const res = await fetch(`${base}/promptforge/generate`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  })
  const text = await res.text()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    /* 保留 null */
  }
  return { status: res.status, body: parsed, text, headers: res.headers }
}

async function getHealth(token = TOKEN) {
  const headers = {}
  if (token !== null) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${base}/health`, { headers, signal: AbortSignal.timeout(3000) })
  const text = await res.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    /* 保留 null */
  }
  return { status: res.status, body, text, headers: res.headers }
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

  await runCheck('health：ok / capabilities=[keyframe] / 不回显 token 与 API key', async () => {
    const r = await getHealth()
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.deepEqual(r.body.capabilities, ['keyframe'])
    assert.equal(r.body.model, MODEL)
    assert.equal(r.body.token, undefined)
    assert.equal(r.body.apiKey, undefined)
    assert.ok(!r.text.includes(TOKEN), 'health 不得回显桥接 token')
    assert.ok(!r.text.includes(API_KEY), 'health 不得回显上游 API key')
  })

  await runCheck('鉴权：无令牌 / 错误令牌返回 401（含 /health 与生成）', async () => {
    const none = await getHealth(null)
    assert.equal(none.status, 401)
    const wrong = await getHealth('wrong-token')
    assert.equal(wrong.status, 401)
    const postNone = await postJson(makeReq({ requestId: 'run_noauth' }), { token: null, key: 'run_noauth' })
    assert.equal(postNone.status, 401)
    const postWrong = await postJson(makeReq({ requestId: 'run_wrongauth' }), {
      token: 'wrong-token',
      key: 'run_wrongauth',
    })
    assert.equal(postWrong.status, 401)
  })

  await runCheck('Origin：恶意来源预检/请求均 403；本机 / Tauri / IPv6 环回放行并回显 CORS', async () => {
    const evilPre = await fetch(`${base}/promptforge/generate`, {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.example.com' },
    })
    assert.equal(evilPre.status, 403)
    assert.equal(evilPre.headers.get('access-control-allow-origin'), null)

    const evilPost = await postJson(makeReq({ requestId: 'run_evil' }), {
      key: 'run_evil',
      origin: 'http://evil.example.com',
    })
    assert.equal(evilPost.status, 403)
    assert.equal(evilPost.body.ok, false)

    const okPre = await fetch(`${base}/promptforge/generate`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5173' },
    })
    assert.equal(okPre.status, 204)
    assert.equal(okPre.headers.get('access-control-allow-origin'), 'http://localhost:5173')
    assert.match(okPre.headers.get('access-control-allow-headers') || '', /idempotency-key/)
    assert.match(okPre.headers.get('access-control-allow-headers') || '', /authorization/)

    const tauriPre = await fetch(`${base}/promptforge/generate`, {
      method: 'OPTIONS',
      headers: { origin: 'tauri://localhost' },
    })
    assert.equal(tauriPre.status, 204)

    const ipv6Pre = await fetch(`${base}/promptforge/generate`, {
      method: 'OPTIONS',
      headers: { origin: 'http://[::1]:5173' },
    })
    assert.equal(ipv6Pre.status, 204)
    assert.equal(ipv6Pre.headers.get('access-control-allow-origin'), 'http://[::1]:5173')
  })

  await runCheck(
    'keyframe 成功（b64_json）：返回 asset/dataUrl/mime，上游收到 model/prompt/size 与 Bearer',
    async () => {
      const before = mockState.calls.length
      const r = await postJson(makeReq({ requestId: 'run_b64' }), {
        key: 'run_b64',
        origin: 'http://localhost:5173',
      })
      assert.equal(r.status, 200, r.text)
      assert.equal(r.body.ok, true)
      assert.equal(r.body.kind, 'asset')
      assert.equal(r.body.asset.mime, 'image/png')
      assert.equal(r.body.asset.dataUrl, `data:image/png;base64,${PNG_B64}`)
      assert.ok(String(r.body.providerRunId || '').startsWith('cloud_'))
      assert.equal(r.headers.get('access-control-allow-origin'), 'http://localhost:5173')
      assert.equal(mockState.calls.length, before + 1)
      const call = mockState.calls.at(-1)
      assert.equal(call.auth, `Bearer ${API_KEY}`)
      assert.deepEqual(call.body, {
        model: MODEL,
        prompt: 'noir. a cat\n\nNegative prompt: blur',
        size: '1536x1024',
      })
    },
  )

  await runCheck('keyframe：纵向画幅映射 1024x1536，显式 params.width/height 优先', async () => {
    const r1 = await postJson(makeReq({ requestId: 'run_portrait', project: { aspect: '9:16' } }), {
      key: 'run_portrait',
    })
    assert.equal(r1.status, 200)
    assert.equal(mockState.calls.at(-1).body.size, '1024x1536')
    const r2 = await postJson(
      makeReq({
        requestId: 'run_params',
        project: { aspect: '1:1' },
        shot: { prompt: 'p', params: { width: 1920, height: 1080 } },
      }),
      { key: 'run_params' },
    )
    assert.equal(r2.status, 200)
    assert.equal(mockState.calls.at(-1).body.size, '1536x1024')
  })

  await runCheck('url 分支：同上游主机下载成功并转 dataUrl', async () => {
    const before = mockState.downloads
    const r = await postJson(makeReq({ requestId: 'run_url', shot: { prompt: 'RETURN_URL a cat' } }), {
      key: 'run_url',
    })
    assert.equal(r.status, 200, r.text)
    assert.equal(r.body.kind, 'asset')
    assert.equal(r.body.asset.mime, 'image/png')
    assert.equal(r.body.asset.dataUrl, `data:image/png;base64,${PNG_B64}`)
    assert.equal(mockState.downloads, before + 1)
  })

  await runCheck('url 分支：非上游主机 URL 被拒绝（502，不发起下载）', async () => {
    const before = mockState.downloads
    const r = await postJson(makeReq({ requestId: 'run_badurl', shot: { prompt: 'RETURN_BADURL x' } }), {
      key: 'run_badurl',
    })
    assert.equal(r.status, 502)
    assert.equal(r.body.ok, false)
    assert.match(r.body.error, /主机|允许范围/)
    assert.equal(mockState.downloads, before)
  })

  await runCheck('url 分支：下载超过大小上限被拒绝（502）', async () => {
    const r = await postJson(makeReq({ requestId: 'run_bigimg', shot: { prompt: 'RETURN_BIG x' } }), {
      key: 'run_bigimg',
    })
    assert.equal(r.status, 502)
    assert.equal(r.body.ok, false)
    assert.match(r.body.error, /超过/)
  })

  await runCheck('上游 500 → 502 明确错误，响应与错误文本不泄漏 API key', async () => {
    const r = await postJson(makeReq({ requestId: 'run_fail500', shot: { prompt: 'FAIL500 x' } }), {
      key: 'run_fail500',
    })
    assert.equal(r.status, 502)
    assert.equal(r.body.ok, false)
    assert.match(r.body.error, /上游图像接口返回 500/)
    assert.ok(!r.text.includes(API_KEY), '错误响应不得包含 API key')
    assert.ok(!r.text.includes('Bearer ' + API_KEY), '错误响应不得包含 Authorization')
  })

  await runCheck('上游 401 → 400 非重试鉴权失败提示（不泄漏 key、不触发前端重试）', async () => {
    const r = await postJson(makeReq({ requestId: 'run_fail401', shot: { prompt: 'FAIL401 x' } }), {
      key: 'run_fail401',
    })
    assert.equal(r.status, 400)
    assert.match(r.body.error, /鉴权失败/)
    assert.ok(!r.text.includes(API_KEY))
  })

  await runCheck('超时：上游挂起超过 PF_CLOUD_TIMEOUT_MS → 504 并中止上游连接', async () => {
    const t0 = Date.now()
    const r = await postJson(makeReq({ requestId: 'run_timeout', shot: { prompt: 'HANG timeout' } }), {
      key: 'run_timeout',
    })
    const elapsed = Date.now() - t0
    assert.equal(r.status, 504, r.text)
    assert.equal(r.body.ok, false)
    assert.match(r.body.error, /超时/)
    assert.ok(elapsed >= 500, `超时过短：${elapsed}ms`)
    assert.ok(elapsed < 5000, `超时过长：${elapsed}ms`)
    const call = mockState.calls.find((c) => String(c.body?.prompt || '').includes('HANG timeout'))
    assert.ok(call, 'mock 应收到挂起请求')
    assert.equal(await waitFor(() => call.aborted, 1500), true, '超时后应中止上游连接')
  })

  await runCheck('取消：客户端中止请求后桥接中止上游，且服务仍可用', async () => {
    const abortedBefore = mockState.aborted
    const marker = 'HANG cancel me'
    const ac = new AbortController()
    const p = fetch(`${base}/promptforge/generate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        'idempotency-key': 'run_cancel',
      },
      body: JSON.stringify(makeReq({ requestId: 'run_cancel', shot: { prompt: marker } })),
      signal: ac.signal,
    })
    assert.equal(
      await waitFor(() => mockState.calls.some((c) => String(c.body?.prompt || '').includes(marker)), 3000),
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
    const health = await getHealth()
    assert.equal(health.status, 200)
    assert.equal(health.body.ok, true)
  })

  await runCheck('幂等：相同 Idempotency-Key 第二次不重复请求上游（命中缓存）', async () => {
    const before = mockState.calls.length
    const body = makeReq({ requestId: 'run_idem_seq', shot: { prompt: 'a dog' } })
    const r1 = await postJson(body, { key: 'idem-seq-1' })
    const r2 = await postJson(body, { key: 'idem-seq-1' })
    assert.equal(r1.status, 200, r1.text)
    assert.equal(r2.status, 200, r2.text)
    assert.equal(r2.body.asset.dataUrl, r1.body.asset.dataUrl)
    assert.equal(mockState.calls.length, before + 1)
    assert.equal(r2.headers.get('x-idempotent-replay'), '1')
  })

  await runCheck('幂等：同 key 并发请求只打一次上游', async () => {
    const before = mockState.calls.length
    const body = makeReq({ requestId: 'run_idem_conc', shot: { prompt: 'a bird' } })
    const [c1, c2] = await Promise.all([postJson(body, { key: 'idem-conc-1' }), postJson(body, { key: 'idem-conc-1' })])
    assert.equal(c1.status, 200, c1.text)
    assert.equal(c2.status, 200, c2.text)
    assert.equal(c1.body.asset.dataUrl, c2.body.asset.dataUrl)
    assert.equal(mockState.calls.length, before + 1)
  })

  await runCheck('body 超限（>1MB）→ 413，不触发上游', async () => {
    const before = mockState.calls.length
    const big = JSON.stringify({
      ...makeReq({ requestId: 'run_bigbody' }),
      padding: 'x'.repeat(MAX_BODY_BYTES + 64),
    })
    const r = await postJson(big, { key: 'run_bigbody' })
    assert.equal(r.status, 413, r.text)
    assert.equal(r.body.ok, false)
    assert.match(r.body.error, /超过/)
    assert.equal(mockState.calls.length, before)
  })

  await runCheck('非法 JSON → 400', async () => {
    const r = await postJson('{not-json', { key: 'run_badjson' })
    assert.equal(r.status, 400)
    assert.match(r.body.error, /JSON/)
  })

  await runCheck('非 keyframe（clip）→ 400 明确不支持，不触发上游', async () => {
    const before = mockState.calls.length
    const r = await postJson(makeReq({ requestId: 'run_clip', kind: 'clip' }), { key: 'run_clip' })
    assert.equal(r.status, 400)
    assert.equal(r.body.ok, false)
    assert.match(r.body.error, /仅支持关键帧/)
    assert.match(r.body.error, /clip/)
    assert.equal(mockState.calls.length, before)
  })

  await runCheck('缺 prompt → 400；未知路由 → 404', async () => {
    const r = await postJson(makeReq({ requestId: 'run_noprompt', shot: { prompt: '', action: '' } }), {
      key: 'run_noprompt',
    })
    assert.equal(r.status, 400)
    assert.match(r.body.error, /prompt/)
    const notFound = await fetch(`${base}/nope`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(3000),
    })
    assert.equal(notFound.status, 404)
  })

  await runCheck('CLI：--check 通过且不回显密钥；缺少 PF_CLOUD_API_KEY 时启动失败', async () => {
    const env = { ...process.env }
    for (const k of Object.keys(env))
      if (k.startsWith('PF_CLOUD_') || k === 'PF_TOKEN' || k === 'PF_PORT') delete env[k]

    const missing = spawnSync(process.execPath, [BRIDGE_ENTRY], {
      cwd: ROOT,
      env: { ...env, PF_CLOUD_PORT: '0' },
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.notEqual(missing.status, 0, '缺少 PF_CLOUD_API_KEY 应退出非 0')
    assert.match(String(missing.stderr || ''), /PF_CLOUD_API_KEY/)

    const okRun = spawnSync(process.execPath, [BRIDGE_ENTRY, '--check'], {
      cwd: ROOT,
      env: {
        ...env,
        PF_CLOUD_API_KEY: API_KEY,
        PF_TOKEN: TOKEN,
        PF_CLOUD_MODEL: MODEL,
        PF_CLOUD_BASE_URL: `${mockBase}/v1`,
      },
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.equal(okRun.status, 0, String(okRun.stderr || ''))
    const out = `${okRun.stdout || ''}${okRun.stderr || ''}`
    assert.match(out, /配置检查通过/)
    assert.ok(!out.includes(API_KEY), '--check 输出不得包含 API key')
    assert.ok(!out.includes(TOKEN), '--check 输出不得包含桥接 token')
  })
}

try {
  await main()
} catch (e) {
  check('测试环境启动', false, e instanceof Error ? e.message : String(e))
} finally {
  if (child && child.exitCode === null) {
    child.kill()
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(1500)])
  }
  if (mock) {
    mock.closeAllConnections?.()
    await new Promise((r) => mock.close(() => r()))
  }
}

summary()
