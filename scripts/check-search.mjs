/**
 * 搜索语法与过滤规则的回归断言（纯逻辑，不开浏览器）
 *
 * 背景：group: / src: / is:archived 三个语法曾全部失效——
 * 前两个拿 id 去匹配用户输入的「名字」，第三个被 status 前置过滤吃掉。
 * 这里把它们钉死，防止回归。
 *
 * 用法：npm run check:search
 */
import { parseQuery, engine, suggestTerms, tokenSuggestions, parseDateVal } from '../src/lib/search.ts'
import { updateFilteredList } from '../src/lib/filtered-list.ts'
import { suggestionPrefix } from '../src/lib/search-suggest.ts'

// 与生产派生列表同路径（整表重建）；filterPrompts 已并入 updateFilteredList 的过滤/排序上下文
const filterPrompts = (all, opts) => updateFilteredList(null, all, opts, 0).list

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

/* ---------------- 测试数据 ---------------- */

const G_PAINT = 'grp_paint'
const G_PORTRAIT = 'grp_portrait' // 挂在「绘画」下
const G_CODE = 'grp_code'
const S_LOCAL = 'src_local'
const S_OFFICIAL = 'src_official'

// 与 App.tsx 一致：分组用完整路径
const groupNames = new Map([
  [G_PAINT, '绘画'],
  [G_PORTRAIT, '绘画/人像'],
  [G_CODE, '编程'],
])
const sourceNames = new Map([
  [S_LOCAL, '本地库'],
  [S_OFFICIAL, 'prompts.chat 官方库'],
])

const mk = (id, title, extra = {}) => ({
  id,
  title,
  content: '正文内容',
  type: 'text',
  tags: [],
  groupId: null,
  sourceId: null,
  status: 'active',
  favorite: 0,
  pinned: 0,
  usageCount: 0,
  variables: [],
  createdAt: 1,
  updatedAt: 1,
  ...extra,
})

const all = [
  mk('p1', '绘画提示词', { groupId: G_PAINT, sourceId: S_LOCAL, tags: ['写作'], type: 'image' }),
  mk('p2', '归档的那条', { groupId: G_PAINT, sourceId: S_LOCAL, status: 'archived' }),
  mk('p3', '回收站的那条', { groupId: G_CODE, status: 'trashed' }),
  mk('p4', '人像子分组的', { groupId: G_PORTRAIT, sourceId: S_LOCAL }),
  mk('p5', '编程的', { groupId: G_CODE, sourceId: S_OFFICIAL, favorite: 1, type: 'code' }),
  mk('p6', '含变量的', { groupId: G_CODE, type: 'code', content: '你好 {{name}}', variables: [{ name: 'name' }] }),
]

const base = {
  query: '',
  types: [],
  tags: [],
  groupIds: null,
  sourceId: null,
  status: 'active',
  favoriteOnly: false,
  sort: 'updated',
  sortDir: 'desc',
  groupNames,
  sourceNames,
}

/** 等待索引建完（rebuild 是异步的） */
engine.setAll(all)
for (let i = 0; i < 300 && !engine.ready; i++) await new Promise((r) => setTimeout(r, 10))

const ids = (q, extra = {}) =>
  filterPrompts(all, { ...base, query: q, ...extra })
    .map((p) => p.id)
    .sort()

const eq = (name, q, expect, extra) => {
  const got = ids(q, extra)
  check(
    name,
    JSON.stringify(got) === JSON.stringify(expect),
    `query=${JSON.stringify(q)} → ${JSON.stringify(got)}${JSON.stringify(got) === JSON.stringify(expect) ? '' : `（期望 ${JSON.stringify(expect)}）`}`,
  )
}

console.log('\n搜索语法回归断言\n')

/* ---------------- parseQuery ---------------- */

