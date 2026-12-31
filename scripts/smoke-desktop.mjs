/**
 * 桌面真机 GUI 冒烟（WebView2 + CDP）：直接启动构建出的 Tauri debug 可执行文件，
 * 通过 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 暴露远程调试端口，用 Node 22 内置 WebSocket 连 CDP。
 *
 * 断言：
 *   a) 页面加载成功：标题/根节点有内容、window.__TAURI_INTERNALS__ 存在（确为 Tauri 桌面壳）、
 *      首启示例数据加载完成；
 *   b) Rust 安全凭据库（B1）：pf_vault_set 写入 → pf_vault_status 归属/来源正确且不回传明文 →
 *      pf_vault_hmac_sha256 / pf_vault_verify_hmac 口令签名验签 → pf_vault_delete 后为空；
 *      pf_unprotect / pf_protect 已从 IPC 移除（调用被拒绝）；
 *   c) 私网 SSRF 拦截：临时本地 HTTP 服务作为 127.0.0.1 目标，pf_fetch（旧 JSON 形态与
 *      Uint8Array + x-pf-fetch-meta 原始字节形态）都必须 reject 且未触达服务；
 *   e) 新增 Rust 命令真机 IPC 校验（N67 装配执行 / N70 流式下载）：pf_ffmpeg_probe 返回形状、
 *      pf_assembly_upload（raw 形态 + x-pf-assembly-meta）/pf_assembly_run 非法 job/输出名被拒、
 *      pf_assembly_cancel 对不存在 job 返回 false、pf_fetch_stream 访问 127.0.0.1 被 SSRF 拦截、
 *      pf_download_info/pf_read_download_chunk/pf_remove_download 拒绝非法名与缺失文件；
 *   f) 正向路径（N70/N67）：启动前写入含非 UTF-8 字节的 data/downloads/e2e-chunk-test.bin，
 *      pf_download_info 返回 { name, bytes } 且字节数一致；pf_read_download_chunk 裸字节形态
 *      （兼容 ArrayBuffer/ArrayBufferView/数组）首块 offset=0,len=4 与中段 offset=4,len=5
 *      与源字节逐字节一致，越界 offset 返回 0 字节；pf_remove_download 返回 true 且文件已删除，
 *      再次 pf_download_info 报「下载文件不存在」；pf_assembly_upload raw 形态（Uint8Array +
 *      x-pf-assembly-meta）正向写入 data/exports/jobs/<job>/clips/<name> 且内容一致；
 *      pf_assembly_cancel 无活跃进程返回 false 且清理该 job 临时目录；
 *   g) 可选真实 ffmpeg 正向（仅当 `pf_ffmpeg_probe` 返回 `available === true` 时追加 4 项断言）：
 *      Node 侧用真实 ffmpeg 在 OS 临时目录生成两个极小 MP4 片段（libx264/yuv420p，不污染 DATA_DIR），
 *      页面内经 raw IPC（Uint8Array + x-pf-assembly-meta）上传到 job e2e-real-ffmpeg-1234 并调用
 *      pf_assembly_run；断言两片段上传 resolve、run 返回 { path, bytes, elapsedMs } 且
 *      DATA_DIR/exports/e2e-real-ffmpeg.mp4 大小一致并含 ftyp 头、输出可被真实 ffmpeg 完整解码
 *      （-v error -i <output> -f null - 退出码 0）、任务临时目录已清理。结束时清理临时片段/输出。
 *      因此断言总数：无 ffmpeg 时 39 项；有可用 ffmpeg 时 43 项（+4；N89 沙箱改造新增 1 项后口径）。
 *   d) 单实例：再启动一个同 exe 子进程，须在约 10 秒内自行退出（exit code 0）。
 *
 * 注意：真实桌面 GUI（WebView2 / DPAPI / 原生确认框）只能在 Windows 桌面本地或自托管
 * Windows runner 验证；CI 托管 runner 默认跳过本脚本（PF_RUN_DESKTOP_E2E=1 才运行）。
 *
 * 环境变量：
 *   PF_DESKTOP_EXE  源可执行文件路径（默认 src-tauri/target/debug/prompt-forge.exe）。脚本会先复制到 OS 临时目录的
 *                   独立沙箱目录再运行，沙箱 data/ 全新空目录创建、结束时仅删除整个沙箱，绝不删除源 exe 同级 data/（M-021）
 *   PF_DESKTOP_CDP_PORT  可选，指定 CDP 端口（默认取随机空闲端口）
 *   PF_DESKTOP_TIMEOUT_MS  可选，总超时（默认 90000）
 *   PF_DESKTOP_READY_TIMEOUT_MS  可选，首屏页面加载/渲染等待（默认 45000；冷启动/杀毒扫描较慢时可调大）
 *   PF_DESKTOP_BROWSER_ARGS  可选，追加到 WebView2 浏览器参数（如受限沙箱本地实测可加 --no-sandbox；CI 不需要）
 *   PF_FFMPEG_PATH  可选，经继承的 process.env 传给桌面应用（与 PATH 中的 ffmpeg 一起决定 pf_ffmpeg_probe 是否可用；
 *                   可用时追加 g) 组 4 项真实 ffmpeg 拼接正向断言，不可用时保持 39 项）
 *
 * 用法：node scripts/smoke-desktop.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { createChecker } from './_harness.mjs'
import { assertSafeDesktopSandbox, createDesktopSandbox, removeDesktopSandbox } from './_desktop-sandbox.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const SOURCE_EXE = path.resolve(
  ROOT,
  process.env.PF_DESKTOP_EXE || path.join('src-tauri', 'target', 'debug', 'prompt-forge.exe'),
)
// EXE / DATA_DIR 在 main() 中替换为 OS 临时沙箱内的副本路径；任何删除仅作用于经安全断言的沙箱目录（M-021）
let EXE = SOURCE_EXE
let DATA_DIR = ''
let sandboxHandle = null
// 正向路径固定测试数据（含非 UTF-8 字节 0x00/0x01/0x02/0xff/0xfe，验证裸字节 IPC 不解码为文本）
const DOWNLOAD_TEST_NAME = 'e2e-chunk-test.bin'
const DOWNLOAD_TEST_BYTES = Buffer.from([0, 1, 2, 255, 254, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79])
const ASSEMBLY_JOB = 'e2e-job-1234'
const ASSEMBLY_CLIP_NAME = 'shot-001.mp4'
const ASSEMBLY_CLIP_BYTES = Buffer.from([9, 8, 7, 6, 5])
// 可选真实 ffmpeg 正向用例固定 job / 输出名（仅 pf_ffmpeg_probe 可用时执行）
const REAL_FFMPEG_JOB = 'e2e-real-ffmpeg-1234'
const REAL_FFMPEG_OUTPUT = 'e2e-real-ffmpeg.mp4'
const TOTAL_TIMEOUT_MS = Number(process.env.PF_DESKTOP_TIMEOUT_MS) || 90_000
const CDP_WAIT_MS = 30_000
const READY_WAIT_MS = Number(process.env.PF_DESKTOP_READY_TIMEOUT_MS) || 45_000
const SEED_WAIT_MS = 30_000
const SINGLE_INSTANCE_WAIT_MS = 10_000

const { check, summary } = createChecker()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const children = []
let appProc = null
let ws = null
let ssrfServer = null
let ssrfHits = 0
let appStderr = ''
let cleanupPromise = null
let dataDirTouched = false
let realFfmpegTmpDir = null

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

/** 杀掉子进程并等待退出（有上限，超时后不阻塞清理） */
async function killChildren() {
  for (const p of children) {
    if (p && p.exitCode === null && p.signalCode === null) {
      try {
        p.kill()
      } catch {
        /* noop */
      }
    }
  }
  await Promise.race([
    Promise.all(
      children.map(
        (p) =>
          new Promise((resolve) => {
            if (!p || p.exitCode !== null || p.signalCode !== null) return resolve()
            const t = setTimeout(resolve, 3000)
            p.once('exit', () => {
              clearTimeout(t)
              resolve()
            })
          }),
      ),
    ),
    sleep(3500),
  ])
}

