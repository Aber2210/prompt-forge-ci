/**
 * 导入路径规范检查（自动纳入 npm run check）。
 *
 * 规则：`src/**\/*.{ts,tsx}` 的相对导入（import / export from / 动态 import()）必须带显式扩展名
 * （.ts/.tsx/.css/.json 等），且目标文件存在。
 * 目的：Vite 与 tsconfig(bundler) 两种写法都认，但 Node `--experimental-strip-types` 只能解析显式 .ts，
 * 统一后任意 lib 模块都能被 Node/测试脚本直接加载；顺带拦截拼错路径。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createChecker } from './_harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src')

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

const RE = /\b(?:from\s+|import\s+|import\(\s*)(['"])(\.\.?\/[^'"]*)\1/g
const missingExt = []
const notFound = []
let count = 0

for (const file of walk(SRC)) {
  const text = readFileSync(file, 'utf8')
  const rel = path.relative(ROOT, file).replace(/\\/g, '/')
  for (const m of text.matchAll(RE)) {
    const spec = m[2].split('?')[0]
    const line = text.slice(0, m.index).split('\n').length
    count++
    if (!/\.[A-Za-z0-9]+$/.test(spec)) {
      missingExt.push(`${rel}:${line}  ${spec}`)
      continue
    }
    const target = path.resolve(path.dirname(file), spec)
    if (!existsSync(target)) notFound.push(`${rel}:${line}  ${spec}`)
  }
}

const { check, summary } = createChecker()

for (const v of missingExt) check(`相对导入缺少扩展名 ${v}`, false)
for (const v of notFound) check(`相对导入目标不存在 ${v}`, false)

if (missingExt.length || notFound.length) {
  summary({
    render: ({ total }) =>
      `发现 ${total} 个相对导入不规范（缺扩展名 ${missingExt.length}、目标不存在 ${notFound.length}）`,
  })
} else {
  check('目标文件全部存在', true)
  summary({ render: () => `导入路径规范通过：${count} 条相对导入均带显式扩展名且可解析` })
}