const pq = (s) => parseQuery(s)
check('group: 解析出分组名', pq('group:绘画').groups[0] === '绘画')
check('src: 解析出源名', pq('src:本地').sources[0] === '本地')
check('#标签 解析', pq('#写作').tags[0] === '写作')
check('tag: 解析', pq('tag:写作').tags[0] === '写作')
check('type: 英文值', pq('type:image').types[0] === 'image')
check('type: 中文别名', pq('type:图像').types[0] === 'image')
check('is:fav', pq('is:fav').favOnly === true)
check('is:archived', pq('is:archived').archivedOnly === true)
check('is:var', pq('is:var').hasVar === true)
check('-排除词', pq('-删除').notTerms[0] === '删除')
check(
  '"精确短语" 进入 phrases 约束数组',
  JSON.stringify(pq('"两个词"').phrases) === '["两个词"]',
  JSON.stringify(pq('"两个词"')),
)
check(
  '-"排除短语" 解析为完整 notTerms 且不产生引号碎片',
  JSON.stringify(pq('-"两个 词"').notTerms) === '["两个 词"]' && pq('-"两个 词"').terms.length === 0,
  JSON.stringify(pq('-"两个 词"')),
)

/* ---------------- filterPrompts：三个曾失效的语法 ---------------- */

eq('group: 按名字命中', 'group:绘画', ['p1', 'p4'])
eq('group: 命中子分组（完整路径）', 'group:人像', ['p4'])
eq('group: 不相关分组不串味', 'group:编程', ['p5', 'p6'])
eq('group: 不存在则为空', 'group:不存在', [])
eq('src: 按源名字命中', 'src:本地', ['p1', 'p4'])
eq('src: 官方库', 'src:官方', ['p5'])
eq('is:archived 能跨视图捞出归档', 'is:archived', ['p2'])

/* ---------------- 其余过滤规则（回归护栏） ---------------- */

eq('tag: 按名过滤', 'tag:写作', ['p1'])
eq('is:fav 仅收藏', 'is:fav', ['p5'])
eq('is:var 仅含变量', 'is:var', ['p6'])
eq('type:code 按类型', 'type:code', ['p5', 'p6'])
eq('type: 中文别名过滤', 'type:代码', ['p5', 'p6'])
eq('-排除词按标题/正文生效', '-提示词', ['p4', 'p5', 'p6'])
eq('-排除词不误伤同组不同名', '-绘画', ['p4', 'p5', 'p6'])
eq('正文全文搜索', '绘画', ['p1'])

/* ---------------- 精确短语与排除短语端到端（M-018：验证连续词序匹配而非剥引号分词 AND） ---------------- */
{
  const phraseDocs = [
    mk('ph_exact', '甲', { content: '两个词 紧挨着出现' }),
    mk('ph_rev', '乙', { content: '词 两个 逆序排列' }),
    mk('ph_gap', '丙', { content: '两个 隔着字 词' }),
  ]
  try {
    engine.upsertMany(phraseDocs)
    await settle()
    const phraseIds = (q) =>
      filterPrompts(phraseDocs, { ...base, query: q })
        .map((p) => p.id)
        .sort()
    check(
      '"两个词" 精确短语只命中连续相邻词序，拒绝逆序/隔词',
      JSON.stringify(phraseIds('"两个词"')) === '["ph_exact"]',
      JSON.stringify(phraseIds('"两个词"')),
    )
    check(
      '-"两个词" 排除完整短语，保留仅含分开词的文档',
      JSON.stringify(phraseIds('-"两个词"')) === '["ph_gap","ph_rev"]',
      JSON.stringify(phraseIds('-"两个词"')),
    )
  } finally {
    // 清理临时索引进项，避免影响后续全局 engine 条目数断言
    engine.removeMany(phraseDocs.map((p) => p.id))
    await settle()
  }
}

eq('组合：正文 + group:', '绘画 group:绘画', ['p1'])
eq('组合：正文 + src:', '人像 src:本地', ['p4'])
eq('归档视图下不看 active', '', ['p2'], { status: 'archived' })
eq('回收站视图', '', ['p3'], { status: 'trashed' })

/* ---------------- 排序 ---------------- */

// 中文按拼音排，所以不能断言某个具体元素在首位，只能断言整体有序
const sortedIds = filterPrompts(all, { ...base, sort: 'title', sortDir: 'asc' }).map((p) => p.id)
const titles = sortedIds.map((id) => all.find((p) => p.id === id).title)
const asc = titles.every((t, i) => i === 0 || titles[i - 1].localeCompare(t, 'zh-Hans-CN') <= 0)
check('按标题升序（中文按拼音）', asc, titles.join(' < '))
const descIds = filterPrompts(all, { ...base, sort: 'title', sortDir: 'desc' }).map((p) => p.id)
check('降序是升序的逆序', JSON.stringify(descIds) === JSON.stringify([...sortedIds].reverse()))

