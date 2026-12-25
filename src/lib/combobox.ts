/**
 * Combobox 键盘模型纯逻辑（不开浏览器、零 DOM 依赖）
 *
 * 覆盖：建议列表的键盘导航（上下/环绕）、Enter/Tab 取值、Esc 分层关闭。
 */

export interface ComboboxState {
  /** 是否展开 */
  expanded: boolean
  /** 当前高亮索引（-1 = 无高亮） */
  activeIndex: number
  /** 建议条目数 */
  itemCount: number
}

export type ComboboxAction =
  | { type: 'arrowDown' }
  | { type: 'arrowUp' }
  | { type: 'enter' }
  | { type: 'tab' }
  | { type: 'escape' }
  | { type: 'select'; index: number }

export interface ComboboxResult {
  /** 新状态 */
  state: ComboboxState
  /** 是否应关闭下拉 */
  close: boolean
  /** 是否应接受（应用）当前高亮值 */
  accept: boolean
  /** 应用的索引（accept=true 时有效） */
  acceptIndex: number
}

/**
 * 处理 combobox 键盘动作。
 * - ArrowDown/ArrowUp：高亮下移/上移（环绕）
 * - Enter/Tab：接受当前高亮值
 * - Escape：关闭下拉（第一层），已关闭时返回 close=true 供调用方决定是否清空
 */
export function handleComboboxKey(state: ComboboxState, action: ComboboxAction): ComboboxResult {
  const { expanded, activeIndex, itemCount } = state

  switch (action.type) {
    case 'arrowDown': {
      if (!expanded || itemCount === 0) return { state, close: false, accept: false, acceptIndex: -1 }
      const next = activeIndex < itemCount - 1 ? activeIndex + 1 : 0
      return { state: { ...state, activeIndex: next }, close: false, accept: false, acceptIndex: -1 }
    }
    case 'arrowUp': {
      if (!expanded || itemCount === 0) return { state, close: false, accept: false, acceptIndex: -1 }
      const next = activeIndex > 0 ? activeIndex - 1 : itemCount - 1
      return { state: { ...state, activeIndex: next }, close: false, accept: false, acceptIndex: -1 }
    }
    case 'enter': {
      if (!expanded || activeIndex < 0 || activeIndex >= itemCount) {
        return { state: { ...state, expanded: false }, close: true, accept: false, acceptIndex: -1 }
      }
      return { state: { ...state, expanded: false }, close: true, accept: true, acceptIndex: activeIndex }
    }
    case 'tab': {
      if (expanded && activeIndex >= 0 && activeIndex < itemCount) {
        return { state: { ...state, expanded: false }, close: true, accept: true, acceptIndex: activeIndex }
      }
      return { state: { ...state, expanded: false }, close: true, accept: false, acceptIndex: -1 }
    }
    case 'escape': {
      if (expanded)
        return { state: { ...state, expanded: false, activeIndex: -1 }, close: true, accept: false, acceptIndex: -1 }
      return { state, close: true, accept: false, acceptIndex: -1 }
    }
    case 'select': {
      if (action.index < 0 || action.index >= itemCount) return { state, close: false, accept: false, acceptIndex: -1 }
      return {
        state: { ...state, expanded: false, activeIndex: action.index },
        close: true,
        accept: true,
        acceptIndex: action.index,
      }
    }
    default:
      return { state, close: false, accept: false, acceptIndex: -1 }
  }
}

/** 生成 listbox 选项的 aria-id */
export function comboboxOptionId(prefix: string, index: number): string {
  return `${prefix}-opt-${index}`
}
