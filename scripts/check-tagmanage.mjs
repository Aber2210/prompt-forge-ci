/**
 * 标签管理回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：合并计划、重命名碰撞、孤儿标签、颜色归一化、标签数组工具（dedupeTags/mergeTagArrays/removeTag）。
 *
 * 用法：npm run check:tagmanage
 */
import {
  planTagMerge,
  renameWithCollision,
  findOrphanTags,
  normalizeColor,
  dedupeTags,
  mergeTagArrays,
  removeTag,
  TAG_COLORS,
} from '../src/lib/tagmanage.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n标签管理断言\n')

/* ---------------- planTagMerge ---------------- */
{
  const prompts = [
    { id: 'p1', tags: ['写作', 'AI'] },
    { id: 'p2', tags: ['编程'] },
    { id: 'p3', tags: ['写作', '文案', 'AI'] },
    { id: 'p4', tags: [] },
    { id: 'p5', tags: ['文案'] },
  ]

  const plan = planTagMerge('写作', '文案', prompts)
  check('合并命中 2 条', plan.affectedCount === 2, String(plan.affectedCount))
  check('promptIds 正确', JSON.stringify(plan.promptIds) === JSON.stringify(['p1', 'p3']))
  check(
    'p1 替换后含文案',
    plan.newTags.get('p1')?.includes('文案') && !plan.newTags.get('p1')?.includes('写作'),
    JSON.stringify(plan.newTags.get('p1')),
  )
  check(
    'p3 去重（文案只留一个）',
    plan.newTags.get('p3')?.filter((t) => t === '文案').length === 1,
    JSON.stringify(plan.newTags.get('p3')),
  )
  check('p3 保留 AI', plan.newTags.get('p3')?.includes('AI'))
  check('deleteSourceTag=true', plan.deleteSourceTag === true)

  const noop = planTagMerge('写作', '写作', prompts)
  check('同名合并 → 空计划', noop.affectedCount === 0 && noop.promptIds.length === 0)

  const empty = planTagMerge('', '文案', prompts)
  check('空 source → 空计划', empty.affectedCount === 0)

  const noMatch = planTagMerge('不存在', '文案', prompts)
  check('无命中 → 空计划', noMatch.affectedCount === 0)

  // 已含 target 的条目：替换后不产生重复
  const both = [{ id: 'x', tags: ['A', 'B'] }]
  const m = planTagMerge('A', 'B', both)
  check(
    '已含 target 时去重',
    m.newTags.get('x')?.length === 1 && m.newTags.get('x')?.[0] === 'B',
    JSON.stringify(m.newTags.get('x')),
  )
}

/* ---------------- renameWithCollision ---------------- */
{
  const prompts = [
    { id: 'p1', tags: ['旧名'] },
    { id: 'p2', tags: ['新名'] },
    { id: 'p3', tags: ['旧名', '新名'] },
  ]

  const r1 = renameWithCollision('旧名', '全新名', ['旧名', '新名'], prompts)
  check('无碰撞 → rename', r1.action === 'rename')

  const r2 = renameWithCollision('旧名', '新名', ['旧名', '新名'], prompts)
  check('碰撞 → merge', r2.action === 'merge')
  check('碰撞时有 mergePlan', r2.mergePlan !== undefined)
  check('碰撞 merge 命中 2 条', r2.mergePlan?.affectedCount === 2, String(r2.mergePlan?.affectedCount))

  const r3 = renameWithCollision('旧名', '旧名', ['旧名'], prompts)
  check('同名 → rename（无操作）', r3.action === 'rename')

  const r4 = renameWithCollision('旧名', '', ['旧名'], prompts)
  check('空名 → rename（无操作）', r4.action === 'rename')

  const r5 = renameWithCollision('', '新名', ['新名'], prompts)
  check('空旧名 → rename（无操作）', r5.action === 'rename')

  const r6 = renameWithCollision('旧名', '  带空白  ', ['旧名'], prompts)
  check('去空白后无碰撞 → rename', r6.action === 'rename')
}