const pinned = filterPrompts([...all, mk('p7', '置顶的', { pinned: 1, groupId: G_PAINT })], {
  ...base,
  sort: 'updated',
  sortDir: 'desc',
})
check('置顶项排最前', pinned[0]?.id === 'p7', `首位=${pinned[0]?.id}`)

/* ---------------- 索引增量维护 ---------------- */
/* MiniSearch 没有 update：改一条要先 remove 旧 doc 再 add 新 doc，
   所以引擎内部存了一份「已入索引的 doc 快照」。下面是这套增量的正确性护栏。 */

async function settle() {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 0))
    if (engine.pending === 0) return
  }
}

let list = [...all]
const findIds = (query) =>
  filterPrompts(list, { ...base, query })
    .map((p) => p.id)
    .sort()
const has = (query, id) => findIds(query).includes(id)

check('增量前索引已就绪', engine.ready === true)

const x1 = mk('x1', '独角兽蛋糕', { content: '独角兽蛋糕的做法' })
list.push(x1)
engine.upsert(x1)
await settle()
check('增量新增：pending 清空', engine.pending === 0, `pending=${engine.pending}`)
check('增量新增：新条目可被搜到', has('独角兽', 'x1'), JSON.stringify(findIds('独角兽')))

// 改内容：旧词查不到、新词查得到——验证是「替换」而不是两条并存
// 标题也要一起改，否则「独角兽」仍会命中标题，测不出替换是否生效
const x1b = { ...x1, title: '火龙果奶昔', content: '火龙果奶昔的做法' }
list = list.map((p) => (p.id === 'x1' ? x1b : p))
engine.upsert(x1b)
await settle()
check('增量替换：旧词不再命中', !has('独角兽', 'x1'), JSON.stringify(findIds('独角兽')))
check('增量替换：新词可以命中', has('火龙果', 'x1'), JSON.stringify(findIds('火龙果')))

const many = Array.from({ length: 50 }, (_, i) => mk(`m${i}`, `批量条目${i}`, { content: `共生词${i}` }))
list.push(...many)
engine.upsertMany(many)
await settle()
check('批量 upsert：pending 清空', engine.pending === 0, `pending=${engine.pending}`)
check('批量 upsert：条目可被搜到', has('共生词7', 'm7'), JSON.stringify(findIds('共生词7')))

for (const m of many) engine.remove(m.id)
list = list.filter((p) => !p.id.startsWith('m'))
await settle()
check('增量删除：条目不再命中', findIds('共生词7').length === 0, JSON.stringify(findIds('共生词7')))

// 大量增删之后，原有数据不能被搞坏
check('增量操作后原有数据仍可搜到', has('绘画', 'p1'), JSON.stringify(findIds('绘画')))
check('增量操作后原有条目数不变', engine.size === list.length, `docs=${engine.size} list=${list.length}`)

/* ---------------- 空结果近似建议（suggestTerms） ---------------- */
console.log('\n— 空结果近似建议 —')
{
  const vocab = ['写作技巧', '写作', '绘画教程', '产品文案', '代码审查清单']
  const s1 = suggestTerms('写作技项', vocab, 3)
  check('错别字能给出近似建议', s1.includes('写作技巧'), JSON.stringify(s1))
  const s2 = suggestTerms('绘画教村', vocab, 3)
  check('单字错别字能给出近似建议', s2.includes('绘画教程'), JSON.stringify(s2))
  const s3 = suggestTerms('写作', vocab, 3)
  check('完全一致的候选不算建议', !s3.includes('写作'), JSON.stringify(s3))
  const s4 = suggestTerms('写作', ['写作'], 3)
  check('唯一精确命中时无建议', s4.length === 0, JSON.stringify(s4))
  const s5 = suggestTerms('', vocab, 3)
  check('空查询无建议', s5.length === 0)
  const s6 = suggestTerms('彻底无关词汇xyz', vocab, 3)
  check('无关词不硬凑建议', s6.length === 0, JSON.stringify(s6))
}

