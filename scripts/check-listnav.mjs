/**
 * 列表键盘导航回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：焦点移动（↑↓←→/Home/End/PageUp/Down）、网格列感知、
 *      越界钳制/环绕、Shift 扩选范围、分页步长。
 *
 * 用法：npm run check:listnav
 */
import { nextIndex, extendRange, pageStep } from '../src/lib/listnav.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n列表键盘导航断言\n')

/* ---------------- 基本移动（单列） ---------------- */
{
  check('↓ 下移 1', nextIndex(0, 'ArrowDown', 10) === 1)
  check('↑ 上移 1', nextIndex(5, 'ArrowUp', 10) === 4)
  check('↓ 末尾钳制', nextIndex(9, 'ArrowDown', 10) === 9)
  check('↑ 首位钳制', nextIndex(0, 'ArrowUp', 10) === 0)
  check('Home 跳首位', nextIndex(7, 'Home', 10) === 0)
  check('End 跳末位', nextIndex(3, 'End', 10) === 9)
  check('← 单列时减 1', nextIndex(5, 'ArrowLeft', 10) === 4)
  check('→ 单列时加 1', nextIndex(5, 'ArrowRight', 10) === 6)
}

/* ---------------- 网格布局（多列） ---------------- */
{
  // 3 列网格：0 1 2 / 3 4 5 / 6 7 8
  const cols = { columns: 3 }
  check('↓ 跨 3 列（下一行）', nextIndex(0, 'ArrowDown', 9, cols) === 3)
  check('↑ 跨 3 列（上一行）', nextIndex(7, 'ArrowUp', 9, cols) === 4)
  check('↓ 网格末行钳制', nextIndex(7, 'ArrowDown', 9, cols) === 7)
  check('↑ 网格首行钳制', nextIndex(1, 'ArrowUp', 9, cols) === 1)
  check('→ 网格内右移', nextIndex(0, 'ArrowRight', 9, cols) === 1)
  check('← 网格内左移', nextIndex(4, 'ArrowLeft', 9, cols) === 3)
  check('→ 网格行尾线性到下一行首', nextIndex(2, 'ArrowRight', 9, cols) === 3)
  check('← 网格行首线性到上一行尾', nextIndex(3, 'ArrowLeft', 9, cols) === 2)
  check('→ 末尾钳制', nextIndex(8, 'ArrowRight', 9, cols) === 8)
  check('Home 网格跳首位', nextIndex(8, 'Home', 9, cols) === 0)
  check('End 网格跳末位', nextIndex(0, 'End', 9, cols) === 8)
}

/* ---------------- PageUp / PageDown ---------------- */
{
  // 单列：pageSize=3 → 跳 3 行
  check('PageDown 跳 pageSize 行', nextIndex(0, 'PageDown', 20, { pageSize: 3 }) === 3)
  check('PageUp 跳 pageSize 行', nextIndex(10, 'PageUp', 20, { pageSize: 3 }) === 7)
  check('PageDown 越界钳制', nextIndex(18, 'PageDown', 20, { pageSize: 5 }) === 19)
  check('PageUp 越界钳制', nextIndex(2, 'PageUp', 20, { pageSize: 5 }) === 0)

  // 网格 3 列：pageSize=2 行 → 跳 6 个索引
  check('PageDown 网格跳 2 行', nextIndex(0, 'PageDown', 30, { columns: 3, pageSize: 2 }) === 6)
  check('PageUp 网格跳 2 行', nextIndex(12, 'PageUp', 30, { columns: 3, pageSize: 2 }) === 6)
}

/* ---------------- 环绕模式 ---------------- */
{
  const wrap = { wrap: true, columns: 1 }
  check('↓ 末尾环绕到首位', nextIndex(9, 'ArrowDown', 10, wrap) === 0)
  check('↑ 首位环绕到末位', nextIndex(0, 'ArrowUp', 10, wrap) === 9)
  check('End 不环绕（直接末位）', nextIndex(3, 'End', 10, wrap) === 9)
  check('Home 不环绕（直接首位）', nextIndex(3, 'Home', 10, wrap) === 0)
}

/* ---------------- 边界：空列表 / 单项 ---------------- */
{
  check('空列表返回 0', nextIndex(0, 'ArrowDown', 0) === 0)
  check('单项不动', nextIndex(0, 'ArrowDown', 1) === 0)
  check('单项 Home', nextIndex(0, 'Home', 1) === 0)
  check('单项 End', nextIndex(0, 'End', 1) === 0)
}

/* ---------------- Shift 扩选 ---------------- */
{
  // 锚点 3，焦点 6，按 ↓ 移到 7
  const r1 = extendRange(3, 6, 'ArrowDown', 10)
  check('扩选下移范围', r1.start === 3 && r1.end === 7, JSON.stringify(r1))

  // 锚点 5，焦点 2，按 ↑ 移到 1
  const r2 = extendRange(5, 2, 'ArrowUp', 10)
  check('扩选上移范围', r2.start === 1 && r2.end === 5, JSON.stringify(r2))

  // 锚点 3，焦点 3，按 ↓ → [3, 4]
  const r3 = extendRange(3, 3, 'ArrowDown', 10)
  check('扩选从锚点出发', r3.start === 3 && r3.end === 4, JSON.stringify(r3))

  // 扩选在边界不越界
  const r4 = extendRange(0, 0, 'ArrowUp', 10)
  check('扩选首部钳制', r4.start === 0 && r4.end === 0, JSON.stringify(r4))

  // 扩选对称性：从 a 到 b 与从 b 到 a 的范围一致（锚点不同时）
  const r5a = extendRange(2, 7, 'ArrowDown', 10)
  const r5b = extendRange(7, 2, 'ArrowUp', 10)
  check(
    '扩选范围对称',
    r5a.start === 2 && r5a.end === 8 && r5b.start === 1 && r5b.end === 7,
    `a=${JSON.stringify(r5a)} b=${JSON.stringify(r5b)}`,
  )
}

/* ---------------- pageStep ---------------- */
{
  check('pageStep 留一行上下文', pageStep(10) === 9)
  check('pageStep 最小为 1', pageStep(1) === 1)
  check('pageStep 空视口返回 1', pageStep(0) === 1)
  check('pageStep 大视口', pageStep(50) === 49)
}

summary()
