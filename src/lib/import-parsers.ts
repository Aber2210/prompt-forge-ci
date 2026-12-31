/**
 * 导入文本解析器（纯逻辑：无网络/DOM 依赖，可由主线程与 Web Worker 共用）。
 *
 * 从 importers.ts 拆出（P-02）：importers.ts 负责网络/文件入口与 Worker 调度，
 * 本文件负责格式识别与 JSON/JSONL/CSV/YAML/Markdown 解析。
 * 解析运行在 import-worker.ts（大文本不阻塞主线程）；Node 脚本/测试等无 Worker 环境走主线程同一实现。
 */
import type { PromptMessage, RawPrompt, SourceFormat } from './types.ts'
import { MAX_IMPORT_ITEMS } from './syncguard.ts'
import { objectToRaw } from './importer-fields.ts'

/* ---------------- 格式识别 ---------------- */

/**
 * 整段文本是否像 YAML：允许注释 / --- 文档分隔 / 缩进续行，
 * 其余每一行必须是 `key: value` 或 `- key: value` 这种结构，
 * 出现任何散文行就直接判否，避免把普通 markdown 误判成 yaml。
 */
function looksLikeYaml(t: string): boolean {
  let kv = 0
  for (const raw of t.split('\n')) {
    const l = raw.replace(/\s+$/, '')
    if (!l.trim()) continue
    if (/^[ \t]*#/.test(l)) continue
    if (/^---[ \t]*$/.test(l)) continue
    if (/^[ \t]*-[ \t]+\S/.test(l)) {
      kv++
      continue
    }
    if (/^[ \t]+\S/.test(l)) continue
    if (/^[^:\s][^:]*:(?:[ \t].*)?$/.test(l)) {
      kv++
      continue
    }
    return false
  }
  return kv > 0
}

export function detectFormat(text: string, hint?: SourceFormat, url?: string): SourceFormat {
  if (hint && hint !== 'auto') return hint
  const ext = (url ?? '')
    .split('?')[0]
    .match(/\.(\w+)$/)?.[1]
    ?.toLowerCase()
  if (ext === 'json') return 'json'
  if (ext === 'jsonl' || ext === 'ndjson') return 'jsonl'
  if (ext === 'csv' || ext === 'tsv') return 'csv'
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'yaml' || ext === 'yml') return 'yaml'

  const t = text.trim()
  if (!t) return 'json'
  if (t.startsWith('[') || t.startsWith('{')) {
    // JSONL：首行就是完整对象，且存在多行
    const firstLine = t.split('\n')[0]
    if (!t.startsWith('[') && firstLine.trimEnd().endsWith('}') && t.split('\n').length > 1) return 'jsonl'
    return 'json'
  }
  if (t.includes(',') && /\n/.test(t) && !t.startsWith('# ')) {
    const head = t.split('\n')[0]
    if (/title|prompt|act|name|content/i.test(head) && head.split(',').length >= 2) return 'csv'
  }
  // markdown：有标题，或「---frontmatter--- + 正文」结构
  if (/^#{1,6}\s/m.test(t)) return 'markdown'
  if (/^---[ \t]*\n[\s\S]*?\n---[ \t]*\n/.test(t)) return 'markdown'
  // yaml：整段都是键值结构（`- title: x` 序列或 `title: x` 映射）
  if (looksLikeYaml(t)) return 'yaml'
  return 'markdown'
}

/* ---------------- 各格式解析 ---------------- */

/** 浅层嵌套深度检查：深嵌套 JSON/YAML（如 [[[[...]]]]）会让 JSON.parse / js-yaml 递归爆栈。
 *  20MB 上限挡总量，这里挡单点深度；解析前先数连续开括号，超过上限直接拒收。 */
function assertShallowNesting(text: string, maxDepth = 1000): void {
  // 只统计字符串字面量之外的结构括号（M-059/F-19）：提示词正文里的 {{var}}、代码示例或未闭合括号示例
  // 都在 JSON 字符串内，不能被当成 JSON 嵌套层级。处理 \" 与 \\ 转义，支持双引号字符串。
  let depth = 0
  let max = 0
  let inStr = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === '[' || ch === '{') {
      depth++
      if (depth > max) {
        max = depth
        if (max > maxDepth) throw new Error(`数据嵌套过深（>${maxDepth} 层），已拒绝解析`)
      }
    } else if (ch === ']' || ch === '}') {
      depth = depth > 0 ? depth - 1 : 0
    }
  }
}

