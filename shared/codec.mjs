/**
 * 浏览器端（TS/Vite）与 ComfyUI 桥接（Node .mjs）共用的纯编解码函数。
 * 保持纯 JS、零依赖，便于两侧直接 import；类型声明见 codec.d.mts。
 */

/** FNV-1a 32 位无符号哈希 */
export function fnv1a32(value) {
  let h = 2166136261
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** 解析 base64 形式的 data URL；非字符串或不匹配返回 null */
export function parseBase64DataUrl(value) {
  if (typeof value !== 'string') return null
  const m = value.match(/^data:([^;,]*);base64,(.+)$/s)
  if (!m) return null
  return { mime: m[1], base64: m[2] }
}
