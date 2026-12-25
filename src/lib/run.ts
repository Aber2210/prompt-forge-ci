/**
 * 变量试跑纯逻辑：
 * - collectRunFields：试跑字段 = 正文/消息里实际用到的 {{变量}}，元信息（label/required/默认值）取 prompt.variables；
 * - renderTemplate：填值渲染——**未填（空串）保留占位符**，不把变量名当值填进正文；
 *   替换用函数式 replace，值里带 `$&` 之类不会被 String.replace 当替换模式注入；
 * - renderRun：正文 / 负向 / 多轮消息一并渲染，并回报残留占位符。
 */
import type { PromptMessage, PromptVariable } from './types.ts'
// 带扩展名：Node --experimental-strip-types 直接跑断言时解析不了无扩展相对导入
import { extractVariables } from './utils.ts'
import { renderTemplateEntries } from './template.ts'

export interface RunField {
  name: string
  label: string
  required: boolean
  /** 来自 prompt.variables.value 的预填值（可为空） */
  defaultValue: string
}

export type RunValues = Record<string, string>

/** 试跑字段：以「实际出现在正文/负向/消息里的变量」为准，prompt.variables 提供元信息 */
export function collectRunFields(p: {
  content: string
  negative?: string
  variables?: PromptVariable[]
  messages?: Pick<PromptMessage, 'content'>[]
}): RunField[] {
  const text = [p.content, p.negative ?? '', ...(p.messages ?? []).map((m) => m.content)].join('\n')
  const found = extractVariables(text)
  const map = new Map((p.variables ?? []).map((v) => [v.name, v]))
  return found.map((f) => {
    const saved = map.get(f.name)
    return {
      name: f.name,
      label: (saved?.label || f.name).trim() || f.name,
      required: !!saved?.required,
      defaultValue: saved?.value ?? '',
    }
  })
}

/** 字段默认值合成初始值表 */
export function mergeRunValues(fields: RunField[], overrides?: RunValues): RunValues {
  const out: RunValues = {}
  for (const f of fields) out[f.name] = f.defaultValue
  if (overrides) for (const [k, v] of Object.entries(overrides)) out[k] = v
  return out
}

/** 必填且未填（空/全空白）的变量名 */
export function missingRequired(fields: RunField[], values: RunValues): string[] {
  return fields.filter((f) => f.required && !(values[f.name] ?? '').trim()).map((f) => f.name)
}

/**
 * 试跑填值渲染：未填（缺键或空串）保留 `{{name}}` 占位符——试跑要能看见哪里没填；
 * 已填变量按字面量替换（与 utils.renderPrompt 的保占位符语义一致，输入由 callers 归一）。
 */
export function renderTemplate(text: string, values: RunValues): string {
  return renderTemplateEntries(
    text,
    Object.entries(values).map(([name, value]) => ({ name, value })),
  )
}

export interface RunResult {
  text: string
  negative: string
  messages: { role: PromptMessage['role']; content: string }[]
  /** 渲染后仍残留占位符的变量名（未填或半填） */
  unfilled: string[]
}

export function renderRun(
  p: { content: string; negative?: string; messages?: Pick<PromptMessage, 'role' | 'content'>[] },
  values: RunValues,
): RunResult {
  const text = renderTemplate(p.content, values)
  const negative = p.negative ? renderTemplate(p.negative, values) : ''
  const messages = (p.messages ?? []).map((m) => ({ role: m.role, content: renderTemplate(m.content, values) }))
  const all = [text, negative, ...messages.map((m) => m.content)].join('\n')
  const unfilled = [...new Set(extractVariables(all).map((v) => v.name))]
  return { text, negative, messages, unfilled }
}