/* ---------------- 外部对话导出互操作（ChatGPT / Claude） ---------------- */

/**
 * ChatGPT `conversations.json`：顶层数组，元素 `{ title, create_time, update_time, mapping }`。
 * mapping 是节点树（`{ id, message, parent, children }`），存在重新生成分支，需要从根沿主链还原消息序列。
 * Claude 导出：`[{ uuid, name, chat_messages: [{ sender, text, created_at }] }]`（也兼容单个对象）。
 * 两类导出都归一成 chat 类型 RawPrompt；普通 RawPrompt 对象没有 `mapping` 节点树 / `chat_messages`，不会被误判。
 */
function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

interface ParsedConversation {
  title: string
  messages: PromptMessage[]
}

/** ChatGPT 节点 message.author.role：只保留 system/user/assistant（tool、function 等忽略） */
function chatGptRole(msg: Record<string, unknown>): PromptMessage['role'] | null {
  const author = isRecord(msg.author) ? msg.author : null
  const raw = author && typeof author.role === 'string' ? author.role : typeof msg.role === 'string' ? msg.role : ''
  const role = raw.trim().toLowerCase()
  return role === 'system' || role === 'user' || role === 'assistant' ? role : null
}

/** content.parts：字符串直接拼接，非字符串对象有 `.text` 取文本，其余忽略 */
function textFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return ''
  let out = ''
  for (const p of parts) {
    if (typeof p === 'string') out += p
    else if (isRecord(p) && typeof p.text === 'string') out += p.text
  }
  return out.trim()
}

/** ChatGPT content：仅文本类内容（text / multimodal_text / 无 content_type）；占位内容返回空串被跳过 */
function chatGptContent(msg: Record<string, unknown>): string {
  const content = msg.content
  if (typeof content === 'string') return content.trim()
  if (!isRecord(content)) return ''
  const ct = typeof content.content_type === 'string' ? content.content_type : ''
  if (ct && ct !== 'text' && ct !== 'multimodal_text') return ''
  return textFromParts(content.parts)
}

/**
 * 从 ChatGPT mapping 树选出主链：优先 root→叶子，按「有效消息条数」最多、其次节点数最多取胜；
 * children 缺失时由 parent 反推；未知引用忽略；成环由链内集合截断（迭代 DFS，避免递归爆栈）。
 */