/* ---------------- tag:/type:/is: 自动补全（tokenSuggestions） ---------------- */
console.log('\n— 过滤键自动补全 —')
{
  const tags = ['写作', '文案', '编程']
  const t1 = tokenSuggestions('tag:写', tags)
  check('tag: 前缀补全', t1 && t1.items.includes('写作') && t1.fragment === '写', JSON.stringify(t1))
  const t2 = tokenSuggestions('foo tag:', tags)
  check('token 位于末尾才提示', t2 !== null && t2.items.length === 3, JSON.stringify(t2))
  const t3 = tokenSuggestions('tag:写作 编程', tags)
  check('token 后有空格不再提示', t3 === null, JSON.stringify(t3))
  const t4 = tokenSuggestions('type:im', tags)
  check('type: 英文值补全', t4 && t4.items.includes('image'), JSON.stringify(t4))
  const t5 = tokenSuggestions('type:图', tags)
  check('type: 中文标签补全', t5 && t5.items.includes('image'), JSON.stringify(t5))
  const t6 = tokenSuggestions('is:f', tags)
  check('is: 值补全', t6 && t6.items.includes('fav'), JSON.stringify(t6))
  const t7 = tokenSuggestions('普通查询词', tags)
  check('普通词无补全', t7 === null)
}

/* ---------------- parseDateVal：日期值解析 ---------------- */
console.log('\n— 日期值解析 —')
{
  const NOW = 1_800_000_000_000 // 固定锚点，不依赖真实时钟
  const D = (y, mo, d) => new Date(y, mo - 1, d).getTime()

  check('绝对日期 YYYY-MM-DD', parseDateVal('2026-01-15', NOW) === D(2026, 1, 15))
  check('绝对日期月末', parseDateVal('2026-12-31', NOW) === D(2026, 12, 31))
  check('相对天 7d', parseDateVal('7d', NOW) === NOW - 7 * 86_400_000)
  check('相对周 2w', parseDateVal('2w', NOW) === NOW - 14 * 86_400_000)
  check('相对月 3m（30 天/月）', parseDateVal('3m', NOW) === NOW - 90 * 86_400_000)
  check('非法词返回 null', parseDateVal('banana', NOW) === null)
  check('非法月份返回 null', parseDateVal('2026-13-01', NOW) === null)
  check('溢出日期 2026-02-30 返回 null', parseDateVal('2026-02-30', NOW) === null)
  check('非闰年 2026-02-29 返回 null', parseDateVal('2026-02-29', NOW) === null)
  check('闰年 2024-02-29 合法', parseDateVal('2024-02-29', NOW) === D(2024, 2, 29))
  check('空串返回 null', parseDateVal('', NOW) === null)
}

/* ---------------- before:/after: 解析与过滤 ---------------- */
console.log('\n— 日期范围过滤 —')
{
  const pq2 = (s) => parseQuery(s, 1_800_000_000_000)
  check('before: 绝对日期解析', pq2('before:2026-02-01').before === new Date(2026, 1, 1).getTime())
  check('after: 绝对日期解析', pq2('after:2026-02-01').after === new Date(2026, 1, 1).getTime())
  check('before: 相对值', pq2('before:7d').before === 1_800_000_000_000 - 7 * 86_400_000)
  check('before: 非法值静默丢弃', pq2('before:banana').before === undefined)
  check('after: 非法值静默丢弃', pq2('after:xyz').after === undefined)

  // 过滤语义：before = 上界不含、after = 下界含
  const boundary = new Date(2026, 1, 1).getTime() // 2 月 1 日 0 点
  const dateAll = [
    mk('d1', '一月条目', { updatedAt: new Date(2026, 0, 10).getTime() }),
    mk('d2', '三月条目', { updatedAt: new Date(2026, 2, 10).getTime() }),
    mk('d3', '六月条目', { updatedAt: new Date(2026, 5, 10).getTime() }),
    mk('d4', '边界条目', { updatedAt: boundary }),
  ]
  const dIds = (q) =>
    filterPrompts(dateAll, { ...base, query: q })
      .map((p) => p.id)
      .sort()

  const r1 = dIds('before:2026-02-01')
  check('before: 上界不含（恰好在界外）', JSON.stringify(r1) === JSON.stringify(['d1']), `→ ${JSON.stringify(r1)}`)
  const r2 = dIds('after:2026-02-01')
  check(
    'after: 下界含（恰好在界上）',
    JSON.stringify(r2) === JSON.stringify(['d2', 'd3', 'd4']),
    `→ ${JSON.stringify(r2)}`,
  )
  const r3 = dIds('after:2026-02-01 before:2026-05-01')
  check('after+before 区间', JSON.stringify(r3) === JSON.stringify(['d2', 'd4']), `→ ${JSON.stringify(r3)}`)
  const r4 = dIds('before:2020-01-01')
  check('before: 过早则为空', r4.length === 0, `→ ${JSON.stringify(r4)}`)
}

