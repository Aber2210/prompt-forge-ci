/**
 * 导出→导入往返回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：CSV / Markdown frontmatter / JSON 备份包三种格式的字段往返一致性。
 * 锁死「导出写了的字段，导入必须认回来」。
 *
 * 用法：npm run check:roundtrip
 */
import { toCsv, toMarkdown, toJsonBundle, CSV_COLUMNS } from '../src/lib/exporters.ts'
import { parseSyncBundleDetailed } from '../src/lib/sync-parse.ts'
import { parsePrompts } from '../src/lib/importers.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n导出→导入往返断言\n')

/* 构造一个字段全开的 Prompt */
const FULL_PROMPT = {
  id: 'p-full',
  title: '往返测试条目',
  content: '正文内容 {{topic}}',
  type: 'text',
  description: '描述文本',
  tags: ['写作', 'AI'],
  groupId: null,
  sourceId: null,
  negative: '不要模糊',
  model: 'gpt-4',
  author: '作者甲',
  params: { temperature: 0.7 },
  variables: [{ name: 'topic', label: '主题', value: '', required: true }],
  favorite: 1,
  pinned: 1,
  status: 'active',
  rating: 4,
  notes: '备注内容',
  usageCount: 42,
  createdAt: 1700000000000,
  updatedAt: 1700000100000,
  contentHash: 'test-hash',
  lastUsedAt: 1700000200000,
}

const groupName = () => ''

/* ---------------- CSV 往返 ---------------- */
{
  const cols = CSV_COLUMNS.map((c) => c.key) // 全列导出
  const csv = toCsv([FULL_PROMPT], groupName, cols)
  const rows = await parsePrompts(csv, 'csv')
  check('CSV 往返条数', rows.length === 1, String(rows.length))
  const r = rows[0]
  check('CSV title', r.title === '往返测试条目', r.title)
  check('CSV content', r.content === '正文内容 {{topic}}', r.content?.slice(0, 20))
  check('CSV type', r.type === 'text', r.type)
  check('CSV description', r.description === '描述文本', r.description)
  check('CSV tags', JSON.stringify(r.tags) === JSON.stringify(['写作', 'AI']), JSON.stringify(r.tags))
  check('CSV negative', r.negative === '不要模糊', r.negative)
  check('CSV model', r.model === 'gpt-4', r.model)
  check('CSV author', r.author === '作者甲', r.author)
  check('CSV rating', r.rating === 4, String(r.rating))
  check('CSV notes', r.notes === '备注内容', r.notes)
  check('CSV usageCount', r.usageCount === 42, String(r.usageCount))
  check('CSV status', r.status === 'active', r.status)
  check('CSV pinned', r.pinned === true, String(r.pinned))
  check('CSV favorite', r.favorite === true, String(r.favorite))
  check('CSV variables 含 name', r.variables?.[0]?.name === 'topic', JSON.stringify(r.variables?.[0]))
  check('CSV createdAt', r.createdAt === 1700000000000, String(r.createdAt))
  check('CSV updatedAt', r.updatedAt === 1700000100000, String(r.updatedAt))
}

/* ---------------- Markdown frontmatter 往返 ---------------- */
{
  const md = toMarkdown([FULL_PROMPT], groupName, { frontmatter: true })
  const rows = await parsePrompts(md, 'markdown')
  check('MD 往返条数', rows.length === 1, String(rows.length))
  const r = rows[0]
  check('MD title', r.title === '往返测试条目', r.title)
  check('MD content 含正文', r.content?.includes('正文内容'), r.content?.slice(0, 30))
  check('MD type', r.type === 'text', r.type)
  check('MD tags', JSON.stringify(r.tags) === JSON.stringify(['写作', 'AI']), JSON.stringify(r.tags))
  check('MD rating', r.rating === 4, String(r.rating))
  check('MD status', r.status === 'active', r.status)
  check('MD pinned', r.pinned === true, String(r.pinned))
  check('MD favorite', r.favorite === true, String(r.favorite))
  check('MD createdAt', r.createdAt === 1700000000000, String(r.createdAt))
  check('MD updatedAt', r.updatedAt === 1700000100000, String(r.updatedAt))
}

