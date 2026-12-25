/**
 * 导入解析回归断言（纯逻辑，不开浏览器）
 *
 * parsePrompts 改成 async 并把 papaparse / js-yaml 换成动态 import 之后，
 * 各格式的解析结果必须和之前完全一致。这里把六种格式钉死。
 *
 * 用法：npm run check:importers
 */
import { parsePrompts, parsePromptsDetailed, detectFormat } from '../src/lib/importers.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n导入解析回归断言\n')

const CSV = 'title,content,tags\n提示词一,内容一,"写作,博客"\n提示词二,内容二,编程\n'
const YAML = '- title: y1\n  content: c1\n- title: y2\n  content: c2\n'
const JSON_ = '[{"title":"j1","content":"c1"},{"title":"j2","content":"c2"}]'
const JSONL = '{"title":"l1","content":"c1"}\n{"title":"l2","content":"c2"}\n'
const MD = '# 标题一\n\n正文一\n\n# 标题二\n\n正文二\n'
const MD_FM = '---\ntitle: fm1\ntags:\n  - a\n  - b\n---\n正文fm\n'

const titles = (rows) => rows.map((r) => r.title)

/* csv */
let r = await parsePrompts(CSV, 'csv')
check('csv 解析出 2 条', r.length === 2, JSON.stringify(titles(r)))
check('csv 首条标题正确', r[0]?.title === '提示词一', String(r[0]?.title))
check('csv 正文正确', r[0]?.content === '内容一', String(r[0]?.content))
check('csv 标签被拆成数组', Array.isArray(r[0]?.tags) && r[0].tags.length === 2, JSON.stringify(r[0]?.tags))

/* yaml */
r = await parsePrompts(YAML, 'yaml')
check('yaml 解析出 2 条', r.length === 2, JSON.stringify(titles(r)))
check('yaml 标题正确', r[0]?.title === 'y1', String(r[0]?.title))
check('yaml 正文正确', r[1]?.content === 'c2', String(r[1]?.content))

/* json */
r = await parsePrompts(JSON_, 'json')
check('json 解析出 2 条', r.length === 2, JSON.stringify(titles(r)))
check('json 标题正确', r[1]?.title === 'j2', String(r[1]?.title))

/* jsonl */
r = await parsePrompts(JSONL, 'jsonl')
check('jsonl 解析出 2 条', r.length === 2, JSON.stringify(titles(r)))
check('jsonl 标题正确', r[0]?.title === 'l1', String(r[0]?.title))

/* markdown 按标题分块 */
r = await parsePrompts(MD, 'markdown')
check('markdown 解析出 2 块', r.length === 2, JSON.stringify(titles(r)))
check('markdown 标题去了 # 号', r[0]?.title === '标题一', String(r[0]?.title))
check('markdown 正文正确', r[0]?.content === '正文一', String(r[0]?.content))

/* markdown frontmatter */
r = await parsePrompts(MD_FM, 'markdown')
check('markdown frontmatter 解析出 1 条', r.length === 1, JSON.stringify(titles(r)))
check('frontmatter 标题生效', r[0]?.title === 'fm1', String(r[0]?.title))
check('frontmatter 正文生效', r[0]?.content === '正文fm', String(r[0]?.content))

check('frontmatter 数组型 tags 生效', JSON.stringify(r[0]?.tags) === '["a","b"]', JSON.stringify(r[0]?.tags))

/* markdown 多文档 frontmatter */
const MD_FM2 = '---\ntitle: m1\n---\n正文1\n---\ntitle: m2\ntags:\n  - x\n---\n正文2\n'
r = await parsePrompts(MD_FM2, 'markdown')
check('多文档 frontmatter 解析出 2 条', r.length === 2, JSON.stringify(titles(r)))
check('多文档 frontmatter 标题正确', r[0]?.title === 'm1' && r[1]?.title === 'm2', JSON.stringify(titles(r)))
check(
  '多文档 frontmatter 正文正确',
  r[0]?.content === '正文1' && r[1]?.content === '正文2',
  JSON.stringify(r.map((x) => x.content)),
)

/* 正文里的分割线不能被当成 frontmatter */
const MD_HR = '# 标题甲\n\n正文甲\n\n---\n\n正文乙\n'
r = await parsePrompts(MD_HR, 'markdown')
check('正文分割线不误判成 frontmatter', r.length === 1 && r[0]?.title === '标题甲', JSON.stringify(titles(r)))

