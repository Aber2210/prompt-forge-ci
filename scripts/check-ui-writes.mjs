/**
 * UI 写库边界断言（AST 版，自动纳入 npm run check）：D-02 / DEV-17 / QA-17。
 *
 * UI 层（src/components、src/App.tsx，并扩展覆盖 src/hooks）只能通过领域动作（src/lib/*-actions.ts 等）
 * 写库/写设置，不允许直接调用 db.<table>.put/bulkPut/add/...、db.transaction 或 setSetting（含表变量别名与解构别名）。
 * 基于 TypeScript AST 解析，不受跨行链式换行或字符串/注释伪代码影响；读取（toArray/get/getSetting/useLiveQuery）放行。
 *
 * 同时导出纯函数 `findUiWrites(sourceText, fileName)` 与 `collectUiTargetFiles(rootDir)` 供单测反例验证。
 * 用法：npm run check（自动发现）/ node scripts/check-ui-writes.mjs
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { createChecker } from './_harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const TABLES = new Set([
  'prompts',
  'groups',
  'tags',
  'sources',
  'versions',
  'settings',
  'tombstones',
  'projects',
  'shots',
  'assets',
  'runs',
  'projectVersions',
  'plans',
])
const WRITE_METHODS = new Set(['put', 'bulkPut', 'add', 'bulkAdd', 'delete', 'bulkDelete', 'update', 'clear'])

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walkFiles(p, out)
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** UI 边界扫描目标：src/components 全部 ts/tsx、src/App.tsx、src/hooks 全部 ts/tsx（排序稳定） */
export function collectUiTargetFiles(rootDir = ROOT) {
  const list = [
    ...walkFiles(path.join(rootDir, 'src/components')),
    path.join(rootDir, 'src/App.tsx'),
    ...walkFiles(path.join(rootDir, 'src/hooks')),
  ]
  return [...new Set(list.map((p) => path.resolve(p)))].sort()
}

function propNameText(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text
  return null
}

