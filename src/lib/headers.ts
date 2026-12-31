/**
 * 自定义请求头 JSON 统一校验与解析（M-099：WebDAV、链接导入与凭据库三处共用同一规则）。
 * 零依赖模块：不引入 webdav/importers/secret-vault 以免循环依赖。
 */

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/
const MAX_CUSTOM_HEADERS = 64

/** 校验自定义请求头 JSON：返回错误文本或 null（合法）。 */
export function validateCustomHeaders(raw: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return '自定义请求头不是合法 JSON'
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '自定义请求头不是合法 JSON 对象'
  const entries = Object.entries(parsed as Record<string, unknown>)
  if (entries.length > MAX_CUSTOM_HEADERS) return '自定义请求头数量过多'
  for (const [k, v] of entries) {
    if (!HEADER_NAME_RE.test(k) || /^(__proto__|constructor|prototype)$/i.test(k)) {
      return `自定义请求头名称非法：${k}`
    }
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      return `自定义请求头值必须是字符串/数字/布尔：${k}`
    }
    if (/[\r\n]/.test(String(v))) return `自定义请求头值非法：${k}`
  }
  return null
}

/** 解析并规范化自定义请求头为字符串表；不合法时抛出带中文原因的 Error。 */
export function parseCustomHeaders(raw: string): Record<string, string> {
  const err = validateCustomHeaders(raw)
  if (err) throw new Error(err)
  const parsed = JSON.parse(raw) as Record<string, string | number | boolean>
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (Object.prototype.hasOwnProperty.call(parsed, k)) out[k] = String(v)
  }
  return out
}
