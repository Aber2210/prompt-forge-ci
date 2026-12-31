/**
 * 同步合并冲突留档断言（纯逻辑，零 DB/WebDAV 依赖，不开浏览器）
 *
 * 覆盖：同分冲突判定（时间戳并列且内容不同）、双实体留档（供「改用远端版/两者都留」执行）、
 *      LWW 胜负、明细上限 20、墓碑压制、diff 文本。
 *
 * 用法：npm run check:sync
 */
import { mergeBundles } from '../src/lib/merge.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const P = (id, over = {}) => ({
  id,
  title: 'T' + id,
  content: 'C' + id,
  type: 'text',
  tags: [],
  groupId: null,
  favorite: 0,
  pinned: 0,
  usageCount: 0,
  status: 'active',
  createdAt: 1,
  updatedAt: 1,
  ...over,
})
const G = (id, over = {}) => ({ id, name: 'G' + id, parentId: null, order: 0, createdAt: 1, updatedAt: 1, ...over })
const B = (over = {}) => ({
  format: 'prompt-forge-sync',
  version: 2,
  deviceId: 'dev',
  deviceName: 'n',
  updatedAt: 0,
  prompts: [],
  groups: [],
  tags: [],
  sources: [],
  tombstones: [],
  ...over,
})

console.log('\n同分冲突判定\n')

{
  const same = mergeBundles(
    B({ prompts: [P('pm_a', { updatedAt: 10 })] }),
    B({ prompts: [P('pm_a', { updatedAt: 10 })] }),
  )
  check('同 id 同时间同内容 → 无冲突', same.stats.conflicts === 0 && same.stats.conflictItems.length === 0)

  const r = mergeBundles(
    B({ prompts: [P('pm_a', { title: '本地标题', content: '本地版', updatedAt: 10 })] }),
    B({ prompts: [P('pm_a', { title: '远端标题', content: '远端版', updatedAt: 10 })] }),
  )
  check('同 id 同时间不同内容 → 1 条冲突', r.stats.conflicts === 1 && r.stats.conflictItems.length === 1)
  const cf = r.stats.conflictItems[0]
  check(
    '冲突留档完整双实体（可执行事后改判）',
    cf.localEntity && cf.localEntity.content === '本地版' && cf.remoteEntity && cf.remoteEntity.content === '远端版',
    JSON.stringify({ l: cf.localEntity?.content, r: cf.remoteEntity?.content }),
  )
  check('冲突记录 kind/label 正确', cf.kind === 'prompt' && cf.label === '本地标题', `${cf.kind}/${cf.label}`)
  check('合并结果保留本地版（并列时本地胜出）', r.bundle.prompts[0].content === '本地版', r.bundle.prompts[0].content)
  check(
    'diff 文本各含本端标题与正文',
    cf.localText.includes('本地标题') && cf.localText.includes('本地版') && cf.remoteText.includes('远端版'),
  )
}

console.log('\nLWW 与实体种类\n')

{
  const newerRemote = mergeBundles(
    B({ prompts: [P('pm_a', { content: '本地', updatedAt: 10 })] }),
    B({ prompts: [P('pm_a', { content: '远端新', updatedAt: 20 })] }),
  )
  check(
    '远端时间戳更晚 → LWW 取远端且不算冲突',
    newerRemote.stats.conflicts === 0 &&
      newerRemote.bundle.prompts[0].content === '远端新' &&
      newerRemote.stats.pulled === 1,
  )

  const newerLocal = mergeBundles(
    B({ prompts: [P('pm_a', { content: '本地新', updatedAt: 30 })] }),
    B({ prompts: [P('pm_a', { content: '远端', updatedAt: 20 })] }),
  )
  check(
    '本地时间戳更晚 → 本地胜出且不算冲突',
    newerLocal.stats.conflicts === 0 && newerLocal.bundle.prompts[0].content === '本地新',
  )

  const g = mergeBundles(
    B({ groups: [G('grp_a', { name: '本地组', updatedAt: 5 })] }),
    B({ groups: [G('grp_a', { name: '远端组', updatedAt: 5 })] }),
  )
  check(
    'group 同分冲突也留档（kind=group + 实体完整）',
    g.stats.conflicts === 1 &&
      g.stats.conflictItems[0].kind === 'group' &&
      g.stats.conflictItems[0].remoteEntity.name === '远端组',
    JSON.stringify(g.stats.conflictItems[0]?.remoteEntity),
  )
}

console.log('\n上限 / 墓碑 / 增量计数\n')