function pickChatGptMainPath(mapping: Record<string, unknown>): Record<string, unknown>[] {
  const nodes = new Map<string, Record<string, unknown>>()
  for (const [id, node] of Object.entries(mapping)) if (isRecord(node)) nodes.set(id, node)
  if (!nodes.size) return []

  const childrenOf = new Map<string, string[]>()
  const addChild = (parent: string, child: string) => {
    if (parent === child || !nodes.has(parent) || !nodes.has(child)) return
    const list = childrenOf.get(parent)
    if (!list) childrenOf.set(parent, [child])
    else if (!list.includes(child)) list.push(child)
  }
  const hasParent = new Set<string>()
  for (const [id, node] of nodes) {
    const parent = node.parent
    if (typeof parent === 'string' && nodes.has(parent)) {
      hasParent.add(id)
      addChild(parent, id)
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) if (typeof c === 'string') addChild(id, c)
    }
  }

  const roots: string[] = []
  for (const id of nodes.keys()) if (!hasParent.has(id)) roots.push(id)
  // 起点：自然根优先；与根断开的环 / 孤岛在遍历完根后再补起点，避免整块被忽略
  if (!roots.length) roots.push(nodes.keys().next().value as string)

  const validMessageCount = (node: Record<string, unknown>): number => {
    const msg = isRecord(node.message) ? node.message : null
    return msg && chatGptRole(msg) && chatGptContent(msg) ? 1 : 0
  }

  // DAG 记忆化最长链 DP（M-060/F-18）：评分 (有效消息数, 节点数) 两项均可加，满足最优子结构，
  // 每个节点只计算一次后缀最优解，复杂度 O(V + E)，不再枚举 2^k 简单路径（消除菱形汇聚爆炸）。
  // 只存 bestNext 指针与分数（O(V) 内存），最后沿指针回溯链；迭代后序不递归，visiting 状态截断环边。
  // 先迭代后序生成 DAG 拓扑顺序（子节点先于父节点入 topo），再按 topo 顺序做纯 DP 松弛：
  // 每个节点只计算一次，复杂度 O(V + E)；只存 bestNext 指针与分数（O(V) 内存）。
  const visitOrder: string[] = [...roots]
  for (const id of nodes.keys()) if (!visitOrder.includes(id)) visitOrder.push(id)

  const ownMsg = (id: string): number => {
    const n = nodes.get(id)
    return n ? validMessageCount(n) : 0
  }
  const topo: string[] = []
  const visited = new Set<string>()
  for (const startId of visitOrder) {
    if (visited.has(startId)) continue
    visited.add(startId)
    const st: { id: string; ci: number }[] = [{ id: startId, ci: 0 }]
    while (st.length) {
      const t = st[st.length - 1]
      const kids = childrenOf.get(t.id) ?? []
      let pushed = false
      while (t.ci < kids.length) {
        const c = kids[t.ci++]
        if (visited.has(c)) continue
        visited.add(c)
        st.push({ id: c, ci: 0 })
        pushed = true
        break
      }
      if (!pushed) {
        st.pop()
        topo.push(t.id)
      }
    }
  }

  const bestSuffixScore = new Map<string, [number, number]>()
  const bestNext = new Map<string, string | null>()
  for (const id of topo) {
    const om = ownMsg(id)
    let bestM = om
    let bestL = 1
    let next: string | null = null
    for (const c of childrenOf.get(id) ?? []) {
      const cs = bestSuffixScore.get(c)
      if (!cs) continue // 环边指向尚未入 topo 的祖先：跳过防环
      const candM = om + cs[0]
      const candL = 1 + cs[1]
      if (candM > bestM || (candM === bestM && candL > bestL)) {
        bestM = candM
        bestL = candL
        next = c
      }
    }
    bestSuffixScore.set(id, [bestM, bestL])
    bestNext.set(id, next)
  }

  // 全局最优起点（按 visitOrder 起点优先、同分保留先出现者，与旧严格 > 规则一致）
  let bestStart: string | null = null
  let bestMsgCount = 0
  let bestLen = 0
  for (const id of visitOrder) {
    const sc = bestSuffixScore.get(id)
    if (!sc) continue
    if (!bestStart || sc[0] > bestMsgCount || (sc[0] === bestMsgCount && sc[1] > bestLen)) {
      bestStart = id
      bestMsgCount = sc[0]
      bestLen = sc[1]
    }
  }
  if (bestStart === null || bestMsgCount === 0) return []

  const best: string[] = []
  const onChain = new Set<string>()
  let cur: string | null = bestStart
  while (cur && !onChain.has(cur)) {
    onChain.add(cur)
    best.push(cur)
    cur = bestNext.get(cur) ?? null
  }
  return best.map((id) => nodes.get(id)).filter((n): n is Record<string, unknown> => !!n)
}

