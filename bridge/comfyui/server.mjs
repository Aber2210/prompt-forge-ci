/**
 * PromptForge ⇄ ComfyUI 本地桥接。
 *
 * 职责单一：把 `prompt-forge-generation-request` 翻译成 ComfyUI workflow，
 * 提交、轮询、下载，再按契约返回 pending / asset / error。
 *
 * 不内置模型、不修改 ComfyUI；workflow 模板由用户按本机模型编辑。
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import crypto from 'node:crypto'
import { applyTokens, findKeyframeAsset, pickOutput, tokensForRequest } from './lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MAX_BODY = 80 * 1024 * 1024
const JOB_TTL_MS = 2 * 60 * 60 * 1000

export function defaultConfig(overrides = {}) {
  const base = {
    host: '127.0.0.1',
    port: 8189,
    comfyUrl: 'http://127.0.0.1:8188',
    workflowDir: path.join(HERE, 'workflows'),
    publicBase: '',
    token: '',
    jobTimeoutMs: 600_000,
    pollMs: 1000,
    maxJobs: 4,
    /** 已完成任务结果 buffer 的保留上限（字节）：超出按完成时间淘汰最旧任务 */
    maxBufferBytes: 128 * 1024 * 1024,
    checkpoint: 'sd_xl_base_1.0.safetensors',
    videoCheckpoint: 'svd_xt_1_1.safetensors',
  }
  const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined))
  return { ...base, ...defined }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error(`请求体超过 ${Math.round(limit / 1024 / 1024)}MB`))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function validateRequest(body) {
  if (!body || typeof body !== 'object') return '请求体不是对象'
  if (body.kind !== 'keyframe' && body.kind !== 'clip') return 'kind 必须是 keyframe 或 clip'
  if (!body.shot || typeof body.shot !== 'object') return '缺少 shot'
  if (!String(body.shot.prompt || body.shot.action || '').trim()) return '缺少 shot.prompt 或 shot.action'
  return ''
}