/* ---------------- OR 布尔组合 ---------------- */
console.log('\n— OR 布尔组合 —')
{
  // —— 纯解析 ——
  const g = (s) => JSON.stringify(parseQuery(s).termGroups)
  check('a OR b → 单组', g('a OR b') === '[["a","b"]]', g('a OR b'))
  check('a OR b c → (a OR b) AND c', g('a OR b c') === '[["a","b"],["c"]]', g('a OR b c'))
  check('a OR b OR c → 三合一', g('a OR b OR c') === '[["a","b","c"]]', g('a OR b OR c'))
  check('首部 OR 丢弃', g('OR a') === '[["a"]]', g('OR a'))
  check('尾部 OR 丢弃', g('a OR') === '[["a"]]', g('a OR'))
  check('连续 OR 折叠', g('a OR OR b') === '[["a","b"]]', g('a OR OR b'))
  check('小写 or 当普通词', g('a or b') === '[["a"],["or"],["b"]]', g('a or b'))
  check('无 OR 每词一组', g('a b c') === '[["a"],["b"],["c"]]', g('a b c'))

  // —— 召回效果（用现有测试数据）——
  eq('OR 组内任一命中', '人像 OR 编程', ['p4', 'p5'])
  eq('OR 与 AND 组合：交集为空', '人像 OR 编程 提示词', [])
  eq('OR 与 AND 组合：交集命中', '绘画 OR 人像 提示词', ['p1'])
  eq('单组 OR 等价并集', '绘画 OR 编程', ['p1', 'p5'])
}

/* ---------------- notes / model 可搜索 ---------------- */
console.log('\n— notes / model 索引 —')
{
  const nm = [
    mk('n1', '条目甲', { notes: '内部备注关键词', model: 'gpt-4o' }),
    mk('n2', '条目乙', { notes: '别的备注', model: 'claude-3' }),
    mk('n3', '条目丙', { content: '普通内容' }),
  ]
  engine.upsertMany(nm)
  for (let i = 0; i < 200 && engine.pending > 0; i++) await new Promise((r) => setTimeout(r, 5))
  const ids = (q) =>
    filterPrompts(nm, { ...base, query: q })
      .map((p) => p.id)
      .sort()
  const r1 = ids('内部备注')
  check('notes 可搜索', JSON.stringify(r1) === JSON.stringify(['n1']), `→ ${JSON.stringify(r1)}`)
  const r2 = ids('gpt-4o')
  check('model 可搜索', JSON.stringify(r2) === JSON.stringify(['n1']), `→ ${JSON.stringify(r2)}`)
  const r3 = ids('claude')
  check('model 前缀搜索', JSON.stringify(r3) === JSON.stringify(['n2']), `→ ${JSON.stringify(r3)}`)
}

/* ---------------- used: / is:unused 过滤 ---------------- */
console.log('\n— 使用次数过滤 —')
{
  const usage = [
    mk('u1', '用过多次', { usageCount: 10 }),
    mk('u2', '用过一次', { usageCount: 1 }),
    mk('u3', '没用过', { usageCount: 0 }),
    mk('u4', '也用过', { usageCount: 5 }),
  ]
  const ids = (q) =>
    filterPrompts(usage, { ...base, query: q })
      .map((p) => p.id)
      .sort()
  const pq = (s) => parseQuery(s)

  check('used:>=5 解析', pq('used:>=5').usageMin === 5, String(pq('used:>=5').usageMin))
  check('used:3 解析', pq('used:3').usageMin === 3, String(pq('used:3').usageMin))
  check('used:>2 解析', pq('used:>2').usageMin === 3, String(pq('used:>2').usageMin))
  check('used: 非法值不设', pq('used:abc').usageMin === undefined)

  const r1 = ids('used:>=5')
  check('used:>=5 过滤', JSON.stringify(r1) === JSON.stringify(['u1', 'u4']), `→ ${JSON.stringify(r1)}`)
  const r2 = ids('used:>=1')
  check('used:>=1 过滤', JSON.stringify(r2) === JSON.stringify(['u1', 'u2', 'u4']), `→ ${JSON.stringify(r2)}`)
  const r3 = ids('used:0')
  check(
    'used:0 = 至少 0 次（全部）',
    JSON.stringify(r3) === JSON.stringify(['u1', 'u2', 'u3', 'u4']),
    `→ ${JSON.stringify(r3)}`,
  )

  check('is:unused 解析', pq('is:unused').unusedOnly === true)
  const r4 = ids('is:unused')
  check('is:unused 过滤', JSON.stringify(r4) === JSON.stringify(['u3']), `→ ${JSON.stringify(r4)}`)
}