function convertChatGpt(obj: Record<string, unknown>): ParsedConversation | null {
  const messages: PromptMessage[] = []
  for (const node of pickChatGptMainPath(obj.mapping as Record<string, unknown>)) {
    const msg = node.message
    if (!isRecord(msg)) continue
    const role = chatGptRole(msg)
    if (!role) continue
    const content = chatGptContent(msg)
    if (!content) continue
    messages.push({ role, content })
  }
  if (!messages.length) return null
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : 'ChatGPT 对话'
  return { title, messages }
}

/** Claude chat_messages.sender 映射：human→user、assistant→assistant，其余忽略 */
function claudeRole(sender: unknown): PromptMessage['role'] | null {
  if (typeof sender !== 'string') return null
  const s = sender.trim().toLowerCase()
  if (s === 'human') return 'user'
  if (s === 'assistant') return 'assistant'
  return null
}

function convertClaude(obj: Record<string, unknown>): ParsedConversation | null {
  if (!Array.isArray(obj.chat_messages)) return null
  const messages: PromptMessage[] = []
  for (const item of obj.chat_messages) {
    if (!isRecord(item)) continue
    const role = claudeRole(item.sender)
    if (!role) continue
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    if (!text) continue
    messages.push({ role, content: text })
  }
  if (!messages.length) return null
  const title = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Claude 对话'
  return { title, messages }
}

function looksLikeChatGpt(obj: Record<string, unknown>): boolean {
  if (!isRecord(obj.mapping)) return false
  const nodes = Object.values(obj.mapping)
  if (nodes.some((n) => isRecord(n) && ('message' in n || 'parent' in n || 'children' in n))) return true
  // 空 mapping 仅在带对话元信息时视为 ChatGPT 空对话，避免普通对象里有个 mapping 字段就被误判
  return nodes.length === 0 && (typeof obj.title === 'string' || 'create_time' in obj || 'update_time' in obj)
}

/** 对话正文：优先最后一条 assistant 文本；没有 assistant 时拼接全部消息（段落间空行） */
function conversationContent(messages: PromptMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') return messages[i].content
  }
  return messages.map((m) => m.content).join('\n\n')
}

/**
 * 识别并转换外部对话导出。
 * 返回 undefined = 不是 ChatGPT/Claude 格式；null = 是这类格式但没有可用消息（整条跳过）。
 */
function conversationToRaw(obj: Record<string, unknown>, sink?: Map<string, string>): RawPrompt | null | undefined {
  let parsed: ParsedConversation | null
  if (looksLikeChatGpt(obj)) parsed = convertChatGpt(obj)
  else if (Array.isArray(obj.chat_messages)) parsed = convertClaude(obj)
  else return undefined
  if (!parsed) return null
  // 走既有字段归一，保证产出与其它格式一致的 RawPrompt 形状并记录字段映射
  return objectToRaw(
    {
      title: parsed.title,
      content: conversationContent(parsed.messages),
      type: 'chat',
      messages: parsed.messages,
    },
    sink,
  )
}

function itemToRaw(item: unknown, sink?: Map<string, string>): RawPrompt | null {
  if (typeof item === 'string') return { title: item.slice(0, 40), content: item }
  if (!isRecord(item)) return null
  const conv = conversationToRaw(item, sink)
  if (conv !== undefined) return conv
  return objectToRaw(item, sink)
}

function parseJson(text: string, sink?: Map<string, string>): RawPrompt[] {
  assertShallowNesting(text)
  const data = JSON.parse(text)
  return fromUnknown(data, sink)
}

export function fromUnknown(data: unknown, sink?: Map<string, string>): RawPrompt[] {
  if (Array.isArray(data)) {
    // 先限量检查再 map：绝不在超上限原始数组上全量分配 RawPrompt（M-061）
    if (data.length > MAX_IMPORT_ITEMS) {
      throw new Error(`数据包含 ${data.length} 条，超过 ${MAX_IMPORT_ITEMS} 条上限`)
    }
    return data.map((item) => itemToRaw(item, sink)).filter((x): x is RawPrompt => x !== null)
  }
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    for (const key of ['prompts', 'data', 'items', 'rows', 'records', 'list', 'results']) {
      if (Array.isArray(obj[key])) return fromUnknown(obj[key], sink)
    }
    const conv = conversationToRaw(obj, sink)
    if (conv !== undefined) return conv ? [conv] : []
    const single = objectToRaw(obj, sink)
    return single ? [single] : []
  }
  if (typeof data === 'string') return [{ title: data.slice(0, 40), content: data }]
  return []
}

