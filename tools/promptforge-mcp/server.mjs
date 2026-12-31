/**
 * PromptForge 本地只读 MCP server（stdio，newline-delimited JSON-RPC 2.0）。
 *
 * 数据源：PromptForge 导出的 JSON 备份包（--data <path> 或环境变量 PF_DATA）。
 * 安全边界：
 *   - 只读：启动时把备份包读入内存索引，不写回文件、不写数据库、不访问浏览器 IndexedDB/凭据；
 *   - stdout 只输出 JSON-RPC 响应（每行一个 JSON），所有日志/错误写 stderr；
 *   - 零外部依赖，仅使用 Node 内置模块。
 *
 * 同时导出纯函数/索引类供 CLI（cli.mjs）与检查脚本（scripts/check-mcp.mjs）复用；
 * 直接运行本文件时才启动 stdio 协议循环。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

export const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
// 服务端支持的 MCP 协议版本列表（首项为默认最新版本；按 MCP 版本协商约定处理不支持版本）
const SUPPORTED_PROTOCOL_VERSIONS = [DEFAULT_PROTOCOL_VERSION, '2025-03-26', '2024-11-05']
/** 版本号由 scripts/check-versions.mjs 与 check-mcp.mjs 锁定与根 package.json 一致（纯静态无导入期 I/O） */
export const SERVER_INFO = { name: 'promptforge-mcp', version: '0.1.1' }
export const SEARCH_DEFAULT_LIMIT = 10
export const SEARCH_MAX_LIMIT = 50
export const PREVIEW_MAX_CHARS = 160

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

const asString = (v, fallback = '') => {
  if (typeof v === 'string') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return fallback
}

const asNumber = (v, fallback = 0) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback
}

const asTimestamp = (v, fallback = 0) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const parsed = Date.parse(v)
    if (Number.isFinite(parsed)) return parsed
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return fallback
}

const asBool = (v) => v === true || v === 1 || v === '1' || v === 'true'