/* 自动探测 */
check('detectFormat: json', detectFormat(JSON_) === 'json')
check('detectFormat: yaml', detectFormat(YAML) === 'yaml')
check('detectFormat: markdown', detectFormat(MD) === 'markdown')
check('auto 模式能解析 json', (await parsePrompts(JSON_, 'auto')).length === 2)
check('auto 模式能解析 yaml', (await parsePrompts(YAML, 'auto')).length === 2)
check('auto 模式能解析 markdown', (await parsePrompts(MD, 'auto')).length === 2)

/* 空输入 */
check('空串返回空数组', (await parsePrompts('', 'auto')).length === 0)
check('空串走 json 分支也不抛错', (await parsePrompts('   \n  ', 'json')).length === 0)

/* 字段映射可视化（parsePromptsDetailed） */
console.log('\n字段映射断言\n')
{
  const en = await parsePromptsDetailed(
    JSON.stringify([{ act: '标题甲', prompt: '正文甲', category: 'a,b', negative: 'neg' }]),
    'json',
  )
  const m = Object.fromEntries(en.mapping.map((x) => [x.target, x.source]))
  check('英文别名键映射：act→title / prompt→content', m.title === 'act' && m.content === 'prompt', JSON.stringify(m))
  check('category→tags、negative→negative', m.tags === 'category' && m.negative === 'negative', JSON.stringify(m))
  check('映射与解析结果同批产出（条数一致）', en.prompts.length === 1 && en.prompts[0].title === '标题甲')

  const cn = await parsePromptsDetailed(JSON.stringify([{ 标题: 'T', 正文: 'C', 标签: 'x' }]), 'json')
  const cm = Object.fromEntries(cn.mapping.map((x) => [x.target, x.source]))
  check(
    '中文键映射：标题→title / 正文→content / 标签→tags',
    cm.title === '标题' && cm.content === '正文' && cm.tags === '标签',
    JSON.stringify(cm),
  )

  const csv = await parsePromptsDetailed('act,prompt,tags\n标题乙,正文乙,标签乙', 'csv')
  const csvm = Object.fromEntries(csv.mapping.map((x) => [x.target, x.source]))
  check(
    'CSV 表头映射：act→title / prompt→content',
    csvm.title === 'act' && csvm.content === 'prompt',
    JSON.stringify(csvm),
  )

  const unk = await parsePromptsDetailed(JSON.stringify([{ foo: 'x'.repeat(30) }]), 'json')
  check(
    '未识别键走长串兜底：只记 content 来源，不虚报其他字段',
    unk.prompts.length === 1 &&
      unk.mapping.length === 1 &&
      unk.mapping[0].target === 'content' &&
      unk.mapping[0].source === 'foo',
    JSON.stringify(unk.mapping),
  )

  const compat = await parsePrompts(JSON.stringify([{ title: 'a', content: 'b' }]), 'json')
  const detailed = await parsePromptsDetailed(JSON.stringify([{ title: 'a', content: 'b' }]), 'json')
  check(
    'parsePrompts 兼容包装（结果与 detailed.prompts 一致）',
    compat.length === detailed.prompts.length && compat[0].title === detailed.prompts[0].title,
  )

  const empty = await parsePromptsDetailed('', 'json')
  check('空输入映射为空', empty.prompts.length === 0 && empty.mapping.length === 0)
}

/* ---------------- classifyImport 全字段变更检测 ---------------- */
{
  const { classifyImport } = await import('../src/lib/importdecision.ts')
  const { contentHashOf } = await import('../src/lib/utils.ts')

  const base = {
    id: 'p1',
    title: 't',
    content: 'c',
    type: 'text',
    tags: ['a'],
    description: 'd',
    model: 'm',
    negative: 'n',
    params: { k: 1 },
    notes: 'note',
    rating: 3,
    variables: [{ name: 'x' }],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    contentHash: contentHashOf('t', 'c'),
    createdAt: 1,
    updatedAt: 1,
    messages: [{ role: 'user', content: 'hi' }],
  }
  const hash = contentHashOf('t', 'c')

  check('全同 → skip', classifyImport(base, hash, 't', { title: 't', content: 'c' }).action === 'skip')

  check(
    'messages 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', messages: [{ role: 'user', content: 'bye' }] })
      .action === 'update',
  )
  check(
    'negative 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', negative: 'other' }).action === 'update',
  )
  check(
    'tags 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', tags: ['b'] }).action === 'update',
  )
  check(
    'description 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', description: 'x' }).action === 'update',
  )
  check(
    'model 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', model: 'gpt-4' }).action === 'update',
  )
  check(
    'params 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', params: { k: 2 } }).action === 'update',
  )
  check(
    'notes 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', notes: 'new' }).action === 'update',
  )
  check(
    'rating 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', rating: 5 }).action === 'update',
  )
  check(
    'variables 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', variables: [{ name: 'y' }] }).action === 'update',
  )
  check(
    'status 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', status: 'archived' }).action === 'update',
  )
  check(
    'pinned 变 → update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', pinned: true }).action === 'update',
  )
  check(
    'r 字段 undefined → 不触发 update',
    classifyImport(base, hash, 't', { title: 't', content: 'c', messages: undefined }).action === 'skip',
  )
  check('title 变 → update', classifyImport(base, hash, 'other', { title: 'other', content: 'c' }).action === 'update')
  check(
    'hash 变 → update',
    classifyImport(base, 'different', 't', { title: 't', content: 'other' }).action === 'update',
  )
  check('prev undefined → add', classifyImport(undefined, hash, 't', { title: 't', content: 'c' }).action === 'add')
}

