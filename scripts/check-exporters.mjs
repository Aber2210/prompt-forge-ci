/**
 * 导出格式回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：CSV 选列（默认形状不变 / 目录序 / 可选列取值 / 公式注入防御）、
 *      Markdown YAML frontmatter（js-yaml 实际解析往返、特殊字符不破坏块结构）。
 *
 * 用法：npm run check:exporters
 */
import yaml from 'js-yaml'
import { toCsv, toMarkdown, exportPreview, CSV_COLUMNS, CSV_DEFAULT_COLS } from '../src/lib/exporters.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const groupName = (id) => (id === 'g1' ? '绘画/人像' : '')
const P = {
  title: '基础标题',
  type: 'text',
  content: '正文内容',
  negative: '负向词',
  description: '描述',
  tags: ['标签甲', '标签乙'],
  groupId: 'g1',
  model: 'm1',
  favorite: 1,
  usageCount: 7,
  status: 'archived',
  pinned: 1,
  rating: 4,
  notes: '备注甲',
  variables: [{ name: 'topic', label: '主题', value: '大模型', required: true }],
  createdAt: 1700000000000,
  updatedAt: 1700000100000,
  author: '作者甲',
}
const prompts = [P]

console.log('\nCSV 选列断言\n')

const def = toCsv(prompts, groupName)
const defHeader = def.split('\n')[0].replace('﻿', '')
check(
  '默认导出列与既有 11 列一致（形状不随选列功能变化）',
  defHeader === 'title,type,content,negative,description,tags,group,model,favorite,usageCount,updatedAt',
  defHeader,
)
check('输出以 UTF-8 BOM 开头', def.startsWith('﻿'))

const sel = toCsv(prompts, groupName, ['status', 'title', 'pinned'])
const selLines = sel.split('\n')
check('选列只输出所选列', selLines[0].replace('﻿', '') === 'title,status,pinned', selLines[0])
check('列顺序按目录序（与勾选顺序无关）', selLines[0].replace('﻿', '') === 'title,status,pinned')
check('可选列取值正确', selLines[1].startsWith('基础标题,archived,1'), selLines[1])

const notesCol = toCsv(prompts, groupName, ['notes', 'variables', 'author', 'rating', 'createdAt']).split('\n')[1]
check(
  '备注/变量/作者/评分/创建时间列取值正确（按目录序：rating 在前）',
  notesCol.startsWith('4,备注甲') && notesCol.includes('topic') && notesCol.includes('作者甲'),
  notesCol,
)

check('空列数组退回默认列', toCsv(prompts, groupName, []).split('\n')[0].replace('﻿', '') === defHeader)
check('未知列名被忽略', toCsv(prompts, groupName, ['title', 'nope']).split('\n')[0].replace('﻿', '') === 'title')

const inj = toCsv([{ ...P, title: '=SUM(A1)', content: '@cmd' }], groupName, ['title', 'content']).split('\n')[1]
check('公式注入防御（= @ 开头单元格前置单引号）', inj.startsWith(`'=SUM(A1)`) && inj.includes(`'@cmd`), inj)

console.log('\nMarkdown frontmatter 断言\n')

const mdPlain = toMarkdown(prompts, groupName)
check('默认不输出 frontmatter', !mdPlain.includes('\n---\n') && !mdPlain.includes('created:'), '')

const mdFm = toMarkdown(prompts, groupName, { frontmatter: true })
const blocks = [...mdFm.matchAll(/^---\n([\s\S]*?)\n---$/gm)].map((m) => m[1])
check('frontmatter 开启时每条一个 --- 块', blocks.length === 1, `块数 ${blocks.length}`)