async function cleanup() {
  if (cleanupPromise) return cleanupPromise
  cleanupPromise = (async () => {
    try {
      ws?.close()
    } catch {
      /* noop */
    }
    await killChildren()
    try {
      ssrfServer?.closeAllConnections?.()
      ssrfServer?.close()
    } catch {
      /* noop */
    }
    try {
      if (realFfmpegTmpDir) {
        fs.rmSync(realFfmpegTmpDir, { recursive: true, force: true })
        realFfmpegTmpDir = null
      }
    } catch {
      /* noop */
    }
    // 只清理我们创建的 OS 临时沙箱目录（整个沙箱连同其内部 data/ 与 exe 副本一起删除）；
    // removeDesktopSandbox 内部先经 assertSafeDesktopSandbox 纯断言，绝不删除源 exe 同级 data/（M-021）。
    if (sandboxHandle) {
      const h = sandboxHandle
      sandboxHandle = null
      assertSafeDesktopSandbox(h)
      for (let i = 0; i < 5; i++) {
        try {
          removeDesktopSandbox(h)
          if (!fs.existsSync(h.sandboxDir)) break
        } catch {
          await sleep(300)
        }
      }
    }
    dataDirTouched = false
  })()
  return cleanupPromise
}

/** 轮询直到 ok(value) 为真或超时；返回最后一次结果（单次异常不抛出，记入 __error 继续重试） */
async function waitFor(fn, ok, timeoutMs, interval = 350) {
  const deadline = Date.now() + timeoutMs
  let last
  for (;;) {
    try {
      last = await fn()
      if (ok(last)) return last
    } catch (e) {
      last = { __error: String(e) }
    }
    if (Date.now() >= deadline) return last
    await sleep(interval)
  }
}

function tailStderr() {
  return appStderr.trim().split('\n').slice(-5).join(' | ') || '（无 stderr 输出）'
}

/** 轮询 /json/list 取页面目标并连接 CDP WebSocket */
async function connectCdp(cdpPort) {
  const startedAt = Date.now()
  const deadline = startedAt + CDP_WAIT_MS
  let target = null
  let lastErr = ''
  while (Date.now() < deadline && !target) {
    if (appProc?.exitCode !== null) {
      throw new Error(
        `桌面进程提前退出（exit=${appProc.exitCode}），可能已有 PromptForge 实例占用单实例互斥量；stderr：${tailStderr()}`,
      )
    }
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(1500) })
      if (!res.ok) throw new Error(`/json/list HTTP ${res.status}`)
      const list = await res.json()
      const pages = (Array.isArray(list) ? list : []).filter((t) => t?.type === 'page' && t.webSocketDebuggerUrl)
      // 只绑定已导航到应用页面的目标（跳过初始化阶段的空 URL / about:blank）
      target = pages.find((t) => typeof t.url === 'string' && /^(https?|tauri):\/\//.test(t.url)) ?? null
    } catch (e) {
      lastErr = String(e?.message ?? e)
    }
    if (!target) await sleep(350)
  }
  if (!target || !target.webSocketDebuggerUrl) {
    throw new Error(
      `CDP 页面目标不可用（${CDP_WAIT_MS / 1000}s 超时，${lastErr || '无响应'}）；进程 stderr：${tailStderr()}`,
    )
  }

  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10_000)
    ws.onopen = () => {
      clearTimeout(t)
      resolve()
    }
    ws.onerror = () => {
      clearTimeout(t)
      reject(new Error('CDP WebSocket 连接失败'))
    }
  })

  let msgId = 0
  const pending = new Map()
  const pageErrors = []
  ws.onmessage = (ev) => {
    let m
    try {
      m = JSON.parse(ev.data)
    } catch {
      return
    }
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const ex = m.params?.exceptionDetails
      pageErrors.push(ex?.exception?.description ?? ex?.text ?? 'exception')
    }
  }
  ws.onclose = () => {
    for (const [, entry] of pending) entry({ __closed: true })
    pending.clear()
  }

  const send = (method, params = {}, timeoutMs = 15_000) =>
    new Promise((resolve) => {
      if (!ws || ws.readyState !== 1) return resolve({ __closed: true })
      const mid = ++msgId
      const timer = setTimeout(() => {
        pending.delete(mid)
        resolve({ __timeout: true, method })
      }, timeoutMs)
      pending.set(mid, (m) => {
        clearTimeout(timer)
        resolve(m)
      })
      ws.send(JSON.stringify({ id: mid, method, params }))
    })

  // 与 _launch.mjs 的 ev 同语义：包成 async IIFE，awaitPromise + returnByValue
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: `(async () => { ${expr} })()`,
      returnByValue: true,
      awaitPromise: true,
    })
    if (r.__closed) throw new Error('CDP 连接已关闭')
    if (r.__timeout) throw new Error('CDP 调用超时（Runtime.evaluate）')
    if (r.error) throw new Error(`CDP 错误：${JSON.stringify(r.error)}`)
    const ex = r.exceptionDetails ?? r.result?.exceptionDetails ?? r.result?.result?.exceptionDetails
    if (ex) {
      const d = ex.exception?.description ?? ex.exception?.value ?? ex.text ?? 'eval 失败'
      throw new Error(String(d).split('\n').slice(0, 4).join(' / '))
    }
    return r.result?.result?.value
  }

  await send('Runtime.enable', {}, 10_000)
  return { ev, send, pageErrors, targetUrl: target.url }
}

