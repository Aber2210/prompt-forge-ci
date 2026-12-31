import type { Group, ProjectBundle, Prompt, PromptVersion, Source } from './types.ts'
import { buildJsonBundlePayload, type JsonBundleInput } from './json-bundle.ts'
import { buildJsonBundleSmart } from './worker-client.ts'

/**
 * JSON 备份包。
 *
 * v2（本轮起）额外包含：
 *   - prompts/groups/sources 的稳定 id：v1 只有名称，按同步包还原时所有行 id 为空会塌成一条；
 *   - 可选 versions：版本历史（体积大，由调用方决定是否带上）。
 * 同时保留 v1 的 `group` 路径 / `source` 名称字段，旧导入器仍可读取。
 *
 * @param versions 传 undefined = 不含版本历史（version 1）；传数组 = v2（可为空数组，
 *                 表示"这份备份明确没有历史版本"，还原时应清空现有历史）
 */
export function toJsonBundle(
  prompts: Prompt[],
  groups: (Pick<Group, 'id' | 'name' | 'parentId'> & Partial<Group>)[],
  sources: (Pick<Source, 'id' | 'name' | 'url'> & Partial<Source>)[],
  versions?: PromptVersion[],
  projectBundles?: ProjectBundle[],
) {
  return JSON.stringify(buildJsonBundlePayload({ prompts, groups, sources, versions, projectBundles }), null, 2)
}

/** 异步版 JSON 备份导出：大库在 Worker 中构建并序列化，小库直接同步序列化（DEV-14） */
export async function toJsonBundleAsync(
  prompts: Prompt[],
  groups: (Pick<Group, 'id' | 'name' | 'parentId'> & Partial<Group>)[],
  sources: (Pick<Source, 'id' | 'name' | 'url'> & Partial<Source>)[],
  versions?: PromptVersion[],
  projectBundles?: ProjectBundle[],
): Promise<string> {
  const input: JsonBundleInput = { prompts, groups, sources, versions, projectBundles }
  return buildJsonBundleSmart(input)
}

/** 共享 CSV 序列化（UTF-8 BOM + 公式注入/引号转义）：toCsv 与项目 manifest CSV 统一调用（M-066）。
 * 没有 BOM 时 Windows Excel 双击按 GBK 解析中文全乱码。 */
export function serializeCsvRows(rows: unknown[][]): string {
  return '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\n')
}

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v)
  // CSV 公式注入防御：= + - @ 制表符 回车 开头的单元格在 Excel/WPS 里会被当公式执行，
  // 前置单引号强制按文本处理（内容投毒者可以经云端源导入投毒，导出时即触发）
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/* CSV 列目录：UI 选列与表头共用一份定义，避免两处漂移 */
export const CSV_COLUMNS = [
  { key: 'title', label: '标题', labelKey: 'export.csvCol.title' },
  { key: 'type', label: '类型', labelKey: 'export.csvCol.type' },
  { key: 'content', label: '正文', labelKey: 'export.csvCol.content' },
  { key: 'negative', label: '负向提示词', labelKey: 'export.csvCol.negative' },
  { key: 'description', label: '描述', labelKey: 'export.csvCol.description' },
  { key: 'tags', label: '标签', labelKey: 'export.csvCol.tags' },
  { key: 'group', label: '分组', labelKey: 'export.csvCol.group' },
  { key: 'model', label: '模型', labelKey: 'export.csvCol.model' },
  { key: 'favorite', label: '收藏', labelKey: 'export.csvCol.favorite' },
  { key: 'usageCount', label: '使用次数', labelKey: 'export.csvCol.usageCount' },
  { key: 'updatedAt', label: '更新时间', labelKey: 'export.csvCol.updatedAt' },
  { key: 'status', label: '状态', labelKey: 'export.csvCol.status' },
  { key: 'pinned', label: '置顶', labelKey: 'export.csvCol.pinned' },
  { key: 'rating', label: '评分', labelKey: 'export.csvCol.rating' },
  { key: 'notes', label: '备注', labelKey: 'export.csvCol.notes' },
  { key: 'variables', label: '变量', labelKey: 'export.csvCol.variables' },
  { key: 'messages', label: '对话消息', labelKey: 'export.csvCol.messages' },
  { key: 'createdAt', label: '创建时间', labelKey: 'export.csvCol.createdAt' },
  { key: 'author', label: '作者', labelKey: 'export.csvCol.author' },
] as const
export type CsvKey = (typeof CSV_COLUMNS)[number]['key']
/** 默认导出列 = 既有 11 列，保证老用户/脚本拿到的 CSV 形状不变 */
export const CSV_DEFAULT_COLS: CsvKey[] = [
  'title',
  'type',
  'content',
  'negative',
  'description',
  'tags',
  'group',
  'model',
  'favorite',
  'usageCount',
  'updatedAt',
]

function csvValue(p: Prompt, key: string, groupName: (id: string | null) => string): string {
  switch (key) {
    case 'title':
      return p.title
    case 'type':
      return p.type
    case 'content':
      return p.content
    case 'negative':
      return p.negative ?? ''
    case 'description':
      return p.description ?? ''
    case 'tags':
      return p.tags.join('|')
    case 'group':
      return groupName(p.groupId)
    case 'model':
      return p.model ?? ''
    case 'favorite':
      return p.favorite ? '1' : '0'
    case 'usageCount':
      return String(p.usageCount)
    case 'updatedAt':
      return new Date(p.updatedAt).toISOString()
    case 'status':
      return p.status
    case 'pinned':
      return p.pinned ? '1' : '0'
    case 'rating':
      return p.rating !== undefined ? String(p.rating) : ''
    case 'notes':
      return p.notes ?? ''
    case 'variables':
      return JSON.stringify(p.variables ?? [])
    case 'messages':
      return p.messages?.length ? JSON.stringify(p.messages) : ''
    case 'createdAt':
      return new Date(p.createdAt).toISOString()
    case 'author':
      return p.author ?? ''
    default:
      return ''
  }
}