const asStringArray = (v) => {
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
  if (typeof v === 'string') {
    return v
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return []
}

function normalizeVariable(raw) {
  if (typeof raw === 'string') {
    const name = raw.trim()
    return name ? { name } : null
  }
  if (!isObject(raw)) return null
  const name = asString(raw.name ?? raw.key).trim()
  if (!name) return null
  const out = { name }
  if (typeof raw.label === 'string' && raw.label) out.label = raw.label
  if (raw.value !== undefined && raw.value !== null) {
    const val = typeof raw.value === 'string' ? raw.value : asString(raw.value)
    if (val !== '') out.value = val
  }
  if (raw.required === true) out.required = true
  return out
}

function normalizeMessage(raw) {
  if (typeof raw === 'string') return raw ? { role: 'user', content: raw } : null
  if (!isObject(raw)) return null
  const role = ['system', 'user', 'assistant'].includes(raw.role) ? raw.role : 'user'
  const content = asString(raw.content)
  return { role, content }
}

function normalizePrompt(raw, index) {
  if (!isObject(raw)) return null
  const id = (asString(raw.id) || asString(raw.slug)).trim() || `prompt-${index}`
  const createdAt = asTimestamp(raw.createdAt, 0)
  const updatedAt = asTimestamp(raw.updatedAt, createdAt)
  const groupIdRaw = raw.groupId
  const groupId = typeof groupIdRaw === 'string' && groupIdRaw.trim() ? groupIdRaw.trim() : null
  const ratingRaw = raw.rating
  const rating = ratingRaw === undefined || ratingRaw === null || ratingRaw === '' ? null : asNumber(ratingRaw, NaN)

  const prompt = {
    id,
    title: asString(raw.title),
    content: asString(raw.content),
    type: (asString(raw.type).trim().toLowerCase() || 'text').trim() || 'text',
    description: asString(raw.description),
    tags: asStringArray(raw.tags),
    groupId,
    status: asString(raw.status).trim() || 'active',
    favorite: asBool(raw.favorite),
    pinned: asBool(raw.pinned),
    usageCount: asNumber(raw.usageCount, 0),
    rating: rating !== null && Number.isFinite(rating) ? rating : null,
    variables: Array.isArray(raw.variables) ? raw.variables.map(normalizeVariable).filter(Boolean) : [],
    createdAt,
    updatedAt,
    negative: asString(raw.negative),
    messages: Array.isArray(raw.messages) ? raw.messages.map(normalizeMessage).filter(Boolean) : [],
  }
  if (isObject(raw.params)) prompt.params = raw.params
  if (typeof raw.model === 'string' && raw.model) prompt.model = raw.model
  if (typeof raw.author === 'string' && raw.author) prompt.author = raw.author
  if (typeof raw.notes === 'string' && raw.notes) prompt.notes = raw.notes
  if (typeof raw.sourceId === 'string' && raw.sourceId) prompt.sourceId = raw.sourceId
  else if (raw.sourceId === null) prompt.sourceId = null
  if (typeof raw.remoteId === 'string' && raw.remoteId) prompt.remoteId = raw.remoteId
  if (raw.lastUsedAt !== undefined && raw.lastUsedAt !== null) {
    prompt.lastUsedAt = asTimestamp(raw.lastUsedAt, 0)
  }
  if (isObject(raw.pipeline)) prompt.pipeline = raw.pipeline
  return prompt
}

function normalizeGroup(raw, index) {
  if (typeof raw === 'string') {
    const name = raw.trim()
    return name ? { id: `group-${index}`, name, parentId: null } : null
  }
  if (!isObject(raw)) return null
  const id = (asString(raw.id) || `group-${index}`).trim()
  const name = asString(raw.name).trim() || id
  const parentId = typeof raw.parentId === 'string' && raw.parentId.trim() ? raw.parentId.trim() : null
  const group = { id, name, parentId }
  if (typeof raw.color === 'string' && raw.color) group.color = raw.color
  if (raw.order !== undefined) group.order = asNumber(raw.order, 0)
  if (typeof raw.sourceId === 'string' && raw.sourceId) group.sourceId = raw.sourceId
  return group
}

function collectGroups(rawGroups) {
  const list = []
  if (Array.isArray(rawGroups)) {
    rawGroups.forEach((g, i) => {
      const normalized = normalizeGroup(g, i)
      if (normalized) list.push(normalized)
    })
  } else if (isObject(rawGroups)) {
    let i = 0
    for (const [key, value] of Object.entries(rawGroups)) {
      const normalized = normalizeGroup(
        typeof value === 'string'
          ? { id: key, name: value }
          : isObject(value)
            ? { id: value.id ?? key, ...value }
            : null,
        i++,
      )
      if (normalized) list.push(normalized)
    }
  }
  const byId = new Map()
  for (const g of list) byId.set(g.id, g)
  return [...byId.values()]
}

function normalizeSources(rawSources) {
  if (!Array.isArray(rawSources)) return []
  return rawSources
    .filter((s) => isObject(s))
    .map((s, i) => ({
      id: asString(s.id) || `source-${i}`,
      name: asString(s.name),
      url: asString(s.url),
      kind: asString(s.kind),
    }))
}

/**
 * 解析备份包（字符串或已解析对象）。兼容：
 *   - v2/v3 导出包 `{ format: 'prompt-forge', prompts, groups, sources, ... }`
 *   - 裸数组 `[prompt, ...]`
 *   - 旧/最小对象 `{ prompts: [...] }` / `{ items: [...] }` / `{ data: [...] }`
 * 缺字段按默认值容错；非法输入抛出中文 Error。
 */
export function parseBackup(input) {
  let data = input
  if (typeof input === 'string') {
    const text = input.replace(/^\uFEFF/, '')
    if (!text.trim()) throw new Error('备份包为空')
    try {
      data = JSON.parse(text)
    } catch (err) {
      throw new Error(`备份包不是合法 JSON：${err.message}`)
    }
  }

  let rawPrompts
  let rawGroups = []
  let rawSources = []
  let version = null
  let exportedAt = ''
  let format = 'prompt-forge'

  if (Array.isArray(data)) {
    rawPrompts = data
  } else if (isObject(data)) {
    // M-102/F-43：format 字段一旦存在（含 null/123/布尔/对象等非字符串），只要不是 'prompt-forge' 就拒绝
    if ('format' in data && data.format !== 'prompt-forge') {
      throw new Error(`不支持的备份包 format：${String(data.format)}（需要 prompt-forge 导出包）`)
    }
    format = 'prompt-forge'
    rawPrompts = Array.isArray(data.prompts)
      ? data.prompts
      : Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.data)
          ? data.data
          : null
    if (!rawPrompts) throw new Error('备份包缺少 prompts 数组')
    rawGroups = data.groups ?? []
    rawSources = data.sources ?? []
    version = data.version === undefined ? null : asNumber(data.version, null)
    exportedAt = asString(data.exportedAt)
  } else {
    throw new Error('备份包格式不受支持：需要 JSON 对象或 prompts 数组')
  }

  const legacyGroupPaths = new Map()
  const deduped = []
  const seen = new Map()
  rawPrompts.forEach((raw, i) => {
    const prompt = normalizePrompt(raw, i)
    if (!prompt) return
    if (isObject(raw) && typeof raw.group === 'string' && raw.group.trim()) {
      legacyGroupPaths.set(prompt.id, raw.group.trim())
    }
    const prev = seen.get(prompt.id)
    if (prev === undefined) {
      seen.set(prompt.id, deduped.length)
      deduped.push(prompt)
    } else if (prompt.updatedAt >= deduped[prev].updatedAt) {
      deduped[prev] = prompt
    }
  })

  return {
    format,
    version,
    exportedAt,
    prompts: deduped,
    groups: collectGroups(rawGroups),
    sources: normalizeSources(rawSources),
    legacyGroupPaths,
  }
}