/* ---------------- 源同步三态：本地编辑判定 ---------------- */
{
  const { isLocallyEdited } = await import('../src/lib/importdecision.ts')
  const base = { updatedAt: 1000, createdAt: 500 }
  check('无同步基线 → 不判本地已改', isLocallyEdited(base, undefined) === false)
  check('基线之后修改 → 本地已改', isLocallyEdited({ ...base, updatedAt: 2000 }, 1500) === true)
  check('基线之前修改 → 未改', isLocallyEdited({ ...base, updatedAt: 1200 }, 1500) === false)
  check('updatedAt 缺失回退 createdAt', isLocallyEdited({ updatedAt: 0, createdAt: 2000 }, 1500) === true)
}

/* ---------------- csvUnescape：公式注入前缀还原 ---------------- */
{
  const { csvUnescape } = await import('../src/lib/importers.ts')

  check("'= 前缀 → 剥掉", csvUnescape("'=SUM(A1)") === '=SUM(A1)')
  check("'- 前缀 → 剥掉", csvUnescape("'-1+1") === '-1+1')
  check("'+ 前缀 → 剥掉", csvUnescape("'+cmd") === '+cmd')
  check("'@ 前缀 → 剥掉", csvUnescape("'@ref") === '@ref')
  check('普通文本 → 不变', csvUnescape('hello') === 'hello')
  check("'x 前缀 → 不变（非公式字符）", csvUnescape("'x") === "'x")
  check('空串 → 不变', csvUnescape('') === '')
  check("' 单字符 → 不变", csvUnescape("'") === "'")
  check("'= → 剥掉", csvUnescape("'=") === '=')
}

/* ---------------- mergeRawTags：replace 语义 ---------------- */
{
  const { mergeRawTags } = await import('../src/lib/importdecision.ts')

  check('r.tags 提供 → 替换', JSON.stringify(mergeRawTags(['a', 'b'], ['c'])) === '["c"]')
  check('r.tags 空数组 → 清空', JSON.stringify(mergeRawTags(['a'], [])) === '[]')
  check('r.tags undefined → 保留 prev', JSON.stringify(mergeRawTags(['a'], undefined)) === '["a"]')
  check('prev undefined + r.tags undefined → 空', JSON.stringify(mergeRawTags(undefined, undefined)) === '[]')
  check('prev undefined + r.tags 提供 → 用 r', JSON.stringify(mergeRawTags(undefined, ['x'])) === '["x"]')
  check('去重', JSON.stringify(mergeRawTags([], ['a', 'a', 'b'])) === '["a","b"]')
}

/* ---------------- clonePromptAsCopy：副本 remoteId 碰撞防护 ---------------- */
{
  const { clonePromptAsCopy } = await import('../src/lib/importdecision.ts')
  const { contentHashOf } = await import('../src/lib/utils.ts')

  const src = {
    id: 'p1',
    title: '原题',
    content: '正文',
    type: 'text',
    tags: ['a'],
    status: 'active',
    favorite: 0,
    pinned: 1,
    usageCount: 42,
    lastUsedAt: 999,
    remoteId: 'rid-123',
    sourceId: 'src-1',
    contentHash: contentHashOf('原题', '正文'),
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    variables: [],
  }

  const copy = clonePromptAsCopy(src, '（副本）', 1000)
  check('clone 清 remoteId', copy.remoteId === undefined)
  check('clone 清 sourceId', copy.sourceId === null)
  check('clone 重置 usageCount', copy.usageCount === 0)
  check('clone 重置 pinned', copy.pinned === 0)
  check('clone 清 lastUsedAt', copy.lastUsedAt === undefined)
  check('clone 新 id', copy.id !== 'p1')
  check('clone contentHash 重算', copy.contentHash === contentHashOf('原题（副本）', '正文'))

  // 两次 clone 不碰撞
  const copy2 = clonePromptAsCopy(src, '（远端版）', 2000)
  check('两次 clone id 互异', copy.id !== copy2.id)
  check('两次 clone 都无 remoteId', copy.remoteId === undefined && copy2.remoteId === undefined)
  check('远端版 contentHash 正确', copy2.contentHash === contentHashOf('原题（远端版）', '正文'))
}

