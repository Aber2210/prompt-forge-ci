/**
 * 保存视图 / 智能集合回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：创建校验、normalize / 序列化、重命名、删除、
 *      名称建议去重、视图匹配判断。
 *
 * 用法：npm run check:savedviews
 */
import {
  createSavedView,
  normalizeView,
  normalizeViews,
  serializeViews,
  deserializeViews,
  renameView,
  deleteView,
  suggestViewName,
  viewMatches,
  findMatchingView,
  viewQueryText,
} from '../src/lib/savedviews.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n保存视图断言\n')

/* ---------------- 创建 ---------------- */
{
  const v = createSavedView('我的搜索', 'tag:写作 rating:>=4')
  check('创建成功', v !== null && v.name === '我的搜索' && v.query === 'tag:写作 rating:>=4')
  check('默认 sort=updated', v?.sort === 'updated', v?.sort)
  check('默认 sortDir=desc', v?.sortDir === 'desc', v?.sortDir)
  check('默认 types 为空数组', Array.isArray(v?.types) && v.types.length === 0)
  check('id 非空', typeof v?.id === 'string' && v.id.length > 0)

  check('空名称拒绝', createSavedView('', 'tag:x') === null)
  check('空查询拒绝', createSavedView('名字', '') === null)
  check('全空白名称拒绝', createSavedView('   ', 'tag:x') === null)
  check('全空白查询拒绝', createSavedView('名字', '   ') === null)

  const trimmed = createSavedView('  前后空白  ', '  tag:a  ')
  check('名称去空白', trimmed?.name === '前后空白', trimmed?.name)
  check('查询去空白', trimmed?.query === 'tag:a', trimmed?.query)

  const long = createSavedView('x'.repeat(100), 'q')
  check('名称截断 60', long?.name.length === 60, String(long?.name.length))

  const withOpts = createSavedView('带选项', 'type:code', {
    types: ['code', 'text'],
    sort: 'rating',
    sortDir: 'asc',
    now: 12345,
  })
  check('types 生效', JSON.stringify(withOpts?.types) === JSON.stringify(['code', 'text']))
  check('sort 生效', withOpts?.sort === 'rating')
  check('sortDir 生效', withOpts?.sortDir === 'asc')
  check('createdAt 可注入', withOpts?.createdAt === 12345)
}

/* ---------------- normalizeView ---------------- */
{
  check('null → null', normalizeView(null) === null)
  check('字符串 → null', normalizeView('abc') === null)
  check('数组 → null', normalizeView([1, 2]) === null)
  check('空对象 → null', normalizeView({}) === null)
  check('缺 name → null', normalizeView({ id: 'a', query: 'q' }) === null)
  check('缺 query → null', normalizeView({ id: 'a', name: 'n' }) === null)
  check('缺 id → null', normalizeView({ name: 'n', query: 'q' }) === null)

  const full = normalizeView({
    id: 'v1',
    name: '测试',
    query: 'tag:a',
    types: ['code', 'bad-type', 'text'],
    sort: 'bogus',
    sortDir: 'weird',
    createdAt: 999,
  })
  check('合法对象解析成功', full !== null)
  check(
    '非法 type 被过滤',
    JSON.stringify(full?.types) === JSON.stringify(['code', 'text']),
    JSON.stringify(full?.types),
  )
  check('非法 sort 回退 updated', full?.sort === 'updated', full?.sort)
  check('非法 sortDir 回退 desc', full?.sortDir === 'desc', full?.sortDir)
  check('createdAt 保留', full?.createdAt === 999)

  const noOpt = normalizeView({ id: 'v2', name: 'n', query: 'q' })
  check(
    '缺省字段给默认值',
    noOpt?.sort === 'updated' &&
      noOpt?.sortDir === 'desc' &&
      Array.isArray(noOpt?.types) &&
      noOpt.types.length === 0 &&
      noOpt?.createdAt === 0,
  )

  const badCreatedAt = normalizeView({ id: 'v3', name: 'n', query: 'q', createdAt: 'abc' })
  check('非数字 createdAt → 0', badCreatedAt?.createdAt === 0)

  const infCreatedAt = normalizeView({ id: 'v4', name: 'n', query: 'q', createdAt: Infinity })
  check('Infinity createdAt → 0', infCreatedAt?.createdAt === 0)
}

