/**
 * 桌面真机 GUI 冒烟（Linux / Xvfb + WebKitWebDriver + tauri-driver，Node 22 零 npm 依赖）
 *
 * 在 GitHub 托管 ubuntu-latest（或任意带 X 会话 / Xvfb 的 Linux 主机）上运行真实构建产物：
 *   - 脚本自己 spawn `tauri-driver --port <free> --native-port <free> --native-driver /usr/bin/WebKitWebDriver`；
 *   - 通过 W3C WebDriver HTTP（原生 fetch）在 tauri-driver 上创建会话：
 *       capabilities.alwaysMatch = { browserName: 'wry', 'tauri:options': { application: <debug binary> } }
 *     （tauri-driver 把 tauri:options 翻译为 Linux 的 webkitgtk:browserOptions.binary/args 交给 WebKitWebDriver）；
 *   - 页面内的异步 Tauri invoke 采用「execute/sync 启动 Promise → 写入 window.__pfE2E → execute/sync 轮询结果」
 *     的封装（不依赖 /execute/async，避免 WebKitWebDriver 对异步脚本回调的兼容性差异；所有断言真实执行）。
 *
 * 断言（正常路径 19 项；另有「总耗时保护」「未捕获异常兜底」仅在失败时出现）：
 *   a) 预检与驱动：可执行文件存在；WebKitWebDriver 可用；DISPLAY 已设置；tauri-driver 启动并监听端口；
 *      WebDriver 会话创建成功并拿到 window handle；
 *   b) 页面：标题含 PromptForge；#root 已渲染且含应用文案；window.__TAURI_INTERNALS__.invoke 存在；
 *      首启示例数据（seed）加载完成；应用数据目录（可执行文件同级 data/，portable_data_dir）已初始化；
 *   c) Tauri IPC（Linux 无 DPAPI 凭据库，不调用 pf_vault_*）：
 *      pf_fetch 访问 http://127.0.0.1:9/ 被 reject 且错误含拦截/私网/环回关键字；
 *      pf_download_info 非法文件名 '..' 被 reject（下载文件名非法）；
 *      pf_read_download_chunk 非法名 '../evil' 被 reject（下载文件名非法）；
 *      pf_ffmpeg_probe 返回对象且 available 为布尔值（可用时含非空 path，不可用时含非空 reason；不要求安装 ffmpeg）；
 *      pf_assembly_cancel 对不存在的合法 job 返回 false；
 *   d) 单实例（Unix flock）：相同 DISPLAY 下再启动第二个同 binary，须在 10s 内自行退出且退出码 0；首个实例仍存活且页面可响应；
 *   e) 结束：DELETE /session/{id} 成功；finally 清理 tauri-driver / 残留应用进程与 data/ 目录（并有清理断言）。
 *
 * 环境变量：
 *   PF_DESKTOP_BIN                 可执行文件路径（默认 src-tauri/target/debug/prompt-forge）
 *   PF_TAURI_DRIVER                tauri-driver 命令或路径（默认 PATH / ~/.cargo/bin 中的 tauri-driver）
 *   PF_WEBKIT_WEBDRIVER            WebKitWebDriver 命令或路径（默认 /usr/bin/WebKitWebDriver，其次 PATH）
 *   PF_DESKTOP_TIMEOUT_MS          总超时（默认 180000）
 *   PF_DESKTOP_READY_TIMEOUT_MS    首屏加载/渲染等待（默认 45000）
 *   PF_DESKTOP_WEBDRIVER_PORT      可选，指定 tauri-driver 监听端口（默认随机空闲端口）
 *   PF_DRIVER_START_TIMEOUT_MS     tauri-driver 端口就绪等待（默认 20000）
 *   PF_SESSION_TIMEOUT_MS          WebDriver 创建会话等待（默认 60000）
 *   PF_INVOKE_TIMEOUT_MS           单次 invoke 结果等待（默认 20000）
 *
 * 用法：
 *   xvfb-run -a node scripts/smoke-desktop-linux.mjs
 *   node scripts/smoke-desktop-linux.mjs --help        # 用法说明
 *   node scripts/smoke-desktop-linux.mjs --self-test   # 纯函数自检（任意平台可跑，不需要 GUI/驱动）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { createChecker } from './_harness.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const IS_LINUX = process.platform === 'linux'
const BIN = path.resolve(ROOT, process.env.PF_DESKTOP_BIN || path.join('src-tauri', 'target', 'debug', 'prompt-forge'))
// PM-13/QA-07：非 Windows 统一平台标准数据目录（$XDG_DATA_HOME/com.promptforge.desktop）；
// 注入测试专用 XDG_DATA_HOME 隔离目录，既验证生产路径规则又绝不触碰真实用户数据。
const SMOKE_XDG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-linux-xdg-'))
const DATA_DIR = path.join(SMOKE_XDG_HOME, 'com.promptforge.desktop')
const DRIVER_HOST = '127.0.0.1'
const TOTAL_TIMEOUT_MS = Number(process.env.PF_DESKTOP_TIMEOUT_MS) || 180_000
const DRIVER_START_TIMEOUT_MS = Number(process.env.PF_DRIVER_START_TIMEOUT_MS) || 20_000
const SESSION_TIMEOUT_MS = Number(process.env.PF_SESSION_TIMEOUT_MS) || 60_000
const READY_WAIT_MS = Number(process.env.PF_DESKTOP_READY_TIMEOUT_MS) || 45_000
const SEED_WAIT_MS = 30_000
const INVOKE_TIMEOUT_MS = Number(process.env.PF_INVOKE_TIMEOUT_MS) || 20_000
const SINGLE_INSTANCE_WAIT_MS = 10_000
const BLOCK_PATTERN = /拦截|私网|环回|限制|禁止|blocked|private|loopback/i

const { check, summary } = createChecker()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const js = (value) => JSON.stringify(value)

let driverProc = null
let driverBaseUrl = ''
let sessionId = null
let driverLog = ''
let secondStderr = ''
let dataDirTouched = false
let timedOut = false
let cleanupPromise = null

/* ------------------------------ 纯函数（--self-test 覆盖） ------------------------------ */

