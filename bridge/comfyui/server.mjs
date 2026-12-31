import {
  IDEMPOTENCY_CONFLICT_BODY,
  corsHeaders as sharedCorsHeaders,
  originAllowed as sharedOriginAllowed,
  pruneBridgeAssetDirSync,
  readBridgeStateSync,
  readJsonBody,
  resolveBridgeStateFile,
  sendJsonBody,
  sha256Hex,
  stableJson,
  tokenEqual as sharedTokenEqual,
  writeBridgeAssetSync,
  writeBridgeStateSync,
} from '../shared.mjs'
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
import fsSync from 'node:fs'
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
  return readJsonBody(req, limit)
}

/** 流式读取响应 Buffer 并严格按 limit 截停：content-length 预检 + 边读边累计，超限立即 cancel reader（M-015）。 */
async function readBufferLimited(res, limit) {
  const declared = Number(res.headers?.get?.('content-length') || 0)
  if (Number.isFinite(declared) && declared > limit) {
    try {
      await res.body?.cancel?.()
    } catch {
      /* ignore */
    }
    return null
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.length > limit ? null : buf
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const b = Buffer.from(value)
      total += b.length
      if (total > limit) {
        try {
          await reader.cancel()
        } catch {
          /* ignore */
        }
        return null
      }
      chunks.push(b)
    }
  } catch (e) {
    try {
      await reader.cancel()
    } catch {
      /* ignore */
    }
    throw e
  }
  return Buffer.concat(chunks, total)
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
  /** 幂等键同步占位：key -> { fp, wakes }（同 key 异请求指纹在创建中也立即 409） */
  const keyWaiters = new Map()
  /** 本地持久化状态文件路径（listen 后按实际端口解析；null = 不持久化） */
  let stateFile = null
  let closed = false
  /** 已完成任务持有的结果 buffer 总字节数 */
  let retainedBytes = 0
  /** 已占位但尚未落成 job 的请求；用于同步预留并发槽位，避免 await 间隙超卖 */
  let reserved = 0
  /** 正在轮询的任务控制器：close() 时统一 abort，避免关闭后仍打 ComfyUI */
  const pollers = new Set()

  const baseUrl = () => config.publicBase || `http://${config.host}:${server.address().port}`

  /** 常量时间比较令牌（先做定长哈希再 timingSafeEqual，避免长度侧信道与早退） */
  const tokenEqual = (got) => sharedTokenEqual(got, config.token)
  const originAllowed = (origin) => sharedOriginAllowed(origin)
  const corsHeaders = (origin) => sharedCorsHeaders(origin)
  const json = sendJsonBody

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

  function assetDirForState() {
    return stateFile ? `${stateFile}.assets` : null
  }

  function persistState() {
    if (!stateFile || closed) return
    try {
      const now = Date.now()
      const rows = []
      const keepBins = new Set()
      const assetsDir = assetDirForState()
      const sorted = [...jobs.values()]
        .sort((a, b) => (b.finishedAt || b.createdAt) - (a.finishedAt || a.createdAt))
        .slice(0, 500)
      for (const j of sorted) {
        if (j.status !== 'pending' && now - (j.finishedAt || j.createdAt) > JOB_TTL_MS) continue
        rows.push({
          id: j.id,
          key: j.key,
          fp: j.fp || '',
          status: j.status,
          promptId: j.promptId,
          pollMs: j.pollMs,
          assetMode: j.assetMode,
          mime: j.mime || '',
          createdAt: j.createdAt,
          finishedAt: j.finishedAt || 0,
          error: j.error || '',
        })
        if (j.status === 'done' && j.buffer && assetsDir) {
          const binName = `${j.id}.bin`
          if (writeBridgeAssetSync(assetsDir, binName, j.buffer)) keepBins.add(binName)
        }
      }
      if (assetsDir) pruneBridgeAssetDirSync(assetsDir, keepBins)
      writeBridgeStateSync(stateFile, { version: 1, kind: 'comfyui', savedAt: now, jobs: rows })
    } catch {
      /* 持久化失败不阻断桥接业务 */
    }
  }

  function loadStateAfterListen(actualPort) {
    stateFile = resolveBridgeStateFile('comfyui', actualPort, config)
    if (!stateFile) return
    try {
      const saved = readBridgeStateSync(stateFile)
      const assetsDir = assetDirForState()
      const now = Date.now()
      if (saved && saved.kind === 'comfyui' && Array.isArray(saved.jobs)) {
        let budget = config.maxBufferBytes
        for (const row of saved.jobs) {
          if (!row || typeof row !== 'object' || typeof row.id !== 'string' || typeof row.promptId !== 'string')
            continue
          if (jobs.has(row.id)) continue
          const createdAt = Number(row.createdAt) || now
          const finishedAt = Number(row.finishedAt) || 0
          const baseJob = {
            id: row.id,
            key: String(row.key || ''),
            fp: String(row.fp || ''),
            promptId: row.promptId,
            pollMs: Number(row.pollMs) || config.pollMs,
            assetMode: row.assetMode === 'base64' ? 'base64' : 'url',
            buffer: null,
            mime: String(row.mime || ''),
            createdAt,
          }
          if (row.status === 'done') {
            if (now - (finishedAt || createdAt) > JOB_TTL_MS || !assetsDir) continue
            try {
              const bin = fsSync.readFileSync(path.join(assetsDir, `${row.id}.bin`))
              if (bin.length > budget) continue
              budget -= bin.length
              retainedBytes += bin.length
              jobs.set(row.id, { ...baseJob, status: 'done', buffer: bin, finishedAt: finishedAt || now })
              if (baseJob.key) byKey.set(baseJob.key, row.id)
            } catch {
              /* 资产文件缺失则跳过 */
            }
          } else if (row.status === 'failed') {
            if (now - (finishedAt || createdAt) > JOB_TTL_MS) continue
            jobs.set(row.id, {
              ...baseJob,
              status: 'failed',
              error: String(row.error || '生成失败'),
              finishedAt: finishedAt || now,
            })
            if (baseJob.key) byKey.set(baseJob.key, row.id)
          } else if (row.status === 'pending' && now - createdAt <= config.jobTimeoutMs) {
            jobs.set(row.id, { ...baseJob, status: 'pending' })
            if (baseJob.key) byKey.set(baseJob.key, row.id)
            // 恢复后台轮询：继续按原 promptId 查 ComfyUI /history，不重新 POST /prompt
            void pollJob(jobs.get(row.id))
          }
        }
      }
      persistState()
    } catch {
      /* 坏状态文件不影响启动 */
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
          const buf = await readBufferLimited(fileRes, config.maxBufferBytes)
          if (!buf) {
            throw new Error(`生成结果超过 ${(config.maxBufferBytes / 1024 / 1024).toFixed(1)}MB 上限`)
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
      persistState()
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
          req.resume()
          return
        }
        let body
        try {
          body = await readJson(req)
        } catch (e) {
          json(res, e?.code === 'too_large' ? 413 : 400, { ok: false, error: e.message })
          return
        }
        const invalid = validateRequest(body)
        if (invalid) {
          json(res, 400, { ok: false, error: invalid })
          return
        }

        const rawKey = req.headers['idempotency-key'] || body.requestId
        const key = typeof rawKey === 'string' && rawKey.trim() ? rawKey.trim().slice(0, 200) : crypto.randomUUID()
        // DEV-11：指纹绑定上游生成参数与关键帧内容，排除 requestId 派生的 __SEED__，同 key 异内容一律 409
        const kf = body.kind === 'clip' ? findKeyframeAsset(body) : null
        const baseTokens = tokensForRequest(body, {
          checkpoint: config.checkpoint,
          videoCheckpoint: config.videoCheckpoint,
        })
        const { __SEED__: _ignoredSeed, ...fpTokens } = baseTokens
        const fp = sha256Hex(
          stableJson({
            kind: body.kind,
            tokens: fpTokens,
            kfSha: kf ? sha256Hex(String(kf.base64 || '')) : '',
          }),
        )
        const conflictBody = IDEMPOTENCY_CONFLICT_BODY
        // 同 key 创建中请求：同指纹才等待复用；异指纹在占位窗口内也直接 409
        const wEntry = keyWaiters.get(key)
        if (wEntry) {
          if (wEntry.fp !== fp) {
            json(res, 409, conflictBody)
            return
          }
          await new Promise((resolve) => wEntry.wakes.push(resolve))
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
          if (existingJob.fp !== fp) {
            json(res, 409, conflictBody)
            return
          }
          json(res, 200, jobResponse(existingJob))
          return
        }
        if (existingId) byKey.delete(key)
        // 同步占位必须在任何 await 之前：否则读模板/上传关键帧窗口内同 key 请求会穿透
        keyWaiters.set(key, { fp, wakes: [] })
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

        const tokens = { ...baseTokens }
        if (body.kind === 'clip') {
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
          fp,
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
        persistState() // 在响应返回前把 promptId / 幂等映射落盘，强杀重启后可恢复原任务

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
        const entry = keyWaiters.get(reservedKey)
        keyWaiters.delete(reservedKey)
        reservedKey = null
        for (const wake of entry?.wakes || []) wake()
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
      persistState()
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
      loadStateAfterListen(server.address().port)
      return server.address().port
    },
    async close() {
      persistState()
      closed = true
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
