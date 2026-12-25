/**
 * 批量编辑纯逻辑断言（不开浏览器）
 *
 * 覆盖：三态计划（不修改/设为/清空）、uniform 补丁、标签合并（移除优先/保序/去重）、
 *      预览摘要与执行补丁同源（planBatchEdit / batchPatchOf / mergeTags）。
 *
 * 用法：npm run check:batch
 */
import { STATUS_LABEL, planBatchEdit, batchPatchOf, mergeTags } from '../src/lib/batch.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()
/** 空表单（测试夹具，对应 BatchEditDialog 的初始状态） */
const EMPTY_FORM = {
  status: { mode: 'keep' },
  favorite: { mode: 'keep' },
  pinned: { mode: 'keep' },
  type: { mode: 'keep' },
  model: { mode: 'keep' },
  groupId: { mode: 'keep' },
  tagsAdd: [],
  tagsRemove: [],
}
const F = (over = {}) => ({ ...EMPTY_FORM, ...over })

console.log('\n批量编辑计划断言\n')

check('空表单 → isEmpty 且无操作', planBatchEdit(F()).isEmpty && planBatchEdit(F()).ops.length === 0)
check(
  '状态设为归档 → 一条状态操作',
  (() => {
    const p = planBatchEdit(F({ status: { mode: 'set', value: 'archived' } }))
    return (
      p.ops.length === 1 &&
      p.ops[0].kind === 'field' &&
      p.ops[0].key === 'status' &&
      p.ops[0].detail === STATUS_LABEL.archived
    )
  })(),
)
check(
  '收藏/置顶三态映射正确',
  (() => {
    const p = planBatchEdit(F({ favorite: { mode: 'set', value: 1 }, pinned: { mode: 'set', value: 0 } }))
    return p.ops.length === 2 && p.ops[0].detail === '设为收藏' && p.ops[1].detail === '取消置顶'
  })(),
)
check(
  '类型操作走 typeLabel 解析器',
  (() => {
    const p = planBatchEdit(F({ type: { mode: 'set', value: 'image' } }), { typeLabel: (t) => `类型:${t}` })
    return p.ops[0].detail === '类型:image'
  })(),
)
check(
  '分组操作走 groupLabel 解析器（null=未分组）',
  (() => {
    const p = planBatchEdit(F({ groupId: { mode: 'set', value: null } }), {
      groupLabel: (id) => (id === null ? '未分组' : 'X'),
    })
    return p.ops[0].key === 'groupId' && p.ops[0].detail === '未分组'
  })(),
)
check(
  '模型设为与清空是两种不同操作',
  (() => {
    const set = planBatchEdit(F({ model: { mode: 'set', value: 'gpt-x' } }))
    const clr = planBatchEdit(F({ model: { mode: 'clear' } }))
    return set.ops[0].detail === 'gpt-x' && clr.ops[0].detail === '（清空）' && set.ops[0].detail !== clr.ops[0].detail
  })(),
)
check(
  '标签增减各自成操作',
  (() => {
    const p = planBatchEdit(F({ tagsAdd: ['a', 'b'], tagsRemove: ['c'] }))
    return p.ops.length === 2 && p.ops[0].kind === 'tagsAdd' && p.ops[1].kind === 'tagsRemove'
  })(),
)
check(
  'keep 字段不产生操作（组合只报动过的字段）',
  (() => {
    const p = planBatchEdit(F({ status: { mode: 'set', value: 'active' }, tagsAdd: ['x'] }))
    return p.ops.length === 2 && p.ops.every((o) => o.kind === 'tagsAdd' || o.key === 'status')
  })(),
)

console.log('\n补丁与标签合并断言\n')

{
  const patch = batchPatchOf(
    F({
      status: { mode: 'set', value: 'archived' },
      favorite: { mode: 'set', value: 1 },
      pinned: { mode: 'set', value: 0 },
      type: { mode: 'set', value: 'code' },
      model: { mode: 'set', value: 'm1' },
      groupId: { mode: 'set', value: null },
    }),
  )
  check(
    'uniform 补丁覆盖全部设定字段',
    patch.status === 'archived' &&
      patch.favorite === 1 &&
      patch.pinned === 0 &&
      patch.type === 'code' &&
      patch.model === 'm1' &&
      patch.groupId === null,
    JSON.stringify(patch),
  )
  const clr = batchPatchOf(F({ model: { mode: 'clear' } }))
  check('清空模型：键存在且值为 undefined（展开时覆盖旧值）', 'model' in clr && clr.model === undefined)
  const keep = batchPatchOf(F())
  check('空表单补丁为空对象', Object.keys(keep).length === 0)
  check('批量补丁不含 tags（标签逐条合并，不进 uniform patch）', !('tags' in patch))
}

check(
  '标签合并：追加去重且保序',
  JSON.stringify(mergeTags(['a', 'b'], ['c', 'a'], [])) === JSON.stringify(['a', 'b', 'c']),
)
check('标签合并：移除生效', JSON.stringify(mergeTags(['a', 'b', 'c'], [], ['b'])) === JSON.stringify(['a', 'c']))
check('标签合并：同名冲突移除优先', JSON.stringify(mergeTags(['a'], ['x', 'y'], ['x'])) === JSON.stringify(['a', 'y']))
check('标签合并：重复 add 只留一个', JSON.stringify(mergeTags([], ['t', 't', 't'], [])) === JSON.stringify(['t']))

summary()
