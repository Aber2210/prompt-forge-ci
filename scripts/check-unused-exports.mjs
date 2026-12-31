/**
 * 未用导出 / 生产不可达检查（自动纳入 npm run check）。
 *
 * 规则（TypeScript Program + TypeChecker 符号级解析，消除同名遮蔽与桶转发盲点）：
 * 1. 从生产入口 `src/main.tsx` 建立静态/动态 import 可达图；`src` 下不可达的代码模块判为「生产不可达模块」。
 * 2. 对可达模块中的运行时导出（function / const / let / var / class / enum），用 TypeChecker 解析符号身份并沿
 *    import/export 别名链（checker.getAliasedSymbol）归一到原始声明符号统计引用（M-074）：
 *    - 不同文件中的同名私有函数不再互相掩盖（如 merge.ts 私有 dedupeTags 不再掩盖 tagmanage.ts 导出 dedupeTags）；
 *    - 纯桶文件 import/export 说明符（`export { x } from ...`、`import { x } from ...`）不算生产使用，
 *      只有真实代码位置的标识符引用（调用、值使用、JSX、简写属性等）才计入 prodRefs。
 * 3. 若可达源码内零引用，但被 `scripts/` 脚本引用 → 判为「仅测试引用导出」；两处都没有 → 判为「零引用导出」。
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
const keyOf = (p) => path.resolve(p).replace(/\\/g, '/').toLowerCase()
const srcSet = new Set(allSrcFiles.map(keyOf))

const program = ts.createProgram({
  rootNames: allSrcFiles,
  options: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    jsx: ts.JsxEmit.ReactJSX,
    resolveJsonModule: true,
    noEmit: true,
    skipLibCheck: true,
  },
})
const checker = program.getTypeChecker()
const sfByKey = new Map()
for (const sf of program.getSourceFiles()) {
  if (sf.isDeclarationFile) continue
  sfByKey.set(keyOf(sf.fileName), sf)
}

function sfFor(f) {
  return sfByKey.get(keyOf(f))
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
    if (srcSet.has(keyOf(c)) && existsSync(c) && statSync(c).isFile()) return c
  }
  return null
}

/** 收集一个文件里的模块依赖（import / export from / 动态 import() / Worker URL） */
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
      specs.push(node.arguments[0].arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return specs
}

/* ---------- 1. 从 main.tsx 建立可达图 ---------- */
const entryFile = allSrcFiles.find((f) => keyOf(f) === keyOf(ENTRY)) ?? ENTRY
const reachableKeys = new Set()
const queue = [entryFile]
while (queue.length) {
  const f = queue.shift()
  const k = keyOf(f)
  if (reachableKeys.has(k) || !srcSet.has(k)) continue
  reachableKeys.add(k)
  const sf = sfFor(f)
  if (!sf) continue
  for (const spec of collectImports(sf)) {
    const target = resolveModule(f, spec)
    if (target && !reachableKeys.has(keyOf(target))) queue.push(target)
  }
}

const reachableFiles = allSrcFiles.filter((f) => reachableKeys.has(keyOf(f)))
const unreachable = allSrcFiles.filter((f) => !reachableKeys.has(keyOf(f)))

/* ---------- 2. 符号级导出与真实引用统计 ---------- */
const hasExport = (node) =>
  Array.isArray(node.modifiers) && node.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

function exportedRuntimeNameNodes(sf) {
  const out = []
  for (const st of sf.statements) {
    if (!hasExport(st) || ts.isExportDeclaration(st)) continue
    if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) continue // 默认导出经 import default/lazy 消费，非命名导出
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

const canonicalSymbol = (sym) => {
  let s = sym
  if (s && s.flags & ts.SymbolFlags.Alias) {
    try {
      s = checker.getAliasedSymbol(s)
    } catch {
      /* 保留原符号 */
    }
  }
  return s
}

const isPlumbingIdentifier = (node) => {
  const p = node.parent
  if (!p) return false
  if (
    ts.isImportSpecifier(p) ||
    ts.isImportClause(p) ||
    ts.isNamespaceImport(p) ||
    ts.isExportSpecifier(p) ||
    ts.isExportAssignment(p)
  ) {
    return true
  }
  // 声明位置（局部变量/参数/函数声明名等）不是引用
  if (
    (ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isClassDeclaration(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isBindingElement(p)) &&
    p.name === node
  ) {
    return true
  }
  // 属性访问 `ns.foo` / `m.foo` 的 foo 由 TypeChecker 解析到模块导出符号，必须计入（不能跳过 PropertyAccessExpression）
  if (ts.isPropertyAssignment(p) && p.name === node) return true
  if ((ts.isPropertySignature(p) || ts.isPropertyDeclaration(p)) && p.name === node) return true
  return false
}

const refCountBySymbol = new Map()
for (const f of reachableFiles) {
  const sf = sfFor(f)
  if (!sf) continue
  const visit = (node) => {
    if (ts.isIdentifier(node) && !isPlumbingIdentifier(node)) {
      // 简写属性 `{ foo }` 的 getSymbolAtLocation 返回对象属性符号，须用 getShorthandAssignmentValueSymbol 取底层变量符号
      const rawSym = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node)
      const sym = canonicalSymbol(rawSym)
      if (sym) refCountBySymbol.set(sym, (refCountBySymbol.get(sym) ?? 0) + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

/* ---------- 3. 测试脚本引用（仅用于区分「仅测试引用」与「零引用」） ---------- */
const scriptFiles = await walk(path.join(ROOT, 'scripts'), [], SCRIPT_EXT)
const scriptTexts = await Promise.all(scriptFiles.map((f) => readFile(f, 'utf8')))

const dead = []
const testOnly = []
const checkedExports = { count: 0 }

for (const f of reachableFiles) {
  const sf = sfFor(f)
  if (!sf) continue
  const exported = exportedRuntimeNameNodes(sf)
  for (const nameNode of exported) {
    checkedExports.count++
    const sym = canonicalSymbol(checker.getSymbolAtLocation(nameNode))
    const prodRefs = sym ? (refCountBySymbol.get(sym) ?? 0) : 0
    // 自身声明处的标识符不计入（父节点为 VariableDeclaration/FunctionDeclaration 已被 isPlumbingIdentifier 排除）
    if (prodRefs > 0) continue
    const line = sf.getLineAndCharacterOfPosition(nameNode.getStart(sf)).line + 1
    const name = nameNode.text
    const word = new RegExp(`(?<![\\w$])${name.replace(/\\$/g, '\\\\$')}(?![\\w$])`)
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
  check(`生产可达模块 ${reachableFiles.length} 个、运行时导出 ${checkedExports.count} 个全部有生产引用`, true)
  summary({
    render: () =>
      `未用导出检查通过（符号级）：可达模块 ${reachableFiles.length}/${allSrcFiles.length}，运行时导出 ${checkedExports.count} 个`,
  })
}
