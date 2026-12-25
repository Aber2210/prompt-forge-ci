/**
 * 焦点管理纯逻辑（不开浏览器、零 DOM 依赖）
 *
 * 覆盖：可聚焦元素筛选规则、Tab 环绕索引计算、焦点恢复目标选择。
 * 输入为元素特征描述（tagName/tabIndex/disabled 等），不依赖真实 DOM。
 */

/** 可聚焦元素的最小特征 */
export interface TabbableInfo {
  tagName: string
  tabIndex?: number
  disabled?: boolean
  hidden?: boolean
  /** inert 属性（原生不可聚焦） */
  inert?: boolean
}

/** 默认可聚焦的 HTML 标签 */
const FOCUSABLE_TAGS = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'details',
  'iframe',
  'object',
  'embed',
])

/**
 * 判断元素是否可聚焦（Tab 键能到达）。
 * 纯函数——只看标签特征，不查真实 DOM。
 */
export function isTabbable(el: TabbableInfo): boolean {
  if (el.disabled) return false
  if (el.hidden || el.inert) return false
  // 显式 tabIndex < 0 → 不可 Tab 到（但可编程聚焦）
  if (el.tabIndex !== undefined && el.tabIndex < 0) return false
  if (FOCUSABLE_TAGS.has(el.tagName.toLowerCase())) return true
  // 其他元素：tabIndex >= 0 也可聚焦（如 div[tabindex="0"]）
  return el.tabIndex !== undefined && el.tabIndex >= 0
}

/** 从元素列表中筛出可 Tab 到的元素（保持顺序，保留附加字段） */
export function tabbableIn<T extends TabbableInfo>(elements: T[]): T[] {
  return elements.filter(isTabbable)
}

/**
 * 计算 Tab 键按下后应聚焦的索引（环绕）。
 * @param list 可聚焦元素列表（有序）
 * @param current 当前聚焦索引（-1 表示无焦点）
 * @param shift 是否按住 Shift（反向）
 * @returns 下一个焦点索引；list 为空返回 -1
 */
export function nextFocusIndex(list: unknown[], current: number, shift: boolean): number {
  const n = list.length
  if (n === 0) return -1
  if (current < 0) return shift ? n - 1 : 0
  // 越界 current：正向→0（环绕），反向→n-1（从末尾之外回退到末尾）
  if (current >= n) return shift ? n - 1 : 0
  return shift ? (current - 1 + n) % n : (current + 1) % n
}