/* ---------------- findOrphanTags ---------------- */
{
  const tags = [
    { id: 't1', name: '使用中', color: '#fff' },
    { id: 't2', name: '孤儿', color: '#000' },
    { id: 't3', name: '也用', color: '#111' },
    { id: 't4', name: '另一个孤儿', color: '#222' },
  ]
  const prompts = [{ tags: ['使用中', '也用'] }, { tags: ['也用'] }, { tags: [] }]
  const orphans = findOrphanTags(tags, prompts)
  check('孤儿数 = 2', orphans.length === 2, String(orphans.length))
  check(
    '孤儿名单正确',
    orphans.map((o) => o.name).join(',') === '孤儿,另一个孤儿',
    orphans.map((o) => o.name).join(','),
  )
  check('孤儿携带 id', orphans[0].id === 't2')
  check('孤儿携带 color', orphans[0].color === '#000')

  const none = findOrphanTags([{ id: 'a', name: 'x', color: '#' }], [{ tags: ['x'] }])
  check('全被引用 → 无孤儿', none.length === 0)

  const all = findOrphanTags([{ id: 'a', name: 'x', color: '#' }], [{ tags: [] }, { tags: ['y'] }])
  check('全孤儿', all.length === 1)
}

/* ---------------- normalizeColor ---------------- */
{
  check('#rgb 展开', normalizeColor('#abc') === '#aabbcc', normalizeColor('#abc'))
  check('#rrggbb 小写', normalizeColor('#AABBCC') === '#aabbcc', normalizeColor('#AABBCC'))
  check('已合法小写通过', normalizeColor('#6366f1') === '#6366f1')
  check('空串 → 色板[0]', normalizeColor('') === TAG_COLORS[0], normalizeColor(''))
  check('undefined → 色板[0]', normalizeColor(undefined) === TAG_COLORS[0])
  check('非法色 → 色板[index]', normalizeColor('red', 3) === TAG_COLORS[3], normalizeColor('red', 3))
  check('index 超出循环', normalizeColor('', 10) === TAG_COLORS[2], normalizeColor('', 10))
  check('#zzz 无效', normalizeColor('#zzz') === TAG_COLORS[0], normalizeColor('#zzz'))
  check('#12345 无效（5位）', normalizeColor('#12345') === TAG_COLORS[0], normalizeColor('#12345'))
  check('无 # 前缀无效', normalizeColor('6366f1') === TAG_COLORS[0])
}

/* ---------------- dedupeTags ---------------- */
{
  check('去重保序', JSON.stringify(dedupeTags(['a', 'b', 'a', 'c'])) === JSON.stringify(['a', 'b', 'c']))
  check('去空白', JSON.stringify(dedupeTags([' a ', 'b', ' a '])) === JSON.stringify(['a', 'b']))
  check('去空串', JSON.stringify(dedupeTags(['', 'a', ' ', 'b'])) === JSON.stringify(['a', 'b']))
  check('空数组', JSON.stringify(dedupeTags([])) === '[]')
  check('全空', JSON.stringify(dedupeTags(['', ' '])) === '[]')
}

/* ---------------- mergeTagArrays ---------------- */
{
  check('合并不重复', JSON.stringify(mergeTagArrays(['a', 'b'], ['b', 'c'])) === JSON.stringify(['a', 'b', 'c']))
  check('a 在前', mergeTagArrays(['x'], ['y'])[0] === 'x')
  check('去空白', JSON.stringify(mergeTagArrays([' a '], [' b '])) === JSON.stringify(['a', 'b']))
  check('双空', JSON.stringify(mergeTagArrays([], [])) === '[]')
  check('单空', JSON.stringify(mergeTagArrays(['a'], [])) === JSON.stringify(['a']))
}

/* ---------------- removeTag ---------------- */
{
  check('移除存在', JSON.stringify(removeTag(['a', 'b', 'c'], 'b')) === JSON.stringify(['a', 'c']))
  check('移除不存在', JSON.stringify(removeTag(['a'], 'z')) === JSON.stringify(['a']))
}

/* ---------------- 汇总 ---------------- */
summary()
