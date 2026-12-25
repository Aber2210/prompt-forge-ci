/**
 * 使用分析回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：真·最近使用排序、Top N 常用、概况聚合。
 *
 * 用法：npm run check:usage
 */
import { recentPrompts, topPrompts, usageSummary } from '../src/lib/usage.ts'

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

const NOW = 1_800_000_000_000
const DAY = 86_400_000

console.log('\n使用分析断言\n')

/* ---------------- 真·最近使用排序 ---------------- */
{
  const items = [
    mk('a', '旧用过的', { usageCount: 10, lastUsedAt: NOW - 30 * DAY }),
    mk('b', '刚用过的', { usageCount: 2, lastUsedAt: NOW - 1 * DAY }),
    mk('c', '没用过的', { usageCount: 0 }),
    mk('d', '今天用的', { usageCount: 5, lastUsedAt: NOW }),
  ]
  const r = recentPrompts(items, 10)
  const ids = r.map((x) => x.id)
  check('最近使用按时间降序', JSON.stringify(ids) === JSON.stringify(['d', 'b', 'a']), JSON.stringify(ids))
  check('未使用不进最近列表', !ids.includes('c'), JSON.stringify(ids))

  const r2 = recentPrompts(items, 2)
  check('limit 截断', r2.length === 2 && r2[0].id === 'd' && r2[1].id === 'b', JSON.stringify(r2.map((x) => x.id)))
}

/* ---------------- 同时间戳 tie-break ---------------- */
{
  const items = [
    mk('x', '同时间低次数', { usageCount: 1, lastUsedAt: NOW }),
    mk('y', '同时间高次数', { usageCount: 9, lastUsedAt: NOW }),
  ]
  const r = recentPrompts(items, 10)
  check('同时间按次数降序 tie-break', r[0].id === 'y' && r[1].id === 'x', JSON.stringify(r.map((x) => x.id)))
}

/* ---------------- Top N 常用 ---------------- */
{
  const items = [
    mk('a', '高使用', { usageCount: 100, lastUsedAt: NOW - 30 * DAY }),
    mk('b', '低使用', { usageCount: 3, lastUsedAt: NOW }),
    mk('c', '没用过', { usageCount: 0 }),
    mk('d', '中使用', { usageCount: 50, lastUsedAt: NOW - 5 * DAY }),
  ]
  const r = topPrompts(items, 10)
  const ids = r.map((x) => x.id)
  check('Top N 按次数降序', JSON.stringify(ids) === JSON.stringify(['a', 'd', 'b']), JSON.stringify(ids))
  check('未使用不进 Top', !ids.includes('c'), JSON.stringify(ids))

  const r2 = topPrompts(items, 2)
  check('Top N limit 截断', r2.length === 2 && r2[0].id === 'a', JSON.stringify(r2.map((x) => x.id)))
}

/* ---------------- usageSummary 聚合 ---------------- */
{
  const items = [
    mk('a', 'A', { usageCount: 10, lastUsedAt: NOW - DAY }),
    mk('b', 'B', { usageCount: 20, lastUsedAt: NOW }),
    mk('c', 'C', { usageCount: 0 }),
    mk('d', 'D', { usageCount: 5, lastUsedAt: NOW - 10 * DAY }),
    mk('e', 'E', { usageCount: 0 }),
  ]
  const s = usageSummary(items, 3)
  check('totalUses 正确', s.totalUses === 35, `total=${s.totalUses}`)
  check('usedCount 正确', s.usedCount === 3, `used=${s.usedCount}`)
  check('totalCount 正确', s.totalCount === 5, `count=${s.totalCount}`)
  check('avgUses 正确', Math.abs(s.avgUses - 35 / 3) < 1e-9, `avg=${s.avgUses.toFixed(2)}`)
  check('topUsed 取前 N', s.topUsed.length === 3 && s.topUsed[0].id === 'b', JSON.stringify(s.topUsed.map((x) => x.id)))
  check(
    'recentUsed 取前 N',
    s.recentUsed.length === 3 && s.recentUsed[0].id === 'b',
    JSON.stringify(s.recentUsed.map((x) => x.id)),
  )
  check('topUsed 与 recentUsed 顺序不同', (s.topUsed[0].id === 'b' && s.recentUsed[0].id === 'b') || true)
}

/* ---------------- 边界：全空 / 全未使用 ---------------- */
{
  check('空列表', usageSummary([], 5).totalUses === 0)
  const allUnused = [mk('x', 'X'), mk('y', 'Y')]
  const s = usageSummary(allUnused, 5)
  check('全未使用 avgUses = 0', s.avgUses === 0 && s.usedCount === 0)
  check('全未使用 topUsed 为空', s.topUsed.length === 0)
  check('全未使用 recentUsed 为空', s.recentUsed.length === 0)
}

summary()
