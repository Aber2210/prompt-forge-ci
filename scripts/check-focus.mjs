/**
 * 焦点管理与 Combobox 键盘模型回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：可聚焦元素筛选、Tab 环绕、combobox 键盘导航。
 *
 * 用法：npm run check:focus
 */
import { isTabbable, tabbableIn, nextFocusIndex } from '../src/lib/focus.ts'
import { handleComboboxKey, comboboxOptionId } from '../src/lib/combobox.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n焦点管理与 Combobox 断言\n')

/* ---------------- isTabbable ---------------- */
{
  check('button 可聚焦', isTabbable({ tagName: 'button' }) === true)
  check('input 可聚焦', isTabbable({ tagName: 'input' }) === true)
  check('a 可聚焦', isTabbable({ tagName: 'a' }) === true)
  check('textarea 可聚焦', isTabbable({ tagName: 'textarea' }) === true)
  check('div 默认不可聚焦', isTabbable({ tagName: 'div' }) === false)
  check('div[tabindex=0] 可聚焦', isTabbable({ tagName: 'div', tabIndex: 0 }) === true)
  check('div[tabindex=-1] 不可 Tab', isTabbable({ tagName: 'div', tabIndex: -1 }) === false)
  check('button[disabled] 不可聚焦', isTabbable({ tagName: 'button', disabled: true }) === false)
  check('input[disabled] 不可聚焦', isTabbable({ tagName: 'input', disabled: true }) === false)
  check('hidden 不可聚焦', isTabbable({ tagName: 'button', hidden: true }) === false)
  check('inert 不可聚焦', isTabbable({ tagName: 'button', inert: true }) === false)
  check('span[tabindex=1] 可聚焦', isTabbable({ tagName: 'span', tabIndex: 1 }) === true)
  check('大小写不敏感', isTabbable({ tagName: 'BUTTON' }) === true)
}

/* ---------------- tabbableIn ---------------- */
{
  const els = [
    { tagName: 'div' },
    { tagName: 'button' },
    { tagName: 'input', disabled: true },
    { tagName: 'a' },
    { tagName: 'div', tabIndex: 0 },
    { tagName: 'span' },
  ]
  const tabbable = tabbableIn(els)
  check('筛选出 3 个', tabbable.length === 3, String(tabbable.length))
  check('顺序保持', tabbable[0].tagName === 'button' && tabbable[1].tagName === 'a' && tabbable[2].tagName === 'div')
  check('空列表', tabbableIn([]).length === 0)
  check('全不可聚焦', tabbableIn([{ tagName: 'div' }, { tagName: 'span' }]).length === 0)
}

/* ---------------- nextFocusIndex ---------------- */
{
  const list = ['a', 'b', 'c', 'd']
  check('正向第一个', nextFocusIndex(list, -1, false) === 0)
  check('反向第一个', nextFocusIndex(list, -1, true) === 3)
  check('正向中间', nextFocusIndex(list, 1, false) === 2)
  check('反向中间', nextFocusIndex(list, 1, true) === 0)
  check('正向末尾环绕', nextFocusIndex(list, 3, false) === 0)
  check('反向开头环绕', nextFocusIndex(list, 0, true) === 3)
  check('空列表', nextFocusIndex([], 0, false) === -1)
  check('单元素环绕', nextFocusIndex(['x'], 0, false) === 0)
  check('单元素反向环绕', nextFocusIndex(['x'], 0, true) === 0)
  check('current 越界正向', nextFocusIndex(list, 99, false) === 0)
  check('current 越界反向', nextFocusIndex(list, 99, true) === 3)
}

/* ---------------- combobox 键盘模型 ---------------- */
{
  const S = { expanded: true, activeIndex: -1, itemCount: 3 }

  // ArrowDown
  const r1 = handleComboboxKey(S, { type: 'arrowDown' })
  check('ArrowDown 无高亮→0', r1.state.activeIndex === 0 && !r1.accept)
  const r2 = handleComboboxKey({ ...S, activeIndex: 2 }, { type: 'arrowDown' })
  check('ArrowDown 末尾环绕→0', r2.state.activeIndex === 0)
  const r3 = handleComboboxKey({ ...S, activeIndex: 1 }, { type: 'arrowDown' })
  check('ArrowDown 中间→2', r3.state.activeIndex === 2)

  // ArrowUp
  const r4 = handleComboboxKey({ ...S, activeIndex: 0 }, { type: 'arrowUp' })
  check('ArrowUp 首位环绕→末尾', r4.state.activeIndex === 2)
  const r5 = handleComboboxKey({ ...S, activeIndex: 2 }, { type: 'arrowUp' })
  check('ArrowUp 中间→1', r5.state.activeIndex === 1)
  const r6 = handleComboboxKey(S, { type: 'arrowUp' })
  check('ArrowUp 无高亮→末尾', r6.state.activeIndex === 2)

  // Enter
  const r7 = handleComboboxKey({ ...S, activeIndex: 1 }, { type: 'enter' })
  check('Enter 有高亮→accept', r7.accept === true && r7.acceptIndex === 1 && r7.close === true)
  const r8 = handleComboboxKey(S, { type: 'enter' })
  check('Enter 无高亮→close 不 accept', r8.accept === false && r8.close === true)

  // Tab
  const r9 = handleComboboxKey({ ...S, activeIndex: 0 }, { type: 'tab' })
  check('Tab 有高亮→accept', r9.accept === true && r9.acceptIndex === 0)
  const r10 = handleComboboxKey(S, { type: 'tab' })
  check('Tab 无高亮→close 不 accept', r10.accept === false)

  // Escape
  const r11 = handleComboboxKey(S, { type: 'escape' })
  check('Escape 展开→关闭', r11.close === true && r11.state.expanded === false)
  const r12 = handleComboboxKey({ ...S, expanded: false }, { type: 'escape' })
  check('Escape 已关闭→仍 close', r12.close === true)

  // select
  const r13 = handleComboboxKey(S, { type: 'select', index: 2 })
  check('select 有效→accept', r13.accept === true && r13.acceptIndex === 2)
  const r14 = handleComboboxKey(S, { type: 'select', index: 99 })
  check('select 越界→拒绝', r14.accept === false)
  const r15 = handleComboboxKey(S, { type: 'select', index: -1 })
  check('select 负数→拒绝', r15.accept === false)

  // 折叠状态下的导航
  const r16 = handleComboboxKey({ ...S, expanded: false }, { type: 'arrowDown' })
  check('折叠时 ArrowDown 无效', r16.state.activeIndex === -1)

  // 0 条建议
  const r17 = handleComboboxKey({ expanded: true, activeIndex: -1, itemCount: 0 }, { type: 'arrowDown' })
  check('0 条建议 ArrowDown 无效', r17.state.activeIndex === -1)
}

/* ---------------- comboboxOptionId ---------------- */
{
  check('option id 格式', comboboxOptionId('sug', 0) === 'sug-opt-0')
  check('option id 索引', comboboxOptionId('sug', 5) === 'sug-opt-5')
}

summary()
