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
 */
import { readdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPTS = path.join(ROOT, 'scripts')
const args = process.argv.slice(2)
const filter = args.find((a) => a.startsWith('--filter='))?.slice(9) ?? ''
const jobs = Math.max(1, Math.min(16, Number(args.find((a) => a.startsWith('--jobs='))?.slice(7)) || 6))

const files = (await readdir(SCRIPTS)).filter((f) => /^check-.+\.mjs$/.test(f) && f.includes(filter)).sort()

if (!files.length) {
  console.error(`没有匹配的 check 脚本（filter=${filter || '空'}）`)
  process.exit(1)
}

function runOne(file) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, ['--experimental-strip-types', path.join(SCRIPTS, file)], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    child.stderr.on('data', (d) => {
      out += d
    })
    child.on('error', (e) => resolve({ file, ok: false, ms: Date.now() - started, out: String(e) }))
    child.on('close', (code) => resolve({ file, ok: code === 0, ms: Date.now() - started, out }))
  })
}

const startedAll = Date.now()
let next = 0
let failed = 0
const results = []
const workers = Array.from({ length: Math.min(jobs, files.length) }, async () => {
  for (;;) {
    const i = next++
    if (i >= files.length) return
    const r = await runOne(files[i])
    results[i] = r
    const tag = r.ok ? 'PASS' : 'FAIL'
    console.log(`${tag}  ${r.file.padEnd(32)} ${String(r.ms).padStart(5)}ms`)
    if (!r.ok) {
      failed++
      console.log(r.out.trim().split('\n').slice(-25).join('\n'))
    }
  }
})
await Promise.all(workers)

const totalMs = Date.now() - startedAll
console.log(`\n检查完成：${files.length} 项，失败 ${failed} 项，总耗时 ${(totalMs / 1000).toFixed(1)}s（并发 ${jobs}）`)
process.exit(failed ? 1 : 0)
