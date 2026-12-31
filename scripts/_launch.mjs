/**
 * smoke 脚本公共启动器：Vite dev server + 无头浏览器（Edge/Chrome）+ CDP 连接。
 *
 * 收敛各 smoke 脚本里复制的启动/等待/清理样板：
 *   - startVite：起 Vite（指定端口、--strictPort、127.0.0.1）并轮询等待就绪；
 *     预检端口未被占用 + 轮询期间监控子进程退出（strictPort 失败绝不拿旧服务 200 假就绪）；
 *     进程退出时自动 SIGKILL，起不来时停止子进程并抛错（未捕获时进程非 0 退出）。
 *   - waitForSeed：轮询 ev 表达式，等首启 seed 落库（次数/间隔/判定均可配）。
 *   - launchBrowser：起无头浏览器 → 轮询 /json/list 拿 page 目标 → 连 CDP WebSocket；
 *     返回 { proc, profile, ws, send, ev, errors, close }。
 *     ev 把表达式包进 `(async () => { ... })()` 并 awaitPromise，返回 JSON 值；
 *     异常（可选 console.error）采集进 errors；close 关闭 ws、杀浏览器进程并清理本次临时 profile 目录。
 *
 * 各脚本的差异（端口、profile 前缀、额外参数、轮询次数/间隔、超时处理方式、ev 报错行数）
 * 全部由调用方显式传入，不改变原有断言、输出文本、端口、超时策略与退出码。
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { profileDir, resolveBrowser } from './_browser.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 起 Vite dev server 并等就绪。
 * @param {{ port: number, root?: string, tries?: number, interval?: number }} opts
 * @returns {Promise<{ proc: import('node:child_process').ChildProcess, stop: () => void, url: string }>}
 */
/** 在 127.0.0.1 上分配一个当前空闲的随机端口（close 后供 smoke 使用） */
export function getFreePort() {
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

/** 预检端口是否无人监听（用于发现已有 Vite/HTTP 服务占用固定端口） */
function isTcpPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true))
    })
  })
}

