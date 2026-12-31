/**
 * 导入 / 备份包 / JSON 导出 Worker 任务协议与纯处理实现（DEV-14 / P-02）。
 *
 * 本模块不引用 `self`、`window`、`document` 或 DOM：既可在 `import-worker.ts` 的 Worker
 * 全局作用域执行，也可在主线程（无 Worker / Worker 基础设施异常回退）与 Vitest 中直接调用，
 * 保证「Worker 内执行」与「主线程回退」走的是同一份函数实现与同一套校验错误文案。
 */
import type { PromptVersion, RawPrompt, SourceFormat, SyncBundle } from './types.ts'
import { parsePromptsDetailedCore, type FieldMapping, type JsonlParseErrors } from './import-parsers.ts'
import { parseSyncBundleDetailed } from './sync-parse.ts'
import { parseExportedVersions } from './importdecision.ts'
import { buildJsonBundlePayload, type JsonBundleInput } from './json-bundle.ts'

export type WorkerTaskKind = 'import' | 'parseBundle' | 'jsonBundle'

export interface WorkerTaskRequest {
  id: number
  /** 省略时按历史导入任务处理，保持旧消息格式兼容 */
  kind?: WorkerTaskKind
  text?: string
  format?: SourceFormat
  fallbackName?: string
  bundleInput?: JsonBundleInput
}

export interface ParsedImportData {
  prompts: RawPrompt[]
  mapping: FieldMapping
  parseErrors?: JsonlParseErrors
}

export interface ParsedBundleData {
  bundle: SyncBundle
  versions?: PromptVersion[]
}

/** 统一备份文本解析：严格字段级校验 + contentHash 归一 + 可选版本历史（与历史 parseBackupBundle 完全一致） */
export function parseBackupText(json: string): ParsedBundleData {
  const { bundle, raw } = parseSyncBundleDetailed(json)
  const versions = Object.prototype.hasOwnProperty.call(raw, 'versions')
    ? parseExportedVersions(raw.versions, new Set(bundle.prompts.map((p) => p.id)))
    : undefined
  return { bundle, versions }
}

/** Worker onmessage 的唯一执行入口：导入解析 / 备份包解析 / 备份 JSON 序列化 */
export async function handleWorkerTask(msg: WorkerTaskRequest): Promise<unknown> {
  if (!msg.kind || msg.kind === 'import') {
    return parsePromptsDetailedCore(msg.text ?? '', msg.format ?? 'auto', msg.fallbackName)
  }
  if (msg.kind === 'parseBundle') {
    return parseBackupText(msg.text ?? '')
  }
  if (msg.kind === 'jsonBundle') {
    if (!msg.bundleInput) throw new Error('jsonBundle 任务缺少 bundleInput')
    return JSON.stringify(buildJsonBundlePayload(msg.bundleInput), null, 2)
  }
  throw new Error(`未知 Worker 任务类型：${String((msg as { kind?: unknown }).kind)}`)
}