/* ---------------- normalizeViews / 序列化 ---------------- */
{
  check('非数组 → []', JSON.stringify(normalizeViews('junk')) === '[]')
  const arr = normalizeViews([
    { id: 'a', name: 'A', query: 'q1' },
    { id: 'b', name: '', query: 'q2' }, // 非法丢弃
    { id: 'c', name: 'C', query: 'q3' },
  ])
  check('非法项丢弃', arr.length === 2, String(arr.length))
  check('保留顺序', arr[0].id === 'a' && arr[1].id === 'c')

  const ser = serializeViews(arr)
  const back = deserializeViews(ser)
  check('序列化往返一致', back.length === 2 && back[0].name === 'A' && back[1].name === 'C')
  check('往返字段完整', back[0].query === 'q1' && back[0].sort === 'updated' && back[0].createdAt === 0)

  check('坏 JSON → []', JSON.stringify(deserializeViews('{oops')) === '[]')
  check('JSON 标量 → []', JSON.stringify(deserializeViews('42')) === '[]')
  check('JSON null → []', JSON.stringify(deserializeViews('null')) === '[]')
}

/* ---------------- renameView ---------------- */
{
  const vs = [
    { id: 'x', name: '旧名', query: 'q', types: [], sort: 'updated', sortDir: 'desc', createdAt: 1 },
    { id: 'y', name: '另一个', query: 'q2', types: [], sort: 'updated', sortDir: 'desc', createdAt: 2 },
  ]
  const r = renameView(vs, 'x', '新名')
  check('重命名成功', r[0].name === '新名' && r[1].name === '另一个')
  check('原数组未 mutate', vs[0].name === '旧名')

  const same = renameView(vs, 'nonexistent', '新名')
  check('id 不存在返回原引用', same === vs)

  const empty = renameView(vs, 'x', '   ')
  check('空名称返回原引用', empty === vs)

  const trunc = renameView(vs, 'x', 'y'.repeat(80))
  check('重命名截断 60', trunc[0].name.length === 60)
}

/* ---------------- deleteView ---------------- */
{
  const vs = [
    { id: 'x', name: 'X', query: 'q', types: [], sort: 'updated', sortDir: 'desc', createdAt: 1 },
    { id: 'y', name: 'Y', query: 'q', types: [], sort: 'updated', sortDir: 'desc', createdAt: 2 },
  ]
  const r = deleteView(vs, 'x')
  check('删除成功', r.length === 1 && r[0].id === 'y')
  const none = deleteView(vs, 'zzz')
  check('id 不存在返回原引用', none === vs)
  const all = deleteView(deleteView(vs, 'x'), 'y')
  check('全部删完 → 空数组', all.length === 0)
}

/* ---------------- suggestViewName ---------------- */
{
  const vs = [
    { id: 'a', name: '搜索', query: 'q', types: [], sort: 'updated', sortDir: 'desc', createdAt: 1 },
    { id: 'b', name: '搜索 2', query: 'q', types: [], sort: 'updated', sortDir: 'desc', createdAt: 2 },
    { id: 'c', name: '搜索 4', query: 'q', types: [], sort: 'updated', sortDir: 'desc', createdAt: 3 },
  ]
  check('空列表 → base', suggestViewName([], '我的') === '我的')
  check('无冲突 → base', suggestViewName(vs, '其他') === '其他')
  check('base 空 → 默认 搜索', suggestViewName([], '') === '搜索')
  check('冲突跳到 3', suggestViewName(vs, '搜索') === '搜索 3', suggestViewName(vs, '搜索'))
  check('已有 搜索 2 冲突跳 3', suggestViewName(vs, '搜索 2') === '搜索 2 2', suggestViewName(vs, '搜索 2'))

  const full2 = [{ id: 'a', name: 'X', query: 'q', types: [], sort: 'updated', sortDir: 'desc', createdAt: 1 }]
  check('X 无冲突', suggestViewName(full2, 'X') === 'X 2', suggestViewName(full2, 'X'))
}

