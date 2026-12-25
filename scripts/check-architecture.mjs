/**
 * 架构边界断言（自动纳入 npm run check）：按「依赖方向清晰、无环」核查模块图。
 * 1. src 内相对导入不得成环（循环依赖说明职责边界/抽取位置有问题）；
 * 2. 领域层 src/lib 不得依赖 UI 层（src/components、src/App.tsx）；
 * 3. UI 组件不得反向依赖组装层 src/App.tsx。
 * 行数、函数长度不作为判定依据（只作为人工评审线索）。
 *
 * 用法：npm run check（自动发现）
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createChecker } from './_harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src')
const { check, summary } = createChecker()

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

const files = walk(SRC).map((f) => f.replace(/\\/g, '/'))
const fileSet = new Set(files)
const graph = new Map()
for (const f of files) {
  const text = readFileSync(f, 'utf8')
  const deps = new Set()
  for (const m of text.matchAll(/\b(?:from\s+|import\s+|import\(\s*)['"](\.[^'"]+)['"]/g)) {
    const spec = m[1].split('?')[0]
    const target = path.resolve(path.dirname(f), spec).replace(/\\/g, '/')
    if (fileSet.has(target)) deps.add(target)
  }
  graph.set(f, [...deps])
}

/* 1. 循环依赖检测 */
const cycles = []
const color = new Map()
const stack = []
function dfs(n) {
  color.set(n, 1)
  stack.push(n)
  for (const d of graph.get(n) ?? []) {
    if (color.get(d) === 1) {
      cycles.push([...stack.slice(stack.indexOf(d)), d])
    } else if (!color.get(d)) {
      dfs(d)
    }
  }
  stack.pop()
  color.set(n, 2)
}
for (const f of files) if (!color.get(f)) dfs(f)

const rel = (f) => path.relative(ROOT, f).replace(/\\/g, '/')
for (const c of cycles) check(`循环依赖 ${c.map(rel).join(' → ')}`, false)
if (!cycles.length) check('src 模块图无循环依赖', true)

/* 2. 层级依赖方向 */
const layerViolations = []
for (const f of files) {
  const r = rel(f)
  const isLib = r.startsWith('src/lib/')
  const isComponent = r.startsWith('src/components/')
  for (const d of graph.get(f) ?? []) {
    const dr = rel(d)
    if (isLib && (dr.startsWith('src/components/') || dr === 'src/App.tsx')) {
      layerViolations.push(`${r} → ${dr}（领域层不得依赖 UI 层）`)
    }
    if (isComponent && dr === 'src/App.tsx') {
      layerViolations.push(`${r} → ${dr}（组件不得依赖组装层）`)
    }
  }
}
for (const v of layerViolations) check(`依赖方向违规 ${v}`, false)
if (!layerViolations.length) check('依赖方向正确（lib 不依赖 UI，组件不依赖 App）', true)

/* 3. 组装层入口：barrel 门面只做再导出（不允许夹带业务状态） */
const barrels = ['src/lib/actions.ts', 'src/lib/sync.ts', 'src/lib/persistence.ts', 'src/components/Dialogs.tsx']
const barrelIssues = []
for (const b of barrels) {
  if (!existsSync(path.join(ROOT, b))) continue
  const text = readFileSync(path.join(ROOT, b), 'utf8')
  const code = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/export\s+(?:type\s+)?\{[^}]*\}(?:\s*from\s*['"][^'"]+['"])?/g, '')
    .trim()
  if (code) barrelIssues.push(`${b} 含非再导出代码`)
}
for (const v of barrelIssues) check(`门面文件不纯 ${v}`, false)
if (!barrelIssues.length) check(`门面文件均为纯再导出（${barrels.length} 个）`, true)

summary({
  render: ({ total }) =>
    cycles.length || layerViolations.length || barrelIssues.length
      ? `发现 ${total} 项架构边界问题（循环 ${cycles.length}、方向 ${layerViolations.length}、门面 ${barrelIssues.length}）`
      : `架构边界检查通过：${files.length} 个模块无循环依赖，依赖方向清晰，${barrels.length} 个门面均为纯再导出`,
})
