/**
 * 导入字段映射：把任意 JSON/CSV/YAML/Markdown 对象的键名归一到 RawPrompt 字段。
 * 从 importers.ts 拆出（纯函数，无 IO / 无平台依赖），check-importers 与各格式解析共用。
 */
import type { PromptMessage, PromptType, PromptVariable, RawPrompt } from './types.ts'
import { normalizeRating } from './rating.ts'
import { sanitizeParams } from './utils.ts'

/* ---------------- 字段映射 ---------------- */

const FIELD_PATTERNS: Record<string, RegExp> = {
  title: /^(title|name|act|heading|标题|名称|提示词名称)$/i,
  content: /^(prompt|content|text|body|instruction|指令|提示词|内容|正文|prompt_text)$/i,
  description: /^(description|desc|summary|note|说明|描述|简介)$/i,
  tags: /^(tags?|categor(y|ies)|labels?|标签|分类|类别)$/i,
  type: /^(type|kind|类型)$/i,
  negative: /^(negative|negative_prompt|负向|负向提示词|负面)$/i,
  author: /^(author|creator|user|作者)$/i,
  model: /^(model|模型|best_with)$/i,
  group: /^(group|folder|分组|目录)$/i,
  remoteId: /^(remote_?id|id|uid|_id|slug)$/i,
  /* 往返字段：导出 CSV/Markdown 写了这些列，导入必须认回来 */
  rating: /^(rating|score|评分|分数)$/i,
  notes: /^(notes?|remark|comment|备注|评语)$/i,
  variables: /^(variables?|vars?|变量)$/i,
  params: /^(params?|parameters?|参数)$/i,
  status: /^(status|状态)$/i,
  pinned: /^(pinned|is_pinned|置顶)$/i,
  favorite: /^(favorite|favourite|is_favorite|fav|收藏)$/i,
  usageCount: /^(usage_?count|uses?|使用次数|使用数)$/i,
  lastUsedAt: /^(last_?used_?at|last_?used|最近使用时间|最近使用)$/i,
  messages: /^(messages?|conversation|chat|对话|消息)$/i,
  createdAt: /^(created_?at|created|创建时间|创建日期)$/i,
  updatedAt: /^(updated_?at|updated|modified|更新时间|修改时间)$/i,
}

/**
 * CSV 公式注入转义还原。
 * 导出侧 csvCell 给 `=+-@\t\r` 开头的单元格加 `'` 前缀（防 Excel 公式执行），
 * 导入侧必须剥掉，否则往返后标题/备注多一个前导 `'`。
 * 只在 CSV/TSV 解析路径调用（JSON/YAML/MD 无此前缀）。
 */
export function csvUnescape(v: string): string {
  if (v.length >= 2 && v[0] === "'" && '=+-@\t\r'.includes(v[1])) return v.slice(1)
  return v
}

function pickFieldEntry(
  obj: Record<string, unknown>,
  key: string,
  unescapeCsv = false,
): { key: string; value: string } | undefined {
  const re = FIELD_PATTERNS[key]
  for (const k of Object.keys(obj)) {
    if (re.test(k.trim())) {
      const v = obj[k]
      if (v === null || v === undefined) continue
      // 数组（frontmatter 里的 tags: [a, b]）拼成逗号串，交给 toTags 再拆
      if (Array.isArray(v)) {
        const joined = v
          .filter((x) => x !== null && x !== undefined)
          .map(String)
          .join(',')
        if (joined.trim()) return { key: k, value: joined }
        continue
      }
      if (typeof v === 'object') continue
      const s = String(v)
      if (s.trim()) return { key: k, value: unescapeCsv ? csvUnescape(s) : s }
    }
  }
  return undefined
}