let doc = null
try {
  doc = yaml.load(blocks[0])
} catch (e) {
  doc = null
}
check('frontmatter 是合法 YAML（js-yaml 解析成功）', !!doc, blocks[0]?.slice(0, 60))
check('title/type 往返一致', doc?.title === '基础标题' && doc?.type === 'text', JSON.stringify(doc?.title))
check('tags 数组往返一致', Array.isArray(doc?.tags) && doc.tags.join(',') === '标签甲,标签乙')
check(
  'group/favorite/pinned/status 取值正确',
  doc?.group === '绘画/人像' && doc?.favorite === true && doc?.pinned === true && doc?.status === 'archived',
)
check(
  'rating 为数值、created/updated 为 ISO 字符串',
  doc?.rating === 4 && typeof doc?.created === 'string' && String(doc?.created).includes('T'),
)
check('frontmatter 后正文仍在', mdFm.includes('正文内容'))

// 结构注入：title 含换行 + 伪 frontmatter 分隔符 + YAML 特殊字符
const evilTitle = 'a\n---\ntitle: 伪造\n---\nb: "q" # c'
const mdEvil = toMarkdown([{ ...P, title: evilTitle, tags: ['x\ny'] }], groupName, { frontmatter: true })
// 块结构只看 frontmatter 区（首个 Markdown 标题之前），正文区另有标题单行化断言
const fmRegion = mdEvil.split(/\n### /)[0]
const bodyRegion = mdEvil.slice(fmRegion.length)
const evilBlocks = [...fmRegion.matchAll(/^---\n([\s\S]*?)\n---$/gm)].map((m) => m[1])
check('恶意 title 不截断 frontmatter 块（仍只有一个块）', evilBlocks.length === 1, `块数 ${evilBlocks.length}`)
check(
  '恶意 title 不在正文伪造 --- 结构行（标题单行化）',
  !bodyRegion.split('\n').some((l) => l.trim() === '---'),
  JSON.stringify(bodyRegion.slice(0, 60)),
)
let evilDoc = null
try {
  evilDoc = yaml.load(evilBlocks[0])
} catch (e) {
  evilDoc = null
}
check(
  '恶意 title YAML 往返一致（换行/引号/冒号/# 全部转义）',
  evilDoc?.title === evilTitle,
  JSON.stringify(evilDoc?.title),
)
check('标签含换行也能往返', Array.isArray(evilDoc?.tags) && evilDoc.tags[0] === 'x\ny', JSON.stringify(evilDoc?.tags))

// 无 rating 时字段省略；status 默认 active
const minimal = {
  title: 't',
  type: 'text',
  content: 'c',
  tags: [],
  groupId: null,
  favorite: 0,
  pinned: 0,
  usageCount: 0,
  status: 'active',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
}
const mdMin = toMarkdown([minimal], groupName, { frontmatter: true })
const minBlocks = [...mdMin.matchAll(/^---\n([\s\S]*?)\n---$/gm)].map((m) => m[1])
let minDoc = null
try {
  minDoc = yaml.load(minBlocks[0])
} catch (e) {
  minDoc = null
}
check(
  '无评分省略 rating 字段、空标签为空数组',
  minDoc && !('rating' in minDoc) && Array.isArray(minDoc.tags) && minDoc.tags.length === 0,
  minBlocks[0],
)
check(
  'CSV_COLUMNS 键唯一且默认列都在目录里',
  new Set(CSV_COLUMNS.map((c) => c.key)).size === CSV_COLUMNS.length &&
    CSV_DEFAULT_COLS.every((k) => CSV_COLUMNS.some((c) => c.key === k)),
)

console.log('\n导出预览断言\n')

const many = [P, { ...P, title: '第二条' }, { ...P, title: '第三条' }, { ...P, title: '第四条' }]
const prevCsv = exportPreview('csv', many, groupName, { cols: ['title', 'status'] })
const realCsv = toCsv(many.slice(0, 3), groupName, ['title', 'status'])
check('CSV 预览表头与真实导出一致', prevCsv.split('\n')[0] === realCsv.split('\n')[0], prevCsv.split('\n')[0])
check(
  'CSV 预览行是真实导出的前缀',
  realCsv
    .split('\n')
    .slice(0, 4)
    .every((l, i) => prevCsv.split('\n')[i] === l),
)
check('CSV 预览标注条数（预览 3 / 共 4）', prevCsv.includes('预览前 3 条，共 4 条'), prevCsv.split('\n').pop())
check('CSV 预览尊重选列（未选列不出现）', !prevCsv.includes('content') && prevCsv.includes('status'))

const prevMd = exportPreview('markdown', many, groupName, { frontmatter: true, maxChars: 2000 })
check(
  'Markdown 预览含 frontmatter 块与标题行',
  prevMd.includes('---') && prevMd.includes('title: "基础标题"') && prevMd.includes('### 基础标题'),
  prevMd.slice(0, 50),
)
const prevMdPlain = exportPreview('markdown', prompts, groupName, {})
check('Markdown 预览默认无 frontmatter', !prevMdPlain.includes('created:'))

const prevJson = exportPreview('json', many, groupName, { groups: [], sources: [] })
check('JSON 预览含备份包格式标记', prevJson.includes('"format": "prompt-forge"'), prevJson.slice(0, 40))
check('空列表预览给出提示', exportPreview('csv', [], groupName) === '（没有可导出的条目）')
check('截断时输出省略标记', exportPreview('json', many, groupName, { maxChars: 50 }).includes('…（预览前'))

/* ---------------- v2 备份包：稳定 id 与版本历史 ---------------- */
{
  const { toJsonBundle } = await import('../src/lib/exporters.ts')
  const p = {
    ...P,
    id: 'pm_1',
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    pipeline: { kind: 'video', logline: '雨夜', targetDurationSec: 10, aspect: '16:9', style: '', shots: [] },
  }
  const g = [{ id: 'g1', name: '绘画', parentId: null, order: 0, createdAt: 1, updatedAt: 1 }]
  const s = [
    {
      id: 's1',
      name: '源',
      url: 'https://example.com/x',
      format: 'auto',
      kind: 'remote',
      enabled: 1,
      groupId: null,
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  ]
  const v = [
    { id: 'ver_1', promptId: 'pm_1', version: 1, title: '旧标题', content: '旧正文', createdAt: 1700000000000 },
    { id: 'ver_2', promptId: 'pm_other', version: 1, title: '别的', content: 'x', createdAt: 1700000000000 },
  ]
  const withV = JSON.parse(toJsonBundle([p], g, s, v))
  check(
    'v2 包含版本历史',
    withV.version === 2 && withV.versions.length === 1,
    JSON.stringify({ v: withV.version, n: withV.versions?.length }),
  )
  check('v2 保留稳定 id', withV.prompts[0].id === 'pm_1' && withV.groups[0].id === 'g1' && withV.sources[0].id === 's1')
  check('v2 时间戳为毫秒数', withV.prompts[0].createdAt === 1700000000000)
  check(
    'v2 保留结构化工作流',
    withV.prompts[0].pipeline?.kind === 'video' && withV.prompts[0].pipeline.logline === '雨夜',
  )
  check('版本按导出条目过滤', withV.versions[0].promptId === 'pm_1')
  const noV = JSON.parse(toJsonBundle([p], g, s))
  check('不传 versions → v1 且无该字段', noV.version === 1 && !('versions' in noV))

  const proj = {
    id: 'prj_1',
    title: '片子',
    logline: '',
    targetDurationSec: 10,
    aspect: '16:9',
    style: '',
    status: 'storyboard',
    createdAt: 1,
    updatedAt: 2,
  }
  const shot = {
    id: 'sh1',
    projectId: 'prj_1',
    order: 0,
    durationSec: 5,
    camera: '',
    action: 'A',
    prompt: 'p',
    status: 'draft',
    createdAt: 1,
    updatedAt: 1,
  }
  const withP = JSON.parse(toJsonBundle([p], g, s, undefined, [{ project: proj, shots: [shot] }]))
  check('v3 包含视频项目', withP.version === 3 && withP.projects.length === 1 && withP.projects[0].shots.length === 1)
  check('v3 不夹带 versions 字段', !('versions' in withP))
}

summary()
