import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error 纯 JS 启动器脚本无独立 .d.mts 声明
import { getFreePort } from '../scripts/_launch.mjs'
// @ts-expect-error 纯 JS 桥接实现无独立声明文件
import { createBridgeServer as createComfyServer } from '../bridge/comfyui/server.mjs'
// @ts-expect-error 纯 JS 桥接实现无独立声明文件
import { createCloudVideoServer } from '../bridge/cloud-video/server.mjs'
// @ts-expect-error 纯 JS 桥接实现无独立声明文件
import { createCloudBridgeServer } from '../bridge/cloud-images/server.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_BYTES = Buffer.from(PNG_B64, 'base64')
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x14]),
  Buffer.from('ftypqt  ', 'ascii'),
  Buffer.alloc(16, 0x22),
])
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const baseBody = (kind: 'keyframe' | 'clip', prompt: string, requestId: string) => ({
  format: 'prompt-forge-generation-request',
  version: 1,
  requestId,
  kind,
  project: { id: 'p1', title: 'T', logline: '', style: 'noir', aspect: '16:9' },
  shot: {
    id: 's1',
    index: 1,
    durationSec: kind === 'clip' ? 8 : 5,
    camera: '中景',
    action: 'walk',
    prompt,
    negative: 'blur',
  },
  assets: [],
})

const liveChildren: ChildProcess[] = []
const cleanups: (() => Promise<void> | void)[] = []
let rootTmp = ''

afterEach(async () => {
  for (const ch of [...liveChildren]) {
    await forceKill(ch).catch(() => {})
  }
  liveChildren.length = 0
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await Promise.resolve(fn()).catch(() => {})
  }
  if (rootTmp) fs.rmSync(rootTmp, { recursive: true, force: true })
  rootTmp = ''
})

async function closeServer(srv: http.Server) {
  srv.closeAllConnections?.()
  await new Promise<void>((resolve) => srv.close(() => resolve()))
}

async function startMock(handler: http.RequestListener): Promise<string> {
  const srv = http.createServer(handler)
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  cleanups.push(() => closeServer(srv))
  return `http://127.0.0.1:${(srv.address() as { port: number }).port}`
}

async function readReqBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(Buffer.from(c))
  return Buffer.concat(chunks).toString('utf8')
}

async function forceKill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    child.kill('SIGKILL')
  }
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 5000)
    child.once('exit', () => {
      clearTimeout(t)
      resolve()
    })
  })
}

async function writeComfyWorkflows() {
  rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-n101-bridge-'))
  const workflowDir = path.join(rootTmp, 'wf')
  fs.mkdirSync(workflowDir, { recursive: true })
  fs.writeFileSync(
    path.join(workflowDir, 'keyframe.json'),
    JSON.stringify({
      1: { class_type: 'TestNode', inputs: { text: '__PROMPT__', width: '__WIDTH__', seed: '__SEED__' } },
    }),
  )
  fs.writeFileSync(
    path.join(workflowDir, 'clip.json'),
    JSON.stringify({
      1: { class_type: 'LoadImage', inputs: { image: '__IMAGE__' } },
      2: { class_type: 'TestNode', inputs: { text: '__PROMPT__' } },
    }),
  )
  cleanups.push(() => {
    fs.rmSync(rootTmp, { recursive: true, force: true })
    rootTmp = ''
  })
  return workflowDir
}

async function launchChild(entryRel: string, env: Record<string, string>, port: number, token: string) {
  const child = spawn(process.execPath, [path.join(ROOT, entryRel)], {
    cwd: rootTmp,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  liveChildren.push(child)
  let stderr = ''
  child.stderr?.on('data', (d) => {
    stderr = (stderr + String(d)).slice(-2000)
  })
  child.stdout?.on('data', () => {})
  const base = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`桥接子进程提前退出 code=${child.exitCode} signal=${child.signalCode}: ${stderr}`)
    }
    try {
      const r = await fetch(`${base}/health`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(1200),
      })
      if (r.status === 200) return { child, base, stderr: () => stderr }
    } catch {
      /* retry */
    }
    await sleep(100)
  }
  throw new Error(`桥接子进程 15s 未就绪：${stderr}`)
}

async function postGenerate(base: string, body: unknown, key: string, token = 'tok') {
  const res = await fetch(`${base}/promptforge/generate`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text)
  } catch {
    /* keep */
  }
  return { status: res.status, headers: res.headers, body: json, text }
}