function toTags(v?: string): string[] {
  if (!v) return []
  return v
    .split(/[,;|、，；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function normalizeType(v?: string): PromptType | undefined {
  if (!v) return undefined
  const s = v.trim().toLowerCase()
  const map: Record<string, PromptType> = {
    text: 'text',
    文本: 'text',
    chat: 'chat',
    对话: 'chat',
    conversation: 'chat',
    image: 'image',
    图像: 'image',
    图片: 'image',
    txt2img: 'image',
    video: 'video',
    视频: 'video',
    audio: 'audio',
    音频: 'audio',
    structured: 'structured',
    json: 'structured',
    yaml: 'structured',
    结构化: 'structured',
    code: 'code',
    代码: 'code',
    agent: 'agent',
    智能体: 'agent',
    skill: 'agent',
    role: 'agent',
  }
  return map[s]
}

/** 数字解析：空/非法 → undefined */
function parseNumber(v?: string): number | undefined {
  if (!v) return undefined
  const n = Number(v.trim())
  return Number.isFinite(n) ? n : undefined
}

/** 布尔解析：'1'/'true'/'yes'/'是' → true；'0'/'false'/'no'/'否' → false；其他 → undefined */
function parseBool(v?: string): boolean | undefined {
  if (!v) return undefined
  const s = v.trim().toLowerCase()
  if (['1', 'true', 'yes', 'y', '是', '真'].includes(s)) return true
  if (['0', 'false', 'no', 'n', '否', '假'].includes(s)) return false
  return undefined
}

/** 状态解析 */
function parseStatus(v?: string): 'active' | 'archived' | 'trashed' | undefined {
  if (!v) return undefined
  const s = v.trim().toLowerCase()
  if (s === 'active' || s === '活跃' || s === '正常') return 'active'
  if (s === 'archived' || s === '归档') return 'archived'
  if (s === 'trashed' || s === 'trash' || s === 'deleted' || s === '回收站') return 'trashed'
  return undefined
}

/** 日期解析：ISO 字符串 / 毫秒数字 → 毫秒时间戳 */
function parseDate(v?: string): number | undefined {
  if (!v) return undefined
  const s = v.trim()
  // 纯数字当毫秒时间戳
  if (/^\d+$/.test(s)) {
    const n = Number(s)
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  const d = Date.parse(s)
  return Number.isFinite(d) ? d : undefined
}

/** 变量归一：过滤非法元素并限制条数/字段长度，防止受损/巨型 JSON 拖垮导入 */
function normalizeVariable(x: unknown): PromptVariable | null {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null
  const r = x as Record<string, unknown>
  if (typeof r.name !== 'string' || !r.name.trim()) return null
  return {
    name: r.name.slice(0, 200),
    label: typeof r.label === 'string' ? r.label.slice(0, 200) : undefined,
    value: typeof r.value === 'string' ? r.value.slice(0, 2000) : undefined,
    required: r.required === true || r.required === 1,
  }
}

/** 变量解析：JSON 字符串 → PromptVariable[] */
function parseVariables(v?: string): PromptVariable[] | undefined {
  if (!v) return undefined
  try {
    const arr = JSON.parse(v)
    if (!Array.isArray(arr)) return undefined
    return arr
      .slice(0, 500)
      .map(normalizeVariable)
      .filter((x): x is PromptVariable => x !== null)
  } catch {
    return undefined
  }
}

export function objectToRaw(
  obj: Record<string, unknown>,
  sink?: Map<string, string>,
  unescapeCsv = false,
): RawPrompt | null {
  // 字段映射记录（供导入向导展示「源列名 → 目标字段」），同一目标只记首个命中来源
  const rec = (target: string, e?: { key: string }) => {
    if (e && sink && !sink.has(target)) sink.set(target, e.key)
  }
  // 直接的 {title, content} 结构
  const tE = pickFieldEntry(obj, 'title', unescapeCsv)
  rec('title', tE)
  const cE = pickFieldEntry(obj, 'content', unescapeCsv)
  rec('content', cE)
  const title = tE?.value
  const content = cE?.value

  // 生成参数 params（F-16/M-063）：JSON 对象直取（pickFieldEntry 会跳过 object），CSV/字符串 JSON 解析后统一 sanitizeParams
  const paramsKey = Object.keys(obj).find((k) => FIELD_PATTERNS.params.test(k.trim()))
  let params: Record<string, string | number> | undefined
  if (paramsKey !== undefined) {
    let pv: unknown = obj[paramsKey]
    if (typeof pv === 'string') {
      const rawStr = (unescapeCsv ? csvUnescape(pv) : pv).trim()
      if (rawStr.startsWith('{')) {
        try {
          pv = JSON.parse(rawStr)
        } catch {
          pv = undefined
        }
      } else {
        pv = undefined
      }
    }
    const cleaned = sanitizeParams(pv)
    if (cleaned && Object.keys(cleaned).length) {
      params = cleaned
      rec('params', { key: paramsKey })
    }
  }

  // 多轮消息（与原 obj.messages ?? obj.conversation ?? obj.chat 的取值语义一致）
  let messages: PromptMessage[] | undefined
  let msgs: unknown
  if (obj.messages !== undefined && obj.messages !== null) msgs = obj.messages
  else if (obj.conversation !== undefined && obj.conversation !== null) msgs = obj.conversation
  else msgs = obj.chat
  // CSV 的 messages 列是 JSON 字符串，需先解析
  if (typeof msgs === 'string' && msgs.trim().startsWith('[')) {
    try {
      msgs = JSON.parse(msgs)
    } catch {
      msgs = undefined
    }
  }
  if (Array.isArray(msgs)) {
    rec('messages', {
      key: obj.messages === msgs ? 'messages' : obj.conversation === msgs ? 'conversation' : 'chat',
    })
    messages = msgs
      .slice(0, 1000)
      .map((m: unknown) => {
        if (typeof m === 'string') return { role: 'user' as const, content: m.slice(0, 2_000_000) }
        if (!m || typeof m !== 'object' || Array.isArray(m)) return null
        const mm = m as Record<string, unknown>
        const role = String(mm.role ?? mm.speaker ?? 'user').toLowerCase()
        return {
          role: (role.includes('system')
            ? 'system'
            : role.includes('assistant') || role.includes('ai')
              ? 'assistant'
              : 'user') as PromptMessage['role'],
          content: String(mm.content ?? mm.text ?? '').slice(0, 2_000_000),
        }
      })
      .filter((m): m is PromptMessage => !!m && m.content.trim().length > 0)
  }

  if (!title && !content && !messages?.length) {
    // 兜底：取第一个长字符串字段
    for (const k of Object.keys(obj)) {
      const v = obj[k]
      if (typeof v === 'string' && v.length > 20) {
        rec('content', { key: k })
        return { title: k, content: v, ...(params ? { params } : {}) }
      }
    }
    return null
  }

  const dE = pickFieldEntry(obj, 'description', unescapeCsv)
  rec('description', dE)
  const gE = pickFieldEntry(obj, 'tags', unescapeCsv)
  rec('tags', gE)
  const tyE = pickFieldEntry(obj, 'type', unescapeCsv)
  rec('type', tyE)
  const nE = pickFieldEntry(obj, 'negative', unescapeCsv)
  rec('negative', nE)
  const aE = pickFieldEntry(obj, 'author', unescapeCsv)
  rec('author', aE)
  const mE = pickFieldEntry(obj, 'model', unescapeCsv)
  rec('model', mE)
  const grE = pickFieldEntry(obj, 'group', unescapeCsv)
  rec('group', grE)
  const rE = pickFieldEntry(obj, 'remoteId', unescapeCsv)
  rec('remoteId', rE)
  // 往返字段
  const ratingE = pickFieldEntry(obj, 'rating', unescapeCsv)
  rec('rating', ratingE)
  const notesE = pickFieldEntry(obj, 'notes', unescapeCsv)
  rec('notes', notesE)
  // variables 是对象数组，不能走 pickFieldEntry（会 String() 化成 "[object Object]"），直接取
  let variables: PromptVariable[] | undefined
  if (Array.isArray(obj.variables)) {
    rec('variables', { key: 'variables' })
    variables = obj.variables
      .slice(0, 500)
      .map(normalizeVariable)
      .filter((x): x is PromptVariable => x !== null)
  } else {
    const varsE = pickFieldEntry(obj, 'variables', unescapeCsv)
    rec('variables', varsE)
    variables = parseVariables(varsE?.value)
  }
  const statusE = pickFieldEntry(obj, 'status', unescapeCsv)
  rec('status', statusE)
  const pinnedE = pickFieldEntry(obj, 'pinned', unescapeCsv)
  rec('pinned', pinnedE)
  const favE = pickFieldEntry(obj, 'favorite', unescapeCsv)
  rec('favorite', favE)
  const usageE = pickFieldEntry(obj, 'usageCount', unescapeCsv)
  rec('usageCount', usageE)
  const createdE = pickFieldEntry(obj, 'createdAt', unescapeCsv)
  rec('createdAt', createdE)
  const updatedE = pickFieldEntry(obj, 'updatedAt', unescapeCsv)
  rec('updatedAt', updatedE)

  return {
    title: title ?? (content ? content.slice(0, 40).replace(/\s+/g, ' ').trim() : '未命名'),
    content: content ?? (messages?.length ? messages[messages.length - 1].content : ''),
    description: dE?.value,
    tags: toTags(gE?.value),
    type: normalizeType(tyE?.value),
    negative: nE?.value,
    author: aE?.value,
    model: mE?.value,
    group: grE?.value,
    remoteId: rE?.value,
    messages,
    rating: normalizeRating(parseNumber(ratingE?.value)),
    notes: notesE?.value,
    variables,
    params,
    status: parseStatus(statusE?.value),
    pinned: parseBool(pinnedE?.value),
    favorite: parseBool(favE?.value),
    usageCount: parseNumber(usageE?.value),
    createdAt: parseDate(createdE?.value),
    updatedAt: parseDate(updatedE?.value),
  }
}
