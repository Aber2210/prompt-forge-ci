/**
 * Prompt 类型元数据与实体类型守卫。
 * 从 types.ts 拆出：types.ts 只保留数据模型，类型常量/提示/守卫按 UI 与同步校验共享。
 */
import type { Group, Prompt, PromptType, Source, Tag } from './types.ts'
import { getLang, translate, type I18nKey } from './i18n.ts'

export const PROMPT_TYPES: { value: PromptType; label: string; icon: string; color: string }[] = [
  { value: 'text', label: '文本', icon: 'Type', color: '#6366f1' },
  { value: 'chat', label: '对话', icon: 'MessagesSquare', color: '#0ea5e9' },
  { value: 'image', label: '图像', icon: 'Image', color: '#ec4899' },
  { value: 'video', label: '视频', icon: 'Video', color: '#a855f7' },
  { value: 'audio', label: '音频', icon: 'AudioLines', color: '#14b8a6' },
  { value: 'structured', label: '结构化', icon: 'Braces', color: '#f59e0b' },
  { value: 'code', label: '代码', icon: 'Code2', color: '#22c55e' },
  { value: 'agent', label: '智能体', icon: 'Bot', color: '#ef4444' },
]

export const TYPE_MAP: Record<PromptType, { label: string; color: string }> = PROMPT_TYPES.reduce(
  (acc, t) => ({ ...acc, [t.value]: { label: t.label, color: t.color } }),
  {} as Record<PromptType, { label: string; color: string }>,
)

/**
 * 各类型的常用生成参数提示。
 *
 * 只作为输入引导，不校验、不落库、不绑定厂商：不同模型（Sora / Kling / Runway、
 * ElevenLabs / MiniMax…）参数名差异很大，写死字段反而会过时。用户仍可自由增减。
 * 文本 / 对话没有条目——它们的可调项已经在正文与消息编辑器里。
 */
export const PARAM_HINTS: Partial<Record<PromptType, string>> = {
  image: 'steps / cfg / size / seed',
  video: 'duration / aspect / fps / motion',
  audio: 'voice / speed / format',
  structured: 'schema / strict',
  code: 'language / temperature',
  agent: 'tools / temperature / max_steps',
}

const TYPE_LABEL_KEYS: Record<PromptType, I18nKey> = {
  text: 'types.text',
  chat: 'types.chat',
  image: 'types.image',
  video: 'types.video',
  audio: 'types.audio',
  structured: 'types.structured',
  code: 'types.code',
  agent: 'types.agent',
}

const PARAM_HINT_KEYS: Partial<Record<PromptType, I18nKey>> = {
  image: 'paramHints.image',
  video: 'paramHints.video',
  audio: 'paramHints.audio',
  structured: 'paramHints.structured',
  code: 'paramHints.code',
  agent: 'paramHints.agent',
}

/** 当前界面语言下的 Prompt 类型展示标签（无效类型回退为「文本」标签） */
export function promptTypeLabel(type: PromptType): string {
  return translate(getLang(), TYPE_LABEL_KEYS[type] ?? TYPE_LABEL_KEYS.text)
}

/** 当前界面语言下的类型参数提示；文本/对话无提示返回 undefined */
export function paramHint(type: PromptType): string | undefined {
  const hint = PARAM_HINTS[type]
  if (!hint) return undefined
  const key = PARAM_HINT_KEYS[type]
  return key ? translate(getLang(), key) : hint
}

/* ---------------- 类型守卫（消除 as unknown as / as Prompt 逃逸） ---------------- */

export function isPrompt(x: unknown): x is Prompt {
  return !!x && typeof x === 'object' && 'id' in x && 'title' in x && 'content' in x
}

export function isGroup(x: unknown): x is Group {
  return !!x && typeof x === 'object' && 'id' in x && 'name' in x
}

export function isTag(x: unknown): x is Tag {
  return !!x && typeof x === 'object' && 'id' in x && 'name' in x && 'color' in x
}

export function isSource(x: unknown): x is Source {
  return !!x && typeof x === 'object' && 'id' in x && 'name' in x && 'format' in x
}