{
  const many = []
  const manyR = []
  for (let i = 0; i < 25; i++) {
    many.push(P('pm_' + i, { content: 'l' + i, updatedAt: 7 }))
    manyR.push(P('pm_' + i, { content: 'r' + i, updatedAt: 7 }))
  }
  const cap = mergeBundles(B({ prompts: many }), B({ prompts: manyR }))
  check(
    '冲突计数全量、明细截断在 20',
    cap.stats.conflicts === 25 && cap.stats.conflictItems.length === 20,
    `conflicts=${cap.stats.conflicts} items=${cap.stats.conflictItems.length}`,
  )

  const tombed = mergeBundles(
    B({ prompts: [P('pm_x', { updatedAt: 5 })] }),
    B({ prompts: [], tombstones: [{ id: 'pm_x', deletedAt: 9, kind: 'prompt' }] }),
  )
  check(
    '远端删除更晚 → 墓碑压制，条目不出现在合并结果',
    tombed.bundle.prompts.length === 0 && tombed.stats.conflicts === 0,
  )

  const onlyRemote = mergeBundles(B({}), B({ prompts: [P('pm_new')] }))
  check(
    '只有一方有 → pulled/pushed 计数（回归）',
    onlyRemote.stats.pulled === 1 && onlyRemote.bundle.prompts.length === 1,
  )
}

/* ---------------- canonical 比较器：键序不变性 ---------------- */
{
  const { canonicalJson, canonicalEqual } = await import('../src/lib/canon.ts')

  check('canonicalJson 键排序', canonicalJson({ b: 1, a: 2 }) === '{"a":2,"b":1}')
  check('canonicalJson 嵌套排序', canonicalJson({ x: { z: 1, y: 2 } }) === '{"x":{"y":2,"z":1}}')
  check('canonicalJson 数组保序', canonicalJson([3, 1, 2]) === '[3,1,2]')
  check('canonicalJson null', canonicalJson(null) === 'null')

  check('键序不同 → equal（回归：假冲突）', canonicalEqual({ a: 1, b: 2 }, { b: 2, a: 1 }))
  check('值不同 → not equal', !canonicalEqual({ a: 1 }, { a: 2 }))
  check('嵌套键序不同 → equal', canonicalEqual({ x: { p: 1, q: 2 } }, { x: { q: 2, p: 1 } }))
  check('数组序不同 → not equal', !canonicalEqual([1, 2], [2, 1]))
  check('null vs undefined → not equal', !canonicalEqual(null, undefined))
  check('空对象 equal', canonicalEqual({}, {}))

  // merge.ts 假冲突回归：同数据不同键序不应报冲突
  const mk = (order) => {
    const o = order ? { title: 't', content: 'c', updatedAt: 5 } : { updatedAt: 5, content: 'c', title: 't' }
    return {
      prompts: [
        {
          id: 'p1',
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
          ...o,
        },
      ],
      tombstones: [],
      groups: [],
      tags: [],
      sources: [],
    }
  }
  const mc = mergeBundles(mk(true), mk(false))
  check('键序不同 → 0 冲突（假冲突修复）', mc.stats.conflicts === 0, `conflicts=${mc.stats.conflicts}`)
}

/* ---------------- rewriteTagRefs：折叠后引用改写 ---------------- */
{
  const { rewriteTagRefs } = await import('../src/lib/merge.ts')

  const aliasMap = new Map([
    ['ai', 'AI'],
    ['react', 'React'],
  ])
  const prompts = [
    { id: 'p1', tags: ['ai', 'React', 'other'] },
    { id: 'p2', tags: ['AI', 'react'] },
    { id: 'p3', tags: ['normal'] },
    { id: 'p4', tags: [] },
    { id: 'p5' },
  ]
  const out = rewriteTagRefs(prompts, aliasMap)

  check('改写别名 ai→AI', out[0].tags[0] === 'AI', JSON.stringify(out[0].tags))
  check('保留原正主名 React', out[0].tags[1] === 'React')
  check('保留无关标签 other', out[0].tags[2] === 'other')
  check('AI 原样（已是正主）', out[1].tags[0] === 'AI')
  check('改写 react→React', out[1].tags[1] === 'React', JSON.stringify(out[1].tags))
  check('normal 原样（不在映射）', out[2].tags[0] === 'normal')
  check('空 tags 不变', out[3].tags.length === 0)
  check('无 tags 不变', out[4].tags === undefined)
  check('去重', out[0].tags.length === 3, String(out[0].tags.length))
}

/* ---------------- breakGroupCycles：循环 parentId 断开 ---------------- */
{
  const { breakGroupCycles } = await import('../src/lib/utils.ts')

  // 正常父子链：不受影响
  const ok = [
    { id: 'a', parentId: null },
    { id: 'b', parentId: 'a' },
    { id: 'c', parentId: 'b' },
  ]
  breakGroupCycles(ok)
  check('正常链不改动', ok[1].parentId === 'a' && ok[2].parentId === 'b', JSON.stringify(ok))

  // 直接互指（A.parentId=B, B.parentId=A）：断开 A 的 parentId
  const ring = [
    { id: 'a', parentId: 'b' },
    { id: 'b', parentId: 'a' },
  ]
  breakGroupCycles(ring)
  check(
    '互指环被断开',
    ring.some((g) => g.parentId === null),
    JSON.stringify(ring),
  )

  // 自环（A.parentId=A）：断开
  const self = [{ id: 'a', parentId: 'a' }]
  breakGroupCycles(self)
  check('自环被断开', self[0].parentId === null, JSON.stringify(self))

  // 更长的环 A→B→C→A
  const long = [
    { id: 'a', parentId: 'b' },
    { id: 'b', parentId: 'c' },
    { id: 'c', parentId: 'a' },
  ]
  breakGroupCycles(long)
  check(
    '长环被断开',
    long.some((g) => g.parentId === null),
    JSON.stringify(long),
  )
}

