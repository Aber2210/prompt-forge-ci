/**
 * ComfyUI 桥接端到端冒烟：真实 HTTP + mock ComfyUI。
 *
 * 不依赖真实模型，验证：契约 → workflow 替换 → 提交 → 轮询 → 下载 → 契约响应，
 * 以及幂等键、关键帧上传、失败透传、CORS 预检。
 *
 * 用法：npm run smoke:comfyui
 */
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createBridgeServer } from '../bridge/comfyui/server.mjs'
import { runDoctor } from '../bridge/comfyui/doctor.mjs'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_BYTES = Buffer.from(PNG, 'base64')
const WEBP_BYTES = Buffer.from('FAKEWEBP')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TMP_BASE = process.env.PF_TMP_BASE || (process.platform === 'win32' ? 'D:/Agent/.tmp' : '/tmp')

let passed = 0
async function check(name, fn) {
  await fn()
  passed++
  console.log(`  OK   ${name}`)
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return Buffer.concat(chunks)
}

async function main() {
  await fs.mkdir(TMP_BASE, { recursive: true })
  const workflowDir = await fs.mkdtemp(path.join(TMP_BASE, 'pf-comfy-'))

  await fs.writeFile(
    path.join(workflowDir, 'keyframe.json'),
    JSON.stringify({
      1: {
        class_type: 'TestNode',
        inputs: { text: '__PROMPT__', width: '__WIDTH__', seed: '__SEED__', ckpt: '__CHECKPOINT__' },
      },
    }),
  )
  await fs.writeFile(
    path.join(workflowDir, 'clip.json'),
    JSON.stringify({
      1: { class_type: 'LoadImage', inputs: { image: '__IMAGE__' } },
      2: { class_type: 'TestNode', inputs: { text: '__PROMPT__' } },
    }),
  )

  let promptCalls = 0
  let uploadCalls = 0
  let lastPrompt = null
  const historyHits = new Map()

  const mock = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type })
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body))
    }

    if (url.pathname === '/system_stats') return send(200, { ok: true })
    if (url.pathname === '/object_info') {
      return send(200, {
        TestNode: { input: { required: {} } },
        LoadImage: { input: { required: { image: [['kf.png']] } } },
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [['unit.safetensors']] } } },
      })
    }
    if (url.pathname === '/prompt' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8'))
      promptCalls++
      lastPrompt = body.prompt
      if (JSON.stringify(body.prompt).includes('FAIL')) {
        return send(500, { error: 'mock rejected' })
      }
      return send(200, { prompt_id: `p${promptCalls}` })
    }
    if (url.pathname.startsWith('/history/')) {
      const id = url.pathname.split('/').pop()
      const n = (historyHits.get(id) || 0) + 1
      historyHits.set(id, n)
      if (n < 2) return send(200, {})
      const outputs =
        id === 'p1'
          ? { 9: { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } }
          : { 7: { gifs: [{ filename: 'out.webp', subfolder: '', type: 'output' }] } }
      return send(200, { [id]: { status: { completed: true, status_str: 'success' }, outputs } })
    }
    if (url.pathname === '/view') {
      const file = url.searchParams.get('filename') || ''
      if (file.endsWith('.webp')) return send(200, WEBP_BYTES, 'image/webp')
      return send(200, PNG_BYTES, 'image/png')
    }
    if (url.pathname === '/upload/image' && req.method === 'POST') {
      await readBody(req)
      uploadCalls++
      return send(200, { name: 'kf.png', subfolder: '', type: 'input' })
    }
    send(404, { error: 'not found' })
  })
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const mockBase = `http://127.0.0.1:${mock.address().port}`

  const bridge = createBridgeServer({
    comfyUrl: mockBase,
    workflowDir,
    port: 0,
    pollMs: 50,
    jobTimeoutMs: 5000,
    checkpoint: 'unit.safetensors',
    videoCheckpoint: 'video.safetensors',
  })
  const port = await bridge.listen(0)
  const base = `http://127.0.0.1:${port}`
  const auth = { authorization: `Bearer ${bridge.config.token}` }

  try {
    await check('健康检查透传 ComfyUI', async () => {
      const res = await fetch(`${base}/health`, { headers: auth })
      const body = await res.json()
      assert.equal(res.status, 200)
      assert.equal(body.comfy, true)
    })

    await check('鉴权：错误令牌与无令牌返回 401', async () => {
      const wrong = await fetch(`${base}/health`, { headers: { Authorization: 'Bearer wrong-token' } })
      assert.equal(wrong.status, 401)
      const none = await fetch(`${base}/health`)
      assert.equal(none.status, 401)
    })

    const reqBody = {
      format: 'prompt-forge-generation-request',
      version: 1,
      requestId: 'run_test_1',
      kind: 'keyframe',
      project: { id: 'p1', title: 'T', style: 'noir', aspect: '16:9' },
      shot: { id: 's1', index: 1, prompt: 'a cat', action: 'walk', durationSec: 5, negative: 'blur' },
      assets: [],
    }

    const post = async (body, key) => {
      const res = await fetch(`${base}/promptforge/generate`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify(body),
      })
      return { status: res.status, body: await res.json() }
    }

    const waitAsset = async (statusUrl) => {
      for (let i = 0; i < 100; i++) {
        const res = await fetch(statusUrl, { headers: auth })
        const body = await res.json()
        if (body.ok && body.asset) return body.asset
        if (body.ok === false) throw new Error(body.error)
        await sleep(50)
      }
      throw new Error('等待资产超时')
    }

    const first = await post(reqBody, 'run_test_1')
    assert.equal(first.status, 200)
    assert.ok(first.body.pending?.statusUrl, '应返回 pending.statusUrl')
    const asset = await waitAsset(first.body.pending.statusUrl)
    const file = await fetch(asset.url, { headers: auth })
    const bytes = Buffer.from(await file.arrayBuffer())
    assert.equal(file.headers.get('content-type'), 'image/png')
    assert.equal(bytes.length, PNG_BYTES.length)

    await check('关键帧：提交 → 轮询 → 下载', async () => {
      assert.equal(lastPrompt['1'].inputs.text, 'noir. a cat')
      assert.equal(lastPrompt['1'].inputs.width, 1024)
      assert.equal(lastPrompt['1'].inputs.ckpt, 'unit.safetensors')
      assert.equal(typeof lastPrompt['1'].inputs.seed, 'number')
    })

    const dup = await post(reqBody, 'run_test_1')
    await check('幂等键：重复请求不重复提交', async () => {
      assert.equal(promptCalls, 1)
      assert.ok(dup.body.asset || dup.body.pending)
    })

    const callsBeforeConcurrent = promptCalls
    const concBody = { ...reqBody, requestId: 'run_concurrent_same_key' }
    const [c1, c2] = await Promise.all([
      post(concBody, 'run_concurrent_same_key'),
      post(concBody, 'run_concurrent_same_key'),
    ])
    await check('幂等键：同 key 并发请求只提交一次', async () => {
      assert.equal(promptCalls, callsBeforeConcurrent + 1)
      assert.equal(c1.status, 200)
      assert.equal(c2.status, 200)
      const urls = [c1.body.pending?.statusUrl, c2.body.pending?.statusUrl].filter(Boolean)
      if (urls.length === 2) assert.equal(urls[0], urls[1])
      const asset = c1.body.asset || c2.body.asset || (await waitAsset(urls[0]))
      assert.ok(asset)
    })

    const clipReq = {
      ...reqBody,
      requestId: 'run_test_2',
      kind: 'clip',
      assets: [{ kind: 'keyframe', uri: 'opfs:/x', dataUrl: `data:image/png;base64,${PNG}` }],
    }
    const clip = await post(clipReq, 'run_test_2')
    const clipAsset = await waitAsset(clip.body.pending.statusUrl)
    await check('片段：上传关键帧并返回 webp', async () => {
      assert.equal(uploadCalls, 1)
      assert.equal(lastPrompt['1'].inputs.image, 'kf.png')
      assert.equal(clipAsset.mime, 'image/webp')
    })

    await check('片段：缺少关键帧时提前拒绝', async () => {
      const res = await post({ ...clipReq, requestId: 'run_no_kf', assets: [] }, 'run_no_kf')
      assert.equal(res.status, 400)
      assert.match(res.body.error, /需要关键帧/)
    })

    const fail = await post(
      { ...reqBody, requestId: 'run_fail', shot: { ...reqBody.shot, prompt: 'FAIL' } },
      'run_fail',
    )
    await check('失败：ComfyUI 拒绝时返回 502', async () => {
      assert.equal(fail.status, 502)
      assert.match(fail.body.error, /拒绝任务/)
    })

    await check('CORS：预检放行 idempotency-key', async () => {
      const res = await fetch(`${base}/promptforge/generate`, { method: 'OPTIONS' })
      assert.equal(res.status, 204)
      assert.match(res.headers.get('access-control-allow-headers') || '', /idempotency-key/)
    })

    await check('CORS：IPv6 环回来源被放行', async () => {
      const res = await fetch(`${base}/promptforge/generate`, {
        method: 'OPTIONS',
        headers: { Origin: 'http://[::1]:5173' },
      })
      assert.equal(res.status, 204)
      assert.equal(res.headers.get('access-control-allow-origin'), 'http://[::1]:5173')
    })

    await check('诊断：桥接与 mock ComfyUI 预检通过', async () => {
      const report = await runDoctor({ comfyUrl: mockBase, workflowDir })
      assert.equal(report.ok, true, JSON.stringify(report.errors))
      assert.equal(report.comfy, true)
      assert.ok(report.nodes >= 3)
    })

    await check('诊断：缺少 workflow 时给出明确错误', async () => {
      const empty = await fs.mkdtemp(path.join(TMP_BASE, 'pf-empty-'))
      try {
        const report = await runDoctor({ comfyUrl: mockBase, workflowDir: empty })
        assert.equal(report.ok, false)
        assert.equal(report.errors.length, 2)
        assert.match(report.errors[0], /缺少 keyframe\.json/)
      } finally {
        await fs.rm(empty, { recursive: true, force: true })
      }
    })

    console.log(`\n${passed} 项，失败 0 项\n`)
  } finally {
    await bridge.close()
    await new Promise((r) => mock.close(r))
    await fs.rm(workflowDir, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error(`\n失败：${e.message}\n`)
  process.exit(1)
})
