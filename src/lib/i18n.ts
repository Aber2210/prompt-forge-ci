/**
 * i18n 运行时（零新依赖；纯逻辑 + 本地订阅，不含 React）。
 *
 * - 语言：'zh' | 'en'，默认 'zh'；持久化到 localStorage `pf:lang`（不进入同步/备份，清空数据不清语言）。
 * - 读取：localStorage 不可用/抛错/值为非法语言时回退 'zh'（同一环境内若写也失败则用内存值兜底）。
 * - 写入：仅接受 'zh' / 'en'，非法参数忽略且不触发通知；相同语言不重复通知（dedup）。
 * - DOM：有 document 时同步 `document.documentElement.lang`（'zh-CN' / 'en'）。
 * - 通知：模块内订阅集合（供 useSyncExternalStore）+ window 自定义事件 `pf:langchange`。
 * - 字典：zh 为权威键集合；en 缺键时回退 zh，仍缺则返回 key 本身。插值 `{name}` 缺参时保留占位符。
 */
import { DICTS, type I18nKey, type Lang } from './i18n-dict.ts'

export type { I18nKey, Lang } from './i18n-dict.ts'

/** localStorage 键名（与其它 pf:* UI 偏好一致） */
export const LANG_KEY = 'pf:lang'

/** 语言切换事件名（window 上派发，detail 为新语言） */
const LANG_EVENT = 'pf:langchange'

export type I18nParams = Record<string, string | number>

export type TFunction = (key: I18nKey, params?: I18nParams) => string

const listeners = new Set<() => void>()

/** localStorage 不可用（Node/SSR/隐私模式禁存储）时的内存兜底值 */
let memoryLang: Lang = 'zh'
let storageUnavailable = false

function isLang(v: unknown): v is Lang {
  return v === 'zh' || v === 'en'
}

function readStoredLang(): { ok: boolean; value: string | null } {
  try {
    if (typeof localStorage === 'undefined') return { ok: false, value: null }
    return { ok: true, value: localStorage.getItem(LANG_KEY) }
  } catch {
    return { ok: false, value: null }
  }
}

function writeStoredLang(lang: Lang): boolean {
  try {
    if (typeof localStorage === 'undefined') return false
    localStorage.setItem(LANG_KEY, lang)
    return true
  } catch {
    return false
  }
}

function applyDocumentLang(lang: Lang): Lang {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'
  }
  return lang
}

/** 当前语言；合法持久化值优先，否则回退 'zh'；无存储环境回退内存兜底值 */
export function getLang(): Lang {
  if (!storageUnavailable) {
    const stored = readStoredLang()
    if (stored.ok) return applyDocumentLang(isLang(stored.value) ? stored.value : 'zh')
    storageUnavailable = true
  }
  return applyDocumentLang(memoryLang)
}

/** 订阅语言变化（返回取消订阅函数；配合 useSyncExternalStore） */
export function subscribeLang(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 切换语言并持久化。非法值忽略（返回当前语言），相同语言去重不通知。
 * 返回生效后的语言。
 */
export function setLang(next: string): Lang {
  if (!isLang(next)) return getLang()
  const prev = getLang()
  memoryLang = next
  storageUnavailable = !writeStoredLang(next)
  applyDocumentLang(next)
  if (prev !== next) {
    for (const listener of [...listeners]) listener()
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent(LANG_EVENT, { detail: next }))
      } catch {
        /* 自定义事件派发失败不影响切换 */
      }
    }
  }
  return next
}

/**
 * 按指定语言翻译 key：
 * 1. 目标语言字典命中直接使用；
 * 2. 否则回退中文；中文也没有则返回 key 本身；
 * 3. params 存在时替换 `{name}`，缺失参数保留原占位符；重复占位符全部替换。
 */
export function translate(lang: Lang, key: I18nKey, params?: I18nParams): string {
  const dict = DICTS[lang] ?? DICTS.zh
  const template: string = dict[key] ?? DICTS.zh[key] ?? key
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name]
    return value === undefined ? match : String(value)
  })
}