export interface JsonlParseErrors {
  /** JSON.parse 语法错误行数 */
  syntax: number
  /** JSON 合法但字段解析/fromUnknown 异常的行数 */
  invalidItem: number
}

function parseJsonl(text: string, sink?: Map<string, string>): { prompts: RawPrompt[]; errors: JsonlParseErrors } {
  const out: RawPrompt[] = []
  const errors: JsonlParseErrors = { syntax: 0, invalidItem: 0 }
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    // 语法错误与业务解析异常分开计数（M-062），不再一个 catch 静默吞掉一切
    let parsed: unknown
    try {
      parsed = JSON.parse(s)
    } catch {
      errors.syntax++
      continue
    }
    try {
      const items = fromUnknown(parsed, sink)
      // 不用展开 push 防大数组调用栈溢出；超限立即抛错且放在行级 catch 之外不被吞掉
      for (const item of items) out.push(item)
      if (out.length > MAX_IMPORT_ITEMS) {
        throw new Error(`JSONL 解析条目超过 ${MAX_IMPORT_ITEMS} 条上限`)
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes(`超过 ${MAX_IMPORT_ITEMS} 条上限`)) throw e
      errors.invalidItem++
    }
  }
  return { prompts: out, errors }
}

async function parseCsv(text: string, sink?: Map<string, string>): Promise<RawPrompt[]> {
  const { default: Papa } = await import('papaparse')
  // preview 让 Papa 最多只解析/物化 MAX_IMPORT_ITEMS+1 行（含内部 header map），超出即由下方 rows.length 判定拒绝，防整包物化 OOM（M-061）
  const res = Papa.parse<Record<string, string>>(text, {
    header: true,
    skipEmptyLines: true,
    preview: MAX_IMPORT_ITEMS + 1,
  })
  const rows = res.data ?? []
  if (rows.length > MAX_IMPORT_ITEMS) {
    throw new Error(`CSV 解析到 ${rows.length} 行，超过 ${MAX_IMPORT_ITEMS} 条上限`)
  }
  return rows.map((row) => objectToRaw(row as Record<string, unknown>, sink, true)).filter(Boolean) as RawPrompt[]
}

async function parseYaml(text: string, sink?: Map<string, string>): Promise<RawPrompt[]> {
  assertShallowNesting(text)
  const { load } = await import('js-yaml')
  const data = load(text)
  return fromUnknown(data, sink)
}

/**
 * 抓 ---frontmatter--- 块：分隔符必须在行首或文件开头。
 * 原实现用 split(/\n(?=---\s*\n)/) 有两个毛病：
 *   ① 文件第一行就是 --- 时切不出来（要求前面有换行）；
 *   ② 闭合 --- 前面的换行被当分隔符吃掉，导致块被从中间截断。
 * 改成全局正则一次抓出「元数据 / 正文」两段。
 */
