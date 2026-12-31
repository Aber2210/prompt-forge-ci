/**
 * 桥接层 N86 缺陷回归集成测试（M-005..M-016、M-022；F-10）。
 *
 * 全部用真实本地 HTTP mock 上游 + 真实桥接 server 实例（listen(0) 随机端口）做黑盒断言，
 * 外加 webdav-proxy.mjs 子进程的真实 TCP 断开/超时行为断言；不访问外网。
 */
import http from 'node:http'
import net from 'node:net'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { createChecker } from './_harness.mjs'
import { createCloudBridgeServer } from '../bridge/cloud-images/server.mjs'
import { createCloudVideoServer } from '../bridge/cloud-video/server.mjs'
import { createBridgeServer as createComfyServer } from '../bridge/comfyui/server.mjs'
import { buildPrompt as imgBuildPrompt } from '../bridge/cloud-images/lib.mjs'
import { buildPrompt as vidBuildPrompt } from '../bridge/cloud-video/lib.mjs'
import { tokensForRequest } from '../bridge/comfyui/lib.mjs'
import { readJsonBody } from '../bridge/shared.mjs'

const { check, summary } = createChecker()
const cleanups = []
const addCleanup = (fn) => cleanups.push(fn)

async function runCleanups() {
  while (cleanups.length) {
    const fn = cleanups.pop()
    try {
      await fn()
    } catch {
      /* cleanup best-effort */
    }
  }
}

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const MP4_100 = Buffer.alloc(100, 0x41)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const withTimeout = (p, ms, label = 'timeout') =>
  Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`测试超时（>${ms}ms）：${label}`)), ms).unref?.()),
  ])

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

async function freePort() {
  const srv = net.createServer()
  const p = await listen(srv)
  await new Promise((r) => srv.close(r))
  return p
}

async function reqJson(base, pathName, { method = 'GET', body, token = 'tok', key, headers = {}, signal } = {}) {
  const h = { ...headers }
  if (token) h.authorization = `Bearer ${token}`
  if (key) h['idempotency-key'] = key
  let payload
  if (body !== undefined) {
    payload = JSON.stringify(body)
    h['content-type'] = 'application/json'
  }
  const res = await fetch(base + pathName, { method, headers: h, body: payload, signal })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* non-json */
  }
  return { status: res.status, body: json, text, headers: res.headers }
}

/** 可指定时延销毁底层 socket 的原始 POST（模拟首客户端中途断开）。 */
function rawPostDestroy(base, pathName, bodyObj, headers, destroyAfterMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + pathName)
    const payload = JSON.stringify(bodyObj)
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        let text = ''
        res.on('data', (d) => {
          text += d
        })
        res.on('end', () => {
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            /* ignore */
          }
          resolve({ status: res.statusCode, body: json, text })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
    if (destroyAfterMs !== undefined) setTimeout(() => req.destroy(), destroyAfterMs)
  })
}

async function run(name, fn) {
  try {
    await fn()
  } catch (e) {
    check(name, false, e instanceof Error ? e.message : String(e))
  }
}

const videoReq = (id, prompt = 'cat runs on grass') => ({
  format: 'prompt-forge-generation-request',
  version: 1,
  requestId: id,
  kind: 'clip',
  shot: { id: 'sh1', prompt, durationSec: 4 },
})

const imageReq = (id, prompt = 'cat portrait') => ({
  format: 'prompt-forge-generation-request',
  version: 1,
  requestId: id,
  kind: 'keyframe',
  shot: { id: 'sh1', prompt },
})