/** 从磁盘读取备份包并解析（只读）。 */
export function readBackupFile(filePath) {
  if (!filePath || typeof filePath !== 'string') throw new Error('缺少备份包路径（--data <path> 或环境变量 PF_DATA）')
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (err) {
    throw new Error(`无法读取备份包 ${filePath}：${err.message}`)
  }
  return parseBackup(text)
}

/** 生成摘要预览（折叠空白并截断，避免在搜索结果里回传超长全文）。 */
export function makePreview(prompt, maxChars = PREVIEW_MAX_CHARS) {
  const source = prompt.content || prompt.description || ''
  const flat = source.replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, Math.max(0, maxChars - 1))}…`
}

const PLACEHOLDER_RE = /\{\{\s*([^{}]+?)\s*\}\}/g

const isBlankValue = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '')

/**
 * 渲染 `{{name}}` / `{{ name }}` 占位符。
 * - 仅替换 values 中提供且非空白的键，值按字面量插入（不受 `$&` 影响）；
 * - 未提供的保留原占位符并记入 missing；
 * - `{{> ref}}` 组合引用不在这里展开（原样保留，不记入 missing）。
 */
export function renderTemplateText(text, values = {}) {
  const map = isObject(values) ? values : {}
  const missing = []
  const source = typeof text === 'string' ? text : asString(text)
  if (!source) return { text: source, missing }
  const output = source.replace(PLACEHOLDER_RE, (match, rawName) => {
    const name = String(rawName).trim()
    if (!name || name.startsWith('>')) return match
    if (Object.prototype.hasOwnProperty.call(map, name) && !isBlankValue(map[name])) {
      return String(map[name])
    }
    if (!missing.includes(name)) missing.push(name)
    return match
  })
  return { text: output, missing }
}

function clampLimit(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) return SEARCH_DEFAULT_LIMIT
  return Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.floor(n)))
}

/** 内存只读索引：搜索、取详情、渲染。 */
export class PromptIndex {
  constructor(bundle) {
    const normalized = isObject(bundle) && Array.isArray(bundle.prompts) ? bundle : parseBackup(bundle)
    this.bundle = normalized
    this.prompts = normalized.prompts
    this.groups = normalized.groups
    this.sources = normalized.sources
    this.byId = new Map(this.prompts.map((p) => [p.id, p]))
    this.groupById = new Map(this.groups.map((g) => [g.id, g]))
    this.legacyGroupPaths = normalized.legacyGroupPaths ?? new Map()
    this._groupPaths = new Map()
    this._searchItems = null
  }

  static fromBackup(input) {
    return new PromptIndex(parseBackup(input))
  }

  /** 计算分组完整路径（兼容 v2 已带完整路径的 name 与仅 parentId 的旧数据）。 */
  groupPath(groupId) {
    if (!groupId) return null
    if (this._groupPaths.has(groupId)) return this._groupPaths.get(groupId)
    const chain = []
    const seen = new Set()
    let cur = groupId
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const g = this.groupById.get(cur)
      if (!g) break
      chain.unshift(g)
      cur = g.parentId
    }
    let resolved = null
    if (chain.length) {
      resolved = ''
      for (const g of chain) {
        const name = g.name || g.id
        if (!resolved) resolved = name
        else if (name.startsWith(`${resolved}/`)) resolved = name
        else resolved = `${resolved}/${name}`
      }
    }
    this._groupPaths.set(groupId, resolved)
    return resolved
  }

  promptGroupPath(prompt) {
    if (!prompt) return null
    if (prompt.groupId) {
      const resolved = this.groupPath(prompt.groupId)
      if (resolved) return resolved
    }
    return this.legacyGroupPaths.get(prompt.id) ?? null
  }

  /** 取完整 prompt 字段 + groupPath（不存在返回 null）。 */
  get(id) {
    const prompt = this.byId.get(id)
    if (!prompt) return null
    return { ...prompt, groupPath: this.promptGroupPath(prompt) }
  }

  _items() {
    if (this._searchItems) return this._searchItems
    this._searchItems = this.prompts.map((p) => ({
      prompt: p,
      titleLc: p.title.toLowerCase(),
      tagsLc: p.tags.map((t) => t.toLowerCase()),
      descLc: p.description.toLowerCase(),
      typeLc: p.type.toLowerCase(),
      contentLc: p.content.toLowerCase(),
      groupIdLc: p.groupId ? p.groupId.toLowerCase() : '',
      groupPath: this.promptGroupPath(p),
    }))
    return this._searchItems
  }

  /**
   * 搜索摘要列表。query 为空时按 updatedAt 倒序；否则大小写不敏感分词匹配
   * title/tags/description/type/content，要求所有 token 命中，按匹配分再按更新时间排序。
   */
  search(options = {}) {
    const opts = isObject(options) ? options : {}
    const query = typeof opts.query === 'string' ? opts.query.trim() : ''
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
    const tag = typeof opts.tag === 'string' ? opts.tag.trim().replace(/^#/, '').toLowerCase() : ''
    const type = typeof opts.type === 'string' ? opts.type.trim().toLowerCase() : ''
    const group = typeof opts.group === 'string' ? opts.group.trim() : ''
    const includeTrashed = opts.includeTrashed === true
    const limit = clampLimit(opts.limit)

    const groupTarget = group.toLowerCase()
    let groupTargetPath = null
    if (group) {
      const byId = this.groupById.get(group)
      const byPath = byId ?? this.groups.find((g) => (this.groupPath(g.id) ?? g.name).toLowerCase() === groupTarget)
      if (byPath) groupTargetPath = this.groupPath(byPath.id)
    }

    const scored = []
    for (const item of this._items()) {
      const p = item.prompt
      // DEV-16：默认排除回收站条目，外部 Agent 调用 search_prompts 不应拿到已删除项（可显式 includeTrashed）
      if (!includeTrashed && (p.status || 'active') === 'trashed') continue
      if (tag && !item.tagsLc.includes(tag)) continue
      if (type && item.typeLc !== type) continue
      if (group) {
        const pathLc = item.groupPath ? item.groupPath.toLowerCase() : ''
        const targetPathLc = groupTargetPath ? groupTargetPath.toLowerCase() : ''
        const hit =
          item.groupIdLc === groupTarget ||
          (pathLc !== '' && (pathLc === groupTarget || pathLc.startsWith(`${groupTarget}/`))) ||
          (targetPathLc !== '' && (pathLc === targetPathLc || pathLc.startsWith(`${targetPathLc}/`)))
        if (!hit) continue
      }

      let score = 0
      let matchedAll = true
      for (const token of tokens) {
        let tokenScore = 0
        if (item.titleLc.includes(token)) tokenScore += 6
        if (item.tagsLc.some((t) => t.includes(token))) tokenScore += 5
        if (item.descLc.includes(token)) tokenScore += 2
        if (item.typeLc.includes(token)) tokenScore += 2
        if (item.contentLc.includes(token)) tokenScore += 1
        if (!tokenScore) {
          matchedAll = false
          break
        }
        score += tokenScore
      }
      if (!matchedAll) continue
      scored.push({ prompt: p, score })
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (b.prompt.updatedAt !== a.prompt.updatedAt) return b.prompt.updatedAt - a.prompt.updatedAt
      return a.prompt.id < b.prompt.id ? -1 : a.prompt.id > b.prompt.id ? 1 : 0
    })

    const results = scored.slice(0, limit).map(({ prompt, score }) => ({
      id: prompt.id,
      title: prompt.title,
      type: prompt.type,
      status: prompt.status || 'active',
      tags: prompt.tags,
      groupId: prompt.groupId,
      updatedAt: prompt.updatedAt,
      score,
      preview: makePreview(prompt),
    }))
    return { query, count: results.length, total: scored.length, results }
  }

  /** 渲染正文/负向/消息；未提供的变量保留占位符并列入 missing。 */
  render(id, values = {}) {
    const prompt = this.byId.get(id)
    if (!prompt) return null
    const vals = isObject(values) ? values : {}
    const missing = []
    const addMissing = (list) => {
      for (const name of list) if (!missing.includes(name)) missing.push(name)
    }
    const body = renderTemplateText(prompt.content, vals)
    addMissing(body.missing)
    const negative = prompt.negative ? renderTemplateText(prompt.negative, vals) : { text: '', missing: [] }
    addMissing(negative.missing)
    const messages = prompt.messages.map((m) => {
      const rendered = renderTemplateText(m.content, vals)
      addMissing(rendered.missing)
      return { role: m.role, content: rendered.text }
    })
    return {
      id: prompt.id,
      title: prompt.title,
      type: prompt.type,
      content: body.text,
      negative: negative.text,
      messages,
      missing,
    }
  }
}

/** 读取备份文件并建立索引（只读）。 */
export function loadIndexFromFile(filePath) {
  return new PromptIndex(readBackupFile(filePath))
}

/* ---------------- 工具定义 ---------------- */

export const TOOLS = [
  {
    name: 'search_prompts',
    description:
      '搜索 PromptForge 提示词库（只读）。支持关键词分词匹配标题/正文/描述/标签，以及按标签、类型、分组过滤。返回摘要列表（不含超长全文），空查询按更新时间倒序。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '搜索关键词，空格分隔多个词（全部命中才返回）；留空则列出最近更新的提示词',
        },
        tag: { type: 'string', description: '按标签精确过滤（大小写不敏感，可带 # 前缀）' },
        type: { type: 'string', description: '按类型过滤，如 text / chat / image / video / code / agent' },
        group: { type: 'string', description: '按分组 id 或分组路径过滤（含子分组）' },
        includeTrashed: {
          type: 'boolean',
          description: '是否包含回收站（status=trashed）条目，默认 false 不包含',
          default: false,
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: SEARCH_MAX_LIMIT,
          default: SEARCH_DEFAULT_LIMIT,
          description: '返回条数上限，默认 10，最大 50',
        },
      },
    },
  },
  {
    name: 'get_prompt',
    description: '按 id 读取单条提示词的完整字段（含正文、负向、消息、变量定义）以及所属分组路径。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '提示词 id' },
      },
      required: ['id'],
    },
  },
  {
    name: 'render_prompt',
    description:
      '按 id 渲染提示词：把 {{name}} / {{ name }} 替换为 values[name]，未提供的变量保留原占位符并列入 missing。不展开 {{> ref}} 组合引用。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '提示词 id' },
        values: {
          type: 'object',
          additionalProperties: { type: ['string', 'number', 'boolean'] },
          description: '变量名到取值的映射，例如 { "subject": "赛博猫" }',
        },
      },
      required: ['id'],
    },
  },
]

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name))

function toolSuccess(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

function toolError(message, extra = {}) {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message, ...extra }) }], isError: true }
}

function readIdArg(args) {
  if (!isObject(args)) return ''
  const raw = args.id
  // inputSchema 声明 id: { type: 'string' }，严格拒绝数字/对象等隐式强转
  return typeof raw === 'string' ? raw.trim() : ''
}

const SEARCH_STRING_KEYS = ['query', 'tag', 'type', 'group']

/** 按 inputSchema 对 MCP tools/call 参数做基本运行时类型校验；返回错误文案或 null。 */
function validateToolArgs(name, input) {
  if (name === 'search_prompts') {
    for (const key of SEARCH_STRING_KEYS) {
      if (input[key] !== undefined && typeof input[key] !== 'string') return `参数 ${key} 必须是字符串`
    }
    if (input.includeTrashed !== undefined && typeof input.includeTrashed !== 'boolean') {
      return '参数 includeTrashed 必须是布尔值'
    }
    // limit 的数值上下限仍沿用 index.search 的 clampLimit 语义（check-mcp 契约 limit:100 截断到 50），只拒绝非数值类型
    if (input.limit !== undefined && (typeof input.limit !== 'number' || !Number.isFinite(input.limit))) {
      return '参数 limit 必须是有限数值（integer）'
    }
  }
  if (name === 'render_prompt' && input.values !== undefined && input.values !== null) {
    if (!isObject(input.values)) return '参数 values 必须是对象（变量名 → 取值）'
    // inputSchema additionalProperties.type = ['string', 'number', 'boolean']：拒绝对象/数组/null 渲染成 [object Object]
    for (const [k, v] of Object.entries(input.values)) {
      const ok = typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
      if (!ok) return `参数 values.${k} 的值必须是字符串、有限数值或布尔值`
    }
  }
  return null
}

/** 执行工具（MCP tools/call 的 result 结构）。未知工具由 RPC 层处理。 */
export function callTool(index, name, args) {
  if (args !== undefined && !isObject(args)) return toolError('工具 arguments 必须是对象')
  const input = isObject(args) ? args : {}
  try {
    const argError = validateToolArgs(name, input)
    if (argError) return toolError(argError)
    if (name === 'search_prompts') {
      const payload = index.search({
        query: typeof input.query === 'string' ? input.query : '',
        tag: typeof input.tag === 'string' ? input.tag : '',
        type: typeof input.type === 'string' ? input.type : '',
        group: typeof input.group === 'string' ? input.group : '',
        includeTrashed: input.includeTrashed === true,
        limit: input.limit,
      })
      return toolSuccess(payload)
    }
    if (name === 'get_prompt') {
      const id = readIdArg(input)
      if (!id) return toolError('缺少必填参数 id（字符串）')
      const prompt = index.get(id)
      if (!prompt) return toolError(`未找到 id 为 "${id}" 的提示词`, { id })
      return toolSuccess(prompt)
    }
    if (name === 'render_prompt') {
      const id = readIdArg(input)
      if (!id) return toolError('缺少必填参数 id（字符串）')
      const rawValues = input.values
      const rendered = index.render(id, rawValues ?? {})
      if (!rendered) return toolError(`未找到 id 为 "${id}" 的提示词`, { id })
      return toolSuccess(rendered)
    }
    return toolError(`未知工具：${name}`)
  } catch (err) {
    return toolError(`工具执行失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/* ---------------- JSON-RPC 2.0 ---------------- */

