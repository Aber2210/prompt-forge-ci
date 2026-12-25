/**
 * 列表键盘导航纯逻辑（不开浏览器、零 DOM 依赖）
 *
 * 覆盖：焦点移动（↑↓/Home/End/PageUp/Down）、网格布局列感知、
 *      Shift 范围扩选、分页步长。
 * 供 PromptList / 任何虚拟滚动列表复用。
 */

export type NavKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End' | 'PageUp' | 'PageDown'

export interface NavOptions {
  /** 网格列数（卡片视图 > 1，列表视图 = 1），默认 1 */
  columns?: number
  /** 首尾是否环绕，默认 false（钳制到边界） */
  wrap?: boolean
  /** 分页步长（PageUp/PageDown 移动的行数），默认 10 */
  pageSize?: number
}

/**
 * 计算按键后的新焦点索引。
 * - ↑↓ 按行移动（网格下一行跨 columns 列）
 * - ←→ 按列移动（单列布局时 ←→ 无效果）
 * - Home/End 跳首尾
 * - PageUp/PageDown 跳 pageSize 行
 * 越界钳制到 [0, count-1]；wrap=true 时首尾环绕。
 */
export function nextIndex(cur: number, key: NavKey, count: number, opts?: NavOptions): number {
  if (count <= 0) return 0
  const cols = Math.max(1, opts?.columns ?? 1)
  const pageSize = Math.max(1, opts?.pageSize ?? 10)
  const wrap = opts?.wrap ?? false

  let next = cur
  switch (key) {
    case 'ArrowUp':
      next = cur - cols
      if (!wrap && next < 0) return cur // 已在首行，原地不动
      break
    case 'ArrowDown':
      next = cur + cols
      if (!wrap && next >= count) return cur // 已在末行，原地不动
      break
    case 'ArrowLeft':
      next = cur - 1
      break
    case 'ArrowRight':
      next = cur + 1
      break
    case 'Home':
      return 0
    case 'End':
      return count - 1
    case 'PageUp':
      next = cur - pageSize * cols
      break
    case 'PageDown':
      next = cur + pageSize * cols
      break
  }

  if (wrap) {
    // 环绕：负数从尾部接，超界从头部接
    return ((next % count) + count) % count
  }
  return Math.max(0, Math.min(count - 1, next))
}

/**
 * Shift+方向键扩选：返回应选中的范围 [start, end]（含两端）。
 * 锚点固定不变，焦点移动后取 min/max。
 */
export function extendRange(
  anchor: number,
  cur: number,
  key: NavKey,
  count: number,
  opts?: NavOptions,
): { start: number; end: number } {
  const next = nextIndex(cur, key, count, opts)
  return {
    start: Math.min(anchor, next),
    end: Math.max(anchor, next),
  }
}

/** PageUp/PageDown 的行步长（可直接传给 nextIndex 的 pageSize） */
export function pageStep(visibleRows: number): number {
  return Math.max(1, visibleRows - 1) // 留一行上下文，不整页跳空
}