/* ---------------- classifyImport：type/favorite/author 变更判定补全 ---------------- */
{
  const { classifyImport } = await import('../src/lib/importdecision.ts')
  const { contentHashOf } = await import('../src/lib/utils.ts')

  const base = {
    id: 'p1',
    title: 'a',
    content: 'b',
    type: 'text',
    tags: [],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    contentHash: contentHashOf('a', 'b'),
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  }

  // 仅 favorite 翻转 → update
  const c1 = classifyImport(base, contentHashOf('a', 'b'), 'a', { title: 'a', content: 'b', favorite: true })
  check('favorite 翻转 → update', c1.action === 'update', JSON.stringify(c1))

  // 仅 type 改变 → update
  const c2 = classifyImport(base, contentHashOf('a', 'b'), 'a', { title: 'a', content: 'b', type: 'code' })
  check('type 改变 → update', c2.action === 'update', JSON.stringify(c2))

  // 仅 author 改变 → update
  const c3 = classifyImport({ ...base, author: 'old' }, contentHashOf('a', 'b'), 'a', {
    title: 'a',
    content: 'b',
    author: 'new',
  })
  check('author 改变 → update', c3.action === 'update', JSON.stringify(c3))

  // usageCount 改变 → skip（刻意不参与判定）
  const c4 = classifyImport(base, contentHashOf('a', 'b'), 'a', { title: 'a', content: 'b', usageCount: 42 })
  check('usageCount 改变 → skip', c4.action === 'skip', JSON.stringify(c4))

  // lastUsedAt 改变 → skip（刻意不参与判定）
  const c5 = classifyImport(base, contentHashOf('a', 'b'), 'a', { title: 'a', content: 'b', lastUsedAt: 999 })
  check('lastUsedAt 改变 → skip', c5.action === 'skip', JSON.stringify(c5))

  // 全同字段 → skip（基线不回归）
  const c6 = classifyImport(base, contentHashOf('a', 'b'), 'a', {
    title: 'a',
    content: 'b',
    type: 'text',
    favorite: false,
  })
  check('全同字段 → skip', c6.action === 'skip', JSON.stringify(c6))
}

/* ---------------- 备份包版本历史解析 ---------------- */
{
  const { parseExportedVersions } = await import('../src/lib/importdecision.ts')
  const ids = new Set(['pm_1'])
  const rows = [
    { id: 'v1', promptId: 'pm_1', version: 2, title: 't', content: 'c', createdAt: 1700000000000 },
    {
      id: 'v2',
      promptId: 'pm_1',
      version: 3,
      title: 't',
      content: 'c',
      createdAt: new Date(1700000000000).toISOString(),
    },
    { id: 'v3', promptId: 'pm_other', version: 1, title: 't', content: 'c', createdAt: 1 },
    { id: '', promptId: 'pm_1', version: 1, title: 't', content: 'c', createdAt: 1 },
    { id: 'v4', promptId: 'pm_1', version: 1, title: 't', content: 'c', createdAt: 'not-a-date' },
    null,
  ]
  const parsed = parseExportedVersions(rows, ids)
  check('版本行：合法行保留', parsed.length === 2, String(parsed.length))
  check(
    '版本行：ISO 时间可解析',
    parsed.some((v) => v.id === 'v2' && v.createdAt === 1700000000000),
  )
  check('版本行：过滤其它条目的版本', !parsed.some((v) => v.id === 'v3'))
  check('版本行：空 id / 坏时间丢弃', !parsed.some((v) => v.id === '' || v.id === 'v4'))
  check('版本行：非数组 → []', parseExportedVersions('x', ids).length === 0)
}

