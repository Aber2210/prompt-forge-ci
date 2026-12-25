/**
 * 无障碍语义静态扫描断言（不开浏览器、零运行时依赖）
 *
 * 1. 语义组件（ui.tsx / Sidebar.tsx）的 ARIA 角色与键盘处理存在；
 * 2. 扫描 src/components 下全部 .tsx：
 *    - 每个 <IconButton> 开标签必须具备 title 或 aria-label（可读名称）；
 *    - 每个带 role="dialog" 的元素必须带 aria-label 或 aria-labelledby。
 *
 * 用法：npm run check:a11y
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const ui = readFileSync(join(root, 'src/components/ui.tsx'), 'utf-8')
const sidebar = readFileSync(join(root, 'src/components/Sidebar.tsx'), 'utf-8')

console.log('\n无障碍语义静态扫描\n')

/* ---------- Checkbox ---------- */
check('Checkbox role="checkbox"', ui.includes('role="checkbox"'))
check('Checkbox aria-checked', ui.includes('aria-checked'))

/* ---------- Tabs ---------- */
check('Tabs role="tablist"', ui.includes('role="tablist"'))
check('Tabs role="tab"', ui.includes('role="tab"'))
check('Tabs aria-selected', ui.includes('aria-selected'))
check('Tabs ArrowRight/ArrowLeft', ui.includes('ArrowRight') && ui.includes('ArrowLeft'))
check('Tabs 方向键移动焦点', ui.includes('tabRefs.current') && ui.includes('.focus()'))

/* ---------- Progress ---------- */
check('Progress role="progressbar"', ui.includes('role="progressbar"'))
check('Progress aria-valuenow', ui.includes('aria-valuenow'))
check('Progress aria-valuemin', ui.includes('aria-valuemin'))
check('Progress aria-valuemax', ui.includes('aria-valuemax'))

/* ---------- StarRating ---------- */
check('StarRating role="radiogroup"', ui.includes('role="radiogroup"'))
check('StarRating role="radio"', ui.includes('role="radio"'))

/* ---------- Modal/Drawer ---------- */
check('Modal role="dialog"', ui.includes('role="dialog"'))
check('Modal aria-modal', ui.includes('aria-modal'))
check('Modal aria-labelledby', ui.includes('aria-labelledby'))
check('Drawer aria-label', ui.includes('aria-label={label}'))

/* ---------- Toast ---------- */
check('Toast aria-live', ui.includes('aria-live'))
check('Toast role="status"', ui.includes('role="status"'))

/* ---------- Sidebar keyboard rows ---------- */
check('Sidebar GroupNode role="button"', sidebar.includes('role="button"'))
check('Sidebar onKeyDown Enter/Space', sidebar.includes('onKeyDown'))
check('Sidebar tabIndex', sidebar.includes('tabIndex'))

/* ---------- 全组件扫描：可读名称 ---------- */
function walkTsx(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walkTsx(p, out)
    else if (name.endsWith('.tsx')) out.push(p)
  }
  return out
}

/** 提取所有开标签原文（`<Tag ...>` / `<Tag ... />`），跳过字符串与 {} 嵌套内的 `>` */
function openingTags(text, tagPattern) {
  const out = []
  const re = new RegExp(`<${tagPattern}(?=[\\s/>])`, 'g')
  let m
  while ((m = re.exec(text))) {
    let i = m.index + m[0].length
    let depth = 0
    let quote = null
    for (; i < text.length; i++) {
      const ch = text[i]
      if (quote) {
        if (ch === quote && text[i - 1] !== '\\') quote = null
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch
        continue
      }
      if (ch === '{') depth++
      else if (ch === '}') depth--
      else if (ch === '>' && depth === 0) {
        out.push({ tag: text.slice(m.index, i + 1), index: m.index })
        i++
        break
      }
    }
    re.lastIndex = i
  }
  return out
}

const files = walkTsx(join(root, 'src/components'))
const iconButtonViolations = []
const dialogViolations = []
const namedIconButtons = { count: 0 }

for (const f of files) {
  const text = readFileSync(f, 'utf-8')
  const rel = relative(root, f).replace(/\\/g, '/')
  const lineOf = (idx) => text.slice(0, idx).split('\n').length
  for (const { tag, index } of openingTags(text, 'IconButton')) {
    namedIconButtons.count++
    if (!/\b(title|aria-label|aria-labelledby)=/.test(tag)) {
      iconButtonViolations.push(`${rel}:${lineOf(index)}`)
    }
  }
  for (const { tag, index } of openingTags(text, '[A-Za-z][A-Za-z0-9.]*')) {
    if (!tag.includes('role="dialog"')) continue
    if (!/\b(aria-label|aria-labelledby)=/.test(tag)) dialogViolations.push(`${rel}:${lineOf(index)}`)
  }
}

check(
  `全部 IconButton 具备可读名称（扫描 ${namedIconButtons.count} 处）`,
  iconButtonViolations.length === 0,
  iconButtonViolations.join(', '),
)
check(`全部 role="dialog" 具备 aria-label/labelledby`, dialogViolations.length === 0, dialogViolations.join(', '))

summary()