async function main() {
  console.log('\n桌面真机 GUI 冒烟（WebView2 CDP）\n')

  if (!fs.existsSync(SOURCE_EXE)) {
    check('桌面可执行文件存在', false, SOURCE_EXE)
    return
  }
  check('桌面可执行文件存在', true, SOURCE_EXE)

  // 预留本地 HTTP 服务作为「私网目标」：若被拦截，它不应收到任何请求
  ssrfServer = http.createServer((_req, res) => {
    ssrfHits++
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('pf-e2e-ssrf-should-not-be-reached')
  })
  await new Promise((resolve, reject) => {
    ssrfServer.once('error', reject)
    ssrfServer.listen(0, '127.0.0.1', resolve)
  })
  const ssrfAddr = ssrfServer.address()
  const ssrfPort = typeof ssrfAddr === 'object' && ssrfAddr ? ssrfAddr.port : 0
  const ssrfUrl = `http://127.0.0.1:${ssrfPort}/`

  // P1（M-021）：绝不清理源 exe 同级 data/；复制 exe 到 OS 临时沙箱目录并在沙箱内全新创建 data/
  const sb = createDesktopSandbox(SOURCE_EXE)
  sandboxHandle = sb
  EXE = sb.exePath
  DATA_DIR = sb.dataDir
  assertSafeDesktopSandbox(sb)
  dataDirTouched = true
  check(
    '运行环境位于独立临时沙箱（源目录 data/ 不被触碰）',
    path.dirname(DATA_DIR) === sb.sandboxDir && sb.sandboxDir !== path.dirname(SOURCE_EXE),
    sb.sandboxDir,
  )

  // 正向路径前置：由 Node 侧写入下载目录测试文件（应用启动后即可被 pf_download_info / chunk 读取）
  await fsp.mkdir(path.join(DATA_DIR, 'downloads'), { recursive: true })
  await fsp.writeFile(path.join(DATA_DIR, 'downloads', DOWNLOAD_TEST_NAME), DOWNLOAD_TEST_BYTES)

  const cdpPort = Number(process.env.PF_DESKTOP_CDP_PORT) || (await freePort())
  const extraArgs = (process.env.PF_DESKTOP_BROWSER_ARGS || '').trim()
  const childEnv = {
    ...process.env,
    // WebView2 支持该环境变量：把远程调试端口与 --disable-gpu 传给底层浏览器进程
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort} --disable-gpu${extraArgs ? ` ${extraArgs}` : ''}`,
  }

  appProc = spawn(EXE, [], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false })
  children.push(appProc)
  appProc.stderr?.on('data', (d) => {
    appStderr = (appStderr + String(d)).slice(-4000)
  })
  appProc.on('error', (e) => {
    appStderr += `\nspawn error: ${e}`
  })

  let cdp = null
  try {
    cdp = await connectCdp(cdpPort)
  } catch (e) {
    check('CDP 连接成功（WebView2 远程调试端口可达）', false, String(e?.message ?? e))
    return
  }
  check('CDP 连接成功（WebView2 远程调试端口可达）', true, cdp.targetUrl)

  const { ev, pageErrors } = cdp

  /* a) 页面加载成功 + Tauri 壳确认 + 首启示例加载 */
  const loaded = await waitFor(
    () =>
      ev(`
        return {
          title: document.title || '',
          ready: document.readyState,
          rootChildren: document.getElementById('root')?.children.length ?? 0,
          text: (document.body?.innerText ?? '').slice(0, 3000),
          hasTauriInternals: typeof window.__TAURI_INTERNALS__ === 'object' && window.__TAURI_INTERNALS__ !== null,
          hasInvoke: typeof window.__TAURI_INTERNALS__?.invoke === 'function',
        }
      `),
    (v) => v && v.rootChildren > 0 && v.ready === 'complete' && (v.text.length ?? 0) > 0,
    READY_WAIT_MS,
  )

  check(
    '页面标题含 PromptForge',
    typeof loaded?.title === 'string' && loaded.title.includes('PromptForge'),
    `title=${JSON.stringify(loaded?.title ?? null)}`,
  )
  check(
    '根节点已渲染且含应用文案',
    (loaded?.rootChildren ?? 0) > 0 &&
      (loaded?.text ?? '').length > 0 &&
      /PromptForge|提示词|全部/.test(loaded?.text ?? ''),
    `rootChildren=${loaded?.rootChildren ?? 0}`,
  )
  check(
    'window.__TAURI_INTERNALS__.invoke 存在（Tauri 桌面壳）',
    loaded?.hasTauriInternals === true && loaded?.hasInvoke === true,
    `internals=${loaded?.hasTauriInternals ?? false} invoke=${loaded?.hasInvoke ?? false}`,
  )
  check('页面无未捕获异常', pageErrors.length === 0, pageErrors.length ? pageErrors.slice(0, 2).join(' / ') : '0 条')

  // 轮询首启 seed（built dist 无法像 dev 那样 import store，改从可见 UI 文案/计数与 localStorage 判定）
  const seed = await waitFor(
    () =>
      ev(`
        const text = document.body?.innerText ?? ''
        const m = text.match(/([0-9][0-9,]*)\\s*条提示词/)
        return {
          seedVisible: text.includes('技术博客写作助手'),
          count: m ? Number(m[1].replace(/,/g, '')) : null,
          onboarded: localStorage.getItem('pf:onboarded'),
          loading: text.includes('载入本地数据库'),
          loadError: text.includes('本地数据库打不开'),
        }
      `),
    (v) => v && (v.seedVisible || (typeof v.count === 'number' && v.count >= 6) || v.onboarded === '1') && !v.loading,
    SEED_WAIT_MS,
  )
  const seedLoaded =
    seed &&
    !seed.loading &&
    (seed.seedVisible === true || (typeof seed.count === 'number' && seed.count >= 6) || seed.onboarded === '1')
  check(
    '首启示例数据已加载（seed 完成）',
    Boolean(seedLoaded) && seed?.loadError !== true,
    `seedVisible=${seed?.seedVisible ?? false} count=${seed?.count ?? null} loading=${seed?.loading ?? null} onboarded=${seed?.onboarded ?? null}`,
  )

  /* b) Rust 安全凭据库（B1）：写入/状态/口令 HMAC 签名验签/删除 + 已移除 pf_unprotect */
  let vault = null
  let vaultErr = ''
  try {
    vault = await ev(`
      const invoke = window.__TAURI_INTERNALS__.invoke
      const id = 'e2e:password'
      const origin = 'https://dav.example.com:443'
      const set = await invoke('pf_vault_set', { id, value: 'pf-e2e-秘密', mode: 'basic', origin })
      const status = await invoke('pf_vault_status', { id })
      const missing = await invoke('pf_vault_status', { id: 'missing:e2e' })

      const passId = 'e2e:passphrase'
      const saltB64 = 'AAECAwQFBgcICQoLDA0ODw=='
      const pset = await invoke('pf_vault_set', { id: passId, value: 'pf-e2e-pass', mode: 'passphrase', origin: 'local' })
      // LR-24：签名命令只接受同步/备份包结构 JSON；篡改负对照用合法包改内容确保测的是 HMAC 不匹配而非结构拒绝
      const signPayload = '{"format":"prompt-forge-sync","version":2,"prompts":[{"id":"p1","content":"a"}]}'
      const tamperPayload = '{"format":"prompt-forge-sync","version":2,"prompts":[{"id":"p1","content":"b"}]}'
      const sig = await invoke('pf_vault_hmac_sha256', { id: passId, saltB64, payload: signPayload })
      const ok = await invoke('pf_vault_verify_hmac', { id: passId, saltB64, payload: signPayload, sigB64: sig })
      const bad = await invoke('pf_vault_verify_hmac', { id: passId, saltB64, payload: tamperPayload, sigB64: sig })
      let oracleRejected = false
      try {
        await invoke('pf_vault_hmac_sha256', { id: passId, saltB64, payload: 'pf-e2e' })
      } catch {
        oracleRejected = true
      }

      let unprotectedGone = false
      try {
        await invoke('pf_unprotect', { cipherHex: '00ff' })
      } catch {
        unprotectedGone = true
      }
      let protectGone = false
      try {
        await invoke('pf_protect', { plaintext: 'x' })
      } catch {
        protectGone = true
      }

      await invoke('pf_vault_delete', { id })
      await invoke('pf_vault_delete', { id: passId })
      const after = await invoke('pf_vault_status', { id })
      return { set, status, missing, pset, sig, ok, bad, oracleRejected, unprotectedGone, protectGone, after }
    `)
  } catch (e) {
    vaultErr = String(e?.message ?? e)
  }
  const setJson = JSON.stringify(vault?.set ?? null)
  check(
    'vault pf_vault_set 写入返回归属状态且不含明文',
    vault?.set?.id === 'e2e:password' &&
      vault?.set?.mode === 'basic' &&
      vault?.set?.origin === 'https://dav.example.com:443' &&
      vault?.set?.broken === false &&
      !setJson.includes('pf-e2e'),
    vaultErr || setJson,
  )
  check(
    'vault pf_vault_status 返回条目、缺失条目返回 null',
    vault?.status?.origin === 'https://dav.example.com:443' && vault?.missing === null,
    vaultErr || `status=${JSON.stringify(vault?.status ?? null)} missing=${JSON.stringify(vault?.missing ?? 'ERR')}`,
  )
  check(
    'vault 同步口令条目（local 绑定）可签名/验签且篡改与非包结构载荷被拒',
    vault?.pset?.mode === 'passphrase' &&
      vault?.pset?.origin === 'local' &&
      typeof vault?.sig === 'string' &&
      /^[A-Za-z0-9+/]+=*$/.test(vault.sig) &&
      vault?.ok === true &&
      vault?.bad === false &&
      vault?.oracleRejected === true,
    vaultErr ||
      JSON.stringify({
        pset: vault?.pset ?? null,
        sig: vault?.sig ?? null,
        ok: vault?.ok,
        bad: vault?.bad,
        oracleRejected: vault?.oracleRejected,
      }),
  )
  check(
    'pf_unprotect 已从 IPC 移除（调用被拒绝）',
    vault?.unprotectedGone === true,
    vaultErr || `unprotectedGone=${JSON.stringify(vault?.unprotectedGone ?? null)}`,
  )
  check(
    'pf_protect 已从 IPC 移除（调用被拒绝）',
    vault?.protectGone === true,
    vaultErr || `protectGone=${JSON.stringify(vault?.protectGone ?? null)}`,
  )
  check(
    'vault pf_vault_delete 后状态为空',
    vault?.after === null,
    vaultErr || `after=${JSON.stringify(vault?.after ?? 'ERR')}`,
  )

  /* c) 私网 SSRF 拦截（127.0.0.1 临时 HTTP 服务） */
  let ssrf = null
  let ssrfErr = ''
  try {
    ssrf = await ev(`
      try {
        await window.__TAURI_INTERNALS__.invoke('pf_fetch', {
          method: 'GET',
          url: ${JSON.stringify(ssrfUrl)},
          headers: [],
          body: null,
          requestId: 'pf-e2e-blocked',
        })
        return { rejected: false, error: '' }
      } catch (e) {
        return { rejected: true, error: String(e) }
      }
    `)
  } catch (e) {
    ssrfErr = String(e?.message ?? e)
  }
  const blockPattern = /拦截|私网|环回|限制|禁止|blocked|private|loopback/i
  check(
    'pf_fetch 访问 127.0.0.1 被拒绝（reject）',
    ssrf?.rejected === true,
    ssrfErr || `error=${String(ssrf?.error ?? '').slice(0, 160)}`,
  )
  check(
    '拦截错误文本包含拦截/私网/环回等关键字',
    typeof ssrf?.error === 'string' && blockPattern.test(ssrf.error),
    ssrfErr || String(ssrf?.error ?? '').slice(0, 160),
  )

  // c2) 原始字节请求体 IPC（P-04 残余）：Uint8Array payload + x-pf-fetch-meta 请求头，
  // 同样必须走到 Rust 侧目标校验并被 SSRF 拦截（错误不能是「缺少元数据头」等解析失败）
  const rawMetaB64 = Buffer.from(
    JSON.stringify({ method: 'POST', url: ssrfUrl, headers: [], requestId: 'pf-e2e-raw' }),
    'utf8',
  ).toString('base64')
  let rawSsrf = null
  let rawSsrfErr = ''
  try {
    rawSsrf = await ev(`
      try {
        await window.__TAURI_INTERNALS__.invoke('pf_fetch', new Uint8Array([1, 2, 3, 4]), {
          headers: { 'x-pf-fetch-meta': ${JSON.stringify(rawMetaB64)} },
        })
        return { rejected: false, error: '' }
      } catch (e) {
        return { rejected: true, error: String(e) }
      }
    `)
  } catch (e) {
    rawSsrfErr = String(e?.message ?? e)
  }
  check(
    'pf_fetch 原始字节请求体（x-pf-fetch-meta + Uint8Array）同样被 SSRF 拦截',
    rawSsrf?.rejected === true && typeof rawSsrf?.error === 'string' && blockPattern.test(rawSsrf.error),
    rawSsrfErr || `error=${String(rawSsrf?.error ?? '').slice(0, 160)}`,
  )

  /* e) 新增 Rust 命令真机 IPC 校验（N67 装配执行 / N70 流式下载）：确定性拒绝/形状断言，
   *    不依赖本机是否安装 ffmpeg、外网或用户交互；pf_fetch_stream 的 127.0.0.1 调用放在
   *    「临时本地 HTTP 服务未被触达」断言之前，确保新增调用同样不得触达本地服务。 */
  const asmMetaBadJobB64 = Buffer.from(JSON.stringify({ job: 'bad', name: 'x.mp4' }), 'utf8').toString('base64')
  const asmMetaTraversalB64 = Buffer.from(
    JSON.stringify({ job: 'e2e-job-1234', name: '../evil.mp4' }),
    'utf8',
  ).toString('base64')
  let newCmds = null
  let newCmdsErr = ''
  try {
    newCmds = await ev(`
      const invoke = window.__TAURI_INTERNALS__.invoke
      const call = async (fn) => {
        try {
          return { rejected: false, value: await fn(), error: '' }
        } catch (e) {
          return { rejected: true, value: undefined, error: String(e) }
        }
      }
      const probe = await call(() => invoke('pf_ffmpeg_probe'))
      const uploadBadJob = await call(() =>
        invoke('pf_assembly_upload', new Uint8Array([1, 2, 3]), {
          headers: { 'x-pf-assembly-meta': ${JSON.stringify(asmMetaBadJobB64)} },
        }),
      )
      const uploadTraversal = await call(() =>
        invoke('pf_assembly_upload', new Uint8Array([1, 2, 3]), {
          headers: { 'x-pf-assembly-meta': ${JSON.stringify(asmMetaTraversalB64)} },
        }),
      )
      const runBadJob = await call(() =>
        invoke('pf_assembly_run', { job: '../evil', outputName: 'out.mp4' }),
      )
      const runBadOutput = await call(() =>
        invoke('pf_assembly_run', { job: 'e2e-job-1234', outputName: '../evil.mp4' }),
      )
      const cancelMissing = await call(() => invoke('pf_assembly_cancel', { job: 'e2e-no-such-job-1234' }))
      const streamSsrf = await call(() =>
        invoke('pf_fetch_stream', {
          args: { url: ${JSON.stringify(ssrfUrl)}, headers: [], requestId: 'e2e-stream' },
        }),
      )
      const infoBadName = await call(() => invoke('pf_download_info', { fileName: '..' }))
      const infoMissing = await call(() => invoke('pf_download_info', { fileName: 'no-such-file.bin' }))
      const chunkBadName = await call(() =>
        invoke('pf_read_download_chunk', { fileName: '../evil', offset: 0, len: 8 }),
      )
      const chunkMissing = await call(() =>
        invoke('pf_read_download_chunk', { fileName: 'no-such-file.bin', offset: 0, len: 8 }),
      )
      const removeBadName = await call(() => invoke('pf_remove_download', { fileName: '../evil' }))
      const removeMissing = await call(() => invoke('pf_remove_download', { fileName: 'no-such-file.bin' }))
      return {
        probe,
        uploadBadJob,
        uploadTraversal,
        runBadJob,
        runBadOutput,
        cancelMissing,
        streamSsrf,
        infoBadName,
        infoMissing,
        chunkBadName,
        chunkMissing,
        removeBadName,
        removeMissing,
      }
    `)
  } catch (e) {
    newCmdsErr = String(e?.message ?? e)
  }

  const ffmpegProbeValue = newCmds?.probe?.value
  const ffmpegAvailable = ffmpegProbeValue?.available === true
  check(
    'pf_ffmpeg_probe 返回对象且 available 为布尔值',
    newCmds?.probe?.rejected === false &&
      ffmpegProbeValue !== null &&
      typeof ffmpegProbeValue === 'object' &&
      typeof ffmpegProbeValue.available === 'boolean' &&
      (ffmpegAvailable
        ? typeof ffmpegProbeValue.path === 'string' && ffmpegProbeValue.path.length > 0
        : typeof ffmpegProbeValue.reason === 'string' && ffmpegProbeValue.reason.length > 0),
    newCmdsErr || JSON.stringify(ffmpegProbeValue ?? null),
  )

  check(
    'pf_assembly_upload 原始字节形态拒绝非法 job（x-pf-assembly-meta + Uint8Array）',
    newCmds?.uploadBadJob?.rejected === true &&
      typeof newCmds?.uploadBadJob?.error === 'string' &&
      /任务标识非法/.test(newCmds.uploadBadJob.error),
    newCmdsErr || `error=${String(newCmds?.uploadBadJob?.error ?? '').slice(0, 160)}`,
  )
  check(
    'pf_assembly_upload 原始字节形态拒绝片段名路径穿越（../evil.mp4）',
    newCmds?.uploadTraversal?.rejected === true &&
      typeof newCmds?.uploadTraversal?.error === 'string' &&
      /片段文件名非法/.test(newCmds.uploadTraversal.error),
    newCmdsErr || `error=${String(newCmds?.uploadTraversal?.error ?? '').slice(0, 160)}`,
  )

  check(
    'pf_assembly_run 拒绝非法 job（../evil）并返回错误',
    newCmds?.runBadJob?.rejected === true &&
      typeof newCmds?.runBadJob?.error === 'string' &&
      /任务标识非法/.test(newCmds.runBadJob.error),
    newCmdsErr || `error=${String(newCmds?.runBadJob?.error ?? '').slice(0, 160)}`,
  )
  const runBadOutputError = String(newCmds?.runBadOutput?.error ?? '')
  check(
    'pf_assembly_run 拒绝非法输出名（../evil.mp4）且不启动 ffmpeg',
    newCmds?.runBadOutput?.rejected === true &&
      (ffmpegAvailable
        ? /输出文件名非法/.test(runBadOutputError)
        : /输出文件名非法|未找到 ffmpeg/.test(runBadOutputError)),
    newCmdsErr ||
      `probe.available=${String(ffmpegProbeValue?.available ?? 'ERR')} error=${runBadOutputError.slice(0, 160)}`,
  )
  check(
    'pf_assembly_cancel 对不存在的合法 job 返回 false',
    newCmds?.cancelMissing?.rejected === false && newCmds?.cancelMissing?.value === false,
    newCmdsErr ||
      `rejected=${String(newCmds?.cancelMissing?.rejected ?? 'ERR')} value=${JSON.stringify(newCmds?.cancelMissing?.value ?? null)} error=${String(newCmds?.cancelMissing?.error ?? '').slice(0, 160)}`,
  )

  check(
    'pf_fetch_stream 访问 127.0.0.1 被 SSRF 拦截（reject 且含拦截/私网/环回关键字）',
    newCmds?.streamSsrf?.rejected === true &&
      typeof newCmds?.streamSsrf?.error === 'string' &&
      blockPattern.test(newCmds.streamSsrf.error),
    newCmdsErr || `error=${String(newCmds?.streamSsrf?.error ?? '').slice(0, 160)}`,
  )

  check(
    'pf_download_info 拒绝非法文件名（..）且缺失文件报「不存在」',
    newCmds?.infoBadName?.rejected === true &&
      /下载文件名非法/.test(String(newCmds?.infoBadName?.error ?? '')) &&
      newCmds?.infoMissing?.rejected === true &&
      /不存在/.test(String(newCmds?.infoMissing?.error ?? '')),
    newCmdsErr ||
      `bad=${String(newCmds?.infoBadName?.error ?? '').slice(0, 80)} missing=${String(newCmds?.infoMissing?.error ?? '').slice(0, 80)}`,
  )
  check(
    'pf_read_download_chunk 拒绝非法文件名（../evil）且缺失文件报「不存在」',
    newCmds?.chunkBadName?.rejected === true &&
      /下载文件名非法/.test(String(newCmds?.chunkBadName?.error ?? '')) &&
      newCmds?.chunkMissing?.rejected === true &&
      /不存在/.test(String(newCmds?.chunkMissing?.error ?? '')),
    newCmdsErr ||
      `bad=${String(newCmds?.chunkBadName?.error ?? '').slice(0, 80)} missing=${String(newCmds?.chunkMissing?.error ?? '').slice(0, 80)}`,
  )
  check(
    'pf_remove_download 拒绝非法文件名（../evil）且对缺失文件返回 false',
    newCmds?.removeBadName?.rejected === true &&
      /下载文件名非法/.test(String(newCmds?.removeBadName?.error ?? '')) &&
      newCmds?.removeMissing?.rejected === false &&
      newCmds?.removeMissing?.value === false,
    newCmdsErr ||
      `bad=${String(newCmds?.removeBadName?.error ?? '').slice(0, 80)} missingValue=${JSON.stringify(newCmds?.removeMissing?.value ?? null)}`,
  )

  /* f) 正向路径（N70 流式下载文件读取/分块/删除 + N67 raw 上传落盘/临时任务清理） */
  let positive = null
  let positiveErr = ''
  try {
    positive = await ev(`
      const invoke = window.__TAURI_INTERNALS__.invoke
      const call = async (fn) => {
        try {
          return { rejected: false, value: await fn(), error: '' }
        } catch (e) {
          return { rejected: true, value: undefined, error: String(e) }
        }
      }
      // 裸字节响应在真实 WebView2 可能为 ArrayBuffer / Uint8Array 等视图 / 数字数组：统一归一化
      const toBytes = (r) => {
        if (r instanceof ArrayBuffer) return new Uint8Array(r)
        if (ArrayBuffer.isView(r)) return new Uint8Array(r.buffer, r.byteOffset, r.byteLength)
        if (Array.isArray(r)) return Uint8Array.from(r)
        if (r && typeof r === 'object' && typeof r.length === 'number') return Uint8Array.from(r)
        return null
      }
      const fileName = ${JSON.stringify(DOWNLOAD_TEST_NAME)}
      const info = await call(() => invoke('pf_download_info', { fileName }))
      const firstRaw = await call(() => invoke('pf_read_download_chunk', { fileName, offset: 0, len: 4 }))
      const firstKind = firstRaw.rejected ? 'rejected' : Object.prototype.toString.call(firstRaw.value)
      const firstBytes = firstRaw.rejected ? null : toBytes(firstRaw.value)
      const midRaw = await call(() => invoke('pf_read_download_chunk', { fileName, offset: 4, len: 5 }))
      const midBytes = midRaw.rejected ? null : toBytes(midRaw.value)
      const eofRaw = await call(() =>
        invoke('pf_read_download_chunk', { fileName, offset: ${DOWNLOAD_TEST_BYTES.length + 10}, len: 4 }),
      )
      const eofBytes = eofRaw.rejected ? null : toBytes(eofRaw.value)
      const removed = await call(() => invoke('pf_remove_download', { fileName }))
      const afterRemoveInfo = await call(() => invoke('pf_download_info', { fileName }))
      // 用纯 ASCII JSON 再经 btoa 生成元数据头（非 ASCII 会抛错），与前端 raw 上传形态一致
      const assemblyMeta = btoa(
        JSON.stringify({ job: ${JSON.stringify(ASSEMBLY_JOB)}, name: ${JSON.stringify(ASSEMBLY_CLIP_NAME)} }),
      )
      const upload = await call(() =>
        invoke('pf_assembly_upload', new Uint8Array(${JSON.stringify([...ASSEMBLY_CLIP_BYTES])}), {
          headers: { 'x-pf-assembly-meta': assemblyMeta },
        }),
      )
      return {
        info,
        firstRejected: firstRaw.rejected,
        firstError: firstRaw.error,
        firstKind,
        firstBytes: firstBytes ? Array.from(firstBytes) : null,
        midRejected: midRaw.rejected,
        midError: midRaw.error,
        midBytes: midBytes ? Array.from(midBytes) : null,
        eofRejected: eofRaw.rejected,
        eofError: eofRaw.error,
        eofBytes: eofBytes ? Array.from(eofBytes) : null,
        removed,
        afterRemoveInfo,
        upload,
      }
    `)
  } catch (e) {
    positiveErr = String(e?.message ?? e)
  }

  const downloadTestPath = path.join(DATA_DIR, 'downloads', DOWNLOAD_TEST_NAME)
  const firstChunkBytes = positive?.firstBytes ? Buffer.from(positive.firstBytes) : null
  const midChunkBytes = positive?.midBytes ? Buffer.from(positive.midBytes) : null
  const eofChunkBytes = positive?.eofBytes ? Buffer.from(positive.eofBytes) : null
  const assemblyJobDir = path.join(DATA_DIR, 'exports', 'jobs', ASSEMBLY_JOB)
  const assemblyClipPath = path.join(assemblyJobDir, 'clips', ASSEMBLY_CLIP_NAME)

  check(
    'pf_download_info 正向返回文件名与字节数',
    positive?.info?.rejected === false &&
      positive?.info?.value?.name === DOWNLOAD_TEST_NAME &&
      positive?.info?.value?.bytes === DOWNLOAD_TEST_BYTES.length,
    positiveErr ||
      `value=${JSON.stringify(positive?.info?.value ?? null)} error=${String(positive?.info?.error ?? '').slice(0, 120)}`,
  )
  check(
    'pf_read_download_chunk 裸字节首块（offset=0,len=4）与源字节一致',
    positive?.firstRejected === false &&
      firstChunkBytes !== null &&
      firstChunkBytes.length === 4 &&
      firstChunkBytes.equals(DOWNLOAD_TEST_BYTES.subarray(0, 4)),
    positiveErr ||
      `rejected=${String(positive?.firstRejected ?? 'ERR')} kind=${positive?.firstKind ?? 'null'} bytes=${firstChunkBytes ? firstChunkBytes.length : 'null'} error=${String(positive?.firstError ?? '').slice(0, 120)}`,
  )
  check(
    'pf_read_download_chunk 中段读取（offset=4,len=5）与源字节一致',
    positive?.midRejected === false &&
      midChunkBytes !== null &&
      midChunkBytes.length === 5 &&
      midChunkBytes.equals(DOWNLOAD_TEST_BYTES.subarray(4, 9)),
    positiveErr ||
      `rejected=${String(positive?.midRejected ?? 'ERR')} bytes=${midChunkBytes ? midChunkBytes.length : 'null'} error=${String(positive?.midError ?? '').slice(0, 120)}`,
  )
  check(
    'pf_read_download_chunk 越界 offset（fileSize+10）返回空字节',
    positive?.eofRejected === false && eofChunkBytes !== null && eofChunkBytes.length === 0,
    positiveErr ||
      `rejected=${String(positive?.eofRejected ?? 'ERR')} bytes=${eofChunkBytes ? eofChunkBytes.length : 'null'} error=${String(positive?.eofError ?? '').slice(0, 120)}`,
  )
  check(
    'pf_remove_download 正向删除返回 true 且文件已移除',
    positive?.removed?.rejected === false && positive?.removed?.value === true && !fs.existsSync(downloadTestPath),
    positiveErr ||
      `value=${JSON.stringify(positive?.removed?.value ?? null)} exists=${fs.existsSync(downloadTestPath)} error=${String(positive?.removed?.error ?? '').slice(0, 120)}`,
  )
  check(
    '删除后 pf_download_info 报「下载文件不存在」',
    positive?.afterRemoveInfo?.rejected === true &&
      /下载文件不存在/.test(String(positive?.afterRemoveInfo?.error ?? '')),
    positiveErr ||
      `rejected=${String(positive?.afterRemoveInfo?.rejected ?? 'ERR')} error=${String(positive?.afterRemoveInfo?.error ?? '').slice(0, 120)}`,
  )
  let uploadedClip = null
  try {
    uploadedClip = fs.existsSync(assemblyClipPath) ? fs.readFileSync(assemblyClipPath) : null
  } catch {
    uploadedClip = null
  }
  check(
    'pf_assembly_upload raw 形态正向写入 clips/<name> 且内容字节一致',
    positive?.upload?.rejected === false && uploadedClip !== null && uploadedClip.equals(ASSEMBLY_CLIP_BYTES),
    positiveErr ||
      `rejected=${String(positive?.upload?.rejected ?? 'ERR')} exists=${uploadedClip !== null} bytes=${uploadedClip ? uploadedClip.length : 'null'} error=${String(positive?.upload?.error ?? '').slice(0, 120)}`,
  )
  // 落盘校验必须在 cancel 之前（cancel 会清理该 job 临时目录）；随后单独调用 cancel 验证清理
  let cancelAfterUpload = null
  let cancelErr = ''
  try {
    cancelAfterUpload = await ev(`
      try {
        return {
          rejected: false,
          value: await window.__TAURI_INTERNALS__.invoke('pf_assembly_cancel', {
            job: ${JSON.stringify(ASSEMBLY_JOB)},
          }),
          error: '',
        }
      } catch (e) {
        return { rejected: true, value: undefined, error: String(e) }
      }
    `)
  } catch (e) {
    cancelErr = String(e?.message ?? e)
  }
  const jobDirAfterCancel = fs.existsSync(assemblyJobDir)
  check(
    'pf_assembly_cancel 无活跃进程返回 false 且清理临时 job 目录',
    cancelAfterUpload?.rejected === false && cancelAfterUpload?.value === false && !jobDirAfterCancel,
    cancelErr ||
      `value=${JSON.stringify(cancelAfterUpload?.value ?? null)} jobDirExists=${jobDirAfterCancel} error=${String(cancelAfterUpload?.error ?? '').slice(0, 120)}`,
  )

  check('临时本地 HTTP 服务未被触达', ssrfHits === 0, `命中次数=${ssrfHits}`)

  /* d) 单实例：第二个同 exe 进程须在 10 秒内自行退出（exit code 0） */
  const t0 = Date.now()
  const second = spawn(EXE, [], { cwd: ROOT, env: childEnv, stdio: 'ignore', windowsHide: false })
  children.push(second)
  const secondResult = await new Promise((resolve) => {
    let settled = false
    const finish = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    const timer = setTimeout(() => finish({ exited: false, code: null, signal: null }), SINGLE_INSTANCE_WAIT_MS + 500)
    second.once('exit', (code, signal) => finish({ exited: true, code, signal }))
    second.once('error', (e) => finish({ exited: false, code: null, signal: null, error: String(e) }))
  })
  const secondElapsed = Date.now() - t0
  if (!secondResult.exited) {
    try {
      second.kill()
    } catch {
      /* noop */
    }
  }
  check(
    '单实例：第二个实例在 10 秒内自行退出',
    secondResult.exited === true && secondElapsed <= SINGLE_INSTANCE_WAIT_MS,
    `耗时=${secondElapsed}ms exit=${secondResult.code ?? 'null'} signal=${secondResult.signal ?? '-'}`,
  )
  check(
    '单实例：第二个实例退出码为 0',
    secondResult.exited === true && secondResult.code === 0,
    secondResult.error ?? `exit=${secondResult.code ?? 'null'}`,
  )
  check('单实例：首个实例仍存活', appProc.exitCode === null, `exit=${appProc.exitCode ?? 'null'}`)

  /* g) 可选真实 ffmpeg 正向（仅 probe available === true 时追加 4 项；无 ffmpeg 时总数保持 39 项） */
  if (ffmpegAvailable) {
    const ffmpegPath =
      typeof ffmpegProbeValue?.path === 'string' && ffmpegProbeValue.path.length > 0
        ? ffmpegProbeValue.path
        : String(process.env.PF_FFMPEG_PATH || '')
            .trim()
            .replace(/^"|"$/g, '')
    const realOutPath = path.join(DATA_DIR, 'exports', REAL_FFMPEG_OUTPUT)
    const realJobDir = path.join(DATA_DIR, 'exports', 'jobs', REAL_FFMPEG_JOB)
    let real = null
    let realErr = ''
    let outCheck = { exists: false, size: null, ftyp: false }
    try {
      realFfmpegTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-e2e-ffmpeg-'))
      const genClip = (name, color) => {
        const clipPath = path.join(realFfmpegTmpDir, name)
        const r = spawnSync(
          ffmpegPath,
          [
            '-y',
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            `color=c=${color}:s=64x64:d=0.5`,
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-an',
            '-r',
            '10',
            clipPath,
          ],
          { encoding: 'utf8', timeout: 20_000, windowsHide: true },
        )
        if (r.error) throw new Error(`生成片段 ${name} 启动失败：${r.error.message}`)
        if (r.status !== 0) {
          throw new Error(
            `生成片段 ${name} 失败（exit=${r.status}）：${String(r.stderr || '')
              .trim()
              .slice(0, 160)}`,
          )
        }
        return fs.readFileSync(clipPath)
      }
      const clip1 = genClip('shot-001.mp4', 'red')
      const clip2 = genClip('shot-002.mp4', 'blue')
      // 页面内：raw 形态上传两片段（Uint8Array + x-pf-assembly-meta），再调用 pf_assembly_run
      real = await ev(`
        const invoke = window.__TAURI_INTERNALS__.invoke
        const upload = async (name, b64) => {
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
          try {
            await invoke('pf_assembly_upload', bytes, {
              headers: {
                'x-pf-assembly-meta': btoa(JSON.stringify({ job: ${JSON.stringify(REAL_FFMPEG_JOB)}, name })),
              },
            })
            return { rejected: false, error: '', size: bytes.length }
          } catch (e) {
            return { rejected: true, error: String(e), size: bytes.length }
          }
        }
        const up1 = await upload('shot-001.mp4', ${JSON.stringify(clip1.toString('base64'))})
        const up2 = await upload('shot-002.mp4', ${JSON.stringify(clip2.toString('base64'))})
        let run
        try {
          const value = await invoke('pf_assembly_run', {
            job: ${JSON.stringify(REAL_FFMPEG_JOB)},
            outputName: ${JSON.stringify(REAL_FFMPEG_OUTPUT)},
          })
          run = { rejected: false, value, error: '' }
        } catch (e) {
          run = { rejected: true, value: null, error: String(e) }
        }
        return {
          up1,
          up2,
          run,
          clip1Bytes: ${clip1.length},
          clip2Bytes: ${clip2.length},
        }
      `)
      // Node 侧确认输出文件存在、大小与 bytes 一致、offset 4 为 MP4 'ftyp'
      if (fs.existsSync(realOutPath)) {
        outCheck.exists = true
        outCheck.size = fs.statSync(realOutPath).size
        const fd = fs.openSync(realOutPath, 'r')
        try {
          const head = Buffer.alloc(12)
          const n = fs.readSync(fd, head, 0, 12, 0)
          outCheck.ftyp = n >= 8 && head.subarray(4, 8).toString('latin1') === 'ftyp'
        } finally {
          fs.closeSync(fd)
        }
      }
    } catch (e) {
      realErr = String(e?.message ?? e)
    }

    const runValue = real?.run?.value
    const pathMatches =
      typeof runValue?.path === 'string' &&
      path.resolve(runValue.path).toLowerCase() === path.resolve(realOutPath).toLowerCase()
    check(
      '真实 ffmpeg：两个 MP4 片段 raw 上传（Uint8Array + x-pf-assembly-meta）均成功 resolve',
      realErr === '' &&
        real?.up1?.rejected === false &&
        real?.up2?.rejected === false &&
        real?.up1?.size > 0 &&
        real?.up2?.size > 0,
      realErr || `up1=${JSON.stringify(real?.up1 ?? null)} up2=${JSON.stringify(real?.up2 ?? null)}`,
    )
    check(
      '真实 ffmpeg：pf_assembly_run 返回 { path, bytes, elapsedMs }，exports 输出存在、大小一致且含 MP4 ftyp 头',
      realErr === '' &&
        real?.run?.rejected === false &&
        typeof runValue?.path === 'string' &&
        pathMatches &&
        typeof runValue?.bytes === 'number' &&
        runValue.bytes > 0 &&
        typeof runValue?.elapsedMs === 'number' &&
        runValue.elapsedMs >= 0 &&
        outCheck.exists &&
        outCheck.size === runValue.bytes &&
        outCheck.ftyp,
      realErr ||
        JSON.stringify({
          run: real?.run ?? null,
          outCheck,
          expected: realOutPath,
        }),
    )

    let decode = { status: null, stderr: '', error: '' }
    if (realErr === '' && outCheck.exists) {
      const r = spawnSync(ffmpegPath, ['-v', 'error', '-i', realOutPath, '-f', 'null', '-'], {
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
      })
      decode = {
        status: r.status,
        stderr: String(r.stderr || '')
          .trim()
          .slice(0, 200),
        error: r.error ? String(r.error.message) : '',
      }
    }
    check(
      '真实 ffmpeg：输出可被真实 ffmpeg 完整解码（-v error -i <output> -f null - 退出码 0）',
      realErr === '' && outCheck.exists && decode.error === '' && decode.status === 0 && decode.stderr === '',
      realErr || `status=${decode.status} error=${decode.error} stderr=${decode.stderr}`,
    )

    const jobDirExists = fs.existsSync(realJobDir)
    check(
      '真实 ffmpeg：任务结束后临时目录 data/exports/jobs/e2e-real-ffmpeg-1234 已清理',
      realErr === '' && real?.run?.rejected === false && !jobDirExists,
      realErr ||
        `runRejected=${String(real?.run?.rejected ?? 'ERR')} jobDirExists=${jobDirExists} error=${String(real?.run?.error ?? '').slice(0, 160)}`,
    )

    // 本地清理：输出文件、job 临时目录与 OS 临时片段
    try {
      fs.rmSync(realOutPath, { force: true })
      fs.rmSync(realJobDir, { recursive: true, force: true })
    } catch {
      /* noop */
    }
    if (realFfmpegTmpDir) {
      try {
        fs.rmSync(realFfmpegTmpDir, { recursive: true, force: true })
      } catch {
        /* noop */
      }
      realFfmpegTmpDir = null
    }
  }
}

let timedOut = false
const timeoutTimer = setTimeout(() => {
  if (timedOut) return
  timedOut = true
  console.error(`\n[超时] 桌面真机冒烟超过 ${TOTAL_TIMEOUT_MS / 1000}s，清理子进程并退出`)
  check(`总耗时保护（<= ${TOTAL_TIMEOUT_MS / 1000}s）`, false, `超时；进程 stderr：${tailStderr()}`)
  cleanup().finally(() => summary())
}, TOTAL_TIMEOUT_MS)

try {
  await main()
} catch (e) {
  check('桌面真机冒烟未出现未捕获异常', false, String(e?.message ?? e).slice(0, 300))
} finally {
  clearTimeout(timeoutTimer)
  await cleanup()
}
if (!timedOut) summary()