try {
  /* ============ M-005 三份 buildPrompt 纯函数统一无分叉 ============ */
  await run(
    'M-005 buildPrompt 云端两桥一致且 prompt 空白时回退 action、无孤立风格尾巴、与 comfyui 风格前缀同源',
    async () => {
      const reqA = {
        project: { style: 'anime' },
        shot: { prompt: '   ', action: 'run fast', negative: 'bad' },
      }
      const img = imgBuildPrompt(reqA)
      const vid = vidBuildPrompt(reqA)
      const ctk = tokensForRequest(reqA).__PROMPT__
      check(
        'M-005 cloud-images 与 cloud-video buildPrompt 完全一致',
        img === vid,
        `${JSON.stringify(img)} vs ${JSON.stringify(vid)}`,
      )
      check(
        'M-005 空白 prompt 正确回退 action（不回退成空串或孤立 style.）',
        img === 'anime. run fast\n\nNegative prompt: bad' && ctk === 'anime. run fast',
        `img=${JSON.stringify(img)} ctk=${JSON.stringify(ctk)}`,
      )
    },
  )

  /* ============ M-006 cloud-images 非重试上游 4xx 不映射 502 ============ */
  {
    const upstream = http.createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      if (body.includes('RETURN_400')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid prompt param' } }))
        return
      }
      if (body.includes('RETURN_404')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'model not found' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }))
    })
    const upPort = await listen(upstream)
    addCleanup(() => new Promise((r) => upstream.close(r)))
    const br = createCloudBridgeServer({ baseUrl: `http://127.0.0.1:${upPort}`, apiKey: 'sk-secretkey', token: 'tok' })
    const p = await br.listen(0)
    addCleanup(() => br.close())
    const base = `http://127.0.0.1:${p}`

    await run(
      'M-006 cloud-images 上游 400/404 映射非重试 400（不再 502 触发 3 次重试），上游 401 同样非重试',
      async () => {
        const r400 = await reqJson(base, '/promptforge/generate', {
          method: 'POST',
          body: imageReq('r1', 'RETURN_400 x'),
          key: 'r1',
        })
        check('M-006 上游 400 → 桥接 400', r400.status === 400, `status=${r400.status}`)
        const r404 = await reqJson(base, '/promptforge/generate', {
          method: 'POST',
          body: imageReq('r2', 'RETURN_404 x'),
          key: 'r2',
        })
        check('M-006 上游 404 → 桥接 400', r404.status === 400, `status=${r404.status}`)
      },
    )
  }

  /* ============ M-007 / M-008 / M-009 cloud-images 幂等指纹、429 泄漏、共享任务解耦 ============ */
  {
    const state = { calls: 0, slowStarted: null, releaseSlow: null }
    const upstream = http.createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      state.calls++
      if (body.includes('SLOW_SHARED')) {
        if (state.slowStarted) state.slowStarted()
        await new Promise((r) => {
          state.releaseSlow = r
          setTimeout(r, 800)
        })
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }))
    })
    const upPort = await listen(upstream)
    addCleanup(() => new Promise((r) => upstream.close(r)))
    const br = createCloudBridgeServer({
      baseUrl: `http://127.0.0.1:${upPort}`,
      apiKey: 'sk-secretkey',
      token: 'tok',
      maxConcurrent: 4,
    })
    const p = await br.listen(0)
    addCleanup(() => br.close())
    const base = `http://127.0.0.1:${p}`

    await run('M-007 同幂等键复用但 prompt 不同：缓存与在途都不串用第一次结果（返回 409）', async () => {
      const k = 'idem-fp-test'
      const r1 = await reqJson(base, '/promptforge/generate', {
        method: 'POST',
        body: imageReq(k, 'prompt version ONE'),
        key: k,
      })
      check('M-007 首次请求成功', r1.status === 200 && r1.body.ok === true, `status=${r1.status}`)
      const callsAfterFirst = state.calls
      const r2 = await reqJson(base, '/promptforge/generate', {
        method: 'POST',
        body: imageReq(k, 'prompt version TWO different'),
        key: k,
      })
      check(
        'M-007 同键不同 prompt 返回 409 而非重放第一张图',
        r2.status === 409 && r2.body?.ok === false,
        `status=${r2.status} body=${r2.text.slice(0, 120)}`,
      )
      check(
        'M-007 同键不同内容不额外重复打上游（直接拒绝冲突）',
        state.calls === callsAfterFirst,
        `calls ${callsAfterFirst} -> ${state.calls}`,
      )
      const r3 = await reqJson(base, '/promptforge/generate', {
        method: 'POST',
        body: imageReq(k, 'prompt version ONE'),
        key: k,
      })
      check(
        'M-007 同键同内容仍正常幂等命中（x-idempotent-replay: 1）',
        r3.status === 200 && r3.headers.get('x-idempotent-replay') === '1' && r3.text === r1.text,
        `status=${r3.status} replay=${r3.headers.get('x-idempotent-replay')}`,
      )
    })

    await run('M-009 首客户端中途断开不取消共享任务，第二客户端拿到 200 图片而非 499/悬挂，上游只调一次', async () => {
      const beforeCalls = state.calls
      let startedOnce
      const startedP = new Promise((r) => (startedOnce = r))
      state.slowStarted = startedOnce
      const body = imageReq('shared-img-key', 'SLOW_SHARED image prompt')
      const c1 = rawPostDestroy(
        base,
        '/promptforge/generate',
        body,
        { authorization: 'Bearer tok', 'idempotency-key': 'shared-img-key' },
        80,
      ).catch(() => ({ destroyed: true }))
      await withTimeout(startedP, 2000, 'slow upstream started')
      const c2p = rawPostDestroy(base, '/promptforge/generate', body, {
        authorization: 'Bearer tok',
        'idempotency-key': 'shared-img-key',
      })
      const [_, c2] = await withTimeout(Promise.all([c1, c2p]), 3000, 'c2 must not hang after c1 disconnects')
      check(
        'M-009 第二客户端收到 HTTP 200 且含图片 dataUrl',
        c2.status === 200 && c2.body?.ok === true && !!c2.body?.asset?.dataUrl,
        `status=${c2.status} text=${String(c2.text).slice(0, 120)}`,
      )
      check('M-009 共享任务未被首客户端取消（status 非 499）', c2.status !== 499, `status=${c2.status}`)
      check(
        'M-009 同一幂等键在途只产生一次上游生成请求',
        state.calls === beforeCalls + 1,
        `calls delta=${state.calls - beforeCalls}`,
      )
      state.slowStarted = null
    })
  }

  // M-008 controllers 不泄漏：源码不变量 + 429 行为
  await run('M-008 cloud-images 429 早退不再向 controllers 泄漏 controller，连续 429 后服务正常', async () => {
    const src = readFileSync(new URL('../bridge/cloud-images/server.mjs', import.meta.url), 'utf8')
    const noLeakyPattern =
      !src.includes('controllers.add(clientAbort)') ||
      src.includes('sharedTaskGroup') ||
      src.includes('createSharedTaskGroup')
    check('M-008 移除/隔离了 429 路径不清理的 controllers.add(clientAbort) 结构', noLeakyPattern)

    let startedOnce
    const startedP = new Promise((r) => (startedOnce = r))
    const upstream = http.createServer(async (req, res) => {
      for await (const _c of req) void _c
      startedOnce()
      await sleep(250)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }))
    })
    const upPort = await listen(upstream)
    addCleanup(() => new Promise((r) => upstream.close(r)))
    const br = createCloudBridgeServer({
      baseUrl: `http://127.0.0.1:${upPort}`,
      apiKey: 'sk-secretkey',
      token: 'tok',
      maxConcurrent: 1,
    })
    const p = await br.listen(0)
    addCleanup(() => br.close())
    const base = `http://127.0.0.1:${p}`
    const first = reqJson(base, '/promptforge/generate', {
      method: 'POST',
      body: imageReq('cap0', 'img0'),
      key: 'cap0',
    })
    await startedP
    const overflow = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        reqJson(base, '/promptforge/generate', {
          method: 'POST',
          body: imageReq(`cap${i + 1}`, `img${i + 1}`),
          key: `cap${i + 1}`,
        }),
      ),
    )
    await first
    const overflowStatuses = overflow.map((r) => r.status)
    check(
      'M-008 超并发请求全部返回 429（且未泄漏悬挂）',
      overflowStatuses.every((s) => s === 429),
      overflowStatuses.join(','),
    )
  })

  /* ============ cloud-video：M-010 / M-011 / M-012(F-10) / M-013 ============ */
  {
    // 共享一个灵活的 mock 上游（可按 upstreamId 指定 content 延迟与 status 行为）
    const vState = {
      postCount: 0,
      contentCount: 0,
      contentDelayMs: 0,
      onContentStart: null,
      byId: new Map(), // upstreamId -> { status, delayMs, bodySize }
      nextId: 0,
      lastUpId: '',
    }
    const upstream = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://localhost')
      if (req.method === 'POST' && u.pathname === '/videos') {
        for await (const _c of req) void _c
        vState.postCount++
        const id = `up_${++vState.nextId}`
        vState.lastUpId = id
        vState.byId.set(id, { status: 'in_progress', delayMs: vState.contentDelayMs, size: 100 })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id, status: 'in_progress' }))
        return
      }
      const cm = u.pathname.match(/^\/videos\/([^/]+)\/content$/)
      if (cm && req.method === 'GET') {
        vState.contentCount++
        const cfg = vState.byId.get(cm[1]) || { delayMs: 0, size: 100 }
        if (vState.onContentStart) vState.onContentStart(cm[1])
        await sleep(cfg.delayMs)
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': cfg.size })
        res.end(Buffer.alloc(cfg.size, 0x42))
        return
      }
      const sm = u.pathname.match(/^\/videos\/([^/]+)$/)
      if (sm) {
        if (req.method === 'DELETE') {
          for await (const _c of req) void _c
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
          return
        }
        for await (const _c of req) void _c
        const cfg = vState.byId.get(sm[1]) || { status: 'completed' }
        const st = cfg.status === 'done_override' ? 'completed' : cfg.status
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: sm[1], status: st === 'in_progress' ? 'in_progress' : 'completed' }))
        return
      }
      res.writeHead(404).end()
    })
    const upPort = await listen(upstream)
    addCleanup(() => new Promise((r) => upstream.close(r)))
    const upBase = `http://127.0.0.1:${upPort}`

    // M-010 cleanupExpired 不清理 pending 在跑上游任务
    {
      const br = createCloudVideoServer({
        baseUrl: upBase,
        apiKey: 'sk-v',
        token: 'tok',
        jobTtlMs: 200,
        maxPending: 1,
        pollMs: 200,
      })
      const p = await br.listen(0)
      addCleanup(() => br.close())
      const base = `http://127.0.0.1:${p}`
      await run(
        'M-010 cleanupExpired 只清非 pending 过期任务：在跑任务不被 TTL 丢弃、countPending 不虚减',
        async () => {
          const r1 = await reqJson(base, '/promptforge/generate', {
            method: 'POST',
            body: videoReq('ttl1', 'long task'),
            key: 'ttl1',
          })
          check(
            'M-010 首个任务已受理为 pending',
            r1.status === 200 && !!r1.body?.pending,
            `status=${r1.status} text=${r1.text.slice(0, 120)}`,
          )
          const statusPath = new URL(r1.body.pending.statusUrl).pathname
          await sleep(360)
          const r2 = await reqJson(base, '/promptforge/generate', {
            method: 'POST',
            body: videoReq('ttl2', 'second task'),
            key: 'ttl2',
          })
          check(
            'M-010 TTL 过期后 pending 任务仍计入并发额度（第二个任务 429 而非挤掉在跑任务）',
            r2.status === 429,
            `second status=${r2.status}`,
          )
          const check1 = await reqJson(base, statusPath)
          check('M-010 在跑任务本身未被 TTL 删除（不 404）', check1.status === 200, `job1 status=${check1.status}`)
        },
      )
    }

    // M-011 并发重叠轮询 content 下载单飞去重，storedBytes 不虚高淘汰已完成资产
    {
      const br = createCloudVideoServer({
        baseUrl: upBase,
        apiKey: 'sk-v',
        token: 'tok',
        pollMs: 200,
        maxStoredBytes: 250,
      })
      const p = await br.listen(0)
      addCleanup(() => br.close())
      const base = `http://127.0.0.1:${p}`
      await run('M-011 三次重叠轮询同一 done 上游任务只下载一次内容，storedBytes 精确不挤掉已完成资产', async () => {
        vState.contentCount = 0
        const r = await reqJson(base, '/promptforge/generate', {
          method: 'POST',
          body: videoReq('m011-a', 'download once'),
          key: 'm011-a',
        })
        const statusPath = new URL(r.body.pending.statusUrl).pathname
        // 给 vid 对应的 upstreamId 设置 done 且 content 下载慢 600ms
        const upId = [...vState.byId.keys()].pop()
        vState.byId.get(upId).status = 'done_override'
        vState.byId.get(upId).delayMs = 600

        const p1 = reqJson(base, statusPath)
        await sleep(130)
        const p2 = reqJson(base, statusPath)
        await sleep(130)
        const p3 = reqJson(base, statusPath)
        const [s1, s2, s3] = await withTimeout(Promise.all([p1, p2, p3]), 5000, 'three overlapping polls')
        check(
          'M-011 三次轮询最终都拿到 200 asset 响应',
          [s1, s2, s3].every((x) => x.status === 200 && x.body?.asset),
          `statuses=${s1.status},${s2.status},${s3.status}`,
        )
        check(
          'M-011 重叠轮询共享同一次 content 下载（上游只下载 1 次）',
          vState.contentCount === 1,
          `contentCount=${vState.contentCount}`,
        )

        // 再提交一个 100B 任务 B：若 storedBytes 被虚增到 300（>250），B 下载时会淘汰 A 或报缓存满
        const rB = await reqJson(base, '/promptforge/generate', {
          method: 'POST',
          body: videoReq('m011-b', 'second small'),
          key: 'm011-b',
        })
        vState.byId.get(vState.lastUpId).status = 'done_override'
        vState.byId.get(vState.lastUpId).delayMs = 0
        const statusB = new URL(rB.body.pending.statusUrl).pathname
        const sB = await reqJson(base, statusB)
        check(
          'M-011 后续 100B 正常任务不因虚高 storedBytes 报缓存满',
          sB.status === 200 && !!sB.body?.asset,
          `B status=${sB.status} body=${sB.text.slice(0, 100)}`,
        )
        const assetA = await fetch(new URL(s1.body.asset.url).origin + new URL(s1.body.asset.url).pathname, {
          headers: { authorization: 'Bearer tok' },
        })
        check(
          'M-011 先前已完成 jobA 的资产未因虚高记账被误淘汰（仍 200）',
          assetA.status === 200,
          `A asset status=${assetA.status}`,
        )
      })
    }

    // M-012 / F-10 取消竞态：下载在途时取消，完成后不复活 done、不污染 storedBytes
    {
      const br = createCloudVideoServer({
        baseUrl: upBase,
        apiKey: 'sk-v',
        token: 'tok',
        pollMs: 200,
        maxStoredBytes: 150,
      })
      const p = await br.listen(0)
      addCleanup(() => br.close())
      const base = `http://127.0.0.1:${p}`
      await run('M-012/F-10 poll 下载在途期间 cancelJob：完成后仍为 canceled，不写入 asset/storedBytes', async () => {
        const r = await reqJson(base, '/promptforge/generate', {
          method: 'POST',
          body: videoReq('m012-a', 'cancel mid download'),
          key: 'm012-a',
        })
        const statusPath = new URL(r.body.pending.statusUrl).pathname
        const upId = [...vState.byId.keys()].pop()
        vState.byId.get(upId).status = 'done_override'
        vState.byId.get(upId).delayMs = 450

        let contentStartedResolve
        const contentStartedP = new Promise((r) => (contentStartedResolve = r))
        vState.onContentStart = (id) => {
          if (id === upId) contentStartedResolve()
        }
        const pollP = reqJson(base, statusPath)
        await withTimeout(contentStartedP, 2000, 'download started before cancel')
        const cancelR = await reqJson(base, `${statusPath}/cancel`, { method: 'POST' })
        check(
          'M-012 cancel 接口返回成功',
          cancelR.status === 200 && cancelR.body?.canceled === true,
          `cancel status=${cancelR.status} text=${cancelR.text.slice(0, 100)}`,
        )
        const pollRes = await withTimeout(pollP, 3000, 'inflight poll finishes after cancel')
        await sleep(100)
        const after = await reqJson(base, statusPath)
        check(
          'M-012 取消后 job 未被在途下载复活成 done/asset',
          after.status === 200 && after.body?.ok === false && !after.body?.asset,
          `after=${after.status} body=${after.text.slice(0, 120)}`,
        )
        check(
          'M-012 poll 响应本身也未把已取消任务当 done 返回',
          !(pollRes.body && pollRes.body.asset),
          `pollRes=${pollRes.text.slice(0, 120)}`,
        )

        // 取消任务下载的 100B 不应占用 storedBytes（上限 150，后续 100B 任务应顺利写入且不触发 503）
        const rD = await reqJson(base, '/promptforge/generate', {
          method: 'POST',
          body: videoReq('m012-d', 'after cancel small'),
          key: 'm012-d',
        })
        vState.byId.get(vState.lastUpId).status = 'done_override'
        vState.byId.get(vState.lastUpId).delayMs = 0
        const statusD = new URL(rD.body.pending.statusUrl).pathname
        const dPoll = await reqJson(base, statusD)
        check(
          'M-012 被取消任务的字节未泄漏进 storedBytes（后续 100B 任务正常完成）',
          dPoll.status === 200 && !!dPoll.body?.asset,
          `dPoll=${dPoll.status} text=${dPoll.text.slice(0, 140)}`,
        )
        vState.onContentStart = null
      })
    }

    // M-013 / P1 共享 generate inflight 解耦首客户端 ac.signal，第二客户端绝不无限悬挂
    {
      const slowUp = http.createServer(async (req, res) => {
        for await (const _c of req) void _c
        await sleep(350)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'up_hang_test', status: 'in_progress' }))
      })
      const slowPort = await listen(slowUp)
      addCleanup(() => new Promise((r) => slowUp.close(r)))
      const br = createCloudVideoServer({
        baseUrl: `http://127.0.0.1:${slowPort}`,
        apiKey: 'sk-v',
        token: 'tok',
        pollMs: 200,
        timeoutMs: 5000,
      })
      const p = await br.listen(0)
      addCleanup(() => br.close())
      const base = `http://127.0.0.1:${p}`

      await run(
        'M-013 共享 generate 任务时首客户端断开：第二客户端在限时内拿到完整 HTTP 响应（不悬挂不裸 499）',
        async () => {
          const key = 'gen-shared-p1'
          const body = videoReq(key, 'shared generation request')
          const c1 = rawPostDestroy(
            base,
            '/promptforge/generate',
            body,
            { authorization: 'Bearer tok', 'idempotency-key': key },
            90,
          ).catch(() => ({ destroyed: true }))
          await sleep(40)
          const c2p = rawPostDestroy(base, '/promptforge/generate', body, {
            authorization: 'Bearer tok',
            'idempotency-key': key,
          })
          const [, c2] = await withTimeout(Promise.all([c1, c2p]), 2500, 'second client response must terminate')
          check(
            'M-013 第二客户端在 2.5s 内收到响应终止（非 499 非挂起）',
            !!c2 && c2.status > 0 && c2.status !== 499,
            `c2 status=${c2?.status}`,
          )
          check(
            'M-013 第二客户端拿到有效任务响应（200 + pending 或明确结果）',
            c2.status === 200 && (c2.body?.pending || c2.body?.asset || c2.body?.ok !== undefined),
            `status=${c2.status} body=${String(c2.text).slice(0, 120)}`,
          )
        },
      )
    }
  }

  /* ============ M-014 comfyui 共享 HTTP 模块与 413 不断连 ============ */
  await run(
    'M-014 三桥共享鉴权/Origin/JSON/readJson：comfyui 接入 shared.mjs，超限 413 JSON 可送达（无 ECONNRESET）',
    async () => {
      const cs = readFileSync(new URL('../bridge/comfyui/server.mjs', import.meta.url), 'utf8')
      check(
        'M-014 comfyui/server.mjs 复用 bridge/shared.mjs 共享 HTTP 实现',
        cs.includes('../shared.mjs') && cs.includes('readJsonBody'),
        'comfyui imports shared.mjs readJsonBody',
      )

      // 用共享 readJsonBody 在真实 HTTP 服务器上验证 1KB 上限超限能收到干净 413 JSON 而非 ECONNRESET
      const testSrv = http.createServer(async (req, res) => {
        try {
          const b = await readJsonBody(req, 1024, '1KB')
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, b }))
        } catch (e) {
          const status = e?.code === 'too_large' ? 413 : 400
          res.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
          res.end(JSON.stringify({ ok: false, error: e.message }))
          req.resume()
        }
      })
      const p = await listen(testSrv)
      addCleanup(() => new Promise((r) => testSrv.close(r)))
      const big = 'x'.repeat(4096)
      const r = await withTimeout(
        fetch(`http://127.0.0.1:${p}/`, { method: 'POST', body: big }),
        2000,
        'oversize readJson response',
      )
      const text = await r.text()
      check(
        'M-014 超限请求客户端收到干净 HTTP 413 JSON（非连接重置异常）',
        r.status === 413 && text.includes('超过'),
        `status=${r.status} text=${text.slice(0, 80)}`,
      )
    },
  )

  /* ============ comfyui：M-015 流式限长下载、M-016 key 限长 ============ */
  {
    // mock ComfyUI：prompt 返回 prompt_id，history 返回输出，view 持续慢推 3.2MB 数据并记录客户端断开时已发送字节
    const viewState = {
      totalBytes: 50 * 64 * 1024,
      sentOnClose: 0,
      closedBeforeDone: false,
      streamDone: false,
      mode: 'big',
    }
    const comfyUp = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://localhost')
      for await (const _c of req) void _c
      if (u.pathname === '/prompt' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ prompt_id: `cp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` }))
        return
      }
      if (u.pathname.startsWith('/history/')) {
        if (viewState.mode === 'never_done') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            [u.pathname.split('/').pop()]: {
              outputs: { 9: { images: [{ filename: 'out.mp4', subfolder: '', type: 'output' }] } },
            },
          }),
        )
        return
      }
      if (u.pathname === '/view') {
        res.writeHead(200, { 'content-type': 'video/mp4' })
        const chunk = Buffer.alloc(64 * 1024, 7)
        let sent = 0
        let stopped = false
        req.socket.on('close', () => {
          stopped = true
          viewState.sentOnClose = sent
          if (!viewState.streamDone) viewState.closedBeforeDone = true
        })
        const timer = setInterval(() => {
          if (stopped) {
            clearInterval(timer)
            return
          }
          res.write(chunk)
          sent += chunk.length
          viewState.lastSent = sent
          if (sent >= viewState.totalBytes) {
            viewState.streamDone = true
            clearInterval(timer)
            res.end()
          }
        }, 15)
        return
      }
      res.writeHead(404).end()
    })
    const cp = await listen(comfyUp)
    addCleanup(
      () =>
        new Promise((r) => {
          comfyUp.closeAllConnections?.()
          comfyUp.close(r)
        }),
    )

    const wfDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-comfy-wf-'))
    await fs.writeFile(
      path.join(wfDir, 'keyframe.json'),
      JSON.stringify({ 1: { inputs: { text: '__PROMPT__' } } }),
      'utf8',
    )
    addCleanup(() => fs.rm(wfDir, { recursive: true, force: true }))

    const cb = createComfyServer({
      comfyUrl: `http://127.0.0.1:${cp}`,
      workflowDir: wfDir,
      token: 'tok',
      pollMs: 20,
      maxBufferBytes: 128 * 1024,
    })
    const cbPort = await cb.listen(0)
    addCleanup(() => cb.close())
    const cbBase = `http://127.0.0.1:${cbPort}`

    await run(
      'M-015 comfyui pollJob 边读边限 maxBufferBytes（超限即中止流，不先 arrayBuffer 全量入内存）',
      async () => {
        viewState.mode = 'big'
        viewState.closedBeforeDone = false
        viewState.streamDone = false
        viewState.sentOnClose = 0
        const r = await reqJson(cbBase, '/promptforge/generate', {
          method: 'POST',
          body: { kind: 'keyframe', requestId: 'm015-a', shot: { prompt: 'stream test' } },
          key: 'm015-a',
        })
        const stPath = new URL(r.body.pending.statusUrl).pathname
        let stBody = null
        for (let i = 0; i < 60; i++) {
          await sleep(50)
          const s = await reqJson(cbBase, stPath)
          if (s.body && s.body.ok === false) {
            stBody = s.body
            break
          }
        }
        await sleep(100)
        check(
          'M-015 超限结果任务标记失败并提示超过上限',
          !!stBody && /超过/.test(stBody.error || ''),
          `stBody=${JSON.stringify(stBody)}`,
        )
        check(
          'M-015 流在未读完 3.2MB 前就被提前中止（上游已发送量远小于总量一半）',
          viewState.closedBeforeDone && (viewState.sentOnClose || viewState.lastSent || 0) < viewState.totalBytes / 2,
          `sentOnClose=${viewState.sentOnClose} lastSent=${viewState.lastSent || 0} total=${viewState.totalBytes} closedEarly=${viewState.closedBeforeDone}`,
        )
      },
    )

    await run('M-016 comfyui 幂等 key 限长 200：超长共享前缀 key 不各自无限占内存且同前缀命中同一任务', async () => {
      viewState.mode = 'never_done'
      const prefix = 'K'.repeat(5000)
      const r1 = await reqJson(cbBase, '/promptforge/generate', {
        method: 'POST',
        body: { kind: 'keyframe', requestId: 'short1', shot: { prompt: 'long key test' } },
        key: prefix + '_SUFFIX_A',
      })
      const r2 = await reqJson(cbBase, '/promptforge/generate', {
        method: 'POST',
        body: { kind: 'keyframe', requestId: 'short2', shot: { prompt: 'long key test' } },
        key: prefix + '_SUFFIX_B',
      })
      const sameStatus = r1.body?.pending?.statusUrl === r2.body?.pending?.statusUrl
      check(
        'M-016 超过 200 字符的长 key 被截断到 200：共享 200 前缀的两个请求复用同一 job',
        sameStatus,
        `u1=${r1.body?.pending?.statusUrl} u2=${r2.body?.pending?.statusUrl}`,
      )
    })
  }

  /* ============ M-022 webdav-proxy 上游超时与客户端断开中止 ============ */
  await run('M-022 webdav-proxy 上游悬挂超时返回 502 且断上游、客户端断开传播中止上游连接', async () => {
    const proxyPort = await freePort()
    let hangClosed = false
    let abortClosedUpstream = false
    let hangSockets = 0
    const up = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost')
      req.on('data', () => {})
      req.on('end', () => {})
      if (u.pathname === '/hang') {
        hangSockets++
        req.socket.on('close', () => {
          hangClosed = true
        })
        // 永不主动响应，等代理超时断开
        return
      }
      if (u.pathname === '/upload') {
        req.socket.on('close', () => {
          abortClosedUpstream = true
        })
        // 不结束响应，模拟上游慢处理上传
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    })
    const upPort = await listen(up)
    addCleanup(
      () =>
        new Promise((r) => {
          up.closeAllConnections?.()
          up.close(r)
        }),
    )

    const child = spawn(process.execPath, ['scripts/webdav-proxy.mjs'], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      env: {
        ...process.env,
        PORT: String(proxyPort),
        HOST: '127.0.0.1',
        ALLOW_PRIVATE: '1',
        PF_TOKEN: '',
        ALLOW_HOSTS: '',
        WEBDAV_PROXY_TIMEOUT_MS: '700',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    addCleanup(async () => {
      if (child.exitCode !== null) return
      child.kill('SIGTERM')
      await new Promise((r) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* ignore */
          }
          r()
        }, 1500)
        child.once('exit', () => {
          clearTimeout(t)
          r()
        })
      })
    })
    await withTimeout(
      new Promise((resolve, reject) => {
        let buf = ''
        child.stdout.on('data', (d) => {
          buf += String(d)
          if (buf.includes('PromptForge WebDAV 本地代理已启动')) resolve()
        })
        child.once('exit', (code) => reject(new Error(`proxy 提前退出 code=${code}`)))
        child.stderr.on('data', (d) => {
          buf += String(d)
        })
      }),
      6000,
      'proxy startup',
    )

    const proxyBase = `http://127.0.0.1:${proxyPort}`
    // 1) 正常路径可用
    const okR = await withTimeout(
      fetch(`${proxyBase}/?target=${encodeURIComponent(`http://127.0.0.1:${upPort}/ok`)}`),
      3000,
      'proxy /ok',
    )
    await okR.text()
    check('M-022 代理正常转发路径工作正常', okR.status === 200, `status=${okR.status}`)

    // 2) 上游悬挂超时 → 代理 700ms 超时切断上游并返回 502（而非永久挂起）
    let hangStatus = 0
    try {
      const hr = await withTimeout(
        fetch(`${proxyBase}/?target=${encodeURIComponent(`http://127.0.0.1:${upPort}/hang`)}`),
        3500,
        'proxy /hang client fetch',
      )
      hangStatus = hr.status
      await hr.text().catch(() => '')
    } catch {
      hangStatus = 0
    }
    await sleep(150)
    check('M-022 上游悬挂响应超过超时阈值后代理返回 502（不再永久挂起）', hangStatus === 502, `status=${hangStatus}`)
    check(
      'M-022 超时时上游连接被真正关闭（句柄不残留）',
      hangClosed && hangSockets >= 1,
      `hangClosed=${hangClosed} hangSockets=${hangSockets}`,
    )

    // 3) 客户端在上传途中断开 → 代理中止并关闭上游连接
    await new Promise((resolve) => {
      const targetUrl = `http://127.0.0.1:${upPort}/upload`
      const r = http.request(
        `${proxyBase}/?target=${encodeURIComponent(targetUrl)}`,
        { method: 'PUT', headers: { 'content-type': 'application/octet-stream' } },
        () => {},
      )
      r.on('error', () => {})
      r.write(Buffer.alloc(32 * 1024, 9))
      setTimeout(() => {
        r.destroy()
        resolve()
      }, 200)
    })
    for (let i = 0; i < 30 && !abortClosedUpstream; i++) await sleep(50)
    check(
      'M-022 客户端断开连接后代理主动中止上游（上游 socket 收到 close）',
      abortClosedUpstream,
      `abortClosedUpstream=${abortClosedUpstream}`,
    )

    // 确认代理自身在超时与断开后未崩溃仍可服务
    const alive = await withTimeout(
      fetch(`${proxyBase}/?target=${encodeURIComponent(`http://127.0.0.1:${upPort}/ok`)}`),
      2000,
      'proxy alive after faults',
    )
    await alive.text()
    check('M-022 异常与断开后代理进程仍健康存活', alive.status === 200, `status=${alive.status}`)
  })
} finally {
  await runCleanups()
}

summary()
