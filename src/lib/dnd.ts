/**
 * 拖拽与排序纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 覆盖：拖拽载荷序列化 / 解析 / 类型校验、分组重排计划、通用数组移动。
 *
 * 拖拽载荷不走 localStorage（陈旧残留隐患），改走 dataTransfer 自定义 MIME 类型。
 */

/** 拖拽数据的 MIME 类型 */
export const DND_MIME = 'application/x-pf-prompt-ids'

/** 序列化拖拽载荷（条目 id 数组） */
export function serializeDragPayload(ids: string[]): string {
  return JSON.stringify(ids.filter(Boolean))
}

/**
 * 解析拖拽载荷。返回 id 数组；非法/空 → []。
 * 传入 dataTransfer.types 列表做类型校验——外部拖文件/文本不应命中。
 */
export function parseDragPayload(raw: string | null | undefined, types?: readonly string[]): string[] {
  if (types && !types.includes(DND_MIME)) return []
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr.filter((x): x is string => typeof x === 'string' && x.length > 0)
  } catch {
    return []
  }
}

/* ---------------- 通用数组移动（排序复用） ---------------- */

/**
 * 把 items 中 id 为 itemId 的元素移到 toIndex（0-based）。
 * 越界自动 clamp；id 不存在返回原数组；不可变。
 */
export function moveById<T extends { id: string }>(items: T[], itemId: string, toIndex: number): T[] {
  const from = items.findIndex((x) => x.id === itemId)
  if (from < 0) return items
  const clamped = Math.max(0, Math.min(items.length - 1, toIndex))
  if (from === clamped) return items
  const next = [...items]
  const [item] = next.splice(from, 1)
  next.splice(clamped, 0, item)
  return next
}

/** 上移一位（到顶不动） */
export function moveUp<T extends { id: string }>(items: T[], itemId: string): T[] {
  const from = items.findIndex((x) => x.id === itemId)
  if (from <= 0) return items
  return moveById(items, itemId, from - 1)
}

/** 下移一位（到底不动） */
export function moveDown<T extends { id: string }>(items: T[], itemId: string): T[] {
  const from = items.findIndex((x) => x.id === itemId)
  if (from < 0 || from >= items.length - 1) return items
  return moveById(items, itemId, from + 1)
}

/* ---------------- 分组重排计划 ---------------- */

export interface ReorderPlan {
  /** 重排后的 id 顺序 */
  order: string[]
  /** 是否有变化 */
  changed: boolean
}

/**
 * 计算把 itemId 移到 toIndex 后的兄弟顺序。
 * siblings 是同一层级的有序 id 列表。
 */
export function planReorder(siblings: string[], itemId: string, toIndex: number): ReorderPlan {
  const from = siblings.indexOf(itemId)
  if (from < 0) return { order: [...siblings], changed: false }
  const clamped = Math.max(0, Math.min(siblings.length - 1, toIndex))
  if (from === clamped) return { order: [...siblings], changed: false }
  const next = [...siblings]
  const [item] = next.splice(from, 1)
  next.splice(clamped, 0, item)
  return { order: next, changed: true }
}
