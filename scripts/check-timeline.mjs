/**
 * 版本时间线纯逻辑断言（不开浏览器）
 *
 * 覆盖：事件流构建（排序/标题映射/已删回落/预览）、筛选（条目/关键词/时间范围）、
 *      按日分组与标签、统计、versionText 拼装、lineDiffStats 行级增减（含前后缀剪枝）。
 *
 * 用法：npm run check:timeline
 */
import {
  previewOf,
  buildTimeline,
  groupTimeline,
  timelineStats,
  versionText,
  lineDiffStats,
  normalizeMergeWindow,
  planSnapshot,
} from '../src/lib/timeline.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

// 本地时间构造，避免时区影响日界断言
const T = (y, mo, d, h = 12) => new Date(y, mo - 1, d, h).getTime()
const NOW = T(2026, 11, 2, 21)

console.log('\n事件流构建断言\n')

{
  const versions = [
    { id: 'v1', promptId: 'p1', version: 1, title: '旧标题', content: '第一版内容', createdAt: T(2026, 11, 1) },
    {
      id: 'v2',
      promptId: 'p1',
      version: 2,
      title: '新标题',
      content: '第二版内容',
      changeNote: '改了开头',
      createdAt: T(2026, 11, 2),
    },
    { id: 'v3', promptId: 'p2', version: 1, title: '另一条', content: '别家内容', createdAt: T(2026, 11, 2, 9) },
    { id: 'v0', promptId: 'gone', version: 1, title: '没了', content: '宿主已删', createdAt: T(2026, 10, 31) },
  ]
  const prompts = [
    { id: 'p1', title: '提示词甲' },
    { id: 'p2', title: '提示词乙' },
  ]
  const events = buildTimeline(versions, prompts)

  check(
    '跨条目归并并按 createdAt 降序',
    events.map((e) => e.id).join(',') === 'v2,v3,v1,v0',
    events.map((e) => e.id).join(','),
  )
  check('宿主标题取当前条目标题', events.find((e) => e.id === 'v2')?.promptTitle === '提示词甲')
  check('版本快照标题与宿主标题并存', events.find((e) => e.id === 'v2')?.title === '新标题')
  check('宿主已删回落「（已删除）」', events.find((e) => e.id === 'v0')?.promptTitle === '（已删除）')
  check(
    'changeNote 与正文随事件携带',
    events.find((e) => e.id === 'v2')?.changeNote === '改了开头' &&
      events.find((e) => e.id === 'v2')?.content === '第二版内容',
  )

  // 同刻并列：version 降序，再 id 降序
  const tie = buildTimeline(
    [
      { id: 'ta', promptId: 'p1', version: 1, title: '', content: 'a', createdAt: 1000 },
      { id: 'tb', promptId: 'p1', version: 2, title: '', content: 'b', createdAt: 1000 },
    ],
    prompts,
  )
  check('同刻并列按 version 降序', tie[0].id === 'tb' && tie[1].id === 'ta')
}

console.log('\n筛选断言\n')

{
  const versions = [
    { id: 'f1', promptId: 'p1', version: 1, title: '标题', content: '关于机器学习的内容', createdAt: T(2026, 11, 1) },
    {
      id: 'f2',
      promptId: 'p2',
      version: 1,
      title: '另一条',
      content: '无关正文',
      changeNote: '提及 LLM',
      createdAt: T(2026, 11, 2),
    },
    { id: 'f3', promptId: 'p1', version: 2, title: '标题', content: '第三版', createdAt: T(2026, 10, 15) },
  ]
  const prompts = [
    { id: 'p1', title: '甲' },
    { id: 'p2', title: '乙' },
  ]

  check('promptId 过滤只留该条目', buildTimeline(versions, prompts, { promptId: 'p1' }).length === 2)
  check('query 命中正文（大小写不敏感）', buildTimeline(versions, prompts, { query: '机器学习' }).length === 1)
  check('query 命中 changeNote', buildTimeline(versions, prompts, { query: 'llm' }).length === 1)
  check('query 命中宿主标题', buildTimeline(versions, prompts, { query: '甲' }).length === 2)
  check(
    'since/until 闭区间截取',
    buildTimeline(versions, prompts, { since: T(2026, 11, 1), until: T(2026, 11, 2) }).length === 2,
  )
  check('空 query 不过滤', buildTimeline(versions, prompts, { query: '  ' }).length === 3)
}

console.log('\n按日分组与统计断言\n')

{
  const versions = [
    { id: 'g1', promptId: 'p1', version: 1, title: '', content: '今天早些', createdAt: T(2026, 11, 2, 9) },
    { id: 'g2', promptId: 'p1', version: 2, title: '', content: '今天晚些', createdAt: T(2026, 11, 2, 20) },
    { id: 'g3', promptId: 'p2', version: 1, title: '', content: '昨天的', createdAt: T(2026, 11, 1) },
    { id: 'g4', promptId: 'p2', version: 2, title: '', content: '上月的', createdAt: T(2026, 10, 1) },
    { id: 'g5', promptId: 'p2', version: 3, title: '', content: '去年的', createdAt: T(2025, 6, 15) },
  ]
  const prompts = [
    { id: 'p1', title: '甲' },
    { id: 'p2', title: '乙' },
  ]
  const days = groupTimeline(buildTimeline(versions, prompts), NOW)

  check(
    '按日分成 4 组且组间降序',
    days.length === 4 && days[0].key === '2026-11-02' && days[3].key === '2025-06-15',
    days.map((d) => d.key).join(','),
  )
  check(
    '日标签：今天/昨天/日期/跨年日期',
    days[0].label === '今天' &&
      days[1].label === '昨天' &&
      days[2].label === '10月1日' &&
      days[3].label === '2025年6月15日',
    days.map((d) => d.label).join(','),
  )
  check('同日多事件归入一组且保持降序', days[0].events.length === 2 && days[0].events[0].id === 'g2')

  const stats = timelineStats(buildTimeline(versions, prompts))
  check(
    '统计：总数/条目数/天数',
    stats.total === 5 && stats.promptCount === 2 && stats.dayCount === 4,
    JSON.stringify(stats),
  )
  check('统计：时间跨度取首尾事件', stats.firstAt === T(2025, 6, 15) && stats.lastAt === T(2026, 11, 2, 20))
  const empty = timelineStats([])
  check('空事件流统计归零', empty.total === 0 && empty.firstAt === 0 && empty.lastAt === 0)
}

