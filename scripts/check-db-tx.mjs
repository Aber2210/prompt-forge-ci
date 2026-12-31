/**
 * 核心写路径事务断言（Node + fake-indexeddb + Dexie，无需浏览器）。
 *
 * 覆盖 sync-apply.applyBundle 的合并/还原语义：
 *   - 同步模式只按墓碑删除（晚于墓碑的本地编辑保留），缺行不删；
 *   - snapshotAt 合并保护不覆盖同步窗口内的本地新编辑；
 *   - 整库还原删除包外行、清理包外墓碑、同事务重写版本历史；
 *   - 远端包不带 headers 时保留本机 Source 的既有凭据列。
 *
 * 用法：npm run check（自动发现）
 */
import 'fake-indexeddb/auto'
import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const { db } = await import('../src/lib/db.ts')
const { applyBundle } = await import('../src/lib/sync-apply.ts')

await db.open()

const mkPrompt = (id, extra = {}) => ({
  id,
  title: `标题-${id}`,
  content: `正文-${id}`,
  type: 'text',
  tags: [],
  variables: [],
  contentHash: `hash-${id}`,
  status: 'active',
  favorite: 0,
  pinned: 0,
  usageCount: 0,
  groupId: null,
  sourceId: null,
  createdAt: 100,
  updatedAt: 100,
  ...extra,
})

const mkBundle = (over = {}) => ({
  format: 'prompt-forge-sync',
  version: 2,
  deviceId: 'dev_test',
  deviceName: 'test',
  updatedAt: 1000,
  prompts: [],
  groups: [],
  tags: [],
  sources: [],
  tombstones: [],
  ...over,
})

async function reset() {
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
}

/* 1. 同步合并：墓碑删除早于墓碑的行；晚于墓碑的本地编辑保留 */
await reset()
await db.prompts.bulkPut([mkPrompt('p_old', { updatedAt: 100 }), mkPrompt('p_new', { updatedAt: 500 })])
await applyBundle(
  mkBundle({
    tombstones: [
      { id: 'p_old', kind: 'prompt', deletedAt: 200 },
      { id: 'p_new', kind: 'prompt', deletedAt: 200 },
    ],
  }),
  0,
  false,
)
check('同步合并：墓碑删除旧行', (await db.prompts.get('p_old')) === undefined)
check('同步合并：晚于墓碑的本地编辑保留', (await db.prompts.get('p_new'))?.id === 'p_new')
check('同步合并：墓碑写入本地表', (await db.tombstones.count()) === 2)

/* 2. 同步合并：包内缺失的行不删除（只由墓碑表达删除） */
await reset()
await db.prompts.put(mkPrompt('p_local', { updatedAt: 100 }))
await applyBundle(mkBundle({ prompts: [mkPrompt('p_remote', { updatedAt: 50 })] }), 0, false)
check('同步合并：缺行不删本地条目', (await db.prompts.get('p_local'))?.id === 'p_local')
check('同步合并：包内新条目写入', (await db.prompts.get('p_remote'))?.id === 'p_remote')

/* 3. snapshotAt 合并保护：包内较旧版本不覆盖同步窗口内较新的本地编辑 */
await reset()
await db.prompts.put(mkPrompt('p1', { content: 'LOCAL-NEW', updatedAt: 1000 }))
await applyBundle(mkBundle({ prompts: [mkPrompt('p1', { content: 'REMOTE-OLD', updatedAt: 900 })] }), 800, false)
check('snapshotAt：较旧远端包不覆盖较新本地编辑', (await db.prompts.get('p1'))?.content === 'LOCAL-NEW')

/* 4. 整库还原：删除包外行、写入包内行 */
await reset()
await db.prompts.put(mkPrompt('p_out', { updatedAt: 100 }))
await applyBundle(mkBundle({ prompts: [mkPrompt('p_in', { updatedAt: 10 })] }), 0, true)
check('整库还原：删除包外行', (await db.prompts.get('p_out')) === undefined)
check('整库还原：写入包内行', (await db.prompts.get('p_in'))?.id === 'p_in')

/* 5. 整库还原：版本历史与提示词在同一事务内替换 */
await reset()
await db.prompts.put(mkPrompt('p1'))
await db.versions.put({
  id: 'ver_old',
  promptId: 'p1',
  version: 1,
  title: '旧版',
  content: '旧内容',
  createdAt: 100,
})
await applyBundle(mkBundle({ prompts: [mkPrompt('p1')] }), 0, true, [])
check('版本还原：传空数组清空旧版本', (await db.versions.count()) === 0)
const newVersion = {
  id: 'ver_new',
  promptId: 'p1',
  version: 2,
  title: '新版',
  content: '新内容',
  createdAt: 200,
}
await applyBundle(mkBundle({ prompts: [mkPrompt('p1')] }), 0, true, [newVersion])
const versionsAfter = await db.versions.toArray()
check('版本还原：传数组只写入包内版本', versionsAfter.length === 1 && versionsAfter[0].id === 'ver_new')

/* 6. 整库还原：墓碑集合以包内为准，清掉包外墓碑 */
await reset()
await db.tombstones.put({ id: 't_old', kind: 'prompt', deletedAt: 100 })
await applyBundle(mkBundle({ tombstones: [{ id: 't_keep', kind: 'prompt', deletedAt: 150 }] }), 0, true)
const tombsAfter = await db.tombstones.toArray()
check(
  '墓碑还原：包内墓碑保留、包外墓碑清理',
  tombsAfter.length === 1 && (tombsAfter[0].entityId ?? tombsAfter[0].id) === 't_keep',
)

/* 7. 凭据保护：远端包 sources 不带 headers 时继承本机凭据列 */
await reset()
await db.sources.put({
  id: 'src1',
  name: '本地源',
  url: 'https://example.com/feed.json',
  format: 'auto',
  kind: 'remote',
  enabled: 1,
  groupId: null,
  itemCount: 0,
  headers: 'enc-token',
  createdAt: 1,
  updatedAt: 1,
})
await applyBundle(
  mkBundle({
    sources: [
      {
        id: 'src1',
        name: '本地源',
        url: 'https://example.com/feed.json',
        format: 'auto',
        kind: 'remote',
        enabled: 1,
        groupId: null,
        itemCount: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }),
  500,
  false,
)
check('凭据保护：远端包缺失 headers 时保留本机凭据', (await db.sources.get('src1'))?.headers === 'enc-token')

await db.close()
summary()