export function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

export function rpcError(id, code, message, data) {
  const error = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: '2.0', id: id ?? null, error }
}

/** 创建单条 JSON-RPC 消息处理器；返回响应对象，通知/无响应时返回 null。 */
export function createRpcHandler(index) {
  return function handleMessage(message) {
    if (Array.isArray(message)) return rpcError(null, -32600, 'Invalid Request: 不支持 JSON-RPC 批量请求')
    if (!isObject(message)) return rpcError(null, -32600, 'Invalid Request')
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
    const id = hasId ? message.id : null
    const method = message.method
    if (typeof method !== 'string' || !method) {
      if (!hasId) return null
      return rpcError(id, -32600, 'Invalid Request: 缺少 method')
    }
    // 通知（无 id）与 notifications/* 一律不回复
    if (!hasId || method.startsWith('notifications/')) return null

    const params = isObject(message.params) ? message.params : {}
    try {
      switch (method) {
        case 'initialize': {
          // M-103：协议版本协商——仅回显服务端确实支持的版本；客户端传不支持版本时回服务端支持版本，非字符串报 -32602
          if (params.protocolVersion !== undefined && typeof params.protocolVersion !== 'string') {
            return rpcError(id, -32602, 'Invalid params: protocolVersion 必须是字符串')
          }
          const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : ''
          const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION
          return rpcResult(id, {
            protocolVersion: negotiated,
            capabilities: { tools: {} },
            serverInfo: { ...SERVER_INFO },
          })
        }
        case 'ping':
          return rpcResult(id, {})
        case 'tools/list':
          return rpcResult(id, { tools: TOOLS })
        case 'tools/call': {
          const toolName = params.name
          if (typeof toolName !== 'string' || !toolName) {
            return rpcError(id, -32602, 'Invalid params: 缺少工具名 name')
          }
          if (!TOOL_NAMES.has(toolName)) return rpcError(id, -32602, `Unknown tool: ${toolName}`)
          const result = callTool(index, toolName, params.arguments)
          return rpcResult(id, result)
        }
        default:
          return rpcError(id, -32601, `Method not found: ${method}`)
      }
    } catch (err) {
      return rpcError(id, -32603, `Internal error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/**
 * 逐行协议处理器：正确缓冲跨 chunk 的半行数据，兼容 \r\n。
 * 解析失败回 -32700（id:null），并继续处理后续行。
 */
export const MAX_STDIO_LINE_CHARS = 8 * 1024 * 1024

export function createMessageProcessor({ handleMessage, writeLine, onParseError }) {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let dropUntilNewline = false

  const processLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch (err) {
      if (onParseError) onParseError(err, line)
      writeLine(rpcError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`))
      return
    }
    const response = handleMessage(message)
    if (response) writeLine(response)
  }

  return {
    push(chunk) {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
      if (dropUntilNewline) {
        // 正处于丢弃超长残余行阶段：只定位下一个换行，丢弃之前内容绝不累积
        buffer = text
        const nl = buffer.indexOf('\n')
        if (nl < 0) return
        dropUntilNewline = false
        const rest = buffer.slice(nl + 1)
        buffer = ''
        this.push(rest)
        return
      }
      buffer += text
      if (buffer.indexOf('\n') < 0) {
        if (buffer.length > MAX_STDIO_LINE_CHARS) {
          buffer = ''
          dropUntilNewline = true
          writeLine(rpcError(null, -32700, `stdio 单行输入超过缓冲上限（${MAX_STDIO_LINE_CHARS} 字符）已丢弃`))
        }
        return
      }
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        if (line.length > MAX_STDIO_LINE_CHARS) {
          writeLine(rpcError(null, -32700, `stdio 单行输入超过缓冲上限（${MAX_STDIO_LINE_CHARS} 字符）已丢弃`))
          continue
        }
        processLine(line)
      }
    },
    end() {
      buffer += decoder.end()
      if (dropUntilNewline) {
        buffer = ''
        dropUntilNewline = false
        return
      }
      if (buffer.length) {
        const line = buffer
        buffer = ''
        if (line.length > MAX_STDIO_LINE_CHARS) {
          writeLine(rpcError(null, -32700, `stdio 单行输入超过缓冲上限（${MAX_STDIO_LINE_CHARS} 字符）已丢弃`))
          return
        }
        processLine(line)
      }
    },
  }
}