console.log('\nversionText 与行级增减断言\n')

{
  const vt = versionText({ content: '正文', negative: '别画手', messages: [{ role: 'user', content: '问' }] })
  check('versionText 按正文/负向/消息固定序拼装', vt === '正文\n[负向] 别画手\n[user] 问', JSON.stringify(vt))
  check('versionText 无负向/消息时只有正文', versionText({ content: 'x' }) === 'x')

  check(
    '预览压平换行并截断',
    previewOf('a\n\n b   c', 5) === 'a b c' &&
      previewOf('a\n\n b   c', 3) === 'a b…' &&
      previewOf('一二三四五', 3) === '一二三…',
    previewOf('a\n\n b   c', 3),
  )

  check(
    '相同文本无增减',
    JSON.stringify(lineDiffStats('a\nb\nc', 'a\nb\nc')) === JSON.stringify({ added: 0, removed: 0 }),
  )
  check('纯追加', JSON.stringify(lineDiffStats('a', 'a\nb')) === JSON.stringify({ added: 1, removed: 0 }))
  check('纯删除', JSON.stringify(lineDiffStats('a\nb\nc', 'a')) === JSON.stringify({ added: 0, removed: 2 }))
  check(
    '中间替换计 1 增 1 删（前后缀剪枝）',
    JSON.stringify(lineDiffStats('a\nb\nc\nd\ne', 'a\nb\nX\nd\ne')) === JSON.stringify({ added: 1, removed: 1 }),
    JSON.stringify(lineDiffStats('a\nb\nc\nd\ne', 'a\nb\nX\nd\ne')),
  )
  check(
    '完全重写按段计数',
    JSON.stringify(lineDiffStats('x\ny', 'p\nq\nr')) === JSON.stringify({ added: 3, removed: 2 }),
    JSON.stringify(lineDiffStats('x\ny', 'p\nq\nr')),
  )
  check('空文本边界', JSON.stringify(lineDiffStats('', '')) === JSON.stringify({ added: 0, removed: 0 }))
}

console.log('\n快照策略断言（#104 合并窗口可配）\n')

{
  check('normalizeMergeWindow：合法值通过', normalizeMergeWindow(30) === 30)
  check('normalizeMergeWindow：字符串回退默认 60', normalizeMergeWindow('30') === 60)
  check('normalizeMergeWindow：负数夹到 0（关闭合并）', normalizeMergeWindow(-5) === 0)
  check('normalizeMergeWindow：超上限夹到 3600', normalizeMergeWindow(99_999) === 3600)

  const cur = { title: 't', content: 'c', negative: 'n', messages: [{ role: 'user', content: 'q' }] }
  check('无历史 → create', planSnapshot(null, cur, 1000, 60_000) === 'create')
  check('内容四字段都没变 → skip', planSnapshot({ ...cur, createdAt: 0 }, cur, 1000, 60_000) === 'skip')
  check(
    '仅负向变化也算改动（修旧版漏判）',
    planSnapshot({ ...cur, negative: 'old', createdAt: 0 }, cur, 999_999, 0) === 'create',
    planSnapshot({ ...cur, negative: 'old', createdAt: 0 }, cur, 999_999, 0),
  )
  check(
    '仅 messages 变化也算改动',
    planSnapshot({ ...cur, messages: [{ role: 'user', content: 'x' }], createdAt: 0 }, cur, 999_999, 0) === 'create',
  )
  check('窗口内改动 → merge', planSnapshot({ ...cur, content: '旧', createdAt: 0 }, cur, 30_000, 60_000) === 'merge')
  check('窗口外改动 → create', planSnapshot({ ...cur, content: '旧', createdAt: 0 }, cur, 600_000, 60_000) === 'create')
  check(
    '窗口=0 关闭合并（一律 create）',
    planSnapshot({ ...cur, content: '旧', createdAt: 0 }, cur, 1000, 0) === 'create',
  )
}

/* ---------------- compareEvents：tie-break ---------------- */
{
  const { compareEvents } = await import('../src/lib/timeline.ts')
  const mk = (createdAt, version, id) => ({ createdAt, version, id })

  const arr = [mk(100, 1, 'b'), mk(100, 1, 'a'), mk(100, 2, 'c'), mk(200, 1, 'd')]
  arr.sort(compareEvents)
  check('createdAt 降序', arr[0].id === 'd')
  check('同 createdAt → version 降序', arr[1].id === 'c')
  check('同 createdAt+version → id 降序', arr[2].id === 'b' && arr[3].id === 'a')

  const e1 = mk(100, 1, 'x')
  const e2 = mk(100, 1, 'y')
  check('compareEvents 对称性', compareEvents(e1, e2) === -compareEvents(e2, e1))
  check('完全相同 → 0', compareEvents(e1, { ...e1 }) === 0)
}

summary()
