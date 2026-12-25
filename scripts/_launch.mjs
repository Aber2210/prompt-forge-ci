/**
 * smoke 脚本公共启动器：Vite dev server + 无头浏览器（Edge/Chrome）+ CDP 连接。
 *
 * 收敛各 smoke 脚本里复制的启动/等待/清理样板：
 *   - startVite：起 Vite（指定端口、--strictPort、127.0.0.1）并轮询等待就绪；
 *     进程退出时自动 SIGKILL，起不来时按原有文案报错并 exit(1)。
 *   - waitForSeed：轮询 ev 表达式，等首启 seed 落库（次数/间隔/判定均可配）。
 *   - launchBrowser：起无头浏览器 → 轮询 /json/list 拿 page 目标 → 连 CDP WebSocket；
 *     返回 { proc, profile, ws, send, ev, errors, close }。
 *     ev 把表达式包进 `(async () => { ... })()` 并 awaitPromise，返回 JSON 值；
 *     异常（可选 console.error）采集进 errors；close 关闭 ws 并杀浏览器进程。
 *
 * 各脚本的差异（端口、profile 前缀、额外参数、轮询次数/间隔、超时处理方式、ev 报错行数）
 * 全部由调用方显式传入，不改变原有断言、输出文本、端口、超时策略与退出码。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { profileDir, resolveBrowser } from './_browser.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 起 Vite dev server 并等就绪。
 * @param {{ port: number, root?: string, tries?: number, interval?: number }} opts
 * @returns {Promise<{ proc: import('node:child_process').ChildProcess, stop: () => void, url: string }>}
 */
export async function startVite({ port, root = ROOT, tries = 60, interval = 500 }) {
  const url = `http://127.0.0.1:${port}/`
  const proc = spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', '--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    { cwd: root, stdio: 'ignore' },
  )
  const stop = () => {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* noop */
    }
  }
  process.on('exit', stop)

  let up = false
  for (let i = 0; i < tries && !up; i++) {
    try {
      if ((await fetch(url)).ok) up = true
    } catch {
      /* retry */
    }
    if (!up) await sleep(interval)
  }
  if (!up) {
    console.error('dev server 起不来')
    stop()
    process.exit(1)
  }
  return { proc, stop, url }
}

/**
 * 轮询 ev 直到 ok(value) 为真（默认首次拿到真值），返回最后一次结果。
 * @param {(expr: string) => Promise<any>} ev
 * @param {string} expr
 * @param {{ tries?: number, interval?: number, ok?: (v: any) => boolean }} [opts]
 */
export async function waitForSeed(ev, expr, { tries = 40, interval = 400, ok = (n) => n > 0 } = {}) {
  let value
  for (let i = 0; i < tries; i++) {
    value = await ev(expr)
    if (ok(value)) break
    await sleep(interval)
  }
  return value
}

/**
 * 起无头浏览器、连接 CDP 并封装 Runtime.evaluate。
 *
 * @param {object} opts
 * @param {number} opts.debugPort       --remote-debugging-port
 * @param {string} opts.profile         profileDir 前缀
 * @param {boolean} [opts.noProxy]      是否带 --no-proxy-server（默认 true）
 * @param {string} [opts.windowSize]    如 '1280,900' → --window-size=...
 * @param {string[]} [opts.args]        额外浏览器参数
 * @param {boolean} [opts.mkdirProfile] 启动前先建好 profile 目录（默认 false）
 * @param {number} [opts.delay]         启动后先固定等待（默认 2500ms，0 = 不等）
 * @param {number} [opts.tries]         轮询 /json/list 次数（默认 25）
 * @param {number} [opts.interval]      轮询间隔（默认 400ms）
 * @param {string} [opts.timeoutMessage] 连不上 CDP 时抛出的错误文案
 * @param {(info: { proc: any, profile: string }) => void} [opts.onTimeout]
 *        自定义超时处理（打印/清理/exit）；返回后仍会抛错（通常它直接 exit）
 * @param {boolean} [opts.consoleErrors] 是否把 console.error 也记入 errors（默认 false）
 * @param {number} [opts.evLines]       ev 抛错时异常描述最多保留几行（默认 4）
 * @param {boolean} [opts.evFallbackValue] ev 异常描述回退读取 ex.exception?.value
 * @param {boolean} [opts.evUndefinedCheck] ev 返回 undefined 且不是 JS undefined 时抛错
 * @param {(msg: any) => void} [opts.onEvent] 每条 CDP 事件的回调（如 smoke.mjs 自定义日志）
 */
export async function launchBrowser({
  debugPort,
  profile: prefix,
  noProxy = true,
  windowSize,
  args = [],
  mkdirProfile = false,
  delay = 2500,
  tries = 25,
  interval = 400,
  timeoutMessage = 'CDP 无法连接',
  onTimeout,
  consoleErrors = false,
  evLines = 4,
  evFallbackValue = false,
  evUndefinedCheck = false,
  onEvent,
}) {
  const profile = profileDir(prefix)
  if (mkdirProfile) fs.mkdirSync(profile, { recursive: true })

  const proc = spawn(
    resolveBrowser(),
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      ...(noProxy ? ['--no-proxy-server'] : []),
      ...(windowSize ? [`--window-size=${windowSize}`] : []),
      ...args,
      `--remote-debugging-port=${debugPort}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  const kill = () => {
    try {
      proc.kill()
    } catch {
      /* noop */
    }
  }
  process.on('exit', kill)

  if (delay) await sleep(delay)
  let target = null
  for (let i = 0; i < tries && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
      target = list.find((t) => t.type === 'page')
    } catch {
      /* retry */
    }
    if (!target) await sleep(interval)
  }
  if (!target) {
    if (onTimeout) onTimeout({ proc, profile })
    kill()
    throw new Error(timeoutMessage)
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = rej
  })
  let id = 0
  const pending = new Map()
  const errors = []
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
    if (onEvent) onEvent(m)
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails.exception?.description ?? 'exception')
    }
    if (consoleErrors && m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push(m.params.args?.map((a) => a.value ?? a.description).join(' ') ?? 'console.error')
    }
  }
  const send = (method, params = {}) =>
    new Promise((res) => {
      const mid = ++id
      pending.set(mid, res)
      ws.send(JSON.stringify({ id: mid, method, params }))
    })

  /** 在页面里执行 async 表达式并取回 JSON 值；异常摘要按脚本约定抛出 */
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: `(async () => { ${expr} })()`,
      returnByValue: true,
      awaitPromise: true,
    })
    // Promise 拒绝时异常挂在响应顶层，同步 throw 时挂在 result 上，两处都要查
    const ex = r.exceptionDetails ?? r.result?.exceptionDetails ?? r.result?.result?.exceptionDetails
    if (ex) {
      const d = evFallbackValue
        ? (ex.exception?.description ?? ex.exception?.value ?? ex.text ?? 'eval 失败')
        : (ex.exception?.description ?? ex.text ?? 'eval 失败')
      throw new Error(String(d).split('\n').slice(0, evLines).join(' / '))
    }
    const v = r.result?.result?.value
    if (evUndefinedCheck && v === undefined && r.result?.result?.subtype !== 'undefined') {
      throw new Error(`eval 返回空，原始响应：${JSON.stringify(r).slice(0, 600)}`)
    }
    return v
  }

  const close = () => {
    try {
      ws.close()
    } catch {
      /* noop */
    }
    kill()
  }

  return { proc, profile, ws, send, ev, errors, close }
}
