/**
 * 未用导出 / 生产不可达检查（自动纳入 npm run check）。
 *
 * 规则（使用 TypeScript Compiler API 解析 AST，不再对整份文本做正则匹配，避免注释/字符串误计）：
 * 1. 从生产入口 `src/main.tsx` 建立静态/动态 import 可达图；`src` 下不可达的代码模块判为「生产不可达模块」。
 * 2. 对可达模块中的运行时导出（function / const / let / var / class / enum），统计在可达模块中的真实标识符引用
 *    （排除声明名、属性访问名、字符串/注释）。
 * 3. 若可达源码内零引用，但被 `scripts/` 测试脚本引用 → 判为「仅测试引用导出」；两处都没有 → 判为「零引用导出」。
 *    仅类型导出（interface / type）不检查——它们常被推导类型引用。
 */
import { readdir, readFile } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { createChecker } from './_harness.mjs'
import ts from 'typescript'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src')
const ENTRY = path.join(SRC, 'main.tsx')
const CODE_EXT = /\.(ts|tsx)$/
const SCRIPT_EXT = /\.(mjs|js)$/
const SKIP_DIRS = ['node_modules', '.git', 'dist', 'target', '.audit']

async function walk(dir, out = [], ext = CODE_EXT) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.includes(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) await walk(p, out, ext)
    else if (ext.test(e.name)) out.push(p)
  }
  return out
}

const allSrcFiles = (await walk(SRC)).filter((f) => !f.endsWith('.d.ts'))
const srcSet = new Set(allSrcFiles)

const textCache = new Map()
async function readText(f) {
  if (!textCache.has(f)) textCache.set(f, await readFile(f, 'utf8'))
  return textCache.get(f)
}

const astCache = new Map()
async function parse(f) {
  if (!astCache.has(f)) {
    const text = await readText(f)
    astCache.set(
      f,
      ts.createSourceFile(
        f,
        text,
        ts.ScriptTarget.Latest,
        true,
        f.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      ),
    )
  }
  return astCache.get(f)
}

/** 解析相对模块说明符到 src 下的真实 .ts/.tsx 文件 */
function resolveModule(fromFile, spec) {
  if (!spec.startsWith('.')) return null
  const base = path.resolve(path.dirname(fromFile), spec)
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ]
  for (const c of candidates) {
    if (srcSet.has(c) && existsSync(c) && statSync(c).isFile()) return c
  }
  return null
}

/** 收集一个文件里的模块依赖（import / export from / 动态 import()） */
function collectImports(sf) {
  const specs = []
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier
      if (spec && ts.isStringLiteral(spec)) specs.push(spec.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text)
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Worker' &&
      node.arguments &&
      node.arguments.length > 0 &&
      ts.isNewExpression(node.arguments[0]) &&
      ts.isIdentifier(node.arguments[0].expression) &&
      node.arguments[0].expression.text === 'URL' &&
      node.arguments[0].arguments &&
      node.arguments[0].arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0].arguments[0])
    ) {
      // new Worker(new URL('./import-worker.ts', import.meta.url), ...) 也是生产可达入口
      specs.push(node.arguments[0].arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return specs
}

/* ---------- 1. 从 main.tsx 建立可达图 ---------- */
const reachable = new Set()
const queue = [ENTRY]
while (queue.length) {
  const f = queue.shift()
  if (reachable.has(f) || !srcSet.has(f)) continue
  reachable.add(f)
  const sf = await parse(f)
  for (const spec of collectImports(sf)) {
    const target = resolveModule(f, spec)
    if (target && !reachable.has(target)) queue.push(target)
  }
}

const unreachable = allSrcFiles.filter((f) => !reachable.has(f))

/* ---------- 2. 收集运行时导出声明名 ---------- */
const hasExport = (node) =>
  Array.isArray(node.modifiers) && node.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

function exportedRuntimeNames(sf) {
  const out = []
  for (const st of sf.statements) {
    if (!hasExport(st)) continue
    if (ts.isFunctionDeclaration(st) && st.name) out.push(st.name)
    else if (ts.isClassDeclaration(st) && st.name) out.push(st.name)
    else if (ts.isEnumDeclaration(st) && st.name) out.push(st.name)
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) out.push(d.name)
      }
    }
  }
  return out
}

/** 文件内所有「真实标识符引用」计数（排除声明名与属性名） */
function countReferences(sf, exportedNameNodes) {
  const counts = new Map()
  const skip = (node) => {
    const p = node.parent
    if (!p) return false
    // obj.name / a?.name 中的 name 不是变量引用
    if (ts.isPropertyAccessExpression(p) && p.name === node) return true
    if (ts.isPropertyAssignment(p) && p.name === node) return true
    if ((ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isMethodSignature(p)) && p.name === node)
      return true
    return false
  }
  const visit = (node) => {
    if (ts.isIdentifier(node) && !exportedNameNodes.has(node) && !skip(node)) {
      counts.set(node.text, (counts.get(node.text) ?? 0) + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return counts
}

const allRefs = new Map() // name -> Map<file, count> (reachable files)
for (const f of reachable) {
  const sf = await parse(f)
  const exportedNodes = new Set()
  for (const id of exportedRuntimeNames(sf)) exportedNodes.add(id)
  const counts = countReferences(sf, exportedNodes)
  for (const [name, n] of counts) {
    if (!allRefs.has(name)) allRefs.set(name, new Map())
    allRefs.get(name).set(f, n)
  }
}

/* ---------- 3. 测试脚本引用（仅用于区分「仅测试引用」与「零引用」） ---------- */
const scriptFiles = await walk(path.join(ROOT, 'scripts'), [], SCRIPT_EXT)
const scriptTexts = await Promise.all(scriptFiles.map((f) => readFile(f, 'utf8')))

const dead = []
const testOnly = []
const checkedExports = { count: 0 }

for (const f of reachable) {
  const sf = await parse(f)
  const exported = exportedRuntimeNames(sf)
  if (!exported.length) continue
  for (const nameNode of exported) {
    const name = nameNode.text
    checkedExports.count++
    // 声明名本身已在 countReferences 中排除；同文件内其他引用与其它可达文件引用都算生产使用
    let prodRefs = 0
    for (const n of (allRefs.get(name) ?? new Map()).values()) prodRefs += n
    if (prodRefs > 0) continue
    const line = sf.getLineAndCharacterOfPosition(nameNode.getStart(sf)).line + 1
    const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`)
    const usedByScripts = scriptTexts.some((t) => word.test(t))
    const rel = path.relative(ROOT, f).replace(/\\/g, '/')
    if (usedByScripts) testOnly.push(`${rel}:${line}  ${name}`)
    else dead.push(`${rel}:${line}  ${name}`)
  }
}

const { check, summary } = createChecker()

for (const m of unreachable) check(`生产不可达模块 ${path.relative(ROOT, m).replace(/\\/g, '/')}`, false)
for (const d of testOnly) check(`仅测试引用导出 ${d}`, false)
for (const d of dead) check(`零引用导出 ${d}`, false)

if (unreachable.length || testOnly.length || dead.length) {
  summary({
    render: ({ total }) =>
      `发现 ${total} 项未用/不可达（不可达模块 ${unreachable.length}、仅测试引用 ${testOnly.length}、零引用 ${dead.length}）`,
  })
} else {
  check(`生产可达模块 ${reachable.size} 个、运行时导出 ${checkedExports.count} 个全部有生产引用`, true)
  summary({
    render: () =>
      `未用导出检查通过（AST）：可达模块 ${reachable.size}/${allSrcFiles.length}，运行时导出 ${checkedExports.count} 个`,
  })
}