const FM_BLOCK_RE = /(?:^|\n)---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]*?)(?=\n---[ \t]*\n|$)/g
/** 元数据至少要有一行 `key: value`，否则认为那是正文里的分割线 */
const FM_META_RE = /^[^\s#-][^:\n]*:/m

async function parseMarkdown(text: string, fallbackName = '导入', sink?: Map<string, string>): Promise<RawPrompt[]> {
  const out: RawPrompt[] = []
  const src = text.replace(/\r\n/g, '\n')

  // 1) 以 ---frontmatter--- 分块
  FM_BLOCK_RE.lastIndex = 0
  const fmBlocks: { meta: string; body: string }[] = []
  let fm: RegExpExecArray | null
  while ((fm = FM_BLOCK_RE.exec(src)) !== null) {
    if (fm[0] === '') {
      FM_BLOCK_RE.lastIndex++
      continue
    } // 零宽匹配兜底，防死循环
    if (!FM_META_RE.test(fm[1])) continue // 元数据不是 key: value → 当成正文里的分割线
    fmBlocks.push({ meta: fm[1], body: fm[2].trim() })
  }
  if (fmBlocks.length) {
    const { load } = await import('js-yaml')
    for (const { meta: metaText, body } of fmBlocks) {
      if (!body) continue
      let meta: Record<string, unknown> = {}
      try {
        meta = (load(metaText) as Record<string, unknown> | null) ?? {}
      } catch {
        /* 元数据不是合法 yaml 就当没有 */
      }
      const raw = objectToRaw(
        {
          ...meta,
          content: typeof meta.content === 'string' ? meta.content : body,
        },
        sink,
      )
      if (raw) out.push(raw)
    }
    if (out.length) return out
  }

  // 2) 以标题分块
  const lines = src.split('\n')
  let current: { title: string; body: string[] } | null = null
  const flush = () => {
    if (!current) return
    const body = current.body.join('\n').trim()
    if (body) {
      out.push({
        title: current.title.replace(/^#+\s*/, '').trim() || '未命名',
        content: body.replace(/^>\s?/gm, ''),
      })
    }
    current = null
  }
  for (const line of lines) {
    const h = line.match(/^(#{1,6})\s+(.+)$/)
    if (h) {
      flush()
      current = { title: h[2], body: [] }
    } else if (current) {
      current.body.push(line)
    }
  }
  flush()

  if (out.length) return out

  // 3) 整篇作为一条
  if (src.trim()) return [{ title: fallbackName, content: src.trim() }]
  return []
}

/** 字段映射摘要：目标字段 → 命中的源列/键名（按解析器实际取值记录，非事后推断） */
export type FieldMapping = { target: string; source: string }[]

async function parseFormat(
  text: string,
  format: SourceFormat,
  fallbackName: string | undefined,
  sink?: Map<string, string>,
): Promise<{ prompts: RawPrompt[]; parseErrors?: JsonlParseErrors }> {
  switch (format) {
    case 'json':
      return { prompts: parseJson(text, sink) }
    case 'jsonl': {
      const r = parseJsonl(text, sink)
      return { prompts: r.prompts, parseErrors: r.errors }
    }
    case 'csv':
      return { prompts: await parseCsv(text, sink) }
    case 'yaml':
      return { prompts: await parseYaml(text, sink) }
    case 'markdown':
      return { prompts: await parseMarkdown(text, fallbackName, sink) }
    default: {
      // auto/未知：识别后走确定格式（detectFormat 恒返回具体格式，不会死循环）
      const f = detectFormat(text)
      return f === format ? { prompts: [] } : parseFormat(text, f, fallbackName, sink)
    }
  }
}

export async function parsePromptsDetailedCore(
  text: string,
  format: SourceFormat,
  fallbackName?: string,
): Promise<{ prompts: RawPrompt[]; mapping: FieldMapping; parseErrors?: JsonlParseErrors }> {
  // 空输入直接返回空，避免 json 分支 JSON.parse('') 抛错打断整个导入流程
  if (!text.trim()) return { prompts: [], mapping: [] }
  const sink = new Map<string, string>()
  const parsed = await parseFormat(text, format, fallbackName, sink)
  const prompts = parsed.prompts
  // 兜底规模上限（各解析器已先行在 map 前拦截，这里防未来新格式遗漏）
  if (prompts.length > MAX_IMPORT_ITEMS) {
    throw new Error(`解析到 ${prompts.length} 条，超过 ${MAX_IMPORT_ITEMS} 条上限`)
  }
  return {
    prompts,
    mapping: [...sink.entries()].map(([target, source]) => ({ target, source })),
    ...(parsed.parseErrors ? { parseErrors: parsed.parseErrors } : {}),
  }
}
