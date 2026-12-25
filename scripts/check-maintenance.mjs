/**
 * 存储维护纯逻辑回归断言（不开浏览器、零 DB 依赖）
 *
 * 覆盖：版本裁剪决策、孤儿版本过滤、runPresets 键过滤、retention 清洗。
 *
 * 用法：npm run check:maintenance
 */

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n存储维护纯逻辑断言\n')

/* ---------------- pruneVersions 决策（keep + cutoff 双重上限） ---------------- */
{
  // 模拟 pruneVersions 的决策逻辑：按 createdAt 升序，前 (total-keep) 条 doomed，其余超 cutoff 的也 doomed
  const decideDoomed = (versions, cutoff, keep) => {
    const totals = new Map()
    for (const v of versions) totals.set(v.promptId, (totals.get(v.promptId) ?? 0) + 1)
    const seen = new Map()
    const doomed = []
    for (const v of [...versions].sort((a, b) => a.createdAt - b.createdAt)) {
      const n = (seen.get(v.promptId) ?? 0) + 1
      seen.set(v.promptId, n)
      const total = totals.get(v.promptId) ?? 0
      if (n <= total - keep) {
        doomed.push(v.id)
        continue
      }
      if (v.createdAt < cutoff) doomed.push(v.id)
    }
    return doomed
  }

  const versions = [
    { id: 'v1', promptId: 'p1', createdAt: 100 },
    { id: 'v2', promptId: 'p1', createdAt: 200 },
    { id: 'v3', promptId: 'p1', createdAt: 300 },
    { id: 'v4', promptId: 'p2', createdAt: 50 },
  ]

  const d1 = decideDoomed(versions, 0, 2)
  check('keep=2 → 超编的被裁', d1.includes('v1') && !d1.includes('v2') && !d1.includes('v3'))

  const d2 = decideDoomed(versions, 0, 10)
  check('keep=10 → 不超编不裁', d2.length === 0)

  const d3 = decideDoomed(versions, 250, 10)
  check('cutoff=250 → 超期被裁', d3.includes('v1') && d3.includes('v2') && !d3.includes('v3'))

  const d4 = decideDoomed(versions, 0, 0)
  check('keep=0 → 全裁', d4.length === 4)

  const d5 = decideDoomed([{ id: 'x', promptId: 'p1', createdAt: 100 }], 0, 5)
  check('单条不超编不裁', d5.length === 0)
}

/* ---------------- pruneOrphanVersions 过滤 ---------------- */
{
  const filterOrphans = (versions, promptIds) => versions.filter((v) => !promptIds.has(v.promptId)).map((v) => v.id)

  const versions = [
    { id: 'v1', promptId: 'p1' },
    { id: 'v2', promptId: 'p2' },
    { id: 'v3', promptId: 'p3' },
  ]

  const o1 = filterOrphans(versions, new Set(['p1', 'p2']))
  check('p3 孤儿被筛出', JSON.stringify(o1) === '["v3"]', JSON.stringify(o1))

  const o2 = filterOrphans(versions, new Set(['p1', 'p2', 'p3']))
  check('全部有宿主 → 无孤儿', o2.length === 0)

  const o3 = filterOrphans(versions, new Set())
  check('无宿主 → 全孤儿', o3.length === 3)
}

/* ---------------- pruneRunPresetKeys 过滤 ---------------- */
{
  const filterPresetKeys = (allKeys, promptIds) =>
    allKeys.filter((k) => k.startsWith('runPresets:') && !promptIds.has(k.slice('runPresets:'.length)))

  const keys = ['runPresets:p1', 'runPresets:p2', 'runPresets:p3', 'webdav:config', 'theme']

  const r1 = filterPresetKeys(keys, new Set(['p1', 'p2']))
  check('p3 的预设键被筛出', JSON.stringify(r1) === '["runPresets:p3"]', JSON.stringify(r1))

  const r2 = filterPresetKeys(keys, new Set(['p1', 'p2', 'p3']))
  check('全有宿主 → 无泄漏', r2.length === 0)

  const r3 = filterPresetKeys(keys, new Set())
  check('无宿主 → 全泄漏', r3.length === 3)

  const r4 = filterPresetKeys(['theme', 'layout'], new Set())
  check('非 runPresets 键不入列', r4.length === 0)
}

/* ---------------- retention 清洗（numOr/boolOr 边界） ---------------- */
{
  const numOr = (v, fallback, min = -Infinity) => {
    const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback
    return Math.max(min, n)
  }
  const boolOr = (v, fallback) => (typeof v === 'boolean' ? v : fallback)

  check('numOr 有效值', numOr(30, 90) === 30)
  check('numOr 无效回退', numOr('bad', 90) === 90)
  check('numOr 负数 clamp', numOr(-5, 90, 0) === 0)
  check('numOr undefined 回退', numOr(undefined, 90) === 90)

  check('boolOr true', boolOr(true, false) === true)
  check('boolOr false', boolOr(false, true) === false)
  check('boolOr 非布尔回退', boolOr('yes', false) === false)
  check('boolOr undefined 回退', boolOr(undefined, true) === true)
}

summary()
