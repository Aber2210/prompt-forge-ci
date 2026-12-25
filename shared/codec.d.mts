/** FNV-1a 32 位无符号哈希 */
export function fnv1a32(value: string): number
/** 解析 base64 形式的 data URL；非字符串或不匹配返回 null */
export function parseBase64DataUrl(value: unknown): { mime: string; base64: string } | null
