/**
 * 条目关联推荐回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：标签 Jaccard、词重合、类型加分、排除自身/非 active、排序与截断。
 *
 * 用法：npm run check:related
 */
import { relatedPrompts } from '../src/lib/related.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const mk = (id, title, extra = {}) => ({
  id,
  title,
  content: '',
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
  contentHash: '',
  ...extra,
})

console.log('\n条目关联推荐断言\n')

/* ---------------- 基础排除规则 ---------------- */
{
  const target = mk('t', '目标', { tags: ['写作'], content: '写作技巧' })
  const pool = [
    mk('t', '目标自身', { tags: ['写作'], content: '写作技巧' }), // 自身，应排除
    mk('a1', '活跃相似', { tags: ['写作'], content: '写作技巧' }),
    mk('a2', '归档的', { tags: ['写作'], content: '写作技巧', status: 'archived' }),
    mk('a3', '回收站的', { tags: ['写作'], content: '写作技巧', status: 'trashed' }),
  ]
  const r = relatedPrompts(target, pool, 10)
  const ids = r.map((x) => x.id)
  check('排除自身', !ids.includes('t'), JSON.stringify(ids))
  check('排除归档条目', !ids.includes('a2'), JSON.stringify(ids))
  check('排除回收面条目', !ids.includes('a3'), JSON.stringify(ids))
  check('活跃条目保留', ids.includes('a1'), JSON.stringify(ids))
  check('仅剩 1 条', r.length === 1, `len=${r.length}`)
}

/* ---------------- 标签 Jaccard ---------------- */
{
  const target = mk('t', '目标', { tags: ['python', '调试'] })
  const pool = [
    mk('b1', '同标签', { tags: ['python', '调试'] }),
    mk('b2', '半标签', { tags: ['python', 'web'] }),
    mk('b3', '无标签', { tags: [] }),
    mk('b4', '异标签', { tags: ['设计', '美术'] }),
  ]
  const r = relatedPrompts(target, pool, 10)
  const by = Object.fromEntries(r.map((x) => [x.id, x]))
  check('全同标签 Jaccard = 1', by.b1?.tagScore === 1, `tagScore=${by.b1?.tagScore}`)
  check('半同标签 Jaccard = 1/3', Math.abs((by.b2?.tagScore ?? 0) - 1 / 3) < 1e-9, `tagScore=${by.b2?.tagScore}`)
  check('无标签 Jaccard = 0', by.b3?.tagScore === 0, `tagScore=${by.b3?.tagScore}`)
  check(
    '标签越多分越高',
    by.b1.score > by.b2.score && by.b2.score > by.b3.score,
    `b1=${by.b1?.score} b2=${by.b2?.score} b3=${by.b3?.score}`,
  )
}

/* ---------------- 词重合 ---------------- */
{
  const target = mk('t', 'Python 调试技巧', { content: '使用 pdb 进行断点调试' })
  const pool = [
    mk('c1', 'Python 调试指南', { content: 'pdb 断点调试方法' }), // 高词重合
    mk('c2', 'Python 性能优化', { content: 'profile 性能分析' }), // 少量重合（Python）
    mk('c3', '烘焙面包教程', { content: '面粉黄油烤箱' }), // 零重合
  ]
  const r = relatedPrompts(target, pool, 10)
  const by = Object.fromEntries(r.map((x) => [x.id, x]))
  check(
    '近文词重合高于远文',
    by.c1.wordScore > by.c2.wordScore && by.c2.wordScore > by.c3.wordScore,
    `c1=${by.c1?.wordScore?.toFixed(3)} c2=${by.c2?.wordScore?.toFixed(3)} c3=${by.c3?.wordScore?.toFixed(3)}`,
  )
  check('完全无关词重合 = 0', by.c3?.wordScore === 0, `wordScore=${by.c3?.wordScore}`)
  check(
    '词重合影响综合分',
    by.c1.score > by.c2.score && by.c2.score > by.c3.score,
    `c1=${by.c1?.score?.toFixed(3)} c2=${by.c2?.score?.toFixed(3)} c3=${by.c3?.score?.toFixed(3)}`,
  )
}