/** 把索引挂到 stdin/stdout 上运行 MCP stdio 协议；stdout 只写 JSON 行。 */
export function startStdioServer(
  index,
  { input = process.stdin, output = process.stdout, error = process.stderr } = {},
) {
  const handleMessage = createRpcHandler(index)
  const processor = createMessageProcessor({
    handleMessage,
    writeLine: (response) => {
      if (!output.writableEnded && !output.destroyed) output.write(`${JSON.stringify(response)}\n`)
    },
    onParseError: (err) => {
      // 解析错误只写 stderr，不污染 stdout
      error.write(`[promptforge-mcp] 无法解析输入行：${err instanceof Error ? err.message : String(err)}\n`)
    },
  })
  input.setEncoding('utf8')
  input.on('data', (chunk) => processor.push(chunk))
  input.on('end', () => processor.end())
  input.on('error', (err) => {
    error.write(`[promptforge-mcp] stdin 读取失败：${err instanceof Error ? err.message : String(err)}\n`)
  })
  try {
    output.on('error', () => {})
  } catch {
    // 某些可写流不允许监听 error，忽略
  }
  return processor
}

/* ---------------- 命令行入口 ---------------- */

const SERVER_USAGE = `promptforge-mcp — PromptForge 只读 MCP server（stdio）

用法：
  node tools/promptforge-mcp/server.mjs --data <备份包.json>
  PF_DATA=<备份包.json> node tools/promptforge-mcp/server.mjs

选项：
  --data <path>   由 PromptForge「导出 JSON 备份」生成的只读备份包
  -h, --help      显示本帮助（写到 stderr，stdout 仅用于 MCP JSON-RPC）

说明：
  - 协议：newline-delimited JSON 的 JSON-RPC 2.0（MCP stdio）；
  - 只读：仅把备份包读入内存，不写文件/数据库；
  - 日志与错误一律写 stderr，stdout 只输出 JSON-RPC 响应。`

