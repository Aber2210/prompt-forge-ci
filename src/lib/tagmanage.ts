/**
 * 标签管理纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 覆盖：合并计划（A→B）、重命名碰撞处理（同名自动合并）、孤儿标签检测、
 *      颜色归一化、标签数组去重/合并。
 *
 * 所有操作返回"计划"对象而非直接修改——调用方拿到计划后决定如何写库。
 */

/** 合并计划：把 sourceName 全部替换成 targetName */
export interface MergePlan {
  /** 需要更新的条目 id（tags 数组中含 sourceName 的） */
  promptIds: string[]
  /** 合并后各条目的新 tags 数组（已去重） */
  newTags: Map<string, string[]>
  /** source 标签实体是否应删除（合并后归入 target） */
  deleteSourceTag: boolean
  /** 合并涉及的条目总数 */
  affectedCount: number
}

/** 重命名结果 */
export interface RenameResult {
  /** 'rename' = 直接改名；'merge' = 目标名已存在，转为合并 */
  action: 'rename' | 'merge'
  /** action='merge' 时的合并计划 */
  mergePlan?: MergePlan
}

/** 孤儿标签 */
export interface OrphanTag {
  name: string
  id: string
  color: string
}

/* ---------------- 合并 ---------------- */

/**
 * 计算把 sourceName 合并到 targetName 的计划。
 * - prompts[i].tags 含 sourceName → 替换为 targetName（去重）
 * - sourceName === targetName 返回空计划
 */
export function planTagMerge(
  sourceName: string,
  targetName: string,
  prompts: { id: string; tags: string[] }[],
): MergePlan {
  const empty: MergePlan = { promptIds: [], newTags: new Map(), deleteSourceTag: false, affectedCount: 0 }
  if (!sourceName || !targetName || sourceName === targetName) return empty

  const promptIds: string[] = []
  const newTags = new Map<string, string[]>()

  for (const p of prompts) {
    const hasSource = p.tags.some((t) => t.trim().toLowerCase() === sourceName.trim().toLowerCase())
    if (!hasSource) continue
    const replaced = [
      ...new Set(p.tags.map((t) => (t.trim().toLowerCase() === sourceName.trim().toLowerCase() ? targetName : t))),
    ]
    promptIds.push(p.id)
    newTags.set(p.id, replaced)
  }

  return {
    promptIds,
    newTags,
    deleteSourceTag: true,
    affectedCount: promptIds.length,
  }
}

/* ---------------- 重命名碰撞 ---------------- */

/**
 * 重命名标签，处理目标名已存在的碰撞：
 * - 目标名不存在 → action='rename'
 * - 目标名已存在 → action='merge'，返回合并计划（旧名→新名）
 * - 旧名=新名 → action='rename'（无操作）
 */
export function renameWithCollision(
  oldName: string,
  newName: string,
  existingNames: string[],
  prompts: { id: string; tags: string[] }[],
): RenameResult {
  const clean = (newName ?? '').trim()
  if (!clean || !oldName) return { action: 'rename' }
  if (oldName === clean) return { action: 'rename' }
  if (!existingNames.includes(clean)) return { action: 'rename' }
  return { action: 'merge', mergePlan: planTagMerge(oldName, clean, prompts) }
}

/* ---------------- 孤儿标签 ---------------- */

/**
 * 找出不被任何条目引用的标签。
 * prompts 的 tags 是字符串数组（标签名）。
 */
export function findOrphanTags(
  tags: { id: string; name: string; color: string }[],
  prompts: { tags: string[] }[],
): OrphanTag[] {
  const used = new Set<string>()
  for (const p of prompts) for (const t of p.tags) used.add(t.trim().toLowerCase())
  return tags
    .filter((t) => !used.has(t.name.trim().toLowerCase()))
    .map((t) => ({ id: t.id, name: t.name, color: t.color }))
}

/* ---------------- 颜色归一化 ---------------- */

/** 预设色板（全项目唯一来源：标签（db 种子）、随机分配与安全面板共用） */
export const TAG_COLORS = [
  '#6366f1',
  '#0ea5e9',
  '#ec4899',
  '#a855f7',
  '#14b8a6',
  '#f59e0b',
  '#22c55e',
  '#ef4444',
] as const

/**
 * 归一化颜色值：
 * - 合法 #rgb / #rrggbb → 小写 #rrggbb
 * - 空/非法 → 从色板按 index 取（默认 0）
 */
export function normalizeColor(color: string | undefined, index = 0): string {
  const c = (color ?? '').trim()
  // #rgb → #rrggbb
  const short = /^#([0-9a-fA-F]{3})$/.exec(c)
  if (short) {
    const [r, g, b] = short[1]
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase()
  }
  const full = /^#([0-9a-fA-F]{6})$/.exec(c)
  if (full) return `#${full[1].toLowerCase()}`
  return TAG_COLORS[index % TAG_COLORS.length]
}

/* ---------------- 标签数组工具 ---------------- */

/** 去重保序 */
export function dedupeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.trim()).filter(Boolean))]
}

/** 合并两个标签数组（去重保序：a 的元素在前） */
export function mergeTagArrays(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b].map((t) => t.trim()).filter(Boolean))]
}

/** 从数组移除指定标签 */
export function removeTag(tags: string[], name: string): string[] {
  return tags.filter((t) => t !== name)
}