/** W3C 新建会话请求体：browserName=wry（Tauri 官方示例口径），tauri:options.application 由 tauri-driver 消费 */
function buildSessionPayload(application) {
  return {
    capabilities: {
      alwaysMatch: {
        browserName: 'wry',
        'tauri:options': { application },
      },
      firstMatch: [{}],
    },
  }
}

function sessionUrl(baseUrl, id, suffix = '') {
  return `${String(baseUrl).replace(/\/+$/, '')}/session/${encodeURIComponent(id)}${suffix}`
}

/** 把相对路径拼到 driver 基地址；已是绝对 URL（如 sessionUrl 的返回值）则原样返回，避免重复拼接 */
function resolveWebDriverUrl(baseUrl, urlPath) {
  if (/^https?:\/\//i.test(urlPath)) return urlPath
  return `${String(baseUrl).replace(/\/+$/, '')}${urlPath.startsWith('/') ? urlPath : `/${urlPath}`}`
}

function buildDriverArgs({ port, nativePort, nativeDriver }) {
  const args = ['--port', String(port), '--native-port', String(nativePort)]
  if (nativeDriver) args.push('--native-driver', nativeDriver)
  return args
}

function isBlockedError(text) {
  return typeof text === 'string' && BLOCK_PATTERN.test(text)
}

function formatWebDriverError(res) {
  const value = res?.json?.value
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return `HTTP ${res.status} ${value.error ?? 'error'}: ${value.message ?? JSON.stringify(value)}`
  }
  if (typeof value === 'string') return `HTTP ${res.status} ${value}`
  return `HTTP ${res.status} ${String(res?.text ?? '').slice(0, 300)}`
}

