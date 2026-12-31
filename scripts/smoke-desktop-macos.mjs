/**
 * 桌面 GUI 冒烟（macOS 托管 runner / 本地 macOS 桌面，Node 22 零 npm 依赖）
 *
 * 背景：Tauri 官方直接驱动 `tauri-driver` 仅支持 Windows / Linux，macOS 没有 WKWebView 的 WebDriver 工具
 * （`tauri-driver` 在 macOS 上直接报不支持；官方推荐的 WebdriverIO embedded provider 需要给生产 app 增加
 * `tauri-plugin-wdio-webdriver` 插件与 npm 依赖，本任务约束不改生产 app / 不加依赖，故不采用）。
 *
 * 本脚本在 macOS 上做「真实 .app 构建产物」的启动冒烟：
 *   - 直接 spawn `PromptForge.app/Contents/MacOS/<CFBundleExecutable>`（debug 构建，内嵌 dist/ 前端），
 *     以便获取子进程 PID 与 stdout/stderr；
 *   - 用系统自带 `xcrun swiftc` 现场编译一个极小的 CoreGraphics 窗口列表器
 *     （CGWindowListCopyWindowInfo），轮询属于该 PID / owner 含 PromptForge 的 layer 0 可见窗口，
 *     校验窗口存在且尺寸合理（Tauri 配置 inner_size 1440×920、min_inner_size 960×620，断言宽 ≥ 900、高 ≥ 600）；
 *   - 校验应用数据目录（可执行文件同级 data/，portable_data_dir）已初始化；
 *   - 单实例（Unix flock）：再启动第二个同可执行文件，须在 10s 内自行退出且退出码 0，首个实例仍存活；
 *   - 校验启动/运行期间 stderr 无 panic / 启动失败输出；失败时输出诊断（ps、WindowServer、窗口列表、stderr 尾部）；
 *   - 结束时 kill 子进程、清理 data/ 目录与临时目录。
 *
 * 限制：macOS 无 WKWebView WebDriver，本脚本无法读取页面 DOM 或经 Tauri IPC 调用 Rust 命令（页面加载 / seed /
 * pf_fetch 等 IPC 断言由 Linux（WebKitWebDriver）与 Windows（WebView2 CDP）真机脚本承担）；「窗口是否真的出现」
 * 依赖托管 macOS runner 的 WindowServer / Aqua 会话，需在公开仓 Actions 实跑确认。
 *
 * 断言（正常路径 11 项；另有「总耗时保护」「未捕获异常兜底」仅在失败时出现）：
 *   1) .app bundle 与可执行文件存在；
 *   2) swiftc 编译 CoreGraphics 窗口列表器成功；
 *   3) 应用进程启动后持续存活（未提前退出）；
 *   4) 应用数据目录已初始化；
 *   5) CoreGraphics 检测到 PromptForge 可见窗口（layer 0、PID/owner 匹配、宽高 > 100）；
 *   6) 主窗口尺寸合理（宽 ≥ 900、高 ≥ 600）；
 *   7) 窗口出现后应用进程仍存活；
 *   8) 单实例：第二个实例在 10 秒内自行退出且退出码为 0；
 *   9) 单实例：第二个实例退出后首个实例仍存活；
 *  10) 启动/运行期间无 panic 或启动失败错误输出；
 *  11) 清理：应用进程已退出且测试 data 目录已删除。
 *
 * 环境变量：
 *   PF_DESKTOP_APP                 .app 路径（默认 src-tauri/target/debug/bundle/macos/PromptForge.app）
 *   PF_DESKTOP_BIN                 可选，直接指定可执行文件（覆盖从 Info.plist 解析）
 *   PF_DESKTOP_TIMEOUT_MS          总超时（默认 180000）
 *   PF_MACOS_STARTUP_WAIT_MS       启动后存活观察等待（默认 2500）
 *   PF_MACOS_WINDOW_TIMEOUT_MS     等待窗口出现超时（默认 30000）
 *
 * 用法：
 *   node scripts/smoke-desktop-macos.mjs
 *   node scripts/smoke-desktop-macos.mjs --help
 *   node scripts/smoke-desktop-macos.mjs --self-test   # 纯函数自检（任意平台可跑）
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createChecker } from './_harness.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const IS_MACOS = process.platform === 'darwin'
const APP_DIR = path.resolve(
  ROOT,
  process.env.PF_DESKTOP_APP || path.join('src-tauri', 'target', 'debug', 'bundle', 'macos', 'PromptForge.app'),
)
const TOTAL_TIMEOUT_MS = Number(process.env.PF_DESKTOP_TIMEOUT_MS) || 180_000
const STARTUP_WAIT_MS = Number(process.env.PF_MACOS_STARTUP_WAIT_MS) || 2500
const dataDir_WAIT_MS = 20_000
const WINDOW_WAIT_MS = Number(process.env.PF_MACOS_WINDOW_TIMEOUT_MS) || 30_000
const SINGLE_INSTANCE_WAIT_MS = 10_000

const { check, summary } = createChecker()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 现场编译的 CoreGraphics 窗口列表器：把屏幕上的 layer 0 窗口（owner/pid/宽高）写成 JSON 文件 */
const SWIFT_SOURCE = `import CoreGraphics
import Foundation

let outPath = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
if outPath.isEmpty {
  FileHandle.standardError.write(Data("usage: pf-winlist <out.json>\\n".utf8))
  exit(2)
}
var entries: [[String: Any]] = []
if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
  for w in list {
    let owner = w[kCGWindowOwnerName as String] as? String ?? ""
    let name = w[kCGWindowName as String] as? String ?? ""
    let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
    let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? -1
    let number = (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? -1
    var width = 0.0
    var height = 0.0
    if let bounds = w[kCGWindowBounds as String] as? NSDictionary {
      if let wv = bounds["Width"] as? NSNumber { width = wv.doubleValue }
      if let hv = bounds["Height"] as? NSNumber { height = hv.doubleValue }
    }
    entries.append([
      "owner": owner,
      "name": name,
      "layer": layer,
      "pid": pid,
      "number": number,
      "width": width,
      "height": height,
    ])
  }
}
do {
  let data = try JSONSerialization.data(withJSONObject: entries, options: [])
  try data.write(to: URL(fileURLWithPath: outPath))
} catch {
  FileHandle.standardError.write(Data("failed to write window list: \\(error)\\n".utf8))
  exit(1)
}
`

