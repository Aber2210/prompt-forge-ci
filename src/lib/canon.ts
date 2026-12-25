/**
 * 规范化 JSON 序列化（纯函数，零依赖）
 *
 * 问题：JSON.stringify 对键插入顺序敏感——同一数据在不同代码路径构造
 * （createPrompt 固定字段序 vs 展开序 vs 导入器产出）会产生不同序列化结果，
 * 导致 updatedAt 并列时报假冲突、isDraftDirty 误判脏、planSnapshot 误判变更。
 *
 * 解法：canonicalJson 递归按键名排序后序列化，保证同数据 → 同字符串。
 */

/** 规范化 JSON 序列化：对象键按字母序排列，数组保持顺序 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

/** 递归排序对象键（数组顺序不变，原始值直接返回） */
function sortValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortValue)
  const obj = value as Record<string, unknown>
  // 用 null 原型 + defineProperty 写键：普通 {} 在遇到 `__proto__` 键时会触发
  // Object.prototype 的访问器，把原型改写而非写入自有属性，导致该键被 JSON.stringify 丢掉、
  // canonicalEqual 误判两段含 __proto__ 键的数据相等。
  const sorted: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(obj).sort()) {
    Object.defineProperty(sorted, key, {
      value: sortValue(obj[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return sorted
}

/**
 * 规范化相等比较：两边 canonicalJson 相同 → true。
 * 替换所有 `JSON.stringify(a) !== JSON.stringify(b)` 的相等判断。
 */
export function canonicalEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b)
}