export function parseServerArgs(argv = []) {
  let dataPath = ''
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') help = true
    else if (arg === '--data') {
      const next = argv[++i]
      dataPath = typeof next === 'string' ? next : ''
      if (!dataPath) {
        throw new Error('选项 --data 缺少路径参数')
      }
    } else if (arg.startsWith('--data=')) dataPath = arg.slice('--data='.length)
  }
  if (!dataPath) dataPath = process.env.PF_DATA ?? ''
  return { dataPath, help }
}

/** 脚本主入口：返回退出码；返回 null 表示已进入 stdio 服务循环。 */
export function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseServerArgs(argv)
  } catch (err) {
    process.stderr.write(`错误：${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
  if (args.help) {
    process.stderr.write(`${SERVER_USAGE}\n`)
    return 0
  }
  if (!args.dataPath) {
    process.stderr.write('错误：缺少 --data <备份包路径>（或设置环境变量 PF_DATA）\n')
    return 1
  }
  let index
  try {
    index = loadIndexFromFile(args.dataPath)
  } catch (err) {
    process.stderr.write(`错误：${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
  startStdioServer(index)
  return null
}

function isDirectRun() {
  if (!process.argv[1]) return false
  const invoked = path.resolve(process.argv[1])
  const self = fileURLToPath(import.meta.url)
  return process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self
}

if (isDirectRun()) {
  const code = main()
  if (typeof code === 'number') process.exit(code)
}