/* ---------------- 结构化工作流解析 ---------------- */
{
  const { parsePipeline, totalShotSeconds, MAX_SHOTS } = await import('../src/lib/pipeline.ts')
  const v = parsePipeline(
    {
      kind: 'video',
      logline: '雨夜归途',
      targetDurationSec: 30,
      shots: [
        { action: '雨夜街道', prompt: 'cinematic rain', durationSec: 8, status: 'clip' },
        { action: '', prompt: '' },
      ],
    },
    'video',
  )
  check(
    '视频分镜：合法镜头保留 / 空镜头丢弃',
    !!v && v.kind === 'video' && v.shots.length === 1,
    JSON.stringify(v && v.shots.length),
  )
  check(
    '视频分镜：时长与状态归一',
    !!v && v.kind === 'video' && v.shots[0].durationSec === 8 && v.shots[0].status === 'clip',
  )
  check('视频分镜：总时长可计算', !!v && v.kind === 'video' && totalShotSeconds(v) === 8)
  check('视频分镜：类型不匹配 → undefined', parsePipeline({ kind: 'agent' }, 'video') === undefined)

  const a = parsePipeline(
    {
      kind: 'agent',
      role: '分镜师',
      tools: ['a', 'a', 'b'],
      steps: [{ name: '拆镜', instruction: '按 5 秒拆', checkpoint: true }, {}],
    },
    'agent',
  )
  check(
    '智能体：工具去重 / 空步骤丢弃',
    !!a && a.kind === 'agent' && a.tools.join(',') === 'a,b' && a.steps.length === 1 && a.steps[0].checkpoint === true,
  )

  const big = parsePipeline({ kind: 'video', shots: new Array(300).fill({ action: 'x', prompt: 'y' }) }, 'video')
  check(
    '分镜数量上限截断',
    !!big && big.kind === 'video' && big.shots.length === MAX_SHOTS,
    String(big && big.shots.length),
  )
}

/* ---------------- 旧版分镜 → 视频项目映射 ---------------- */
{
  const { buildProjectFromLegacyPrompt, projectIdForPrompt } = await import('../src/lib/project.ts')
  const prompt = {
    id: 'pm_legacy',
    title: '雨夜',
    content: '兜底正文',
    type: 'video',
    createdAt: 1000,
    updatedAt: 2000,
    pipeline: {
      kind: 'video',
      logline: '归途',
      targetDurationSec: 30,
      aspect: '16:9',
      style: 'noir',
      shots: [
        { id: 'shot_1', durationSec: 8, camera: '中景', action: '街道', prompt: 'rain', status: 'clip' },
        { id: 'shot_2', durationSec: 5, camera: '近景', action: '门', prompt: '', status: 'draft' },
      ],
    },
  }
  const built = buildProjectFromLegacyPrompt(prompt)
  check(
    '迁移：生成项目与镜头',
    !!built && built.project.id === projectIdForPrompt('pm_legacy') && built.shots.length === 2,
  )
  check('迁移：镜头 id 加项目前缀', !!built && built.shots[0].id.startsWith(built.project.id + '_'))
  check('迁移：空镜头提示词用正文兜底', !!built && built.shots[1].prompt === '兜底正文')
  check('迁移：非视频条目返回 null', buildProjectFromLegacyPrompt({ ...prompt, type: 'text' }) === null)
  check(
    '迁移：状态与来源记录正确',
    !!built && built.project.status === 'storyboard' && built.project.legacyPromptId === 'pm_legacy',
  )
}

/* ---------------- 同步包：项目聚合解析 ---------------- */
{
  const { parseProjectBundles } = await import('../src/lib/project.ts')
  const parsed = parseProjectBundles([
    {
      project: { id: 'prj_a', title: 'A', updatedAt: 10, status: 'storyboard' },
      shots: [
        { id: 's1', projectId: 'other', order: 2, durationSec: 999, prompt: 'p', status: 'bad' },
        { id: 's2', order: 1, durationSec: 5, prompt: 'q', params: { seed: 7, sampler: 'euler', bad: { x: 1 } } },
        {},
      ],
    },
    { project: { id: '', title: 'bad' }, shots: [] },
    'x',
  ])
  check('项目包：坏行丢弃', parsed.length === 1, String(parsed.length))
  check(
    '项目包：镜头 projectId 强制归组',
    parsed[0].shots.every((s) => s.projectId === 'prj_a'),
  )
  check('项目包：镜头按 order 排序', parsed[0].shots.map((s) => s.order).join(',') === '1,2')
  const s1 = parsed[0].shots.find((s) => s.id === 's1')
  check('项目包：时长/状态归一', s1.durationSec === 120 && s1.status === 'draft', JSON.stringify(s1))
  const s2 = parsed[0].shots.find((s) => s.id === 's2')
  check(
    '项目包：镜头 params 保留并归一',
    s2?.params?.seed === 7 && s2?.params?.sampler === 'euler' && Object.keys(s2?.params ?? {}).length === 2,
    JSON.stringify(s2?.params),
  )
  check('项目包：坏 params 丢弃为 undefined', s1.params === undefined)
  check('项目包：非数组 → 空', parseProjectBundles('x').length === 0)
}