function runSelfTest() {
  const payload = buildSessionPayload('/opt/prompt-forge/prompt-forge')
  const always = payload?.capabilities?.alwaysMatch
  check(
    'capabilities.alwaysMatch 含 browserName=wry 与 tauri:options.application',
    always?.browserName === 'wry' && always?.['tauri:options']?.application === '/opt/prompt-forge/prompt-forge',
    JSON.stringify(payload),
  )
  check(
    'capabilities.firstMatch 为非空数组占位对象',
    Array.isArray(payload?.capabilities?.firstMatch) &&
      payload.capabilities.firstMatch.length === 1 &&
      typeof payload.capabilities.firstMatch[0] === 'object',
  )
  check(
    'sessionUrl 对 sessionId 做 URL 编码并拼接命令路径',
    sessionUrl('http://127.0.0.1:4444/', 'a/b c', '/execute/sync') ===
      'http://127.0.0.1:4444/session/a%2Fb%20c/execute/sync' &&
      sessionUrl('http://127.0.0.1:4444', 'sid') === 'http://127.0.0.1:4444/session/sid',
  )
  check(
    'resolveWebDriverUrl 拼接相对路径且不重复拼接绝对 URL',
    resolveWebDriverUrl('http://127.0.0.1:4444', '/session') === 'http://127.0.0.1:4444/session' &&
      resolveWebDriverUrl('http://127.0.0.1:4444/', 'session') === 'http://127.0.0.1:4444/session' &&
      resolveWebDriverUrl('http://127.0.0.1:4444', sessionUrl('http://127.0.0.1:4444', 'sid', '/execute/sync')) ===
        'http://127.0.0.1:4444/session/sid/execute/sync',
  )
  check(
    'buildDriverArgs 生成 --port / --native-port / --native-driver',
    JSON.stringify(buildDriverArgs({ port: 4444, nativePort: 4445, nativeDriver: '/usr/bin/WebKitWebDriver' })) ===
      JSON.stringify(['--port', '4444', '--native-port', '4445', '--native-driver', '/usr/bin/WebKitWebDriver']) &&
      JSON.stringify(buildDriverArgs({ port: 1, nativePort: 2, nativeDriver: '' })) ===
        JSON.stringify(['--port', '1', '--native-port', '2']),
  )
  check(
    'SSRF 拦截错误匹配（拦截/私网/环回等）且不误匹配文件名错误',
    isBlockedError('目标地址被拦截（环回/私网/链路本地）：127.0.0.1') &&
      isBlockedError('blocked loopback target') &&
      !isBlockedError('下载文件名非法（仅允许 1–80 位字母、数字、点、下划线、连字符）') &&
      !isBlockedError(''),
  )
  check(
    'formatWebDriverError 提取 W3C 错误对象与纯文本错误',
    formatWebDriverError({ status: 500, json: { value: { error: 'session not created', message: 'no display' } } }) ===
      'HTTP 500 session not created: no display' &&
      formatWebDriverError({ status: 404, json: { value: 'unknown command' } }) === 'HTTP 404 unknown command' &&
      formatWebDriverError({ status: 502, json: null, text: 'bad gateway' }) === 'HTTP 502 bad gateway',
  )
  summary()
}

/* ------------------------------ 通用工具 ------------------------------ */

function tail(text, lines = 5, max = 500) {
  const value = String(text || '').trim()
  if (!value) return '（无输出）'
  return value.split('\n').slice(-lines).join(' | ').slice(-max)
}

function detailOf(value) {
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value).slice(0, 400)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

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

function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false
    fs.accessSync(p, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findInPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const p = path.join(dir, name)
    if (isExecutableFile(p)) return p
  }
  return null
}

function resolveFromEnvOrPath(envName, command, extraCandidates = []) {
  const fromEnv = (process.env[envName] || '').trim()
  if (fromEnv) {
    const p = fromEnv.includes('/') || fromEnv.includes('\\') ? path.resolve(ROOT, fromEnv) : findInPath(fromEnv)
    return p && isExecutableFile(p) ? p : null
  }
  for (const candidate of extraCandidates) {
    if (isExecutableFile(candidate)) return candidate
  }
  return findInPath(command)
}

function resolveWebKitWebDriver() {
  return resolveFromEnvOrPath('PF_WEBKIT_WEBDRIVER', 'WebKitWebDriver', [
    '/usr/bin/WebKitWebDriver',
    '/usr/local/bin/WebKitWebDriver',
  ])
}

function resolveTauriDriver() {
  return resolveFromEnvOrPath('PF_TAURI_DRIVER', 'tauri-driver', [
    path.join(os.homedir(), '.cargo', 'bin', 'tauri-driver'),
  ])
}

function attachLogs(proc, onChunk) {
  proc.stdout?.on('data', (d) => onChunk(String(d)))
  proc.stderr?.on('data', (d) => onChunk(String(d)))
  proc.on('error', (e) => onChunk(`\n[spawn error] ${e}\n`))
}

/** 轮询直到 ok(value) 为真或超时；返回最后一次结果（单次异常包装为 { __error } 继续重试） */
async function waitFor(fn, ok, timeoutMs, interval = 400) {
  const deadline = Date.now() + timeoutMs
  let last
  for (;;) {
    try {
      last = await fn()
      if (ok(last)) return last
    } catch (e) {
      last = { __error: String(e?.message ?? e) }
    }
    if (Date.now() >= deadline) return last
    await sleep(interval)
  }
}