/* ---------------- 类型加分 ---------------- */
{
  const target = mk('t', '目标', { type: 'image', content: '完全无关内容甲乙丙' })
  const pool = [
    mk('d1', '同类型', { type: 'image', content: '毫不相关丁戊己' }),
    mk('d2', '异类型', { type: 'code', content: '完全无关内容甲乙丙' }),
  ]
  const r = relatedPrompts(target, pool, 10)
  const by = Object.fromEntries(r.map((x) => [x.id, x]))
  check('同类型 typeBonus = 1', by.d1?.typeBonus === 1, `bonus=${by.d1?.typeBonus}`)
  check('异类型 typeBonus = 0', by.d2?.typeBonus === 0, `bonus=${by.d2?.typeBonus}`)
  // d1 只有类型加分（0.15），d2 有词重合但无类型加分——两者都有分
  check('类型加分参与总分', by.d1.score > 0 && by.d2.score > 0, `d1=${by.d1?.score} d2=${by.d2?.score}`)
}

/* ---------------- 综合得分公式 ---------------- */
{
  const target = mk('t', '相同标题', { type: 'text', tags: ['x', 'y'], content: 'alpha beta' })
  const pool = [mk('e1', '相同标题', { type: 'text', tags: ['x', 'y'], content: 'alpha beta' })]
  const r = relatedPrompts(target, pool, 10)
  const s = r[0]
  // tagScore=1, wordScore=1, typeBonus=1 → 0.5 + 0.35 + 0.15 = 1.0
  check('全同条目综合分 = 1', s && Math.abs(s.score - 1) < 1e-9, `score=${s?.score}`)
  check('全同条目分项齐全', s?.tagScore === 1 && s?.wordScore === 1 && s?.typeBonus === 1, JSON.stringify(s))
}

/* ---------------- 排序与截断 ---------------- */
{
  const target = mk('t', '基准条目', { type: 'text', tags: ['共同', '标签甲', '标签乙', '标签丙'] })
  const pool = [
    mk('f1', '完全匹配', { type: 'text', tags: ['共同', '标签甲', '标签乙', '标签丙'] }),
    mk('f2', '较多匹配', { type: 'text', tags: ['共同', '标签甲', '标签乙'] }),
    mk('f3', '少量匹配', { type: 'text', tags: ['共同', '标签甲'] }),
    mk('f4', '仅同类型', { type: 'text', tags: [] }),
    mk('f5', '零相关', { type: 'image', tags: [] }),
  ]
  const r = relatedPrompts(target, pool, 3)
  check('limit 截断', r.length === 3, `len=${r.length}`)
  const scores = r.map((x) => x.score)
  check(
    '按分降序',
    scores.every((s, i) => i === 0 || scores[i - 1] >= s),
    scores.join(' > '),
  )
  check('首位是最相似项', r[0]?.id === 'f1', `first=${r[0]?.id}`)
  const rAll = relatedPrompts(target, pool, 10)
  check('零相关被过滤', !rAll.some((x) => x.id === 'f5'), JSON.stringify(rAll.map((x) => x.id)))
}

/* ---------------- 边界情况 ---------------- */
{
  const target = mk('t', '目标')
  check('空候选集 → 空', relatedPrompts(target, [], 5).length === 0)

  const pool = [mk('z1', '无交集', { type: 'audio', content: '完全不同的主题' })]
  const r = relatedPrompts(target, pool, 5)
  // 同为 text 类型有 0.15 加分 → 不为空；换异类型则全零被过滤
  const pool2 = [mk('z2', '无交集', { type: 'audio', content: '完全不同的主题' })]
  check('全零得分被过滤', relatedPrompts(mk('t2', 'x', { type: 'image' }), pool2, 5).length === 0)

  const both = [mk('w1', '无交集描述', { type: 'text' })]
  const r2 = relatedPrompts(mk('t3', 'zzz', { type: 'text' }), both, 5)
  check(
    '双空条目仅有类型加分',
    r2.length === 1 && r2[0].tagScore === 0 && r2[0].wordScore === 0,
    JSON.stringify(r2[0] ?? null),
  )
}

summary()