/* ---------------- viewMatches / findMatchingView ---------------- */
{
  const v = {
    id: 'm1',
    name: 'M',
    query: 'tag:a rating:>=3',
    types: ['code', 'text'],
    sort: 'updated',
    sortDir: 'desc',
    createdAt: 1,
  }
  check('完全匹配', viewMatches(v, 'tag:a rating:>=3', ['code', 'text']))
  check('查询前后空白忽略', viewMatches(v, '  tag:a rating:>=3  ', ['code', 'text']))
  check('类型顺序无关', viewMatches(v, 'tag:a rating:>=3', ['text', 'code']))
  check('查询不匹配', !viewMatches(v, 'tag:b', ['code', 'text']))
  check('类型多一个不匹配', !viewMatches(v, 'tag:a rating:>=3', ['code', 'text', 'chat']))
  check('类型少一个不匹配', !viewMatches(v, 'tag:a rating:>=3', ['code']))
  check('类型空 vs 非空不匹配', !viewMatches(v, 'tag:a rating:>=3', []))

  const vEmptyTypes = { ...v, types: [] }
  check('空类型与空类型匹配', viewMatches(vEmptyTypes, 'tag:a rating:>=3', []))
  check('空类型与非空不匹配', !viewMatches(vEmptyTypes, 'tag:a rating:>=3', ['code']))

  const list = [
    { id: 'f1', name: 'F1', query: 'alpha', types: [], sort: 'updated', sortDir: 'desc', createdAt: 1 },
    { id: 'f2', name: 'F2', query: 'beta', types: ['code'], sort: 'updated', sortDir: 'desc', createdAt: 2 },
  ]
  const hit = findMatchingView(list, 'beta', ['code'])
  check('findMatchingView 命中', hit?.id === 'f2', hit?.id)
  check('findMatchingView 未命中 → null', findMatchingView(list, 'gamma', []) === null)
  check('findMatchingView 类型不匹配 → null', findMatchingView(list, 'beta', []) === null)
}

/* ---------------- 仅类型筛选视图与历史 '*' 兼容 ---------------- */
{
  check('viewQueryText：* → 空串', viewQueryText('*') === '' && viewQueryText('  *  ') === '')
  check('viewQueryText：普通查询保留', viewQueryText('  tag:a  ') === 'tag:a')

  const typeOnly = createSavedView('仅图像', '', { types: ['image'] })
  check(
    '仅类型筛选视图可创建（query 为空）',
    typeOnly !== null && typeOnly.query === '' && typeOnly.types[0] === 'image',
  )
  check('无查询且无类型仍拒绝', createSavedView('空视图', '') === null)
  const legacy = createSavedView('旧哨兵', '*', { types: ['image'] })
  check('createSavedView 归一 * 哨兵', legacy !== null && legacy.query === '')

  const norm = normalizeView({ id: 'v1', name: '旧视图', query: '*', types: ['image'] })
  check('normalizeView 兼容历史 *', norm !== null && norm.query === '' && norm.types[0] === 'image')
  const bad = normalizeView({ id: 'v2', name: '空', query: '*', types: [] })
  check('normalizeView 拒绝空查询空类型', bad === null)

  const oldView = {
    id: 'old',
    name: '旧',
    query: '*',
    types: ['image'],
    sort: 'updated',
    sortDir: 'desc',
    createdAt: 1,
  }
  check('旧 * 视图与空查询匹配', viewMatches(oldView, '', ['image']) === true)
  check('旧 * 视图与 * 查询匹配', viewMatches(oldView, '*', ['image']) === true)
  check('空查询视图与类型筛选匹配', viewMatches(typeOnly, '', ['image']) === true)
}

/* ---------------- 汇总 ---------------- */
summary()
