import clsx, { type ClassValue } from 'clsx'
import type { Prompt, PromptVariable } from './types.ts'
import { canonicalEqual } from './canon.ts'
import { getLang, translate } from './i18n.ts'
import { escapeRe, renderTemplateEntries } from './template.ts'

export const cn = (...inputs: ClassValue[]) => clsx(inputs)

/** 生成 id */
export function uid(prefix = ''): string {
  // crypto.randomUUID 替代 Math.random：实体 id（prompt/group/tag/source）也参与同步去重，
  // 不该用可预测的低熵随机数（与 getDeviceId 的熵语义对齐）
  return `${prefix}${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
}

/**
 * cyrb128 字符串哈希（128 位，同步、快）。
 *
 * 原实现是 32 位 djb2（`| 0` 截断），生日界约 6.5 万条——在「万级条目」承诺下
 * 跨源去重会出现高概率碰撞，把不同内容误判为「同一内容」并静默覆盖。
 * 去重指纹不需要密码学强度，128 位已把碰撞概率压到可忽略（生日界约 2^64）。
 */
export function hashString(str: string): string {
  let h1 = 1779033703,
    h2 = 3144134277,
    h3 = 1013904242,
    h4 = 2773480762
  for (let i = 0; i < str.length; i++) {
    const k = str.charCodeAt(i)
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067)
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233)
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213)
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179)
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067)
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233)
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213)
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179)
  return [h1, h2, h3, h4].map((n) => (n >>> 0).toString(36)).join('.')
}

export function contentHashOf(title: string, content: string, extra?: string): string {
  // JSON.stringify 拼接消除 `|` 分隔符歧义（"a|b"+"c" 与 "a"+"b|c" 曾同 hash）
  // extra 缺省时不参与序列化：保持与旧算法字节级兼容，迁移期只重算受影响的条目
  const parts: unknown[] = [title.trim(), content.trim()]
  if (extra) parts.push(extra)
  return hashString(JSON.stringify(parts))
}

/** 参与提示词内容指纹的字段（顺序固定，避免同内容不同键序算出不同 hash） */
export interface PromptHashInput {
  title?: string
  content?: string
  negative?: string
  messages?: { role: string; content: string }[]
}

/**
 * 提示词内容指纹：标题 + 正文 + 负向词 + 多轮消息。
 *
 * 旧实现只算标题/正文，导致「同标题同正文、messages 不同」的两条 chat 被判成同一内容：
 * 导入去重会把第二条当重复跳过，完整性体检也会互相覆盖。
 * 无负向词且无消息时沿用旧算法，保证存量数据不整体漂移。
 */
export function promptHashOf(p: PromptHashInput): string {
  const negative = (p.negative ?? '').trim()
  const messages = p.messages ?? []
  if (!negative && messages.length === 0) return contentHashOf(p.title ?? '', p.content ?? '')
  const extra = JSON.stringify([negative, messages.map((m) => [m.role, m.content])])
  return contentHashOf(p.title ?? '', p.content ?? '', extra)
}

// 变量占位符正则：{{name}} 或 {name}，name 可含空格/斜杠/点号等非花括号字符
// 单一来源——editorlogic.extractVariableNames / collectDraftVariables 均调用此实现
const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}|\{\s*([^{}\s][^{}]*?)\s*\}/g

/** 从文本中提取变量占位符（单一实现，所有提取路径共用） */
export function extractVariables(text: string): PromptVariable[] {
  const out: PromptVariable[] = []
  const seen = new Set<string>()
  let m: RegExpExecArray | null
  VAR_RE.lastIndex = 0
  while ((m = VAR_RE.exec(text))) {
    const name = m[1] || m[2]
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push({ name })
  }
  return out
}

/** 填充变量：未填（空值）保留 {{name}} 占位符，不把变量名当值塞进正文；一趟交替正则 + 函数式替换（防 $& 注入与 {{{x}}} 双重替换） */
/** 两两对比选择：点已选取消；不足 2 个追加；满 2 个保留较新选中 + 当前（历史/时间线共用） */
export function togglePairPick(picked: string[], id: string): string[] {
  if (picked.includes(id)) return picked.filter((x) => x !== id)
  return picked.length < 2 ? [...picked, id] : [picked[1], id]
}

/** 按选择顺序取出对象并按比较器升序（旧→新；compare 默认降序，与 compareEvents 约定一致） */
export function pickOrdered<T extends { id: string }>(
  picked: string[],
  items: T[],
  compare: (a: T, b: T) => number,
): T[] {
  const byId = new Map(items.map((x) => [x.id, x]))
  return picked
    .map((id) => byId.get(id))
    .filter((x): x is T => Boolean(x))
    .sort((a, b) => -compare(a, b))
}

/** 多轮消息统一复制格式（卡片/紧凑列表/编辑器/试跑共用） */
export function formatMessagesText(messages: { role: string; content: string }[]): string {
  return messages.map((m) => `${m.role}: ${m.content}`).join('\n\n')
}

/** 提示词复制文本：chat 多轮按统一格式拼接，其余复制正文（单一实现，避免各视图行为漂移） */
export function promptCopyText(p: Pick<Prompt, 'type' | 'messages' | 'content'>): string {
  return p.type === 'chat' && p.messages?.length ? formatMessagesText(p.messages) : (p.content ?? '')
}

export function renderPrompt(text: string, variables: PromptVariable[]): string {
  return renderTemplateEntries(
    text,
    variables.map((v) => ({ name: v.name, value: v.value })),
  )
}

/** 持久化边界清洗：只接受真布尔，否则回退默认值 */
export function boolOr(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback
}

/** 持久化边界清洗：只接受有限数字（可设下限），否则回退默认值 */
export function numOr(v: unknown, fallback: number, min = -Infinity): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min ? v : fallback
}

/** 转义 HTML */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

export function formatDate(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const sameYear = d.getFullYear() === now.getFullYear()
  const p = (n: number) => String(n).padStart(2, '0')
  const base = sameYear
    ? `${p(d.getMonth() + 1)}-${p(d.getDate())}`
    : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  return `${base} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function relativeTime(ts: number): string {
  const diff = Date.now() - ts
  const min = 60_000
  const lang = getLang()
  if (diff < min) return translate(lang, 'time.justNow')
  if (diff < 60 * min) return translate(lang, 'time.minutesAgo', { count: Math.floor(diff / min) })
  if (diff < 24 * 60 * min) return translate(lang, 'time.hoursAgo', { count: Math.floor(diff / (60 * min)) })
  if (diff < 7 * 24 * 60 * min) return translate(lang, 'time.daysAgo', { count: Math.floor(diff / (24 * 60 * min)) })
  return formatDate(ts)
}

export function formatCount(n: number): string {
  if (n < 1000) return String(n)
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`
  return `${Math.round(n / 1000)}k`
}

/** 纯文本预览：去掉多余空白 */
export function previewText(p: Prompt, len = 160): string {
  const s =
    p.type === 'chat' && p.messages?.length
      ? p.messages.map((m) => `${m.role}: ${m.content}`).join('\n')
      : p.content || ''
  return s.replace(/\s+/g, ' ').trim().slice(0, len)
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      return ok
    } catch {
      return false
    }
  }
}

/** 下载文本为文件 */
export function downloadFile(filename: string, content: string, mime = 'application/json') {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * 高亮关键词。
 *
 * 原来是「先 escapeHtml 整段，再拿 escapeHtml 过的词去匹配」——这会让查询词
 * 命中 HTML 实体内部：搜 `amp` / `quot` / `lt` / `#39` 时，`&amp;` 里的字符也被
 * 高亮，页面上出现「高亮了一段原文里不存在的字符」。
 * 正确顺序是先在原文上匹配，再对每一段分别转义。
 */
export function highlight(text: string, terms: string[]): string {
  const clean = terms.map((t) => t.trim()).filter(Boolean)
  if (!clean.length) return escapeHtml(text)
  // 长词优先，避免短词先匹配掉长词的前半段
  const parts = [...new Set(clean)].sort((a, b) => b.length - a.length).map(escapeRe)
  const re = new RegExp(`(${parts.join('|')})`, 'gi')

  let out = ''
  let last = 0
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0
    out += escapeHtml(text.slice(last, at))
    out += `<mark class="pf-hl">${escapeHtml(m[0])}</mark>`
    last = at + m[0].length
  }
  return out + escapeHtml(text.slice(last))
}

/**
 * 草稿 vs 保存版脏检查（纯函数，供 check 断言）。
 * 比对全部用户可编辑字段；任一不同 → true。
 * 注意：rating 必须参与比对——曾因漏掉导致只改评分不落库。
 */
export function isDraftDirty(
  draft: Record<string, unknown> | Prompt,
  saved: Record<string, unknown> | Prompt,
  fields: string[],
  jsonFields: string[],
): boolean {
  const d = draft as Record<string, unknown>
  const s = saved as Record<string, unknown>
  for (const f of fields) {
    if (d[f] !== s[f]) return true
  }
  for (const f of jsonFields) {
    if (!canonicalEqual(d[f], s[f])) return true
  }
  return false
}

/** PromptEditor 脏检查的字段清单（单一来源，UI 与断言共用） */
export const DIRTY_FIELDS = [
  'title',
  'content',
  'description',
  'negative',
  'type',
  'groupId',
  'model',
  'notes',
  'rating',
] as const
export const DIRTY_JSON_FIELDS = ['tags', 'messages', 'variables', 'params'] as const

/**
 * 生成参数白名单归一（单一来源，同步包与备份导入共用）。
 * 只保留 string|number 值，丢弃嵌套对象/数组——防深嵌套被 canonicalJson 递归爆栈，
 * 也防类型漂移污染下游。键数 ≤500、串长 ≤2000。
 */
export function sanitizeParams(v: unknown): Record<string, string | number> | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'object' || Array.isArray(v)) return undefined
  const out: Record<string, string | number> = {}
  let n = 0
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (n >= 500) break
    // 超长键直接丢弃（截断会造键碰撞、静默丢参数），正常 params 键都是短串
    if (k.length > 100) continue
    if (typeof val === 'string') out[k] = val.length > 2000 ? val.slice(0, 2000) : val
    else if (typeof val === 'number' && Number.isFinite(val)) out[k] = val
    n++
  }
  return out
}

