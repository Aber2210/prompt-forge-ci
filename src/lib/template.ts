/**
 * 变量占位符渲染共享内核（renderPrompt / renderTemplate / countVariableOccurrences 共用）。
 * 统一支持 `{{name}}` 与 `{name}` 两种写法，变量值里的 `$&`/`$1` 不被 replace 解释。
 */

export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 变量占位符正则（全局；双/单括号一趟交替，避免二次命中插入值） */
export function variableRegex(name: string): RegExp {
  const escaped = escapeRe(name)
  return new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}|\\{\\s*${escaped}\\s*\\}`, 'g')
}

export interface TemplateEntry {
  name: string
  value?: string
}

/** 填值渲染：未填（空/全空白/缺键）保留占位符；已填按字面量替换 */
export function renderTemplateEntries(text: string, entries: TemplateEntry[]): string {
  let out = text
  for (const { name, value } of entries) {
    const raw = value ?? ''
    const val = raw.trim() ? raw : `{{${name}}}`
    out = out.replace(variableRegex(name), () => val)
  }
  return out
}
