/**
 * 诊断日志收集（本地优先，不上传）。
 *
 * 捕获全局未处理异常与 Promise 拒绝，落盘 localStorage（`pf:diag`），
 * 供「导出诊断包」在出问题时把错误堆栈 + 版本 + 平台信息交给用户自行排查。
 * 与产品定位一致：不联网、不自动上报，用户主动导出，导出前脱敏。
 */
import { RUNTIME } from './platform.ts'

/** 版本号：构建期由 vite define 从 package.json 注入；Node 断言环境无注入时退回占位值 */
export const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev'

const KEY = 'pf:diag'
let globalHandlersInstalled = false
const MAX_ENTRIES = 200
const MAX_LEN = 2000

export interface DiagEntry {
  ts: number
  level: 'error' | 'warn' | 'info'
  msg: string
  stack?: string
}

function load(): DiagEntry[] {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((e): e is DiagEntry => !!e && typeof e === 'object' && typeof (e as DiagEntry).ts === 'number')
  } catch {
    return []
  }
}

function persist(list: DiagEntry[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX_ENTRIES)))
  } catch {
    // 配额满 / 隐私模式禁用 localStorage 时静默忽略，诊断日志失败不影响主功能
  }
}

/** 记录一条诊断日志（自动落盘，最多保留最近 MAX_ENTRIES 条） */
export function recordDiag(level: DiagEntry['level'], msg: unknown, stack?: string): void {
  const entry: DiagEntry = {
    ts: Date.now(),
    // 落盘前即脱敏：localStorage 里的 pf:diag 不应保存明文凭据（导出时仍会再次脱敏兜底）
    level,
    msg: redactSecrets(String(msg ?? '')).slice(0, MAX_LEN),
    stack: stack ? redactSecrets(stack).slice(0, MAX_LEN) : undefined,
  }
  persist([...load(), entry])
}

/** 良性取消类拒绝（用户取消请求/生成的 AbortError 等）：不弹全局错误 toast，也不落 error 诊断 */
export function isBenignRejection(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false
  const name = (reason as { name?: unknown }).name
  return name === 'AbortError' || name === 'GenerationCanceledError'
}

/** 安装全局异常捕获：uncaught error + unhandled promise rejection（幂等，重复调用不叠加监听） */
export function installGlobalHandlers(): void {
  if (globalHandlersInstalled) return
  globalHandlersInstalled = true
  window.addEventListener('error', (e) => {
    recordDiag('error', e.message || '未知错误', e.error instanceof Error ? e.error.stack : undefined)
  })
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason
    if (isBenignRejection(r)) return
    recordDiag('error', r instanceof Error ? r.message : String(r), r instanceof Error ? r.stack : undefined)
  })
}

/**
 * 脱敏：把常见的敏感字段值替换，避免凭据（密码 / Token / Authorization 头）
 * 随诊断包外流。
 *
 * 覆盖三类容易漏的形态：
 *   1. JSON 引号键（`"password": "x"`）——旧实现只认无引号键，JSON 日志全部漏过；
 *   2. URL userinfo（`https://user:pass@host`）；
 *   3. query 参数（`?token=…`）与独立出现的 `Bearer …` / `sk-…`。
 */
export function redactSecrets(s: string): string {
  return (
    s
      // URL userinfo：scheme://user:pass@host → scheme://[REDACTED]@host
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')
      // JSON 引号键（值可能是字符串或裸值）
      .replace(
        /("(?:password|passwd|pass|pwd|token|access_token|refresh_token|api_?key|secret|signature|sig|authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)"\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\s]+)/gi,
        '$1"[REDACTED]"',
      )
      // 头部类键：值到行尾（Bearer/Basic 中间有空格，不能只吃到第一个空白）
      .replace(
        /(\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*[:=]\s*)[^\r\n,}]+/gi,
        '$1[REDACTED]',
      )
      // 无引号键值对（\b 防止命中 bypass / compass 之类）
      .replace(
        /\b(password|passwd|pass|pwd|token|access_token|refresh_token|api_?key|secret|signature|sig)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;&}]+)/gi,
        '$1=[REDACTED]',
      )
      // query 参数
      .replace(
        /([?&](?:token|access_token|refresh_token|api_?key|key|secret|signature|sig|password|pwd)=)[^&#\s]+/gi,
        '$1[REDACTED]',
      )
      // 独立出现的常见 token 形态
      .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
      .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
  )
}

function platformInfo(): Record<string, unknown> {
  return {
    runtime: RUNTIME,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
    lang: typeof navigator !== 'undefined' ? navigator.language : 'unknown',
  }
}

/** 组装可导出的诊断报告（JSON 字符串，已脱敏） */
export function buildDiagnosticsReport(): string {
  return JSON.stringify(
    {
      app: 'PromptForge',
      version: APP_VERSION,
      generatedAt: new Date().toISOString(),
      platform: platformInfo(),
      entries: load().map((e) => ({
        ts: e.ts,
        level: e.level,
        msg: redactSecrets(e.msg),
        stack: e.stack ? redactSecrets(e.stack) : undefined,
      })),
    },
    null,
    2,
  )
}

/** 当前已记录的诊断条数（供入口展示「无记录」态） */
export function diagnosticCount(): number {
  return load().length
}