let appProc = null
let secondProc = null
let appStderr = ''
let appSpawnError = ''
let appStdout = ''
let secondStderr = ''
let dataDirTouched = false
let dataDir = ''
let timedOut = false
let cleanupPromise = null
let tmpDir = null
let winlistBin = null
let lastWindowError = ''
let lastWindows = []

/** 应用进程是否仍存活：spawn 失败（pid 为空 / error 事件）不算存活 */
function isAppAlive() {
  return Boolean(appProc && appProc.pid && !appSpawnError && appProc.exitCode === null && appProc.signalCode === null)
}

/* ------------------------------ 纯函数（--self-test 覆盖） ------------------------------ */

function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false
    fs.accessSync(p, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** 从 .app 解析真实可执行文件：PF_DESKTOP_BIN > Info.plist CFBundleExecutable > Contents/MacOS 扫描 */
function resolveAppExecutable() {
  const fromEnv = (process.env.PF_DESKTOP_BIN || '').trim()
  if (fromEnv) return { exe: path.resolve(ROOT, fromEnv), source: 'PF_DESKTOP_BIN' }
  const macosDir = path.join(APP_DIR, 'Contents', 'MacOS')
  const plist = path.join(APP_DIR, 'Contents', 'Info.plist')
  if (fs.existsSync(plist)) {
    const r = spawnSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', plist], {
      encoding: 'utf8',
      timeout: 10_000,
    })
    const name = String(r.stdout || '').trim()
    if (r.status === 0 && name && fs.existsSync(path.join(macosDir, name))) {
      return { exe: path.join(macosDir, name), source: `Info.plist CFBundleExecutable=${name}` }
    }
  }
  try {
    for (const name of fs.readdirSync(macosDir)) {
      const p = path.join(macosDir, name)
      if (fs.statSync(p).isFile()) return { exe: p, source: `Contents/MacOS/${name}（扫描）` }
    }
  } catch {
    /* noop */
  }
  return { exe: path.join(macosDir, 'PromptForge'), source: '默认路径' }
}

/**
 * 从窗口列表选择 PromptForge 主窗口：
 *   - 只接受 layer === 0 且宽高 > 100 的可见窗口；
 *   - 优先 PID 等于应用子进程 PID 的窗口；没有时按 owner 名称匹配 PromptForge / prompt-forge；
 *   - 多个匹配时取面积最大者。
 */
