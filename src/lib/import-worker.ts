/**
 * 导入文本解析 Worker（P-02）：把 20MB 级 JSON/YAML/CSV/Markdown 解析移出主线程。
 * 只调用 import-parsers.ts 的纯解析实现，结果与字段映射经结构化克隆一次性回传。
 */
import { parsePromptsDetailedCore } from './import-parsers.ts'
import type { RawPrompt, SourceFormat } from './types.ts'

interface ParseRequest {
  id: number
  text: string
  format: SourceFormat
  fallbackName?: string
}
interface ParseReply {
  id: number
  ok: boolean
  result?: { prompts: RawPrompt[]; mapping: { target: string; source: string }[] }
  error?: string
}

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<ParseRequest>) => void) | null
  postMessage: (msg: ParseReply) => void
}

ctx.onmessage = async (e: MessageEvent<ParseRequest>) => {
  const { id, text, format, fallbackName } = e.data
  try {
    const result = await parsePromptsDetailedCore(text, format, fallbackName)
    ctx.postMessage({ id, ok: true, result })
  } catch (err) {
    ctx.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}