describe('DEV-11 三桥接幂等键请求体指纹一致（同 key 异 body 409）', () => {
  it('comfyui：已有任务与在途创建中同 key 不同 prompt 均返回 409，不串用旧任务', async () => {
    let promptCalls = 0
    const comfyUrl = await startMock(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (url.pathname === '/prompt' && req.method === 'POST') {
        const raw = await readReqBody(req)
        promptCalls++
        if (raw.includes('SLOW')) await sleep(180)
        return send(200, { prompt_id: `p_${promptCalls}` })
      }
      if (url.pathname.startsWith('/history/')) return send(200, {})
      if (url.pathname === '/system_stats') return send(200, { ok: true })
      return send(404, {})
    })
    const workflowDir = await writeComfyWorkflows()
    const br = createComfyServer({
      comfyUrl,
      workflowDir,
      token: 'tok',
      checkpoint: 'unit.safetensors',
      videoCheckpoint: 'v.safetensors',
      pollMs: 1000,
      persist: false,
    } as never)
    const p = await br.listen(0)
    const base = `http://127.0.0.1:${p}`
    cleanups.push(() => br.close())

    const r1 = await postGenerate(base, baseBody('keyframe', 'CAT', 'req-cat'), 'ck-1')
    expect(r1.status).toBe(200)
    const r2 = await postGenerate(base, baseBody('keyframe', 'DOG', 'req-dog'), 'ck-1')
    expect(r2.status).toBe(409)
    expect(promptCalls).toBe(1)

    // 在途 keyWaiters 路径：首个请求还在等待上游 /prompt 响应时，第二个同 key 异内容请求必须 409
    const beforeConc = promptCalls
    const [c1, c2] = await Promise.all([
      postGenerate(base, baseBody('keyframe', 'SLOW CAT', 'req-s1'), 'ck-conc'),
      postGenerate(base, baseBody('keyframe', 'SLOW DOG', 'req-s2'), 'ck-conc'),
    ])
    expect([c1.status, c2.status].sort()).toEqual([200, 409])
    expect(promptCalls).toBe(beforeConc + 1)
  })

  it('cloud-video：已存在 job 与 sharedGenGroup 在途任务同 key 不同 prompt 均返回 409', async () => {
    let vPosts = 0
    const baseUrl = await startMock(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      if (url.pathname === '/v1/videos' && req.method === 'POST') {
        const raw = await readReqBody(req)
        vPosts++
        const myId = `vid_${vPosts}`
        if (raw.includes('SLOW')) await sleep(180)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: myId, status: 'queued' }))
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
    const br = createCloudVideoServer({
      baseUrl: `${baseUrl}/v1`,
      apiKey: 'sk-v',
      token: 'tok',
      pollMs: 200,
      timeoutMs: 5000,
      persist: false,
    } as never)
    const p = await br.listen(0)
    const base = `http://127.0.0.1:${p}`
    cleanups.push(() => br.close())

    const r1 = await postGenerate(base, baseBody('clip', 'CAT clip', 'vr1'), 'vk-1')
    expect(r1.status).toBe(200)
    const r2 = await postGenerate(base, baseBody('clip', 'DOG clip', 'vr2'), 'vk-1')
    expect(r2.status).toBe(409)
    expect(vPosts).toBe(1)

    const beforeConc = vPosts
    const [c1, c2] = await Promise.all([
      postGenerate(base, baseBody('clip', 'SLOW CAT clip', 'vcr1'), 'vk-conc'),
      postGenerate(base, baseBody('clip', 'SLOW DOG clip', 'vcr2'), 'vk-conc'),
    ])
    expect([c1.status, c2.status].sort()).toEqual([200, 409])
    expect(vPosts).toBe(beforeConc + 1)
  })

  it('cloud-images：同 key 异 body 409 既有契约保持不回退', async () => {
    const baseUrl = await startMock(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }))
    })
    const br = createCloudBridgeServer({
      baseUrl: `${baseUrl}/v1`,
      apiKey: 'sk-i',
      token: 'tok',
      persist: false,
    } as never)
    const p = await br.listen(0)
    const base = `http://127.0.0.1:${p}`
    cleanups.push(() => br.close())
    expect((await postGenerate(base, baseBody('keyframe', 'CAT', 'i1'), 'ik-1')).status).toBe(200)
    expect((await postGenerate(base, baseBody('keyframe', 'DOG', 'i2'), 'ik-1')).status).toBe(409)
  })
})