export async function startVite({ port, root = ROOT, tries = 60, interval = 500 }) {
  const url = `http://127.0.0.1:${port}/`
  // M-017：启动前先确认端口空闲；若已被别的 HTTP 服务占用，直接报错而非在旧服务上跑出假通过
  if (!(await isTcpPortFree(port))) {
    throw new Error(`dev server 端口 ${port} 已被其它服务占用（拒绝在占用端口的旧服务上假就绪）`)
  }
  const proc = spawn(
    process.execPath,
    [
      // 经 createRequire 解析 vite 包根（兼容 run-work 副本无本地 node_modules 目录的复评执行环境）
      path.join(
        path.dirname(createRequire(path.join(root, 'package.json')).resolve('vite/package.json')),
        'bin',
        'vite.js',
      ),
      '--port',
      String(port),
      '--strictPort',
      '--host',
      '127.0.0.1',
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let exited = false
  let stderrTail = ''
  proc.stderr?.on('data', (d) => {
    stderrTail = (stderrTail + String(d)).slice(-2000)
  })
  proc.stdout?.on('data', () => {
    /* 持续排空 stdout 防管道缓冲满 */
  })
  proc.once('exit', () => {
    exited = true
  })

  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    process.removeListener('exit', stop)
    try {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    } catch {
      /* noop */
    }
  }
  process.on('exit', stop)

  let up = false
  for (let i = 0; i < tries && !up; i++) {
    // M-017：子进程若已退出（例如 strictPort 冲突退出），绝不继续把占用端口的旧服务响应当成自己的就绪信号
    if (exited || proc.exitCode !== null || proc.signalCode !== null) break
    try {
      const ok = (await fetch(url)).ok
      if (ok && !exited && proc.exitCode === null && proc.signalCode === null) up = true
    } catch {
      /* retry */
    }
    if (!up && !exited && proc.exitCode === null) await sleep(interval)
  }
  if (!up) {
    stop()
    throw new Error(
      `dev server 起不来（端口 ${port}；子进程 exitCode=${proc.exitCode} signal=${proc.signalCode}）：${stderrTail.slice(-400)}`,
    )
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
  // ev 以 `(async () => { ${expr} })()` 包裹（不会自动补 return）：
  // 若调用方传了 IIFE 表达式，自动补 return；否则要求 expr 自身带 return 语句。
  const trimmed = expr.trim()
  const body = trimmed.startsWith('(async') ? `return (${trimmed});` : trimmed
  let value
  for (let i = 0; i < tries; i++) {
    value = await ev(body)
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

  // QA-14：启动前先确认调试端口无人监听；若已有 Chrome/任意 HTTP 服务占用，直接拒绝而非连到旧实例的 /json/list。
  if (!(await isTcpPortFree(debugPort))) {
    throw new Error(`CDP 调试端口 ${debugPort} 已被其它进程占用（拒绝误连外部浏览器/旧残留调试端口）`)
  }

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
  let exited = false
  const kill = () => {
    try {
      if (process.platform === 'win32' && proc.pid) {
        // Windows 终止整棵浏览器进程树（含 renderer/utility 子进程），避免子进程残留持锁临时 profile 目录
        spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 8000,
        })
        return
      }
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    } catch {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* noop */
      }
    }
  }
  proc.once('exit', () => {
    exited = true
  })

  // M-106：仅删除位于临时目录根下、命名严格符合 profileDir 规则的本次随机 profile 目录
  const isOwnTempProfile = () => {
    const base = path.resolve(process.env.PF_SMOKE_TMP || os.tmpdir())
    const abs = path.resolve(profile)
    if (path.dirname(abs) !== base) return false
    const bn = path.basename(abs)
    if (!bn.startsWith(`${prefix}-`)) return false
    return /^\d+-[a-z0-9]+$/i.test(bn.slice(prefix.length + 1))
  }
  const removeProfileSyncBestEffort = () => {
    if (!isOwnTempProfile()) return
    try {
      fs.rmSync(profile, { recursive: true, force: true })
    } catch {
      /* 句柄未释放时由异步 close 重试 */
    }
  }
  const onExitClean = () => {
    kill()
    removeProfileSyncBestEffort()
  }
  process.on('exit', onExitClean)

  if (delay) await sleep(delay)
  let target = null
  for (let i = 0; i < tries && !target; i++) {
    if (exited || proc.exitCode !== null || proc.signalCode !== null) break
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
      // QA-14：只接受本次以 about:blank 启动的初始空白页，不误抓旧浏览器正在使用的业务页面
      target = list.find(
        (t) =>
          t.type === 'page' &&
          (t.url === 'about:blank' ||
            t.url === '' ||
            t.url.startsWith('about:blank#') ||
            t.url === 'chrome://newtab/' ||
            t.url === 'edge://newtab/'),
      )
    } catch {
      /* retry */
    }
    if (!target) await sleep(interval)
  }
  if (!target) {
    if (onTimeout) onTimeout({ proc, profile })
    kill()
    removeProfileSyncBestEffort()
    throw new Error(timeoutMessage)
  }

  // QA-14：经浏览器级 CDP SystemInfo.getProcessInfo 核对 browser PID 与本次 spawn 子进程一致，防端口复用竞态连错进程
  const cdpBrowserPid = await queryCdpBrowserPid(debugPort)
  if (cdpBrowserPid !== null && proc.pid && cdpBrowserPid !== proc.pid) {
    kill()
    removeProfileSyncBestEffort()
    throw new Error(
      `CDP 归属校验失败：调试端点 browser PID=${cdpBrowserPid} 与本次启动 PID=${proc.pid} 不一致（疑似连到其它浏览器实例）`,
    )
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

  let closePromise = null
  const close = () => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      process.removeListener('exit', onExitClean)
      try {
        ws.close()
      } catch {
        /* noop */
      }
      kill()
      // 终止整棵进程树后重试删除临时 profile（句柄/索引释放有短暂滞后）：目录一旦消失立即提前退出，最多等约 8s（M-106）
      for (let i = 0; i < 32; i++) {
        try {
          if (isOwnTempProfile()) fs.rmSync(profile, { recursive: true, force: true })
          if (!fs.existsSync(profile)) break
        } catch {
          /* retry */
        }
        await sleep(250)
      }
    })()
    return closePromise
  }

  return { proc, profile, ws, send, ev, errors, close }
}