/* ---------------- syncguard：外部输入守卫 ---------------- */
{
  const { isSafeBackupName, isPlausibleTs, sanitizeTs, rowsToDelete, checkBulkDeletionByIds, MAX_CLOCK_SKEW_MS } =
    await import('../src/lib/syncguard.ts')
  const ids = (n, p) => Array.from({ length: n }, (_, i) => `${p}${i}`)

  const now = Date.now()
  check('备份名：正常时间戳文件', isSafeBackupName('pf-20261108-120000.json') === true)
  check('备份名：拒绝 ..', isSafeBackupName('..') === false)
  check('备份名：拒绝 ../x.json', isSafeBackupName('../x.json') === false)
  check('备份名：拒绝 a..b.json', isSafeBackupName('a..b.json') === false)
  check('备份名：拒绝非 json', isSafeBackupName('x.txt') === false)
  check('备份名：拒绝隐藏文件', isSafeBackupName('.hidden.json') === false)

  check('时间戳：当前时间可信', isPlausibleTs(now, now) === true)
  check('时间戳：未来 25h 不可信', isPlausibleTs(now + 25 * 3_600_000, now) === false)
  check('时间戳：未来 1h 可信（时钟漂移）', isPlausibleTs(now + 3_600_000, now) === true)
  check(
    '时间戳：0/NaN/字符串不可信',
    isPlausibleTs(0, now) === false && isPlausibleTs(Number.NaN, now) === false && isPlausibleTs('1', now) === false,
  )
  check('时间戳：未来值归零', sanitizeTs(now + MAX_CLOCK_SKEW_MS + 1, now) === 0)

  const rows = [
    { id: 'old', updatedAt: now - 1000 },
    { id: 'new', updatedAt: now + 1000 },
    { id: 'kept', updatedAt: now - 1000 },
  ]
  const del = rowsToDelete(rows, new Set(['kept']), now)
  check('删除集：保留远端已有的', !del.includes('kept'))
  check('删除集：删除快照前旧行', del.includes('old'))
  check('删除集：保留同步期间的新行', !del.includes('new'))
  check('删除集：snapshotAt=0 时全量替换', rowsToDelete(rows, new Set(), 0).length === 3)
  const unknown = [{ id: 'unknown' }]
  check('删除集：时间戳未知的行不删', !rowsToDelete(unknown, new Set(), now).includes('unknown'))
  check('删除集：整库还原仍删未知行', rowsToDelete(unknown, new Set(), 0).includes('unknown'))

  // 大批量删除保护（按 id 集合，不再用旧计数型）
  check('删除保护：无删除不拦', checkBulkDeletionByIds(ids(100, 'a'), ids(100, 'a')).blocked === false)
  check('删除保护：小幅删除不拦', checkBulkDeletionByIds(ids(100, 'a'), ids(90, 'a')).blocked === false)
  check('删除保护：超过 30% 拦下', checkBulkDeletionByIds(ids(100, 'a'), ids(60, 'a')).blocked === true)
  check('删除保护：删除数正确', checkBulkDeletionByIds(ids(100, 'a'), ids(60, 'a')).deleted === 40)
  check(
    '删除保护：小库整库清空不设 20 条下限豁免（PM-18 安全契约）',
    checkBulkDeletionByIds(ids(10, 'a'), []).blocked === true,
  )
  check(
    '删除保护：小库部分删除按 20 条下限豁免（10 删 5 不滥报）',
    checkBulkDeletionByIds(ids(10, 'a'), ids(5, 'a')).blocked === false,
  )
  check('删除保护：大库按比例', checkBulkDeletionByIds(ids(1000, 'a'), ids(600, 'a')).blocked === true)
  check('删除保护：边界等于阈值也拦', checkBulkDeletionByIds(ids(100, 'a'), ids(70, 'a')).blocked === true)
  check(
    '删除保护：增加条目不拦',
    checkBulkDeletionByIds(ids(100, 'a'), [...ids(100, 'a'), ...ids(50, 'b')]).blocked === false,
  )
  check('删除保护：等量换 id 拦下', checkBulkDeletionByIds(ids(100, 'a'), ids(100, 'b')).blocked === true)
}

summary()