/* ---------------- JSON 备份包往返（走真实统一备份还原管线 parseSyncBundleDetailed，而非通用 fromUnknown） ---------------- */
{
  const sourceRow = {
    id: 'src_rt',
    name: '往返测试源',
    url: 'https://example.com/feed.json',
    format: 'json',
    kind: 'remote',
    enabled: 1,
    groupId: null,
    itemCount: 3,
    lastSyncAt: 1700000199000,
    createdAt: 1700000000000,
    updatedAt: 1700000100000,
  }
  const bundleStr = toJsonBundle([FULL_PROMPT], [], [sourceRow])
  const { bundle } = parseSyncBundleDetailed(bundleStr)
  const rows = bundle.prompts
  check('JSON 往返条数', rows.length === 1, String(rows.length))
  const r = rows[0]
  check('JSON title', r.title === '往返测试条目', r.title)
  check('JSON content', r.content === '正文内容 {{topic}}', r.content)
  check('JSON type', r.type === 'text', r.type)
  check('JSON rating', r.rating === 4, String(r.rating))
  check('JSON notes', r.notes === '备注内容', r.notes)
  check('JSON usageCount', r.usageCount === 42, String(r.usageCount))
  check('JSON status', r.status === 'active', r.status)
  check('JSON pinned', r.pinned === 1, String(r.pinned))
  check('JSON favorite', r.favorite === 1, String(r.favorite))
  check('JSON variables', r.variables?.[0]?.name === 'topic', JSON.stringify(r.variables?.[0]))
  check(
    'JSON lastUsedAt 经统一还原管线保留精确数值',
    typeof r.lastUsedAt === 'number' && r.lastUsedAt === 1700000200000,
    String(r.lastUsedAt),
  )
  check(
    'JSON sources.lastSyncAt 经统一还原管线保留（决定 isLocallyEdited 基线）',
    bundle.sources[0]?.lastSyncAt === 1700000199000,
    String(bundle.sources[0]?.lastSyncAt),
  )
}

/* ---------------- 备份包统一解析管线（严格校验，与 WebDAV 恢复同一入口） ---------------- */
{
  const { classifyImport } = await import('../src/lib/importdecision.ts')
  const { contentHashOf } = await import('../src/lib/utils.ts')

  const exported = {
    format: 'prompt-forge',
    version: 2,
    prompts: [
      {
        id: 'p1',
        title: 'a',
        content: 'b',
        type: 'chat',
        tags: ['x'],
        status: 'archived',
        pinned: 1,
        favorite: 1,
        rating: 4,
        createdAt: 100,
        updatedAt: 200,
      },
    ],
    groups: [],
    sources: [],
  }
  const { bundle } = parseSyncBundleDetailed(JSON.stringify(exported))
  check('统一管线保留 status:archived', bundle.prompts[0].status === 'archived')
  check('统一管线保留 pinned/favorite', bundle.prompts[0].pinned === 1 && bundle.prompts[0].favorite === 1)
  check('统一管线保留 id 与时间', bundle.prompts[0].id === 'p1' && bundle.prompts[0].createdAt === 100)
  check(
    '统一管线重算 contentHash',
    typeof bundle.prompts[0].contentHash === 'string' && bundle.prompts[0].contentHash.length > 0,
  )

  // 导出包分组名是完整路径：统一解析入口按 parentId 还原为叶子名（两种恢复入口一致）
  const nestedExport = JSON.parse(
    toJsonBundle(
      [],
      [
        { id: 'g1', name: '分组甲', parentId: null },
        { id: 'g2', name: '子分组乙', parentId: 'g1' },
        { id: 'g3', name: '孙分组丙', parentId: 'g2' },
      ],
      [],
    ),
  )
  const nested = parseSyncBundleDetailed(JSON.stringify(nestedExport)).bundle.groups
  check(
    '导出包分组名统一为叶子名并保留层级',
    nested.find((g) => g.id === 'g2')?.name === '子分组乙' &&
      nested.find((g) => g.id === 'g3')?.name === '孙分组丙' &&
      nested.find((g) => g.id === 'g3')?.parentId === 'g2',
    JSON.stringify(nested.map((g) => [g.id, g.name, g.parentId])),
  )

  let threw = false
  try {
    parseSyncBundleDetailed(JSON.stringify({ format: 'prompt-forge', prompts: 'bad' }))
  } catch {
    threw = true
  }
  check('统一管线拒绝畸形 prompts', threw)
  let threw2 = false
  try {
    parseSyncBundleDetailed(JSON.stringify({ format: 'prompt-forge', prompts: [{ title: '缺 id', content: 'c' }] }))
  } catch {
    threw2 = true
  }
  check('统一管线拒绝缺 id 的条目（v1 旧包明确报错）', threw2)

  // 复活语义：本地 trashed + 备份 active → classifyImport revived=true
  const prev = {
    id: 'p1',
    title: 'a',
    content: 'b',
    type: 'text',
    tags: [],
    status: 'trashed',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    contentHash: contentHashOf('a', 'b'),
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  }
  const cls = classifyImport(prev, contentHashOf('a', 'b'), 'a', { title: 'a', content: 'b', status: 'active' })
  check(
    '复活：trashed→active → revived=true + update',
    cls.revived === true && cls.action === 'update',
    JSON.stringify(cls),
  )
  check(
    '复活：active→active → revived=false',
    classifyImport({ ...prev, status: 'active' }, contentHashOf('a', 'b'), 'a', {
      title: 'a',
      content: 'b',
      status: 'active',
    }).revived === false,
  )
  check(
    '复活：trashed→trashed → revived=false',
    classifyImport(prev, contentHashOf('a', 'b'), 'a', { title: 'a', content: 'b', status: 'trashed' }).revived ===
      false,
  )
}

