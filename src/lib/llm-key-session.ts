/**
 * 浏览器 / 非 Windows 桌面：LLM API Key 的会话内存兜底。
 *
 * 这些环境没有 Rust 安全凭据库（HAS_SECRET_VAULT=false），按 C2 安全边界：
 *   - 不写 IndexedDB / localStorage / 导出包，刷新或关闭页面即丢失；
 *   - 只保留与当前 LLM baseUrl 来源匹配的一条；
 *   - 切换接口地址时由调用方清除，避免把旧密钥带到新主机。
 *
 * 桌面 Tauri + Windows 下不走这里，密钥由 Rust vault（llm:api-key）保管。
 */

let session: { origin: string; value: string } | null = null

export function setLlmSessionKey(origin: string, value: string): void {
  session = origin && value ? { origin, value } : null
}

export function getLlmSessionKey(origin: string): string | undefined {
  return session && origin && session.origin === origin ? session.value : undefined
}

/** 清除会话密钥；传 origin 时仅清除匹配来源的条目 */
export function clearLlmSessionKey(origin?: string): void {
  if (!origin || session?.origin === origin) session = null
}