describe('QA-12 三桥接 kill -9 重启后从磁盘恢复幂等与任务状态', () => {
  it('comfyui：子进程强杀重启后同 key 返回原 job 不重复下单、异 body 409，并恢复后台轮询出结果', async () => {
    let promptPosts = 0
    let allowComplete = false
    const comfyUrl = await startMock(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      const send = (status: number, body: unknown, type = 'application/json') => {
        res.writeHead(status, { 'content-type': type })
        res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body))
      }
      if (url.pathname === '/prompt' && req.method === 'POST') {
        await readReqBody(req)
        promptPosts++
        return send(200, { prompt_id: `up_p_${promptPosts}` })
      }
      if (url.pathname.startsWith('/history/')) {
        if (!allowComplete) return send(200, {})
        const id = url.pathname.split('/').pop()!
        return send(200, {
          [id]: {
            status: { status_str: 'success', completed: true },
            outputs: { 9: { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } },
          },
        })
      }
      if (url.pathname === '/view') return send(200, PNG_BYTES, 'image/png')
      if (url.pathname === '/system_stats') return send(200, { ok: true })
      return send(404, {})
    })
    const workflowDir = await writeComfyWorkflows()
    const stateFile = path.join(rootTmp, 'comfy-state.json')
    const port = await getFreePort()
    const env = {
      PORT: String(port),
      COMFY_URL: comfyUrl,
      WORKFLOW_DIR: workflowDir,
      BRIDGE_TOKEN: 'tok',
      PF_BRIDGE_STATE_FILE: stateFile,
    }

    const first = await launchChild('bridge/comfyui/server.mjs', env, port, 'tok')
    const b1 = await postGenerate(first.base, baseBody('keyframe', 'a red cat', 'cr1'), 'persist-ck')
    expect(b1.status).toBe(200)
    const statusPath1 = new URL((b1.body.pending as { statusUrl: string }).statusUrl).pathname
    expect(promptPosts).toBe(1)
    expect(fs.existsSync(stateFile)).toBe(true)

    await forceKill(first.child)

    const second = await launchChild('bridge/comfyui/server.mjs', env, port, 'tok')
    const b2 = await postGenerate(second.base, baseBody('keyframe', 'a red cat', 'cr_retry'), 'persist-ck')
    expect(b2.status).toBe(200)
    const pending2 = b2.body.pending as { statusUrl?: string } | undefined
    expect(pending2?.statusUrl).toBeTruthy()
    expect(new URL(pending2!.statusUrl!).pathname).toBe(statusPath1)
    expect(promptPosts).toBe(1)

    const conflict = await postGenerate(second.base, baseBody('keyframe', 'a blue dog', 'cr_other'), 'persist-ck')
    expect(conflict.status).toBe(409)
    expect(promptPosts).toBe(1)

    // 恢复的 pending job 自动恢复后台轮询 ComfyUI /history，完成后拿到可下载 asset
    allowComplete = true
    const statusUrl = `http://127.0.0.1:${port}${statusPath1}`
    let doneAssetUrl = ''
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      const r = await fetch(statusUrl, { headers: { authorization: 'Bearer tok' } })
      const j = (await r.json()) as { ok?: boolean; asset?: { url?: string } }
      if (j.ok && j.asset?.url) {
        doneAssetUrl = j.asset.url
        break
      }
      await sleep(200)
    }
    expect(doneAssetUrl).toBeTruthy()
    const fileRes = await fetch(doneAssetUrl, { headers: { authorization: 'Bearer tok' } })
    expect(fileRes.status).toBe(200)
    expect((await fileRes.arrayBuffer()).byteLength).toBe(PNG_BYTES.length)
    expect(promptPosts).toBe(1)
  }, 40_000)

  it('cloud-video：子进程强杀重启后同 key 返回原 job 状态不重复 POST 上游、异 body 409，轮询与已完成资产恢复', async () => {
    let vPosts = 0
    let allowVideoComplete = false
    let lastStatusQueriedId = ''
    const mockBase = await startMock(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      if (url.pathname === '/v1/videos' && req.method === 'POST') {
        await readReqBody(req)
        vPosts++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: `uvid_${vPosts}`, status: 'queued' }))
        return
      }
      if (url.pathname.startsWith('/v1/videos/') && req.method === 'GET') {
        const parts = url.pathname.split('/').filter(Boolean) // ['v1','videos',id] 或 ['v1','videos',id,'content']
        const id = parts[2]!
        if (parts[3] === 'content') {
          res.writeHead(200, { 'content-type': 'video/mp4' })
          res.end(MP4_BYTES)
          return
        }
        lastStatusQueriedId = id
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify(
            allowVideoComplete
              ? { id, status: 'completed', progress: 100 }
              : { id, status: 'in_progress', progress: 10 },
          ),
        )
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-n101-bridge-'))
    cleanups.push(() => {
      fs.rmSync(rootTmp, { recursive: true, force: true })
      rootTmp = ''
    })
    const stateFile = path.join(rootTmp, 'video-state.json')
    const port = await getFreePort()
    const env = {
      PF_CLOUD_VIDEO_PORT: String(port),
      PF_CLOUD_VIDEO_BASE_URL: `${mockBase}/v1`,
      PF_CLOUD_VIDEO_API_KEY: 'sk-v',
      PF_TOKEN: 'tok',
      PF_CLOUD_VIDEO_POLL_MS: '250',
      PF_BRIDGE_STATE_FILE: stateFile,
    }

    const first = await launchChild('bridge/cloud-video/server.mjs', env, port, 'tok')
    const b1 = await postGenerate(first.base, baseBody('clip', 'a red car driving', 'v1'), 'persist-vk')
    expect(b1.status).toBe(200)
    const jobPath1 = new URL((b1.body.pending as { statusUrl: string }).statusUrl).pathname
    expect(vPosts).toBe(1)
    expect(fs.existsSync(stateFile)).toBe(true)

    await forceKill(first.child)

    const second = await launchChild('bridge/cloud-video/server.mjs', env, port, 'tok')
    const b2 = await postGenerate(second.base, baseBody('clip', 'a red car driving', 'v1-retry'), 'persist-vk')
    expect(b2.status).toBe(200)
    const pending2 = b2.body.pending as { statusUrl?: string } | undefined
    expect(pending2?.statusUrl).toBeTruthy()
    expect(new URL(pending2!.statusUrl!).pathname).toBe(jobPath1)
    expect(b2.headers.get('x-idempotent-replay')).toBe('1')
    expect(vPosts).toBe(1)

    const conflict = await postGenerate(second.base, baseBody('clip', 'a truck instead', 'v-other'), 'persist-vk')
    expect(conflict.status).toBe(409)
    expect(vPosts).toBe(1)

    // 客户端继续轮询 statusUrl：直接用恢复的 upstreamId 查上游状态并下载内容
    allowVideoComplete = true
    const statusUrl = `http://127.0.0.1:${port}${jobPath1}`
    let assetPath = ''
    for (let i = 0; i < 30; i++) {
      const r = await fetch(statusUrl, { headers: { authorization: 'Bearer tok' } })
      const j = (await r.json()) as { asset?: { url?: string } }
      if (j.asset?.url) {
        assetPath = new URL(j.asset.url).pathname
        break
      }
      await sleep(200)
    }
    expect(assetPath).toBeTruthy()
    expect(lastStatusQueriedId).toBe('uvid_1')
    expect(vPosts).toBe(1)

    // 再强杀重启一次：done 资产也应可从本地恢复直接下载，不需重新查上游或重新下单
    await forceKill(second.child)
    await launchChild('bridge/cloud-video/server.mjs', env, port, 'tok')
    const assetRes = await fetch(`http://127.0.0.1:${port}${assetPath}`, {
      headers: { authorization: 'Bearer tok' },
    })
    expect(assetRes.status).toBe(200)
    expect((await assetRes.arrayBuffer()).byteLength).toBe(MP4_BYTES.length)
    expect(vPosts).toBe(1)
  }, 45_000)

  it('cloud-images：子进程强杀重启后幂等缓存从磁盘恢复，同 key 命中缓存不调上游，异 body 409', async () => {
    let imgPosts = 0
    const mockBase = await startMock(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      if (url.pathname === '/v1/images/generations' && req.method === 'POST') {
        await readReqBody(req)
        imgPosts++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }))
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-n101-bridge-'))
    cleanups.push(() => {
      fs.rmSync(rootTmp, { recursive: true, force: true })
      rootTmp = ''
    })
    const stateFile = path.join(rootTmp, 'images-state.json')
    const port = await getFreePort()
    const env = {
      PF_CLOUD_PORT: String(port),
      PF_CLOUD_BASE_URL: `${mockBase}/v1`,
      PF_CLOUD_API_KEY: 'sk-i',
      PF_TOKEN: 'tok',
      PF_BRIDGE_STATE_FILE: stateFile,
    }

    const first = await launchChild('bridge/cloud-images/server.mjs', env, port, 'tok')
    const b1 = await postGenerate(first.base, baseBody('keyframe', 'a cat portrait', 'im1'), 'persist-ik')
    expect(b1.status).toBe(200)
    const dataUrl1 = (b1.body.asset as { dataUrl?: string })?.dataUrl
    expect(dataUrl1).toBeTruthy()
    expect(imgPosts).toBe(1)
    expect(fs.existsSync(stateFile)).toBe(true)

    await forceKill(first.child)

    const second = await launchChild('bridge/cloud-images/server.mjs', env, port, 'tok')
    const b2 = await postGenerate(second.base, baseBody('keyframe', 'a cat portrait', 'im1-retry'), 'persist-ik')
    expect(b2.status).toBe(200)
    expect(b2.headers.get('x-idempotent-replay')).toBe('1')
    expect((b2.body.asset as { dataUrl?: string })?.dataUrl).toBe(dataUrl1)
    expect(imgPosts).toBe(1)

    const conflict = await postGenerate(second.base, baseBody('keyframe', 'another prompt', 'im-other'), 'persist-ik')
    expect(conflict.status).toBe(409)
    expect(imgPosts).toBe(1)
  }, 30_000)
})