function selectPromptForgeWindow(windows, ownerPid) {
  if (!Array.isArray(windows)) return null
  const pid = Number(ownerPid)
  const candidatesBase = windows.filter(
    (w) => w && Number(w.layer) === 0 && Number(w.width) > 100 && Number(w.height) > 100,
  )
  const samePid = Number.isFinite(pid) ? candidatesBase.filter((w) => Number(w.pid) === pid) : []
  const byOwner = candidatesBase.filter((w) => /promptforge|prompt-forge/i.test(String(w.owner ?? '')))
  const candidates = samePid.length > 0 ? samePid : byOwner
  candidates.sort((a, b) => Number(b.width) * Number(b.height) - Number(a.width) * Number(a.height))
  return candidates[0] ?? null
}

function runSelfTest() {
  const wins = [
    { owner: 'PromptForge', name: 'PromptForge', layer: 0, pid: 4242, width: 1440, height: 920 },
    { owner: 'PromptForge', name: 'popup', layer: 3, pid: 4242, width: 300, height: 200 },
    { owner: 'PromptForge', name: 'tiny', layer: 0, pid: 4242, width: 50, height: 50 },
    { owner: 'Dock', name: 'Dock', layer: 0, pid: 111, width: 1920, height: 70 },
  ]
  const picked = selectPromptForgeWindow(wins, 4242)
  check(
    'selectPromptForgeWindow 选中 PID 匹配的主窗口（layer 0、宽高 > 100）',
    picked?.name === 'PromptForge' && picked?.pid === 4242,
    JSON.stringify(picked),
  )
  check(
    'selectPromptForgeWindow 忽略非 layer 0 与过小窗口',
    selectPromptForgeWindow(
      wins.filter((w) => w.layer !== 0),
      4242,
    ) === null &&
      selectPromptForgeWindow(
        wins.filter((w) => w.width <= 100 || w.height <= 100),
        4242,
      ) === null,
  )
  const byOwner = selectPromptForgeWindow(
    [{ owner: 'prompt-forge', name: '', layer: 0, pid: 999, width: 1200, height: 800 }],
    4242,
  )
  check(
    'selectPromptForgeWindow 在无 PID 匹配时按 owner 名称匹配 PromptForge/prompt-forge',
    byOwner?.owner === 'prompt-forge',
    JSON.stringify(byOwner),
  )
  const larger = selectPromptForgeWindow(
    [
      { owner: 'PromptForge', name: 'aux', layer: 0, pid: 1, width: 300, height: 300 },
      { owner: 'PromptForge', name: 'main', layer: 0, pid: 1, width: 1440, height: 920 },
    ],
    1,
  )
  check('selectPromptForgeWindow 多个匹配时取面积最大的窗口', larger?.name === 'main', JSON.stringify(larger))
  check(
    'selectPromptForgeWindow 无匹配返回 null',
    selectPromptForgeWindow([], 1) === null && selectPromptForgeWindow(null, 1) === null,
  )
  check(
    'SWIFT_SOURCE 使用 CGWindowListCopyWindowInfo 并输出 JSON 参数路径',
    SWIFT_SOURCE.includes('CGWindowListCopyWindowInfo') && SWIFT_SOURCE.includes('CommandLine.arguments'),
  )
  summary()
}

/* ------------------------------ 运行时工具 ------------------------------ */

function tail(text, lines = 5, max = 500) {
  const value = String(text || '').trim()
  if (!value) return '（无输出）'
  return value.split('\n').slice(-lines).join(' | ').slice(-max)
}

async function compileWindowLister() {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-e2e-macos-'))
  const swiftFile = path.join(tmpDir, 'winlist.swift')
  const out = path.join(tmpDir, 'winlist')
  await fsp.writeFile(swiftFile, SWIFT_SOURCE, 'utf8')
  let r = spawnSync('xcrun', ['swiftc', swiftFile, '-o', out], { encoding: 'utf8', timeout: 120_000 })
  if (r.error || r.status !== 0) {
    const fallback = spawnSync('swiftc', [swiftFile, '-o', out], { encoding: 'utf8', timeout: 120_000 })
    if (!fallback.error && fallback.status === 0) r = fallback
    else if (!r.error && r.status !== 0)
      r = { ...r, stderr: `${r.stderr || ''}\n${fallback.stderr || fallback.error || ''}` }
  }
  if (r.error) return { ok: false, error: `swiftc 启动失败：${r.error.message}` }
  if (r.status !== 0) {
    return {
      ok: false,
      error: `swiftc 失败（exit=${r.status}）：${String(r.stderr || r.stdout || '')
        .trim()
        .slice(0, 400)}`,
    }
  }
  return { ok: true, bin: out }
}