/* ---------------- 导入边界：评分归一（F-04） ---------------- */
{
  const jsonRows = await parsePrompts('[{"title":"r1","content":"c1","rating":9}]', 'json')
  check('parsePrompts JSON rating 9→5', jsonRows[0].rating === 5)
  const csvRows = await parsePrompts('title,content,rating\nr2,c2,-3\n', 'csv')
  check('parsePrompts CSV rating -3→0', csvRows[0].rating === 0)
  const badRows = await parsePrompts('[{"title":"r3","content":"c3","rating":"abc"}]', 'json')
  check('parsePrompts 非法 rating → undefined', badRows[0].rating === undefined)
}

/* ---------------- 畸形备份/导入输入健壮性（F-14/F-15） ---------------- */
{
  const giantVars = Array.from({ length: 600 }, (_, i) => ({ name: `v${i}`, value: 'x'.repeat(5000) }))
  const data = [
    {
      title: 'm1',
      content: 'c1',
      messages: [null, 123, { role: 'user', content: 'hi' }],
      variables: giantVars,
    },
  ]
  const rows = await parsePrompts(JSON.stringify(data), 'json')
  check(
    'parsePrompts messages:[null,123] 被丢弃',
    rows[0].messages?.length === 1 && rows[0].messages[0].content === 'hi',
  )
  check('parsePrompts 巨型 variables 截断到 500', rows[0].variables?.length === 500)
  check('parsePrompts variable 值截断到 2000', rows[0].variables?.[0]?.value?.length === 2000)
}

/* ---------------- 外部对话导出互操作（ChatGPT / Claude） ---------------- */
{
  const gptNode = (id, parent, children, role, content) => ({
    id,
    parent,
    children,
    message: { author: { role }, content },
  })
  const gpt = await parsePrompts(
    JSON.stringify([
      {
        title: 'GPT 对话',
        mapping: {
          root: { id: 'root', parent: null, children: ['u1'] },
          u1: gptNode('u1', 'root', ['a1'], 'user', { content_type: 'text', parts: ['你好'] }),
          a1: gptNode('a1', 'u1', [], 'assistant', {
            content_type: 'text',
            parts: ['你好，', { text: '有什么可以帮你？' }, { type: 'image' }],
          }),
        },
      },
      { title: '空对话', mapping: {} },
    ]),
    'json',
  )
  check(
    'ChatGPT 导出映射为 chat 条目（空 mapping 跳过）',
    gpt.length === 1 && gpt[0].type === 'chat' && gpt[0].title === 'GPT 对话',
    JSON.stringify(gpt.map((x) => ({ title: x.title, type: x.type }))),
  )
  check(
    'ChatGPT 导出消息/正文正确',
    gpt[0]?.messages?.length === 2 &&
      gpt[0].messages[0].role === 'user' &&
      gpt[0].messages[1].role === 'assistant' &&
      gpt[0].messages[1].content === '你好，有什么可以帮你？' &&
      gpt[0].content === '你好，有什么可以帮你？',
    JSON.stringify({ messages: gpt[0]?.messages, content: gpt[0]?.content }),
  )

  const claude = await parsePrompts(
    JSON.stringify([
      {
        uuid: 'c1',
        name: 'Claude 对话',
        chat_messages: [
          { sender: 'human', text: '问' },
          { sender: 'assistant', text: '答' },
        ],
      },
      { uuid: 'c2', name: '空对话', chat_messages: [] },
    ]),
    'json',
  )
  check(
    'Claude 导出映射为 chat 条目（sender human→user / assistant→assistant）',
    claude.length === 1 &&
      claude[0].type === 'chat' &&
      claude[0].title === 'Claude 对话' &&
      claude[0].messages?.[0]?.role === 'user' &&
      claude[0].messages?.[1]?.role === 'assistant' &&
      claude[0].content === '答',
    JSON.stringify({ title: claude[0]?.title, messages: claude[0]?.messages }),
  )
}

summary()