/** 通过浏览器级 CDP SystemInfo.getProcessInfo 读取 browser 进程 PID；接口不支持/超时返回 null（上层保留端口+URL 校验） */
async function queryCdpBrowserPid(debugPort) {
  try {
    const ver = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json()
    const bws = ver?.webSocketDebuggerUrl
    if (!bws) return null
    return await new Promise((resolve) => {
      let done = false
      const finish = (v) => {
        if (done) return
        done = true
        clearTimeout(timer)
        try {
          ws.close()
        } catch {
          /* noop */
        }
        resolve(v)
      }
      const ws = new WebSocket(bws)
      const timer = setTimeout(() => finish(null), 3000)
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'SystemInfo.getProcessInfo' }))
      ws.onmessage = (ev) => {
        try {
          const m = JSON.parse(ev.data)
          if (m.id !== 1) return
          if (m.error) return finish(null)
          const info = m.result?.processInfo
          const b = Array.isArray(info) ? info.find((x) => x?.type === 'browser') : null
          finish(b && typeof b.id === 'number' ? b.id : null)
        } catch {
          finish(null)
        }
      }
      ws.onerror = () => finish(null)
    })
  } catch {
    return null
  }
}

/**
 * 在同一已启动浏览器内新开一个标签页（用于真实多标签 Web Locks / 跨标签同步验证），
 * 返回与 launchBrowser 同语义的 `{ targetId, send, ev, errors, close }`（close 关闭该标签页，不杀整个浏览器）。
 */
export async function openExtraPage({ debugPort, initScript }) {
  const t = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()
  if (!t?.webSocketDebuggerUrl || !t?.id) throw new Error('openExtraPage 未能创建新标签页')
  const ws = new WebSocket(t.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {
        /* noop */
      }
      rej(new Error('openExtraPage WebSocket 连接超时'))
    }, 10_000)
    ws.onopen = () => {
      clearTimeout(timer)
      res()
    }
    ws.onerror = (e) => {
      clearTimeout(timer)
      rej(e instanceof Error ? e : new Error('openExtraPage WebSocket 连接失败'))
    }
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
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text ?? 'exception')
    }
  }
  const send = (method, params = {}) =>
    new Promise((res) => {
      const mid = ++id
      pending.set(mid, res)
      ws.send(JSON.stringify({ id: mid, method, params }))
    })
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: `(async () => { ${expr} })()`,
      returnByValue: true,
      awaitPromise: true,
    })
    const ex = r.exceptionDetails ?? r.result?.exceptionDetails ?? r.result?.result?.exceptionDetails
    if (ex)
      throw new Error(
        String(ex.exception?.description ?? ex.text ?? 'eval 失败')
          .split('\n')
          .slice(0, 4)
          .join(' / '),
      )
    return r.result?.result?.value
  }
  await send('Runtime.enable')
  await send('Page.enable')
  if (initScript) await send('Page.addScriptToEvaluateOnNewDocument', { source: initScript })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try {
      ws.close()
    } catch {
      /* noop */
    }
    try {
      await fetch(`http://127.0.0.1:${debugPort}/json/close/${t.id}`)
    } catch {
      /* noop */
    }
  }
  return { targetId: t.id, ws, send, ev, errors, close }
}