/**
 * 统一的分组完整路径映射（带环保护）。导入导出、搜索 group:、侧栏显示共用，
 * 避免三套实现中部分缺少环检测导致脏数据死循环/栈溢出。
 */
export function buildGroupPathMap(
  groups: { id: string; name: string; parentId?: string | null }[],
): Map<string, string> {
  const byId = new Map(groups.map((g) => [g.id, g]))
  const memo = new Map<string, string>()
  const visiting = new Set<string>()
  const pathOf = (id: string | null | undefined): string => {
    if (!id) return ''
    if (memo.has(id)) return memo.get(id)!
    if (visiting.has(id)) return '' // 环：截断，不无限递归
    const g = byId.get(id)
    if (!g) return ''
    visiting.add(id)
    const parent = pathOf(g.parentId ?? null)
    visiting.delete(id)
    const full = parent ? `${parent}/${g.name}` : g.name
    memo.set(id, full)
    return full
  }
  return new Map(groups.map((g) => [g.id, pathOf(g.id)]))
}

/**
 * 断开分组的循环 parentId：脏数据成环会让 groupNames.pathOf / Sidebar groupStats
 * 无限递归栈溢出。就地修改，把「成环的那个 parentId」置为 null。
 */
export function breakGroupCycles(groups: { id?: unknown; parentId?: unknown }[]): void {
  const parentOf = new Map<string, string>()
  for (const g of groups) {
    const id = typeof g.id === 'string' ? g.id : ''
    const pid = typeof g.parentId === 'string' && g.parentId ? g.parentId : ''
    if (id) parentOf.set(id, pid)
  }
  for (const g of groups) {
    const id = typeof g.id === 'string' ? g.id : ''
    if (!id) continue
    const seen = new Set<string>([id])
    let cur = parentOf.get(id) || ''
    while (cur) {
      if (seen.has(cur)) {
        g.parentId = null // 环：置空断开
        break
      }
      seen.add(cur)
      cur = parentOf.get(cur) || ''
    }
  }
}

