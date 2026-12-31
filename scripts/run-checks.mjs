/**
 * 聚合执行 scripts/check-*.mjs 断言（PR-0 / S4-5）。
 *
 * 背景：CI 曾逐条硬编码 35 个 npm run check:*，漏掉了 check:diagnostics。
 * 这里自动发现全部 check 脚本并发执行，新增脚本无需改 CI。
 *
 * 用法：
 *   node scripts/run-checks.mjs               # 全部，默认并发 6
 *   node scripts/run-checks.mjs --jobs=4
 *   node scripts/run-checks.mjs --filter=sync # 只跑文件名含 sync 的
 *   单脚本超时默认 120s（可用 --timeout=<ms> 或环境变量 PF_CHECK_TIMEOUT_MS 覆盖）
 */
import { readdir } from 'node:fs/promises'
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPTS = path.join(ROOT, 'scripts')
const args = process.argv.slice(2)
const filter = args.find((a) => a.startsWith('--filter='))?.slice(9) ?? ''
const jobs = Math.max(1, Math.min(16, Number(args.find((a) => a.startsWith('--jobs='))?.slice(7)) || 6))

const files = (await readdir(SCRIPTS)).filter((f) => /^check-.+\.mjs$/.test(f) && f.includes(filter)).sort()

export const DEFAULT_CHECK_TIMEOUT_MS = 120_000

/** 跨平台终止子进程树（超时卡死时不遗留孙进程占用端口/句柄）。 */
function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    // 先同步 taskkill 整树终止：若先杀父进程，后续 taskkill 可能因父 PID 不存在而漏杀孙进程
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else if (child.pid) {
    // POSIX：runOne 以 detached:true 启动子进程作为新进程组组长（pgid == child.pid），
    // 负 PID 向整个进程组发 SIGKILL 同时终止孙进程（旧实现只 child.kill 导致 Linux 孙进程存活）。
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch {
      // 进程组不存在或权限异常时回退到直接终止子进程
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // 已退出则忽略
  }
}

/**
 * 运行单个 check 脚本并带超时保护（M-TOOL-01）。
 * 可注入 scriptPath / timeoutMs 供单元测试直接验证超时杀进程行为。
 */
export function runOne(file, options = {}) {
  const timeoutMs = Math.max(50, Number(options.timeoutMs ?? defaultTimeoutMs()))
  const scriptPath = options.scriptPath ?? path.join(SCRIPTS, file)
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, ['--experimental-strip-types', scriptPath], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      // POSIX 独立进程组供 killTree 按 -pid 整组终止；Windows 保持 false 由 taskkill /T 处理
      detached: process.platform !== 'win32',
    })
    let out = ''
    let timedOut = false
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ file, ok: ok && !timedOut, timedOut, ms: Date.now() - started, out })
    }
    const timer = setTimeout(() => {
      timedOut = true
      out += `\n[run-checks] 超过单脚本超时上限 ${timeoutMs}ms，终止进程树`
      killTree(child)
    }, timeoutMs)
    timer.unref?.()
    child.stdout.on('data', (d) => {
      out += d
    })
    child.stderr.on('data', (d) => {
      out += d
    })
    child.on('error', (e) => {
      out += `\n${String(e)}`
      finish(false)
    })
    child.on('close', (code) => finish(code === 0))
  })
}

function defaultTimeoutMs() {
  const cliArg = process.argv.find((a) => a.startsWith('--timeout='))
  const raw = cliArg ? cliArg.slice('--timeout='.length) : process.env.PF_CHECK_TIMEOUT_MS
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CHECK_TIMEOUT_MS
}

async function main() {
  const timeoutMs = defaultTimeoutMs()
  const startedAll = Date.now()
  let next = 0
  let failed = 0
  const results = []
  const workers = Array.from({ length: Math.min(jobs, files.length) }, async () => {
    for (;;) {
      const i = next++
      if (i >= files.length) return
      const r = await runOne(files[i], { timeoutMs })
      results[i] = r
      const tag = r.ok ? 'PASS' : 'FAIL'
      const suffix = r.timedOut ? ' (timeout)' : ''
      console.log(`${tag}  ${r.file.padEnd(32)} ${String(r.ms).padStart(5)}ms${suffix}`)
      if (!r.ok) {
        failed++
        console.log(r.out.trim().split('\n').slice(-25).join('\n'))
      }
    }
  })
  await Promise.all(workers)

  const totalMs = Date.now() - startedAll
  console.log(
    `\n检查完成：${files.length} 项，失败 ${failed} 项，总耗时 ${(totalMs / 1000).toFixed(1)}s（并发 ${jobs}）`,
  )
  process.exit(failed ? 1 : 0)
}

const invokedAsMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedAsMain) {
  if (!files.length) {
    console.error(`没有匹配的 check 脚本（filter=${filter || '空'}）`)
    process.exit(1)
  }
  main()
}
