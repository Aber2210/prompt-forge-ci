/**
 * 拖拽与排序回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：载荷序列化/解析/类型校验、通用数组移动、分组重排计划。
 *
 * 用法：npm run check:dnd
 */
import {
  DND_MIME,
  serializeDragPayload,
  parseDragPayload,
  moveById,
  moveUp,
  moveDown,
  planReorder,
} from '../src/lib/dnd.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n拖拽与排序断言\n')

/* ---------------- 载荷序列化 / 解析 ---------------- */
{
  check('MIME 类型常量', DND_MIME === 'application/x-pf-prompt-ids', DND_MIME)

  const s = serializeDragPayload(['a', 'b', 'c'])
  check('序列化', s === '["a","b","c"]', s)
  check('序列化去空', serializeDragPayload(['a', '', 'b']) === '["a","b"]')
  check('序列化空数组', serializeDragPayload([]) === '[]')

  const types = [DND_MIME, 'text/plain']
  check('解析正常', JSON.stringify(parseDragPayload('["x","y"]', types)) === JSON.stringify(['x', 'y']))
  check('解析去非字符串', JSON.stringify(parseDragPayload('["a",1,null,"b"]', types)) === JSON.stringify(['a', 'b']))
  check('解析去空串', JSON.stringify(parseDragPayload('["","a",""]', types)) === JSON.stringify(['a']))

  check('类型不含 MIME → 拒绝', JSON.stringify(parseDragPayload('["a"]', ['text/plain'])) === '[]')
  check('无 types 参数 → 允许', JSON.stringify(parseDragPayload('["a"]')) === JSON.stringify(['a']))
  check('null 载荷 → []', JSON.stringify(parseDragPayload(null, types)) === '[]')
  check('undefined 载荷 → []', JSON.stringify(parseDragPayload(undefined, types)) === '[]')
  check('坏 JSON → []', JSON.stringify(parseDragPayload('{oops', types)) === '[]')
  check('非数组 JSON → []', JSON.stringify(parseDragPayload('"str"', types)) === '[]')
  check('数字 JSON → []', JSON.stringify(parseDragPayload('42', types)) === '[]')
}

/* ---------------- moveById ---------------- */
{
  const mk3 = () => [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const order = (vs) => vs.map((v) => v.id).join('')

  check('移到末尾', order(moveById(mk3(), 'a', 2)) === 'bca')
  check('移到开头', order(moveById(mk3(), 'c', 0)) === 'cab')
  check('原地不动', moveById(mk3(), 'b', 1) === mk3() ? true : order(moveById(mk3(), 'b', 1)) === 'abc')
  check('越界 clamp 末尾', order(moveById(mk3(), 'a', 10)) === 'bca')
  check('负数 clamp 开头', order(moveById(mk3(), 'a', -5)) === 'abc')
  check('id 不存在返回原引用', moveById(mk3(), 'zzz', 1) === mk3() ? true : order(moveById(mk3(), 'zzz', 1)) === 'abc')
}

/* ---------------- moveUp / moveDown ---------------- */
{
  const mk3 = () => [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const order = (vs) => vs.map((v) => v.id).join('')

  check('moveUp 中间', order(moveUp(mk3(), 'b')) === 'bac')
  check('moveUp 首位不动', order(moveUp(mk3(), 'a')) === 'abc')
  check('moveDown 中间', order(moveDown(mk3(), 'b')) === 'acb')
  check('moveDown 末位不动', order(moveDown(mk3(), 'c')) === 'abc')
  check('moveUp 不存在返回原引用', moveUp(mk3(), 'zzz') === mk3() ? true : order(moveUp(mk3(), 'zzz')) === 'abc')
  check('moveDown 不存在返回原引用', moveDown(mk3(), 'zzz') === mk3() ? true : order(moveDown(mk3(), 'zzz')) === 'abc')
}

/* ---------------- planReorder ---------------- */
{
  const sib = ['a', 'b', 'c', 'd']
  const r1 = planReorder(sib, 'a', 3)
  check('移到末尾', JSON.stringify(r1.order) === JSON.stringify(['b', 'c', 'd', 'a']), JSON.stringify(r1.order))
  check('changed=true', r1.changed === true)

  const r2 = planReorder(sib, 'a', 0)
  check('原地 changed=false', r2.changed === false)

  const r3 = planReorder(sib, 'zzz', 1)
  check('id 不存在 changed=false', r3.changed === false)

  const r4 = planReorder(sib, 'd', 0)
  check('移到开头', JSON.stringify(r4.order) === JSON.stringify(['d', 'a', 'b', 'c']), JSON.stringify(r4.order))

  const r5 = planReorder(sib, 'a', 99)
  check('越界 clamp', JSON.stringify(r5.order) === JSON.stringify(['b', 'c', 'd', 'a']), JSON.stringify(r5.order))
}

/* ---------------- 汇总 ---------------- */
summary()