/** IPv4-mapped / IPv4-translated IPv6 → IPv4（只匹配映射前缀，避免把「某组恰为 ffff」的全局 IPv6 误判） */
function ipv4FromMapped(ip: string): string | null {
  const h = ip.toLowerCase()
  let tail: string
  if (h.startsWith('::ffff:')) tail = h.slice('::ffff:'.length)
  else if (h.startsWith('0:0:0:0:0:ffff:')) tail = h.slice('0:0:0:0:0:ffff:'.length)
  else return null
  // dotted（含 translated 的 0: 前缀）
  const dotted = /^(?:0:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(tail)
  if (dotted) return dotted[1]
  // hex（含 translated 的 0: 前缀）
  const hex = /^(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
  if (hex) {
    const n1 = parseInt(hex[1], 16)
    const n2 = parseInt(hex[2], 16)
    return `${n1 >> 8}.${n1 & 0xff}.${n2 >> 8}.${n2 & 0xff}`
  }
  return null
}

/**
 * 源 URL 目标拦截：环回 / 私网 / 链路本地 / 共享地址空间 / 组播 / 广播 / 未指定，
 * 与 Rust 侧 main.rs 的 is_blocked_ip 口径对齐（防止恶意同步包注入 sources[].url 驱动 SSRF）。
 * 「源」应只指向公网；内网 NAS 走 WebDAV 同步（allow_private 按主机放行），不经过这里。
 */
export function isBlockedSourceHost(hostname: string): boolean {
  // 归一 FQDN 尾点（localhost. / foo.localhost.）并剥离 IPv6 方括号，与 Rust 侧 trim_end_matches('.') 口径一致
  const h = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '::') return true
  // IPv4-mapped / translated IPv6 先归一到 IPv4 再判
  const mapped = ipv4FromMapped(h)
  if (mapped) return isBlockedSourceHost(mapped)
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (m) {
    const a = Number(m[1])
    const b = Number(m[2])
    const c = Number(m[3])
    if (a === 127) return true // 环回 127/8
    if (a === 10) return true // 私网 10/8
    if (a === 172 && b >= 16 && b <= 31) return true // 私网 172.16/12
    if (a === 192 && b === 168) return true // 私网 192.168/16
    if (a === 169 && b === 254) return true // 链路本地 169.254/16（云元数据）
    if (a === 100 && (b & 0xc0) === 64) return true // 共享地址空间 100.64/10（阿里云元数据）
    if (a === 198 && (b === 18 || b === 19)) return true // 基准测试 198.18/15
    if (a === 192 && b === 0 && c === 0) return true // IETF 协议分配 192.0.0.0/24（精确第三字节，M-095）
    if (a === 0) return true // 未指定 0/8
    if (a >= 224) return true // 组播 224/4 + 广播 255/8
    return false
  }
  // IPv6 字面量（含冒号）才按首段数值位掩码判定；公网域名（ffxiv/fd/fe80-test 等）绝不进此分支（M-096）
  if (h.includes(':')) {
    const firstSeg = h.split(':')[0]
    const seg0 = firstSeg ? parseInt(firstSeg, 16) : 0
    if (Number.isFinite(seg0) && seg0 >= 0 && seg0 <= 0xffff) {
      if ((seg0 & 0xfe00) === 0xfc00) return true // fc00::/7 唯一本地
      if ((seg0 & 0xffc0) === 0xfe80) return true // fe80::/10 链路本地
      if ((seg0 & 0xff00) === 0xff00) return true // ff00::/8 组播
    }
  }
  return false
}

/**
 * WebDAV 明文 HTTP 判定：仅「非环回 http://」需要二次确认。
 * 用 URL.hostname 精确比较而非前缀正则，避免 http://localhost.evil.com 之类绕过。
 */
export function isPlainHttpUrl(raw: string): boolean {
  try {
    const u = new URL((raw ?? '').trim())
    if (u.protocol !== 'http:') return false
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return !(h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0')
  } catch {
    return false
  }
}

/** 源 URL 校验：只放行公网 http/https，环回/私网/链路本地/共享地址空间/非法协议置空（SSRF 收敛） */
export function sanitizeSourceUrl(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) return ''
  let u: URL
  try {
    u = new URL(v)
  } catch {
    return ''
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
  if (isBlockedSourceHost(u.hostname)) return ''
  // 剥离 userinfo：带 user:pass@ 的源 URL 不应进入导出/同步/备份包（凭据泄漏）
  if (u.username || u.password) {
    u.username = ''
    u.password = ''
  }
  return u.toString()
}
