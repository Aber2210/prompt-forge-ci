import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/lib/db.ts'
import { applyBundle } from '../src/lib/sync-apply.ts'
import { projectSpend } from '../src/lib/runner.ts'
import { syncSource } from '../src/lib/import-actions.ts'
import { useUI } from '../src/store.ts'
import { promptHashOf } from '../src/lib/utils.ts'
import type { SyncBundle } from '../src/lib/types.ts'

const h = vi.hoisted(() => ({ httpFetchMock: vi.fn() }))

vi.mock('../src/lib/http.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, httpFetch: (...a: unknown[]) => h.httpFetchMock(...a) }
})

const mkShot = (id: string, projectId: string, order: number) => ({
  id,
  projectId,
  order,
  title: id,
  prompt: 'p',
  durationSec: 4,
  camera: '',
  action: '',
  dialogue: '',
  negative: '',
  status: 'draft',
  createdAt: 1,
  updatedAt: 1,
})

const mkProject = (id: string, updatedAt: number) => ({
  id,
  title: id,
  style: '',
  aspect: '16:9',
  durationSec: 10,
  fps: 24,
  model: '',
  tags: [],
  status: 'active',
  createdAt: 1,
  updatedAt,
})

const mkRun = (id: string, projectId: string, shotId: string, cost: number) => ({
  id,
  projectId,
  shotId,
  kind: 'clip',
  provider: 'p1',
  status: 'ok',
  cost,
  startedAt: 1000,
  finishedAt: 1200,
})

function mkBundle(extra: Partial<SyncBundle>): SyncBundle {
  return {
    format: 'prompt-forge-sync',
    version: 2,
    deviceId: 'remote',
    deviceName: 'r',
    updatedAt: 5000,
    prompts: [],
    groups: [],
    tags: [],
    sources: [],
    tombstones: [],
    ...extra,
  } as SyncBundle
}

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  h.httpFetchMock.mockReset()
  useUI.setState({ view: { kind: 'all' } as never })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('DEV-06 applyBundle 删除项目/镜头时原子清理 runs/projectVersions/plans 并扣减 projectSpend', () => {
  it('非权威同步：远端较新项目替换镜头移除 sh_gone、项目墓碑删 p_del，均清理孤儿 runs 且预算同步扣减，保留项不受影响', async () => {
    await db.projects.bulkPut([mkProject('p1', 1000), mkProject('p_del', 1000), mkProject('p_other', 1000)] as never)
    await db.shots.bulkPut([
      mkShot('sh_keep', 'p1', 0),
      mkShot('sh_gone', 'p1', 1),
      mkShot('sh_del', 'p_del', 0),
      mkShot('sh_other', 'p_other', 0),
    ] as never)
    await db.runs.bulkPut([
      mkRun('r_keep', 'p1', 'sh_keep', 5),
      mkRun('r_gone', 'p1', 'sh_gone', 8),
      mkRun('r_del', 'p_del', 'sh_del', 7),
      mkRun('r_other', 'p_other', 'sh_other', 3),
    ] as never)
    await db.projectVersions.bulkPut([{ id: 'pv_del', projectId: 'p_del', createdAt: 1 } as never])
    await db.plans.bulkPut([{ id: 'pl_del', projectId: 'p_del', status: 'done', updatedAt: 1 } as never])

    expect(await projectSpend('p1')).toBe(13)
    expect(await projectSpend('p_del')).toBe(7)

    const bundle = mkBundle({
      projects: [{ project: mkProject('p1', 5000), shots: [mkShot('sh_keep', 'p1', 0)] } as never],
      tombstones: [{ id: 'p_del', kind: 'project', deletedAt: Date.now(), deviceId: 'remote' }],
    })
    await applyBundle(bundle, 0, false)

    expect(await db.shots.get('sh_gone')).toBeUndefined()
    expect(await db.shots.get('sh_keep')).toBeDefined()
    expect(await db.runs.get('r_gone')).toBeUndefined()
    expect(await db.runs.get('r_keep')).toBeDefined()
    expect(await projectSpend('p1')).toBe(5)

    // 被墓碑删除的项目：项目/镜头/runs/projectVersions/plans 全部清理，孤儿花费归零
    expect(await db.projects.get('p_del')).toBeUndefined()
    expect(await db.shots.get('sh_del')).toBeUndefined()
    expect(await db.runs.get('r_del')).toBeUndefined()
    expect(await db.runs.where('projectId').equals('p_del').count()).toBe(0)
    expect(await db.projectVersions.where('projectId').equals('p_del').count()).toBe(0)
    expect(await db.plans.where('projectId').equals('p_del').count()).toBe(0)
    expect(await projectSpend('p_del')).toBe(0)

    // 未涉及项目及其预算不动
    expect(await projectSpend('p_other')).toBe(3)
  })

  it('整库 authoritative 还原删除包外项目时同样清理 runs/plans/projectVersions', async () => {
    await db.projects.put(mkProject('p_auth', 1000) as never)
    await db.shots.put(mkShot('sh_auth', 'p_auth', 0) as never)
    await db.runs.put(mkRun('r_auth', 'p_auth', 'sh_auth', 6) as never)
    await db.projectVersions.put({ id: 'pv_auth', projectId: 'p_auth', createdAt: 1 } as never)
    await db.plans.put({ id: 'pl_auth', projectId: 'p_auth', status: 'done', updatedAt: 1 } as never)

    await applyBundle(mkBundle({ projects: [] }), 0, true)

    expect(await db.projects.get('p_auth')).toBeUndefined()
    expect(await db.runs.where('projectId').equals('p_auth').count()).toBe(0)
    expect(await db.projectVersions.where('projectId').equals('p_auth').count()).toBe(0)
    expect(await db.plans.where('projectId').equals('p_auth').count()).toBe(0)
    expect(await projectSpend('p_auth')).toBe(0)
  })
})

describe('LR-10 残余：跨源内容指纹重复跳过在源消息中单列「跨源重复 N」', () => {
  it('跨源 byHash 命中他源条目跳过时不抢归属，结果与源消息单列 crossSourceSkipped', async () => {
    await db.sources.put({
      id: 'src_new',
      name: 'New',
      url: 'https://example.com/new.json',
      format: 'json',
      kind: 'remote',
      enabled: 1,
      groupId: null,
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await db.prompts.put({
      id: 'p_exist_other',
      title: 'Same',
      content: 'SameBody',
      type: 'text',
      tags: [],
      variables: [],
      status: 'active',
      favorite: 0,
      pinned: 0,
      usageCount: 0,
      groupId: null,
      sourceId: 'src_other',
      contentHash: promptHashOf({ title: 'Same', content: 'SameBody' }),
      createdAt: 1,
      updatedAt: 1,
    } as never)
    h.httpFetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify([{ title: 'Same', content: 'SameBody' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const res = await syncSource('src_new', { silent: true })
    expect(res.added).toBe(0)
    expect((res as { crossSourceSkipped?: number }).crossSourceSkipped).toBe(1)
    // 不抢改原条目归属
    expect((await db.prompts.get('p_exist_other'))?.sourceId).toBe('src_other')
    const srcRow = (await db.sources.get('src_new'))!
    expect(srcRow.lastSyncMessage).toContain('跨源重复')
  })
})