/* ------------------------------ tauri-driver / WebDriver HTTP ------------------------------ */

async function waitForDriverPort(port, proc, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return {
        ok: false,
        reason: `tauri-driver 提前退出（exit=${proc.exitCode ?? 'null'} signal=${proc.signalCode ?? '-'}）`,
      }
    }
    const connected = await new Promise((resolve) => {
      const sock = net.connect({ host: DRIVER_HOST, port })
      const done = (v) => {
        sock.destroy()
        resolve(v)
      }
      sock.setTimeout(800, () => done(false))
      sock.once('connect', () => done(true))
      sock.once('error', () => done(false))
    })
    if (connected) return { ok: true }
    if (Date.now() >= deadline)
      return { ok: false, reason: `等待 tauri-driver 端口 ${port} 就绪超时（${timeoutMs}ms）` }
    await sleep(200)
  }
}

async function wdRequest(method, urlPath, body, timeoutMs = 15_000) {
  const url = resolveWebDriverUrl(driverBaseUrl, urlPath)
  let res
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new Error(`WebDriver ${method} ${urlPath} 请求失败：${String(e?.message ?? e)}`)
  }
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { status: res.status, ok: res.ok, json, text }
}

async function wd(method, urlPath, body, timeoutMs = 15_000) {
  const res = await wdRequest(method, urlPath, body, timeoutMs)
  if (!res.ok) throw new Error(formatWebDriverError(res))
  if (res.json && typeof res.json === 'object' && 'value' in res.json) return res.json.value
  return res.json
}

/** 在页面主世界执行同步脚本（W3C execute/sync；script 为函数体，用 return 返回 JSON 可序列化值） */
async function executeSync(body, timeoutMs = 20_000) {
  const script = `return (function () {\n${body}\n})()`
  return wd('POST', sessionUrl(driverBaseUrl, sessionId, '/execute/sync'), { script, args: [] }, timeoutMs)
}

/**
 * 在页面内调用异步 Tauri invoke 并等待结果：
 * execute/sync 启动 invoke 并把 Promise 结果写入 window.__pfE2E[token]，随后用 execute/sync 轮询该槽位。
 */
async function invokeCmd(cmd, args = {}) {
  const token = `pf${Date.now()}_${Math.random().toString(36).slice(2)}`
  const startScript = `
const key = ${js(token)}
const state = window.__pfE2E || (window.__pfE2E = {})
const job = { done: false, ok: false, value: null, error: '' }
state[key] = job
try {
  const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke
  if (typeof invoke !== 'function') {
    job.done = true
    job.error = '__NO_TAURI_INVOKE__'
  } else {
    const toSafe = (v) => {
      if (v === undefined) return null
      try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
    }
    Promise.resolve(invoke(${js(cmd)}, ${js(args)})).then(
      (v) => { job.done = true; job.ok = true; job.value = toSafe(v) },
      (e) => { job.done = true; job.ok = false; job.error = String(e && e.message ? e.message : e) },
    )
  }
} catch (e) {
  job.done = true
  job.ok = false
  job.error = String(e && e.message ? e.message : e)
}
return true
`
  await executeSync(startScript)
  const deadline = Date.now() + INVOKE_TIMEOUT_MS
  let last = null
  for (;;) {
    last = await executeSync(`return (window.__pfE2E && window.__pfE2E[${js(token)}]) || null`)
    if (last && last.done) break
    if (Date.now() >= deadline) {
      await executeSync(`try { delete window.__pfE2E[${js(token)}] } catch (e) {} return true`).catch(() => {})
      throw new Error(`invoke(${cmd}) 等待结果超时（${INVOKE_TIMEOUT_MS}ms）`)
    }
    await sleep(100)
  }
  await executeSync(`try { delete window.__pfE2E[${js(token)}] } catch (e) {} return true`).catch(() => {})
  if (last.ok) {
    const value = last.value === undefined ? null : last.value
    return { rejected: false, value, error: '' }
  }
  return { rejected: true, value: null, error: String(last.error ?? '') }
}

/** invokeCmd 的永不抛出包装：传输/超时错误记入 error 前缀「调用异常：」，断言按文本判定为失败 */
async function callInvoke(cmd, args = {}) {
  try {
    return await invokeCmd(cmd, args)
  } catch (e) {
    return { rejected: true, value: null, error: `调用异常：${String(e?.message ?? e)}`, callError: true }
  }
}

/* ------------------------------ 进程清理 ------------------------------ */