function listWindows() {
  if (!winlistBin) throw new Error('窗口列表器尚未编译成功')
  const outFile = path.join(tmpDir, `windows-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  const r = spawnSync(winlistBin, [outFile], { encoding: 'utf8', timeout: 15_000 })
  if (r.error) throw new Error(`winlist 启动失败：${r.error.message}`)
  if (r.status !== 0)
    throw new Error(
      `winlist 失败（exit=${r.status}）：${String(r.stderr || '')
        .trim()
        .slice(0, 200)}`,
    )
  const raw = fs.readFileSync(outFile, 'utf8')
  try {
    fs.rmSync(outFile, { force: true })
  } catch {
    /* noop */
  }
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed)) throw new Error('winlist 输出不是数组')
  return parsed
}

function collectDiagnostics() {
  const lines = []
  try {
    const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,stat=,comm='], { encoding: 'utf8', timeout: 10_000 })
    const rows = String(ps.stdout || '')
      .split('\n')
      .filter((l) => /prompt|webkit|WindowServer/i.test(l))
      .slice(0, 20)
    lines.push(`ps 相关进程：\n${rows.join('\n') || '（无）'}`)
  } catch {
    /* noop */
  }
  try {
    const ws = spawnSync('pgrep', ['-x', 'WindowServer'], { encoding: 'utf8', timeout: 10_000 })
    lines.push(
      `WindowServer：${
        ws.status === 0
          ? `存在（pid ${
              String(ws.stdout || '')
                .trim()
                .split('\n')[0]
            }）`
          : '未检测到'
      }`,
    )
  } catch {
    /* noop */
  }
  const ownerPid = appProc?.pid
  const candidates = lastWindows
    .filter((w) => Number(w.pid) === ownerPid || /promptforge|prompt-forge/i.test(String(w.owner || '')))
    .slice(0, 6)
  lines.push(`窗口列表：总数=${lastWindows.length} 匹配候选=${JSON.stringify(candidates)}`)
  if (lastWindowError) lines.push(`最近窗口查询错误：${lastWindowError}`)
  lines.push(`stdout 尾部：${tail(appStdout, 4, 300)}`)
  lines.push(`stderr 尾部：${tail(appStderr, 12, 1200)}`)
  return lines.join('\n')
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
    if (appProc) await stopChildProcess(appProc, 3000)
    if (secondProc) await stopChildProcess(secondProc, 1500)
    let dataRemoved = true
    if (dataDirTouched) {
      dataRemoved = false
      for (let i = 0; i < 8; i++) {
        try {
          await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
          if (!fs.existsSync(dataDir)) {
            dataRemoved = true
            break
          }
        } catch {
          /* 稍后重试（WebKit 辅助进程可能短暂占用） */
        }
        await sleep(300)
      }
    }
    if (tmpDir) {
      try {
        await fsp.rm(tmpDir, { recursive: true, force: true })
      } catch {
        /* noop */
      }
    }
    const dataDirExists = fs.existsSync(dataDir)
    const appAlive = isAppAlive()
    const ok = !appAlive && dataRemoved && (!dataDirTouched || !dataDirExists)
    return {
      ok,
      detail: `appAlive=${appAlive} exit=${appProc?.exitCode ?? 'null'} signal=${appProc?.signalCode ?? '-'} dataDir=${dataDir} exists=${dataDirExists} touched=${dataDirTouched}`,
    }
  })()
  return cleanupPromise
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  console.log('\n桌面 GUI 冒烟（macOS / .app 启动 + CoreGraphics 窗口检测）\n')

  const resolved = resolveAppExecutable()
  const exe = resolved.exe
  // PM-13：macOS 使用标准应用支持目录（~/Library/Application Support/...）而非 .app 内 data/；
  // 用隔离临时 HOME 启动被测应用，既验证标准路径解析又确保清理不碰用户真实 Library。
  const smokeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mac-home-'))
  dataDir = path.join(smokeHome, 'Library', 'Application Support', 'com.promptforge.desktop')
  const usingOverride = Boolean((process.env.PF_DESKTOP_BIN || '').trim())
  const plist = path.join(APP_DIR, 'Contents', 'Info.plist')
  const bundleOk = usingOverride
    ? isExecutableFile(exe)
    : fs.existsSync(APP_DIR) && fs.existsSync(plist) && isExecutableFile(exe)
  check('macOS .app bundle 与可执行文件存在', bundleOk, `${APP_DIR} → ${exe}（解析来源：${resolved.source}）`)
  if (!bundleOk) return

  // 1) 编译 CoreGraphics 窗口列表器（只需一次；之后每轮直接执行编译产物）
  const compiled = await compileWindowLister()
  if (compiled.ok) winlistBin = compiled.bin
  const compileError = compiled.ok ? '' : compiled.error
  check('swiftc 编译 CoreGraphics 窗口列表器成功', compiled.ok, compiled.ok ? compiled.bin : compileError)

  // 2) 清理测试 data 目录并直接启动 .app 可执行文件（获取 PID / stdout / stderr）
  dataDirTouched = true
  await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {})
  const childEnv = { ...process.env, HOME: smokeHome }
  appProc = spawn(exe, [], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  appProc.stdout?.on('data', (d) => {
    appStdout = (appStdout + String(d)).slice(-4000)
  })
  appProc.stderr?.on('data', (d) => {
    appStderr = (appStderr + String(d)).slice(-8000)
  })
  appProc.on('error', (e) => {
    appSpawnError = String(e)
    appStderr += `\n[spawn error] ${e}\n`
  })

  await sleep(STARTUP_WAIT_MS)
  const aliveAfterStart = isAppAlive()
  check(
    '应用进程启动后持续存活（未提前退出）',
    aliveAfterStart,
    `${appSpawnError ? `spawnError=${appSpawnError} ` : ''}pid=${appProc.pid ?? '-'} exit=${appProc.exitCode ?? 'null'} signal=${appProc.signalCode ?? '-'} stderr=${tail(appStderr, 4, 300)}`,
  )
  if (!aliveAfterStart) {
    console.log('\n[诊断]\n' + collectDiagnostics() + '\n')
    return
  }

  // 3) 应用数据目录（portable_data_dir：可执行文件同级 data/）已初始化
  let dataDirReady = false
  const dataDeadline = Date.now() + dataDir_WAIT_MS
  while (Date.now() < dataDeadline) {
    try {
      if (fs.existsSync(dataDir) && fs.statSync(dataDir).isDirectory()) {
        dataDirReady = true
        break
      }
    } catch {
      /* noop */
    }
    if (appProc.exitCode !== null || appProc.signalCode !== null) break
    await sleep(300)
  }
  check('应用数据目录已初始化（可执行文件同级 data/）', dataDirReady, dataDir)

  // 4) 轮询 CoreGraphics 窗口列表，等待 PromptForge 的 layer 0 可见窗口出现
  let mainWindow = null
  if (compiled.ok) {
    const windowDeadline = Date.now() + WINDOW_WAIT_MS
    for (;;) {
      if (appProc.exitCode !== null || appProc.signalCode !== null) break
      try {
        lastWindows = listWindows()
        lastWindowError = ''
        mainWindow = selectPromptForgeWindow(lastWindows, appProc.pid)
      } catch (e) {
        lastWindowError = String(e?.message ?? e)
      }
      if (mainWindow) break
      if (Date.now() >= windowDeadline) break
      await sleep(1000)
    }
  }
  check(
    'CoreGraphics 检测到 PromptForge 可见窗口（layer 0、PID/owner 匹配、宽高 > 100）',
    Boolean(mainWindow),
    mainWindow
      ? `owner=${mainWindow.owner} name=${mainWindow.name} pid=${mainWindow.pid} layer=${mainWindow.layer} ${Math.round(mainWindow.width)}x${Math.round(mainWindow.height)}`
      : compiled.ok
        ? `等待 ${WINDOW_WAIT_MS}ms 未检测到；窗口总数=${lastWindows.length}；最近错误=${lastWindowError || '无'}；进程 exit=${appProc.exitCode ?? 'null'}`
        : `窗口列表器编译失败：${compileError}`,
  )
  if (!mainWindow) console.log('\n[诊断]\n' + collectDiagnostics() + '\n')

  check(
    '主窗口尺寸合理（宽 ≥ 900 且高 ≥ 600）',
    Boolean(mainWindow) && Number(mainWindow.width) >= 900 && Number(mainWindow.height) >= 600,
    mainWindow
      ? `${Math.round(mainWindow.width)}x${Math.round(mainWindow.height)} owner=${mainWindow.owner} pid=${mainWindow.pid}`
      : '未检测到主窗口',
  )

  check(
    '窗口出现后应用进程仍存活',
    isAppAlive(),
    `pid=${appProc.pid ?? '-'} exit=${appProc.exitCode ?? 'null'} signal=${appProc.signalCode ?? '-'}`,
  )

  // 5) 单实例（Unix flock）：第二个可执行文件须在 10s 内自行退出且退出码 0
  secondStderr = ''
  if (isAppAlive()) {
    const t0 = Date.now()
    secondProc = spawn(exe, [], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] })
    secondProc.stderr?.on('data', (d) => {
      secondStderr = (secondStderr + String(d)).slice(-2000)
    })
    secondProc.on('error', (e) => {
      secondStderr += `\n[spawn error] ${e}\n`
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
      secondProc.once('exit', (code, signal) => finish({ exited: true, code, signal }))
      secondProc.once('error', (e) => finish({ exited: false, code: null, signal: null, error: String(e) }))
    })
    const secondElapsed = Date.now() - t0
    if (!secondResult.exited) {
      try {
        secondProc.kill('SIGKILL')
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
  } else {
    check(
      '单实例：第二个实例在 10 秒内自行退出且退出码为 0',
      false,
      `首个实例已退出（exit=${appProc.exitCode ?? 'null'}），跳过第二实例启动`,
    )
  }

  check(
    '单实例：第二个实例退出后首个实例仍存活',
    isAppAlive(),
    `pid=${appProc.pid ?? '-'} exit=${appProc.exitCode ?? 'null'} signal=${appProc.signalCode ?? '-'}`,
  )

  // 6) 启动/运行期间无 panic / 启动失败错误输出
  const fatalPattern = /panicked at|thread '.*' panicked|启动 PromptForge 失败|fatal error/i
  check('启动/运行期间无 panic 或启动失败错误输出', !fatalPattern.test(appStderr), `stderr=${tail(appStderr, 4, 300)}`)
}

/* ------------------------------ 入口 ------------------------------ */

const HELP = `用法：
  node scripts/smoke-desktop-macos.mjs              # 在 macOS 上运行 .app 启动 + CoreGraphics 窗口冒烟
  node scripts/smoke-desktop-macos.mjs --self-test  # 纯函数自检（任意平台）
  node scripts/smoke-desktop-macos.mjs --help

前置：
  - macOS runner / 本机已登录 Aqua 桌面会话（WindowServer 可用）
  - 已构建 .app：npx --no-install tauri build --debug --bundles app --config '<targets=app, createUpdaterArtifacts=false, PNG icon 覆盖>'
  - 系统自带 xcrun swiftc（Xcode Command Line Tools）
可选环境变量：PF_DESKTOP_APP / PF_DESKTOP_BIN / PF_DESKTOP_TIMEOUT_MS /
  PF_MACOS_STARTUP_WAIT_MS / PF_MACOS_WINDOW_TIMEOUT_MS（详见脚本顶部注释）
`

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(HELP)
  process.exit(0)
}

if (process.argv.includes('--self-test')) {
  runSelfTest()
} else if (!IS_MACOS) {
  console.error(
    `[不支持] scripts/smoke-desktop-macos.mjs 仅支持 macOS（当前平台：${process.platform}）。` +
      '请在 macos-15-intel / macOS 桌面运行；本地纯逻辑自检可用：node scripts/smoke-desktop-macos.mjs --self-test',
  )
  process.exit(1)
} else {
  const timeoutTimer = setTimeout(() => {
    if (timedOut) return
    timedOut = true
    console.error(`\n[超时] macOS 桌面冒烟超过 ${TOTAL_TIMEOUT_MS / 1000}s，清理子进程并退出`)
    check(`总耗时保护（<= ${TOTAL_TIMEOUT_MS / 1000}s）`, false, `超时；stderr：${tail(appStderr)}`)
    cleanup().finally(() => summary())
  }, TOTAL_TIMEOUT_MS)

  try {
    await main()
  } catch (e) {
    check('macOS 桌面冒烟未出现未捕获异常', false, String(e?.message ?? e).slice(0, 300))
  } finally {
    clearTimeout(timeoutTimer)
  }

  if (!timedOut) {
    const cleanupState = await cleanup()
    check('清理：应用进程已退出且测试 data 目录已删除', cleanupState.ok, cleanupState.detail)
    summary()
  }
}
