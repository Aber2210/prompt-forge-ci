/**
 * 搜索与关联推荐共用的文本/分词口径：
 * 两端使用同一份提示词文本构造与 tokenizer，避免「搜索能搜到但关联分数不同源」。
 */
import type { Prompt } from './types.ts'
import { pipelineText } from './pipeline.ts'
import { tokenize } from './search-query.ts'

/** 提示词正文文本（chat 类型取多轮消息拼接，其余取 content） */
export function promptBodyText(p: Prompt): string {
  return p.type === 'chat' && p.messages?.length ? p.messages.map((m) => m.content).join('\n') : (p.content ?? '')
}

/** 与搜索索引一致的文本：标题 + 描述 + 正文（含结构化 pipeline 文本） */
export function promptSearchText(p: Prompt): string {
  return `${p.title ?? ''}\n${p.description ?? ''}\n${promptBodyText(p)}\n${pipelineText(p.pipeline)}`
}

/** 统一分词集合（复用搜索查询 tokenizer） */
export function tokenSet(text: string): Set<string> {
  return new Set(tokenize(text))
}