/** 收集文件内 db 标识符别名、setSetting 别名与「表对象」局部变量/解构别名（不动点迭代解析链式别名） */
function collectBindings(sf) {
  const dbNames = new Set(['db'])
  const settingNames = new Set(['setSetting'])
  const txNames = new Set()
  const tableVars = new Map()
  const declarations = []
  const imports = []

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      declarations.push(node)
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
      declarations.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  for (const imp of imports) {
    const spec = imp.moduleSpecifier.text
    if (!/(^|\/)db(?:\.ts)?$/.test(spec)) continue
    const clause = imp.importClause
    if (!clause || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue
    for (const el of clause.namedBindings.elements) {
      const imported = el.propertyName ? el.propertyName.text : el.name.text
      if (imported === 'db') dbNames.add(el.name.text)
      if (imported === 'setSetting') settingNames.add(el.name.text)
    }
  }

  const initTableName = (init) => {
    if (!init) return null
    if (ts.isPropertyAccessExpression(init) && ts.isIdentifier(init.expression) && dbNames.has(init.expression.text)) {
      return TABLES.has(init.name.text) ? init.name.text : null
    }
    if (
      ts.isElementAccessExpression(init) &&
      ts.isIdentifier(init.expression) &&
      dbNames.has(init.expression.text) &&
      init.argumentExpression &&
      ts.isStringLiteral(init.argumentExpression) &&
      TABLES.has(init.argumentExpression.text)
    ) {
      return init.argumentExpression.text
    }
    return null
  }

  let changed = true
  for (let iter = 0; iter < 5 && changed; iter++) {
    changed = false
    for (const d of declarations) {
      if (ts.isIdentifier(d.name)) {
        const local = d.name.text
        const init = d.initializer
        if (init && ts.isIdentifier(init) && dbNames.has(init.text) && !dbNames.has(local)) {
          dbNames.add(local)
          changed = true
        }
        if (init && ts.isIdentifier(init) && settingNames.has(init.text) && !settingNames.has(local)) {
          settingNames.add(local)
          changed = true
        }
        const tn = initTableName(init)
        if (tn && !tableVars.has(local)) {
          tableVars.set(local, tn)
          changed = true
        } else if (init && ts.isIdentifier(init) && tableVars.has(init.text) && !tableVars.has(local)) {
          tableVars.set(local, tableVars.get(init.text))
          changed = true
        } else if (
          init &&
          ts.isPropertyAccessExpression(init) &&
          ts.isIdentifier(init.expression) &&
          dbNames.has(init.expression.text) &&
          init.name.text === 'transaction' &&
          !txNames.has(local)
        ) {
          txNames.add(local)
          changed = true
        }
      } else if (
        d.name &&
        ts.isObjectBindingPattern(d.name) &&
        d.initializer &&
        ts.isIdentifier(d.initializer) &&
        dbNames.has(d.initializer.text)
      ) {
        for (const el of d.name.elements) {
          if (!ts.isIdentifier(el.name)) continue
          const prop = el.propertyName ? propNameText(el.propertyName) : el.name.text
          if (prop && TABLES.has(prop) && !tableVars.has(el.name.text)) {
            tableVars.set(el.name.text, prop)
            changed = true
          }
        }
      }
    }
  }

  return { dbNames, settingNames, txNames, tableVars }
}

/**
 * 在源码文本中查找 UI 直接写库/写设置调用，返回 `{ line, text, kind }[]`：
 * kind ∈ 'table-write' | 'transaction' | 'setting'。
 * 不依赖正则匹配单行，跨行属性链、`const t = db.prompts` 别名、`const { prompts: t } = db` 解构均可识别。
 */
export function findUiWrites(sourceText, fileName = 'input.tsx') {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true, kind)
  const { dbNames, settingNames, txNames, tableVars } = collectBindings(sf)
  const lines = sourceText.split(/\r?\n/)

  const isTableExpr = (expr) => {
    if (ts.isIdentifier(expr) && tableVars.has(expr.text)) return true
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && dbNames.has(expr.expression.text)) {
      return TABLES.has(expr.name.text)
    }
    if (
      ts.isElementAccessExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      dbNames.has(expr.expression.text) &&
      ts.isStringLiteral(expr.argumentExpression) &&
      TABLES.has(expr.argumentExpression.text)
    ) {
      return true
    }
    return false
  }

  const out = []
  const seen = new Set()
  const pushNode = (node, vkind) => {
    const pos = node.getStart(sf)
    if (seen.has(pos)) return
    seen.add(pos)
    const line = sf.getLineAndCharacterOfPosition(pos).line + 1
    out.push({ line, text: (lines[line - 1] || '').trim().slice(0, 120), kind: vkind })
  }

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isPropertyAccessExpression(callee)) {
        const m = callee.name.text
        if (WRITE_METHODS.has(m) && isTableExpr(callee.expression)) pushNode(node, 'table-write')
        if (m === 'transaction' && ts.isIdentifier(callee.expression) && dbNames.has(callee.expression.text)) {
          pushNode(node, 'transaction')
        }
      } else if (ts.isIdentifier(callee)) {
        if (settingNames.has(callee.text)) pushNode(node, 'setting')
        if (txNames.has(callee.text)) pushNode(node, 'transaction')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out.sort((a, b) => a.line - b.line)
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const { check, summary } = createChecker()
  const files = collectUiTargetFiles(ROOT)
  const violations = []
  for (const f of files) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/')
    for (const v of findUiWrites(readFileSync(f, 'utf8'), f)) {
      violations.push(`${rel}:${v.line} [${v.kind}] ${v.text}`)
    }
  }

  for (const v of violations) check(`UI 直接写库 ${v}`, false)
  if (!violations.length) check('UI/hooks 层无直接写库/写设置（AST 校验，全部经领域动作）', true)

  summary({
    render: ({ total }) =>
      violations.length
        ? `发现 ${total} 处 UI/hooks 绕过领域动作直接写库（请收到 src/lib/*-actions.ts）`
        : `UI 写库边界通过（AST）：扫描 ${files.length} 个文件（components/hooks/App），0 处直接写库`,
  })
}