export function toCsv(prompts: Prompt[], groupName: (id: string | null) => string, cols?: string[]): string {
  // cols 缺省/为空 → 默认 11 列；有值 → 按 CSV_COLUMNS 目录序输出（与勾选顺序无关，形状可预期）
  const selected =
    cols && cols.length
      ? CSV_COLUMNS.filter((c) => cols.includes(c.key))
      : CSV_COLUMNS.filter((c) => (CSV_DEFAULT_COLS as string[]).includes(c.key))
  const header = selected.map((c) => c.key)
  const rows = prompts.map((p) => selected.map((c) => csvValue(p, c.key, groupName)))
  return serializeCsvRows([header, ...rows])
}

/** YAML 标量：JSON.stringify 的输出（双引号字符串）是合法 YAML 1.2 标量，换行/引号/冒号/# 全部转义，杜绝 frontmatter 结构注入 */
function yamlStr(s: string): string {
  return JSON.stringify(s)
}

function frontmatterOf(p: Prompt, groupName: (id: string | null) => string): string {
  const lines = ['---', `title: ${yamlStr(p.title)}`, `type: ${yamlStr(p.type)}`]
  lines.push(`tags: [${p.tags.map(yamlStr).join(', ')}]`)
  const g = groupName(p.groupId)
  if (g) lines.push(`group: ${yamlStr(g)}`)
  lines.push(`favorite: ${!!p.favorite}`, `pinned: ${!!p.pinned}`, `status: ${yamlStr(p.status)}`)
  if (p.rating !== undefined) lines.push(`rating: ${p.rating}`)
  if (p.description) lines.push(`description: ${yamlStr(p.description)}`)
  if (p.model) lines.push(`model: ${yamlStr(p.model)}`)
  if (p.author) lines.push(`author: ${yamlStr(p.author)}`)
  if (p.notes) lines.push(`notes: ${yamlStr(p.notes)}`)
  if (p.variables?.length) lines.push(`variables: ${JSON.stringify(p.variables)}`)
  if (p.messages?.length) lines.push(`messages: ${JSON.stringify(p.messages)}`)
  lines.push(`created: ${yamlStr(new Date(p.createdAt).toISOString())}`)
  lines.push(`updated: ${yamlStr(new Date(p.updatedAt).toISOString())}`)
  lines.push('---')
  return lines.join('\n')
}

export function toMarkdown(
  prompts: Prompt[],
  groupName: (id: string | null) => string,
  opts?: { frontmatter?: boolean },
): string {
  const byGroup = new Map<string, Prompt[]>()
  for (const p of prompts) {
    const g = groupName(p.groupId) || '未分组'
    if (!byGroup.has(g)) byGroup.set(g, [])
    byGroup.get(g)!.push(p)
  }
  const out: string[] = [`# PromptForge 导出 (${prompts.length} 条)`, '']
  for (const [g, list] of byGroup) {
    out.push(`## ${g}`, '')
    for (const p of list) {
      if (opts?.frontmatter) out.push(frontmatterOf(p, groupName), '')
      // 结构行（标题/引用）单行化：title/tags 含换行会被内容投毒者用来伪造后续 Markdown 结构
      out.push(`### ${p.title.replace(/[\r\n]+/g, ' ')}`)
      if (p.tags.length)
        out.push(`> 标签：${p.tags.map((t) => t.replace(/[\r\n]+/g, ' ')).join(' / ')}\u3000类型：${p.type}`)
      out.push('')
      out.push(p.content)
      // chat 消息体：多轮对话按 role 输出，否则正文只有 system 内容
      if (p.messages?.length) {
        out.push('')
        for (const m of p.messages) {
          out.push(`**${m.role}**：${m.content}`)
        }
      }
      if (p.negative) out.push('', `**负向提示词**：${p.negative}`)
      out.push('')
    }
  }
  return out.join('\n')
}

/**
 * 导出预览：用真实导出函数生成样本片段（前 sampleN 条），展示将生成内容的形状。
 * CSV/Markdown 的样本前缀与真实导出逐字节一致；JSON 的 count 字段为样本值（仅 2-3 条，非全量）。
 */
export function exportPreview(
  fmt: 'json' | 'csv' | 'markdown',
  prompts: Prompt[],
  groupName: (id: string | null) => string,
  opts?: {
    cols?: string[]
    frontmatter?: boolean
    groups?: { id: string; name: string; parentId: string | null }[]
    sources?: { id: string; name: string; url: string }[]
    sampleN?: number
    maxChars?: number
  },
): string {
  if (!prompts.length) return '（没有可导出的条目）'
  const sampleN = opts?.sampleN ?? 3
  const maxChars = opts?.maxChars ?? 700
  const sample = prompts.slice(0, sampleN)
  const full =
    fmt === 'csv'
      ? toCsv(sample, groupName, opts?.cols)
      : fmt === 'markdown'
        ? toMarkdown(sample, groupName, { frontmatter: opts?.frontmatter })
        : toJsonBundle(sample, opts?.groups ?? [], opts?.sources ?? [])
  const truncated = full.length > maxChars
  const body = truncated ? full.slice(0, maxChars) : full
  const suffix =
    truncated || prompts.length > sample.length ? `\n…（预览前 ${sample.length} 条，共 ${prompts.length} 条）` : ''
  return body + suffix
}