function findAppPids() {
  const out = []
  if (!IS_LINUX) return out
  let real = BIN
  try {
    real = fs.realpathSync(BIN)
  } catch {
    /* noop */
  }
  let entries = []
  try {
    entries = fs.readdirSync('/proc')
  } catch {
    return out
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === process.pid) continue
    try {
      const exe = fs.readlinkSync(`/proc/${name}/exe`).replace(/ \(deleted\)$/, '')
      if (exe === real || exe === BIN) out.push(pid)
    } catch {
      /* 进程已退出或无权限读取 */
    }
  }
  return out
}

async function waitForNoAppPids(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const pids = findAppPids()
    if (pids.length === 0) return []
    if (Date.now() >= deadline) return pids
    await sleep(200)
  }
}

/** 只结束「可执行文件路径等于 PF_DESKTOP_BIN」的 PromptForge 进程，不误杀其它进程 */
async function killLeftoverAppProcesses() {
  let pids = findAppPids()
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      /* noop */
    }
  }
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    pids = findAppPids()
    if (pids.length === 0) break
    await sleep(150)
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* noop */
    }
  }
  return waitForNoAppPids(2000)
}

async function stopChildProcess(proc, waitMs = 3000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return true
  try {
    proc.kill('SIGTERM')
  } catch {
    /* noop */
  }
  const waitExit = (ms) =>
    new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve(true)
      const t = setTimeout(() => resolve(false), ms)
      proc.once('exit', () => {
        clearTimeout(t)
        resolve(true)
      })
    })
  let exited = await waitExit(waitMs)
  if (!exited && proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* noop */
    }
    exited = await waitExit(1500)
  }
  return exited
}