/* ---------------- 边界：无评分 / 无变量 / 归档状态 ---------------- */
{
  const MINIMAL = {
    id: 'p-min',
    title: '最简',
    content: 'c',
    type: 'code',
    tags: [],
    groupId: null,
    sourceId: null,
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    contentHash: 'h',
    status: 'archived',
  }
  const csv = toCsv(
    [MINIMAL],
    groupName,
    CSV_COLUMNS.map((c) => c.key),
  )
  const rows = await parsePrompts(csv, 'csv')
  const r = rows[0]
  check('无评分 → undefined', r.rating === undefined, String(r.rating))
  check('归档状态往返', r.status === 'archived', r.status)
  check('pinned=0 → false', r.pinned === false, String(r.pinned))
  check('favorite=0 → false', r.favorite === false, String(r.favorite))

  // 回收站状态
  const TRASHED = { ...MINIMAL, status: 'trashed' }
  const csv2 = toCsv(
    [TRASHED],
    groupName,
    CSV_COLUMNS.map((c) => c.key),
  )
  const rows2 = await parsePrompts(csv2, 'csv')
  check('回收站状态往返', rows2[0].status === 'trashed', rows2[0].status)
}

/* ---------------- CSV 默认 11 列不含新字段（形状不变） ---------------- */
{
  const csv = toCsv([FULL_PROMPT], groupName) // 无 cols → 默认列
  const header = csv.split('\n')[0].replace(/^\uFEFF/, '')
  const keys = header.split(',')
  check('默认 11 列', keys.length === 11, String(keys.length))
  check('默认列不含 rating', !keys.includes('rating'))
  check('默认列不含 variables', !keys.includes('variables'))
}

/* ---------------- chat 消息往返（CSV / MD / JSON） ---------------- */
{
  const CHAT_PROMPT = {
    id: 'p-chat',
    title: '多轮对话提示词',
    content: '系统指令',
    type: 'chat',
    tags: ['对话'],
    groupId: null,
    sourceId: null,
    messages: [
      { role: 'system', content: '你是一个助手' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好！有什么可以帮你？' },
    ],
    negative: '',
    model: '',
    author: '',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    contentHash: 'h',
    status: 'active',
  }

  // CSV 全列往返
  const csv = toCsv(
    [CHAT_PROMPT],
    groupName,
    CSV_COLUMNS.map((c) => c.key),
  )
  const csvRows = await parsePrompts(csv, 'csv')
  check('CSV chat 消息数', csvRows[0]?.messages?.length === 3, String(csvRows[0]?.messages?.length))
  check('CSV chat 第一条 role', csvRows[0]?.messages?.[0]?.role === 'system', csvRows[0]?.messages?.[0]?.role)
  check(
    'CSV chat 第一条 content',
    csvRows[0]?.messages?.[0]?.content === '你是一个助手',
    csvRows[0]?.messages?.[0]?.content,
  )
  check(
    'CSV chat 最后一条',
    csvRows[0]?.messages?.[2]?.content === '你好！有什么可以帮你？',
    csvRows[0]?.messages?.[2]?.content,
  )

  // MD frontmatter 往返
  const md = toMarkdown([CHAT_PROMPT], groupName, { frontmatter: true })
  const mdRows = await parsePrompts(md, 'markdown')
  check('MD chat 消息数', mdRows[0]?.messages?.length === 3, String(mdRows[0]?.messages?.length))
  check('MD chat role 正确', mdRows[0]?.messages?.[1]?.role === 'user', mdRows[0]?.messages?.[1]?.role)

  // JSON bundle 往返
  const { bundle: chatBundle } = parseSyncBundleDetailed(toJsonBundle([CHAT_PROMPT], [], []))
  const jsonRows = chatBundle.prompts
  check('JSON chat 经统一管线还原 type=chat', jsonRows[0]?.type === 'chat', String(jsonRows[0]?.type))
  check('JSON chat 消息数', jsonRows[0]?.messages?.length === 3, String(jsonRows[0]?.messages?.length))
  check(
    'JSON chat content',
    jsonRows[0]?.messages?.[2]?.content === '你好！有什么可以帮你？',
    jsonRows[0]?.messages?.[2]?.content,
  )

  // MD 正文含 chat 消息文本
  check('MD 正文含消息文本', md.includes('你是一个助手'), 'content check')
  check('MD 正文含 assistant 回复', md.includes('有什么可以帮你'), 'content check')
}

/* ---------------- MD frontmatter 元数据往返 ---------------- */
{
  const META = {
    ...FULL_PROMPT,
    description: '往返描述',
    model: 'gpt-4o',
    notes: '往返备注',
    author: '作者乙',
  }
  const md = toMarkdown([META], groupName, { frontmatter: true })
  const rows = await parsePrompts(md, 'markdown')
  const r = rows[0]
  check('MD description 往返', r.description === '往返描述', r.description)
  check('MD model 往返', r.model === 'gpt-4o', r.model)
  check('MD notes 往返', r.notes === '往返备注', r.notes)
  check('MD author 往返', r.author === '作者乙', r.author)
}

/* ---------------- 汇总 ---------------- */
summary()
