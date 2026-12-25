/**
 * UI 写库边界断言（自动纳入 npm run check）：D-02。
 *
 * UI 层（src/components 与 src/App.tsx）只能通过领域动作（src/lib/actions.ts 等）写库/写设置，
 * 不允许直接 db.*.put/bulkPut/delete/update/clear、db.transaction 或 setSetting。
 * 读取（db.*.toArray / get / getSetting / useLiveQuery）不在限制范围。
 *
 * 用法：npm run check（自动发现）
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createChecker } from './_harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { check, summary } = createChecker()

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

const files = [...walk(path.join(ROOT, 'src/components')), path.join(ROOT, 'src/App.tsx')]
const PATTERNS = [
  /\bdb\.[A-Za-z0-9_]+\.(put|bulkPut|add|bulkAdd|delete|bulkDelete|update|clear)\s*\(/,
  /\bdb\.transaction\s*\(/,
  /\bsetSetting\s*\(/,
]
const violations = []
for (const f of files) {
  const rel = path.relative(ROOT, f).replace(/\\/g, '/')
  readFileSync(f, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      const t = line.trim()
      if (t.startsWith('//') || t.startsWith('*')) return
      if (PATTERNS.some((re) => re.test(t))) violations.push(`${rel}:${i + 1}  ${t.slice(0, 100)}`)
    })
}

for (const v of violations) check(`UI 直接写库 ${v}`, false)
if (!violations.length) check('UI 层无直接写库/写设置（全部经领域动作）', true)

summary({
  render: ({ total }) =>
    violations.length
      ? `发现 ${total} 处 UI 绕过领域动作直接写库（请收到 src/lib/*-actions.ts）`
      : `UI 写库边界通过：扫描 ${files.length} 个文件，0 处直接写库`,
})