export function createBridgeServer(overrides = {}) {
  const config = defaultConfig(overrides)
  // 默认必须有口令：空 token 等于把本机 GPU 暴露给任意网页。
  // 未显式配置时启动生成一次性口令并打印，UI 需保存后随请求发送。
  if (!config.token) config.token = crypto.randomBytes(24).toString('base64url')
  const jobs = new Map()
  const byKey = new Map()
  /** 幂等键同步占位：key -> 等待同一任务创建结果的唤醒函数列表 */
  const keyWaiters = new Map()
  /** 已完成任务持有的结果 buffer 总字节数 */
  let retainedBytes = 0
  /** 已占位但尚未落成 job 的请求；用于同步预留并发槽位，避免 await 间隙超卖 */
  let reserved = 0
  /** 正在轮询的任务控制器：close() 时统一 abort，避免关闭后仍打 ComfyUI */
  const pollers = new Set()

  const baseUrl = () => config.publicBase || `http://${config.host}:${server.address().port}`

  /** 常量时间比较令牌（先做定长哈希再 timingSafeEqual，避免长度侧信道与早退） */
  const tokenEqual = (got) => {
    const a = crypto
      .createHash('sha256')
      .update(String(got || ''))
      .digest()
    const b = crypto.createHash('sha256').update(`Bearer ${config.token}`).digest()
    return crypto.timingSafeEqual(a, b)
  }

  /** 只允许本机/Tauri 源；无 Origin（curl、Node、同源导航）视为非浏览器调用 */
  const originAllowed = (origin) => {
    if (!origin) return true
    try {
      const u = new URL(origin)
      if (u.protocol === 'tauri:') return true
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
      return (
        u.hostname === 'localhost' ||
        u.hostname === '127.0.0.1' ||
        u.hostname === '[::1]' ||
        u.hostname === '::1' ||
        u.hostname === 'tauri.localhost'
      )
    } catch {
      return false
    }
  }

  const corsHeaders = (origin) =>
    origin && originAllowed(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}

  const json = (res, status, body, extra = {}) => {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      ...corsHeaders(res.pfOrigin),
      ...extra,
    })
    res.end(text)
  }

  const jobResponse = (job) => {
    if (job.status === 'done') {
      const asset =
        job.assetMode === 'base64'
          ? { base64: job.buffer.toString('base64'), mime: job.mime }
          : { url: `${baseUrl()}/promptforge/files/${job.id}`, mime: job.mime }
      return { ok: true, asset, providerRunId: job.promptId, cost: 0 }
    }
    if (job.status === 'failed') return { ok: false, error: job.error || '生成失败' }
    return {
      ok: true,
      pending: { statusUrl: `${baseUrl()}/promptforge/status/${job.id}`, pollMs: job.pollMs },
      providerRunId: job.promptId,
    }
  }

  async function uploadKeyframe(parsed) {
    const bytes = Buffer.from(parsed.base64, 'base64')
    if (bytes.length > 50 * 1024 * 1024) throw new Error('关键帧超过 50MB')
    const ext = parsed.mime.includes('jpeg') ? 'jpg' : parsed.mime.includes('webp') ? 'webp' : 'png'
    const form = new FormData()
    form.append('image', new Blob([bytes], { type: parsed.mime }), `promptforge-keyframe.${ext}`)
    form.append('overwrite', 'true')
    const res = await fetch(`${config.comfyUrl}/upload/image`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`上传关键帧失败 ${res.status}：${(await res.text()).slice(0, 200)}`)
    const data = await res.json()
    if (!data?.name) throw new Error('ComfyUI 上传接口没有返回文件名')
    return data.subfolder ? `${data.subfolder}/${data.name}` : data.name
  }

  /** 淘汰最旧的已完成任务，直到结果 buffer 总量回到上限内 */
  function evictCompleted(keepId) {
    while (retainedBytes > config.maxBufferBytes) {
      let victim = null
      for (const j of jobs.values()) {
        if (!j.buffer || j.id === keepId) continue
        if (!victim || (j.finishedAt || 0) < (victim.finishedAt || 0)) victim = j
      }
      if (!victim) break
      retainedBytes -= victim.buffer.length
      jobs.delete(victim.id)
      byKey.delete(victim.key)
    }
  }

  async function pollJob(job) {
    const deadline = Date.now() + config.jobTimeoutMs
    const ac = new AbortController()
    pollers.add(ac)
    try {
      while (Date.now() < deadline) {
        await sleep(job.pollMs)
        const res = await fetch(`${config.comfyUrl}/history/${job.promptId}`, {
          signal: AbortSignal.any([AbortSignal.timeout(15_000), ac.signal]),
        })
        if (!res.ok) continue
        const history = await res.json()
        const entry = history?.[job.promptId]
        if (!entry) continue
        if (entry.status?.status_str === 'error') {
          throw new Error(`ComfyUI 执行失败：${JSON.stringify(entry.status).slice(0, 400)}`)
        }
        const output = pickOutput(entry.outputs)
        if (output) {
          const q = new URLSearchParams({
            filename: output.filename,
            subfolder: output.subfolder,
            type: output.type,
          })
          const fileRes = await fetch(`${config.comfyUrl}/view?${q}`, {
            signal: AbortSignal.any([AbortSignal.timeout(60_000), ac.signal]),
          })
          if (!fileRes.ok) throw new Error(`下载生成结果失败 ${fileRes.status}`)
          const buf = Buffer.from(await fileRes.arrayBuffer())
          if (buf.length > config.maxBufferBytes) {
            throw new Error(`生成结果超过 ${Math.round(config.maxBufferBytes / 1024 / 1024)}MB 上限`)
          }
          job.buffer = buf
          retainedBytes += buf.length
          job.mime = output.mime
          job.status = 'done'
          job.finishedAt = Date.now()
          evictCompleted(job.id)
          return
        }
        if (entry.status?.completed) throw new Error('ComfyUI 已完成但没有可下载输出')
      }
      throw new Error(`ComfyUI 生成超时（>${Math.round(config.jobTimeoutMs / 1000)}s）`)
    } catch (e) {
      job.status = 'failed'
      job.error = e instanceof Error ? e.message : String(e)
      job.finishedAt = Date.now()
    } finally {
      pollers.delete(ac)
    }
  }

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin
    res.pfOrigin = origin
    if (req.method === 'OPTIONS') {
      if (!originAllowed(origin)) {
        json(res, 403, { ok: false, error: 'origin not allowed' })
        return
      }
      res.writeHead(204, {
        ...corsHeaders(origin),
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type,authorization,idempotency-key',
        'access-control-max-age': '600',
        vary: 'Origin',
      })
      res.end()
      return
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)

    // 跨源白名单先于鉴权：恶意页面不应通过 401/200 的差异探测本机服务
    if (!originAllowed(origin)) {
      json(res, 403, { ok: false, error: 'origin not allowed' })
      return
    }
    // 所有端点（含 /health）一律要求口令；空 token 已在启动时生成，不再等于关闭鉴权
    if (!tokenEqual(req.headers.authorization)) {
      json(res, 401, { ok: false, error: 'unauthorized' })
      return
    }

    let reservedHere = false
    let reservedKey = null
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        let comfy = false
        try {
          const r = await fetch(`${config.comfyUrl}/system_stats`, { signal: AbortSignal.timeout(2000) })
          comfy = r.ok
        } catch {
          /* ComfyUI 未启动 */
        }
        json(res, 200, { ok: true, comfy })
        return
      }

      if (req.method === 'POST' && url.pathname === '/promptforge/generate') {
        // 先看声明的长度，别把 80MB 全读进内存再判断
        const declared = Number(req.headers['content-length'] || 0)
        if (declared > MAX_BODY) {
          json(res, 413, { ok: false, error: `请求体超过 ${Math.round(MAX_BODY / 1024 / 1024)}MB` })
          req.destroy()
          return
        }
        let body
        try {
          body = await readJson(req)
        } catch (e) {
          json(res, 400, { ok: false, error: e.message })
          return
        }
        const invalid = validateRequest(body)
        if (invalid) {
          json(res, 400, { ok: false, error: invalid })
          return
        }

        const key = String(req.headers['idempotency-key'] || body.requestId || crypto.randomUUID())
        // 同 key 创建中请求：等待首个请求产出任务（或失败）后复用结果，避免重复向 ComfyUI 提交
        const waiters = keyWaiters.get(key)
        if (waiters) {
          await new Promise((resolve) => waiters.push(resolve))
          const jid = byKey.get(key)
          const job = jid ? jobs.get(jid) : null
          if (job) {
            json(res, 200, jobResponse(job))
            return
          }
          json(res, 502, { ok: false, error: '同幂等键请求创建失败，请重试' }, { 'retry-after': '1' })
          return
        }
        const existingId = byKey.get(key)
        const existingJob = existingId ? jobs.get(existingId) : null
        if (existingJob) {
          json(res, 200, jobResponse(existingJob))
          return
        }
        if (existingId) byKey.delete(key)
        // 同步占位必须在任何 await 之前：否则读模板/上传关键帧窗口内同 key 请求会穿透
        keyWaiters.set(key, [])
        reservedKey = key

        // 并发上限：每个 job 会持有一份完整结果 buffer，且保留 2 小时。
        // 没有上限时任意网页可以反复触发把本机内存打满。
        const active = [...jobs.values()].filter((j) => j.status === 'pending').length + reserved
        if (active >= config.maxJobs) {
          json(res, 429, { ok: false, error: `并发任务已满（${config.maxJobs}），请稍后重试` }, { 'retry-after': '2' })
          return
        }
        // 先占位再走 await：三个请求同时到达时，不能都看到 active=0
        reserved++
        reservedHere = true

        const workflowPath = path.join(config.workflowDir, `${body.kind === 'keyframe' ? 'keyframe' : 'clip'}.json`)
        let template
        try {
          template = JSON.parse(await fs.readFile(workflowPath, 'utf8'))
        } catch {
          json(res, 500, {
            ok: false,
            error: `缺少 workflow 模板：${workflowPath}。请从 *.example.json 复制并填入本机模型名。`,
          })
          return
        }

        const tokens = tokensForRequest(body, {
          checkpoint: config.checkpoint,
          videoCheckpoint: config.videoCheckpoint,
        })
        if (body.kind === 'clip') {
          const kf = findKeyframeAsset(body)
          if (kf) {
            try {
              tokens.__IMAGE__ = await uploadKeyframe(kf)
            } catch (e) {
              json(res, 502, { ok: false, error: e.message })
              return
            }
          }
          // 模板依赖关键帧却没有收到：提前报错，别把 __IMAGE__ 原样丢给 ComfyUI
          if (!tokens.__IMAGE__ && JSON.stringify(template).includes('__IMAGE__')) {
            json(res, 400, { ok: false, error: '该 workflow 需要关键帧，但请求没有提供（先生成关键帧再生成片段）' })
            return
          }
        }

        const workflow = applyTokens(template, tokens)
        const promptRes = await fetch(`${config.comfyUrl}/prompt`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: workflow, client_id: 'promptforge-bridge' }),
          signal: AbortSignal.timeout(30_000),
        })
        const promptText = await promptRes.text()
        if (!promptRes.ok) {
          json(res, 502, { ok: false, error: `ComfyUI 拒绝任务 ${promptRes.status}：${promptText.slice(0, 300)}` })
          return
        }
        let promptId
        try {
          promptId = JSON.parse(promptText).prompt_id
        } catch {
          /* 下面统一报错 */
        }
        if (!promptId) {
          json(res, 502, { ok: false, error: 'ComfyUI 没有返回 prompt_id' })
          return
        }

        const job = {
          id: `job_${crypto.randomUUID().slice(0, 8)}`,
          key,
          status: 'pending',
          promptId,
          pollMs: config.pollMs,
          assetMode: config.assetMode || 'url',
          buffer: null,
          mime: '',
          createdAt: Date.now(),
        }
        jobs.set(job.id, job)
        byKey.set(key, job.id)
        void pollJob(job)

        json(res, 200, jobResponse(job))
        return
      }

      if (req.method === 'GET' && url.pathname.startsWith('/promptforge/status/')) {
        const id = url.pathname.slice('/promptforge/status/'.length)
        const job = jobs.get(id)
        if (!job) {
          json(res, 404, { ok: false, error: '任务不存在或已过期' })
          return
        }
        json(res, 200, jobResponse(job))
        return
      }

      if (req.method === 'GET' && url.pathname.startsWith('/promptforge/files/')) {
        const id = url.pathname.slice('/promptforge/files/'.length)
        const job = jobs.get(id)
        if (!job || job.status !== 'done' || !job.buffer) {
          json(res, 404, { ok: false, error: '文件不存在或尚未完成' })
          return
        }
        res.writeHead(200, {
          'content-type': job.mime || 'application/octet-stream',
          'content-length': job.buffer.length,
          ...corsHeaders(origin),
          'cache-control': 'no-store',
        })
        res.end(job.buffer)
        return
      }

      json(res, 404, { ok: false, error: 'not found' })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
    } finally {
      // 请求结束时把预留槽位归还：成功时 job 已进入 jobs（pending），
      // 失败时释放后不占额度，两种情况都不会漏算。
      if (reservedHere) {
        reserved--
        reservedHere = false
      }
      if (reservedKey) {
        const ws = keyWaiters.get(reservedKey) || []
        keyWaiters.delete(reservedKey)
        reservedKey = null
        for (const wake of ws) wake()
      }
    }
  })

  const cleanup = setInterval(
    () => {
      const now = Date.now()
      for (const [id, job] of jobs) {
        if (job.status !== 'pending' && now - (job.finishedAt || job.createdAt) > JOB_TTL_MS) {
          if (job.buffer) retainedBytes = Math.max(0, retainedBytes - job.buffer.length)
          jobs.delete(id)
          byKey.delete(job.key)
        }
      }
    },
    10 * 60 * 1000,
  )
  cleanup.unref?.()

  return {
    server,
    config,
    async listen(port = config.port) {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, config.host, resolve)
      })
      return server.address().port
    },
    async close() {
      clearInterval(cleanup)
      for (const ac of pollers) ac.abort()
      pollers.clear()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const bridge = createBridgeServer({
    port: Number(process.env.PORT) || 8189,
    comfyUrl: process.env.COMFY_URL || 'http://127.0.0.1:8188',
    workflowDir: process.env.WORKFLOW_DIR || undefined,
    token: process.env.BRIDGE_TOKEN || '',
    maxJobs: Number(process.env.MAX_JOBS) || undefined,
    jobTimeoutMs: Number(process.env.JOB_TIMEOUT_MS) || undefined,
    maxBufferBytes: Number(process.env.MAX_BUFFER_BYTES) || undefined,
    checkpoint: process.env.COMFY_CHECKPOINT || undefined,
    videoCheckpoint: process.env.COMFY_VIDEO_CHECKPOINT || undefined,
  })
  const port = await bridge.listen()
  console.log(`PromptForge ComfyUI bridge: http://127.0.0.1:${port}/promptforge/generate`)
  console.log(`ComfyUI: ${bridge.config.comfyUrl}`)
  console.log(`Workflows: ${bridge.config.workflowDir}`)
  console.log(`Token: ${bridge.config.token}`)
  console.log('调用时请带 Authorization: Bearer <Token>；未配置 BRIDGE_TOKEN 时每次启动生成新口令。')
}