/* ---------------- tokenSuggestions 扩展 ---------------- */
console.log('\n— 补全扩展 —')
{
  const opts = { groups: ['绘画', '编程', '写作'], sources: ['本地', '官方'] }
  const ts = (input) => tokenSuggestions(input, ['写作', '文案'], opts)

  const g1 = ts('group:绘')
  check('group: 补全', g1 !== null && g1.items.includes('绘画'), JSON.stringify(g1))
  const g2 = ts('分组:编')
  check('分组: 中文键补全', g2 !== null && g2.items.includes('编程'), JSON.stringify(g2))
  const s1 = ts('src:本')
  check('src: 补全', s1 !== null && s1.items.includes('本地'), JSON.stringify(s1))
  const r1 = ts('rating:>=')
  check('rating: 补全', r1 !== null && r1.items.length > 0, JSON.stringify(r1))
  const u1 = ts('used:>=')
  check('used: 补全', u1 !== null && u1.items.length > 0, JSON.stringify(u1))
  const b1 = ts('before:7')
  check('before: 补全', b1 !== null && b1.items.includes('7d'), JSON.stringify(b1))
  const a1 = ts('after:2')
  check('after: 补全', a1 !== null && a1.items.length > 0, JSON.stringify(a1))
  const is1 = ts('is:un')
  check('is:unused 补全', is1 !== null && is1.items.includes('unused'), JSON.stringify(is1))
  check('普通词无补全', ts('hello') === null)

  // 补全前缀必须保留原过滤键（旧实现把 group:/src:/rating:/used:/before:/after: 全拼成 is:）
  for (const [key, want] of [
    ['group:', 'group'],
    ['分组:', 'group'],
    ['src:', 'src'],
    ['源:', 'src'],
    ['rating:', 'rating'],
    ['评分:', 'rating'],
    ['used:', 'used'],
    ['使用:', 'used'],
    ['before:', 'before'],
    ['after:', 'after'],
    ['tag:', 'tag'],
    ['标签:', 'tag'],
    ['type:', 'type'],
    ['类型:', 'type'],
    ['is:', 'is'],
    ['GROUP:', 'group'],
  ]) {
    check(`补全前缀 ${key} → ${want}`, suggestionPrefix(key) === want, suggestionPrefix(key))
  }
}

/* ---------------- 全量构建期间变更不丢失（搜索索引竞态） ---------------- */
console.log('\n— 构建期间并发变更 —')
{
  const mk = (i) => ({
    id: `race_${i}`,
    title: `Race item ${i}`,
    content: `body ${i}`,
    type: 'text',
    tags: [],
    groupId: null,
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    status: 'active',
    createdAt: i,
    updatedAt: i,
  })
  const big = Array.from({ length: 1600 }, (_, i) => mk(i))
  engine.setAll(big)
  // setAll 的构建在 1500 条处让出事件循环；在窗口内新增、修改、删除并再次 setAll 都不应丢
  const late = { ...mk(99999), id: 'race_late', title: 'ZzzUniqueToken', content: 'fresh content' }
  engine.upsert(late)
  engine.remove('race_0')
  for (let i = 0; i < 300 && !(engine.ready && engine.pending === 0); i++) await new Promise((r) => setTimeout(r, 10))
  const score = engine.searchScores('ZzzUniqueToken')
  check('构建期间新增条目进入索引', score !== null && score.has('race_late'), JSON.stringify(score))
  const removed = engine.searchScores('race_0')
  check('构建期间删除条目不在索引', removed === null || !removed.has('race_0'))
}

summary()