async function cleanup() {
  if (cleanupPromise) return cleanupPromise
  cleanupPromise = (async () => {
    if (sessionId && driverBaseUrl) {
      try {
        await wd('DELETE', sessionUrl(driverBaseUrl, sessionId), undefined, 5000)
      } catch {
        /* noop */
      }
      sessionId = null
    }
    if (driverProc) await stopChildProcess(driverProc, 3000)
    const leftoverPids = await killLeftoverAppProcesses()
    let dataRemoved = true
    if (dataDirTouched) {
      dataRemoved = false
      for (let i = 0; i < 8; i++) {
        try {
          await fsp.rm(DATA_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
          if (!fs.existsSync(DATA_DIR)) {
            dataRemoved = true
            break
          }
        } catch {
          /* 稍后重试（WebKit 辅助进程可能短暂占用） */
        }
        await sleep(300)
      }
    }
    const dataDirExists = fs.existsSync(DATA_DIR)
    const ok = leftoverPids.length === 0 && dataRemoved && (!dataDirTouched || !dataDirExists)
    return {
      ok,
      leftoverPids,
      dataRemoved,
      detail: `dataDir=${DATA_DIR} exists=${dataDirExists} touched=${dataDirTouched} leftoverPids=[${leftoverPids.join(',')}]`,
    }
  })()
  return cleanupPromise
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  console.log('\n桌面真机 GUI 冒烟（Linux / Xvfb + WebKitWebDriver + tauri-driver）\n')

  const binExists = isExecutableFile(BIN)
  check('桌面可执行文件存在且可执行（PF_DESKTOP_BIN）', binExists, BIN)
  if (!binExists) return

  const webkitDriver = resolveWebKitWebDriver()
  check(
    'WebKitWebDriver 可用（Debian/Ubuntu 包 webkit2gtk-driver）',
    Boolean(webkitDriver),
    webkitDriver || '未找到 /usr/bin/WebKitWebDriver 或 PATH 中的 WebKitWebDriver；请安装 webkit2gtk-driver',
  )
  if (!webkitDriver) return

  const display = (process.env.DISPLAY || '').trim()
  check(
    'DISPLAY 已设置（Xvfb 或真实 X 会话）',
    display.length > 0,
    display
      ? `DISPLAY=${display}`
      : 'DISPLAY 为空：请通过 xvfb-run -a node scripts/smoke-desktop-linux.mjs 运行（或使用真实 X 桌面会话）',
  )
  if (!display) return

  const tauriDriver = resolveTauriDriver()
  if (!tauriDriver) {
    check(
      'tauri-driver 启动并监听端口',
      false,
      '未找到 tauri-driver：请先 cargo install tauri-driver --locked，或用 PF_TAURI_DRIVER 指定路径',
    )
    return
  }

  const port = Number(process.env.PF_DESKTOP_WEBDRIVER_PORT) || (await freePort())
  const nativePort = await freePort()
  const driverArgs = buildDriverArgs({ port, nativePort, nativeDriver: webkitDriver })
  // Xvfb 下无 GPU：WebKitGTK 关闭合成/DMA-BUF 渲染，避免无 DRM 环境创建 GBM 缓冲失败；GTK 强制 X11 后端
  const childEnv = {
    ...process.env,
    GDK_BACKEND: process.env.GDK_BACKEND || 'x11',
    WEBKIT_DISABLE_COMPOSITING_MODE: process.env.WEBKIT_DISABLE_COMPOSITING_MODE || '1',
    WEBKIT_DISABLE_DMABUF_RENDERER: process.env.WEBKIT_DISABLE_DMABUF_RENDERER || '1',
    XDG_DATA_HOME: SMOKE_XDG_HOME,
  }

  // 测试数据目录 = 可执行文件同级 data/（portable_data_dir），启动前清空，避免上次运行残留
  dataDirTouched = true
  await fsp.rm(DATA_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {})

  driverBaseUrl = `http://${DRIVER_HOST}:${port}`
  driverProc = spawn(tauriDriver, driverArgs, {
    cwd: ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  attachLogs(driverProc, (chunk) => {
    driverLog = (driverLog + chunk).slice(-8000)
  })

  const ready = await waitForDriverPort(port, driverProc, DRIVER_START_TIMEOUT_MS)
  check(
    'tauri-driver 启动并监听端口',
    ready.ok,
    ready.ok ? `${tauriDriver} ${driverArgs.join(' ')}` : `${ready.reason}；tauri-driver 日志：${tail(driverLog)}`,
  )
  if (!ready.ok) return

  // 新建 W3C WebDriver 会话（WebKitWebDriver 启动真实应用二进制并建立自动化连接）
  let session = null
  let sessionErr = ''
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      session = await wd('POST', '/session', buildSessionPayload(BIN), SESSION_TIMEOUT_MS)
      sessionErr = ''
      break
    } catch (e) {
      sessionErr = String(e?.message ?? e)
      // tauri-driver 已监听但 native 驱动尚未就绪时可能返回空 5xx 或连接重置：短暂重试
      const transient = /请求失败|^HTTP \d{3}\s*$/.test(sessionErr)
      if (!transient || attempt === 3) break
      await sleep(1000)
    }
  }
  sessionId = session?.sessionId ?? session?.value?.sessionId ?? null

  let windowHandle = ''
  let handleErr = ''
  if (sessionId) {
    try {
      windowHandle = await wd('GET', sessionUrl(driverBaseUrl, sessionId, '/window'), undefined, 10_000)
    } catch (e) {
      handleErr = String(e?.message ?? e)
    }
  }
  check(
    'WebDriver 会话创建成功并拿到 window handle',
    Boolean(sessionId) && typeof windowHandle === 'string' && windowHandle.length > 0,
    sessionErr ||
      handleErr ||
      `sessionId=${sessionId} windowHandle=${JSON.stringify(windowHandle)}；tauri-driver 日志：${tail(driverLog, 3, 300)}`,
  )
  if (!sessionId) return

  /* b) 页面加载 / Tauri 壳 / 首启 seed / 数据目录 */
  const loaded = await waitFor(
    () =>
      executeSync(`
        return {
          title: document.title || '',
          ready: document.readyState,
          rootChildren: document.getElementById('root')?.children.length ?? 0,
          text: (document.body?.innerText ?? '').slice(0, 2000),
          hasTauriInternals: typeof window.__TAURI_INTERNALS__ === 'object' && window.__TAURI_INTERNALS__ !== null,
          hasInvoke: typeof window.__TAURI_INTERNALS__?.invoke === 'function',
        }
      `),
    (v) => v && v.rootChildren > 0 && v.ready === 'complete' && (v.text?.length ?? 0) > 0,
    READY_WAIT_MS,
  )

  check(
    '页面标题含 PromptForge',
    typeof loaded?.title === 'string' && loaded.title.includes('PromptForge'),
    loaded?.__error ? `页面查询异常：${loaded.__error}` : `title=${JSON.stringify(loaded?.title ?? null)}`,
  )
  check(
    '根节点 #root 已渲染且含应用文案',
    (loaded?.rootChildren ?? 0) > 0 &&
      (loaded?.text?.length ?? 0) > 0 &&
      /PromptForge|提示词|全部/.test(loaded?.text ?? ''),
    loaded?.__error
      ? `页面查询异常：${loaded.__error}`
      : `rootChildren=${loaded?.rootChildren ?? 0} readyState=${JSON.stringify(loaded?.ready ?? null)}`,
  )
  check(
    'window.__TAURI_INTERNALS__.invoke 存在（Tauri 桌面壳）',
    loaded?.hasTauriInternals === true && loaded?.hasInvoke === true,
    `internals=${loaded?.hasTauriInternals ?? false} invoke=${loaded?.hasInvoke ?? false}`,
  )

  const seed = await waitFor(
    () =>
      executeSync(`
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
    seed?.__error
      ? `页面查询异常：${seed.__error}`
      : `seedVisible=${seed?.seedVisible ?? false} count=${seed?.count ?? null} loading=${seed?.loading ?? null} onboarded=${seed?.onboarded ?? null} loadError=${seed?.loadError ?? null}`,
  )

  let dataDirReady = false
  try {
    dataDirReady = fs.existsSync(DATA_DIR) && fs.statSync(DATA_DIR).isDirectory()
  } catch {
    dataDirReady = false
  }
  check('应用数据目录已初始化（可执行文件同级 data/）', dataDirReady, DATA_DIR)

  /* c) Tauri IPC 断言（Linux 不调用 pf_vault_*：非 Windows 无 DPAPI 凭据库） */
  const ssrf = await callInvoke('pf_fetch', {
    method: 'GET',
    url: 'http://127.0.0.1:9/',
    headers: [],
    body: null,
    requestId: 'pf-e2e-linux-blocked',
  })
  check(
    'pf_fetch 访问 127.0.0.1 被拒绝且错误含拦截/私网/环回关键字',
    ssrf.rejected === true && isBlockedError(ssrf.error),
    `rejected=${ssrf.rejected} error=${String(ssrf.error ?? '').slice(0, 200) || '（空）'}`,
  )

  const infoBad = await callInvoke('pf_download_info', { fileName: '..' })
  check(
    'pf_download_info 拒绝非法文件名（..）且报下载文件名非法',
    infoBad.rejected === true && /下载文件名非法/.test(String(infoBad.error ?? '')),
    `rejected=${infoBad.rejected} error=${String(infoBad.error ?? '').slice(0, 200) || '（空）'}`,
  )

  const chunkBad = await callInvoke('pf_read_download_chunk', { fileName: '../evil', offset: 0, len: 8 })
  check(
    'pf_read_download_chunk 拒绝非法文件名（../evil）且报下载文件名非法',
    chunkBad.rejected === true && /下载文件名非法/.test(String(chunkBad.error ?? '')),
    `rejected=${chunkBad.rejected} error=${String(chunkBad.error ?? '').slice(0, 200) || '（空）'}`,
  )

  const probe = await callInvoke('pf_ffmpeg_probe', {})
  const probeValue = probe.rejected ? null : probe.value
  const probeShapeOk =
    probe.rejected === false &&
    probeValue !== null &&
    typeof probeValue === 'object' &&
    typeof probeValue.available === 'boolean' &&
    (probeValue.available === true
      ? typeof probeValue.path === 'string' && probeValue.path.length > 0
      : typeof probeValue.reason === 'string' && probeValue.reason.length > 0)
  check(
    'pf_ffmpeg_probe 返回对象且 available 为布尔值（不可用时含 reason）',
    probeShapeOk,
    probe.rejected ? `rejected=true error=${String(probe.error ?? '').slice(0, 200)}` : detailOf(probeValue),
  )

  const cancelMissing = await callInvoke('pf_assembly_cancel', { job: 'e2e-no-such-job-1234' })
  check(
    'pf_assembly_cancel 对不存在的合法 job 返回 false',
    cancelMissing.rejected === false && cancelMissing.value === false,
    `rejected=${cancelMissing.rejected} value=${JSON.stringify(cancelMissing.value ?? null)} error=${String(cancelMissing.error ?? '').slice(0, 160)}`,
  )

  /* d) 单实例（Unix flock：第二个实例应在 10s 内自行退出，退出码 0） */
  secondStderr = ''
  const t0 = Date.now()
  const second = spawn(BIN, [], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] })
  attachLogs(second, (chunk) => {
    secondStderr = (secondStderr + chunk).slice(-2000)
  })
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
      second.kill('SIGKILL')
    } catch {
      /* noop */
    }
  }
  check(
    '单实例：第二个实例在 10 秒内自行退出且退出码为 0',
    secondResult.exited === true && secondElapsed <= SINGLE_INSTANCE_WAIT_MS && secondResult.code === 0,
    secondResult.error
      ? `spawn error=${secondResult.error}`
      : `耗时=${secondElapsed}ms exit=${secondResult.code ?? 'null'} signal=${secondResult.signal ?? '-'} stderr=${tail(secondStderr, 3, 200)}`,
  )

  let alive = null
  let aliveErr = ''
  try {
    alive = await executeSync(`
      return {
        title: document.title || '',
        rootChildren: document.getElementById('root')?.children.length ?? 0,
        hasInvoke: typeof window.__TAURI_INTERNALS__?.invoke === 'function',
      }
    `)
  } catch (e) {
    aliveErr = String(e?.message ?? e)
  }
  check(
    '单实例：第二个实例退出后首个实例仍存活且页面可响应',
    aliveErr === '' &&
      typeof alive?.title === 'string' &&
      alive.title.includes('PromptForge') &&
      (alive?.rootChildren ?? 0) > 0 &&
      alive?.hasInvoke === true,
    aliveErr || detailOf(alive),
  )

  /* e) 结束 WebDriver 会话（DELETE /session/{id}）；应用随会话结束被关闭 */
  let deleteOk = false
  let deleteErr = ''
  try {
    await wd('DELETE', sessionUrl(driverBaseUrl, sessionId), undefined, 20_000)
    deleteOk = true
    sessionId = null
  } catch (e) {
    deleteErr = String(e?.message ?? e)
  }
  check('DELETE /session/{id} 正常结束 WebDriver 会话', deleteOk, deleteErr || '会话已删除')
}

/* ------------------------------ 入口 ------------------------------ */

const HELP = `用法：
  xvfb-run -a node scripts/smoke-desktop-linux.mjs      # 在 Xvfb 下运行 Linux 桌面 GUI E2E
  node scripts/smoke-desktop-linux.mjs --self-test      # 纯函数自检（任意平台，不需要 GUI/驱动）
  node scripts/smoke-desktop-linux.mjs --help

前置：
  - Linux（GitHub 托管 ubuntu-latest 或本地 X 会话 / xvfb）
  - 已构建 src-tauri/target/debug/prompt-forge（npx --no-install tauri build --debug --no-bundle）
  - apt 安装 webkit2gtk-driver xvfb 及 Tauri 2 系统依赖
  - cargo install tauri-driver --locked（提供 tauri-driver 命令）
可选环境变量：PF_DESKTOP_BIN / PF_TAURI_DRIVER / PF_WEBKIT_WEBDRIVER / PF_DESKTOP_TIMEOUT_MS /
  PF_DESKTOP_READY_TIMEOUT_MS / PF_DESKTOP_WEBDRIVER_PORT（详见脚本顶部注释）
`

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(HELP)
  process.exit(0)
}

if (process.argv.includes('--self-test')) {
  runSelfTest()
} else if (!IS_LINUX) {
  console.error(
    `[不支持] scripts/smoke-desktop-linux.mjs 仅支持 Linux（当前平台：${process.platform}）。` +
      '请在 ubuntu-latest / Linux Xvfb 会话运行；本地纯逻辑自检可用：node scripts/smoke-desktop-linux.mjs --self-test',
  )
  process.exit(1)
} else {
  const timeoutTimer = setTimeout(() => {
    if (timedOut) return
    timedOut = true
    console.error(`\n[超时] Linux 桌面真机冒烟超过 ${TOTAL_TIMEOUT_MS / 1000}s，清理子进程并退出`)
    check(`总耗时保护（<= ${TOTAL_TIMEOUT_MS / 1000}s）`, false, `超时；tauri-driver 日志：${tail(driverLog)}`)
    cleanup().finally(() => summary())
  }, TOTAL_TIMEOUT_MS)

  try {
    await main()
  } catch (e) {
    check('Linux 桌面真机冒烟未出现未捕获异常', false, String(e?.message ?? e).slice(0, 300))
  } finally {
    clearTimeout(timeoutTimer)
  }

  if (!timedOut) {
    const cleanupState = await cleanup()
    check('清理：测试 data 目录已删除且无残留 PromptForge 进程', cleanupState.ok, cleanupState.detail)
    summary()
  }
}
