import Dexie from 'dexie'
import { afterAll, describe, expect, it } from 'vitest'
import { db } from '../src/lib/db.ts'
import { promptHashOf } from '../src/lib/utils.ts'

/**
 * QA-08：真实低版本 IndexedDB（v2）升级到生产 v6 的集成测试。
 * 与 tests/setup.ts 的 fake-indexeddb 全局环境配合：先用独立 Dexie 实例把库建在 v2，
 * close 后由生产单例 db（version 1..6）open，触发真实的 .upgrade() 链：
 *   - v3：全表重算 contentHash（纳入 negative/messages）；
 *   - v4：旧内嵌视频 prompt 迁移到 projects/shots（原 prompt 保留不改写）；
 *   - v5/v6：新增 projectVersions / plans 表。
 */
async function deleteDb(name: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(name)
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}

describe('QA-08 Dexie 真实低版本 upgrade 路径', () => {
  afterAll(async () => {
    if (db.isOpen()) db.close()
    await deleteDb('prompt-forge')
    await db.open()
  })

  it('从 v2 旧库真实升级到 v6：执行 contentHash 重算、旧视频迁移到项目/镜头且不丢原数据', async () => {
    // 1) 确保关闭生产单例，用独立 Dexie 在 'prompt-forge' 建 v2 旧库
    if (db.isOpen()) db.close()
    await deleteDb('prompt-forge')

    const legacy = new Dexie('prompt-forge')
    legacy.version(1).stores({
      prompts:
        'id, title, type, groupId, sourceId, status, favorite, pinned, updatedAt, createdAt, usageCount, *tags, contentHash, remoteId',
      groups: 'id, name, parentId, order, sourceId',
      tags: 'id, name',
      sources: 'id, name, url, enabled',
      versions: 'id, promptId, createdAt, [promptId+version]',
      settings: 'key',
    })
    legacy.version(2).stores({
      tombstones: 'id, kind, deletedAt',
    })
    await legacy.open()
    expect(legacy.verno).toBe(2)

    await legacy.table('prompts').put({
      id: 'pm_old_hash',
      title: '旧正文标题',
      content: 'old body',
      negative: '模糊',
      type: 'text',
      tags: ['旧标签'],
      variables: [],
      status: 'active',
      favorite: 0,
      pinned: 0,
      usageCount: 0,
      groupId: null,
      sourceId: null,
      contentHash: 'STALE_OLD_ALGO_HASH',
      createdAt: 1000,
      updatedAt: 1000,
    })

    await legacy.table('prompts').put({
      id: 'pm_old_video',
      title: '旧版内嵌视频分镜',
      content: '分镜总提示词',
      type: 'video',
      tags: ['视频'],
      variables: [],
      status: 'active',
      favorite: 0,
      pinned: 0,
      usageCount: 0,
      groupId: null,
      sourceId: null,
      contentHash: 'OLD_VIDEO_HASH',
      createdAt: 2000,
      updatedAt: 2000,
      pipeline: {
        kind: 'video',
        logline: '一个故事梗概',
        targetDurationSec: 10,
        aspect: '16:9',
        style: '电影感',
        shots: [
          {
            id: 'sh_1',
            durationSec: 5,
            camera: '特写',
            action: '缓推',
            dialogue: '',
            prompt: '镜头一提示',
            status: 'draft',
          },
          { id: 'sh_2', durationSec: 5, camera: '全景', action: '拉远', dialogue: '', prompt: '', status: 'draft' },
        ],
      },
    })
    await legacy
      .table('groups')
      .put({ id: 'grp_keep', name: '保留分组', parentId: null, order: 0, createdAt: 1, updatedAt: 1 })
    legacy.close()

    // 2) 用生产单例 db 打开 → 触发真实 v3 / v4 / v5 / v6 upgrade 事务
    await db.open()
    expect(db.verno).toBe(6)
    expect(db.isOpen()).toBe(true)

    // v3 upgrade：contentHash 已按新算法（含 negative）重算，不再是陈旧哈希
    const pHash = await db.prompts.get('pm_old_hash')
    expect(pHash).toBeDefined()
    expect(pHash!.contentHash).not.toBe('STALE_OLD_ALGO_HASH')
    expect(pHash!.contentHash).toBe(promptHashOf(pHash!))

    // v4 upgrade：旧视频已迁移出 project + 2 个 shots，原 prompt 保留未删
    const pVideo = await db.prompts.get('pm_old_video')
    expect(pVideo).toBeDefined()
    const proj = await db.projects.where('legacyPromptId').equals('pm_old_video').first()
    expect(proj).toBeDefined()
    expect(proj!.title).toBe('旧版内嵌视频分镜')
    expect(await db.shots.where('projectId').equals(proj!.id).count()).toBe(2)

    // 原数据完整保留
    expect((await db.groups.get('grp_keep'))?.name).toBe('保留分组')
    expect(await db.prompts.count()).toBe(2)
  }, 30_000)

  for (const fromVersion of [1, 3, 4, 5] as const) {
    it(`QA-08/LR-34：从 Dexie v${fromVersion} 旧库真实升级到 v6，表补齐/哈希重算/迁移与数据保留正确`, async () => {
      if (db.isOpen()) db.close()
      await deleteDb('prompt-forge')

      const legacy = new Dexie('prompt-forge')
      legacy.version(1).stores({
        prompts:
          'id, title, type, groupId, sourceId, status, favorite, pinned, updatedAt, createdAt, usageCount, *tags, contentHash, remoteId',
        groups: 'id, name, parentId, order, sourceId',
        tags: 'id, name',
        sources: 'id, name, url, enabled',
        versions: 'id, promptId, createdAt, [promptId+version]',
        settings: 'key',
      })
      if (fromVersion >= 2) {
        legacy.version(2).stores({ tombstones: 'id, kind, deletedAt' })
      }
      if (fromVersion >= 3) {
        legacy.version(3).stores({})
      }
      if (fromVersion >= 4) {
        legacy.version(4).stores({
          projects: 'id, title, status, updatedAt, createdAt, legacyPromptId',
          shots: 'id, projectId, order, status, [projectId+order]',
          assets: 'id, projectId, shotId, kind, createdAt',
          runs: 'id, projectId, shotId, status, startedAt',
        })
      }
      if (fromVersion >= 5) {
        legacy.version(5).stores({
          projectVersions: 'id, projectId, createdAt, [projectId+createdAt]',
        })
      }
      await legacy.open()
      expect(legacy.verno).toBe(fromVersion)

      const promptId = `pm_from_v${fromVersion}`
      await legacy.table('prompts').put({
        id: promptId,
        title: `来自 v${fromVersion} 的条目`,
        content: 'legacy content ' + fromVersion,
        negative: '模糊',
        type: 'text',
        tags: ['迁移'],
        variables: [],
        status: 'active',
        favorite: 0,
        pinned: 0,
        usageCount: 2,
        groupId: null,
        sourceId: null,
        contentHash: 'STALE_PRE_V3_HASH',
        createdAt: 1000,
        updatedAt: 1000,
      })
      if (fromVersion <= 3) {
        await legacy.table('prompts').put({
          id: 'pm_v_video_legacy',
          title: 'v1-v3 内嵌视频',
          content: '旧内嵌分镜',
          type: 'video',
          tags: [],
          variables: [],
          status: 'active',
          favorite: 0,
          pinned: 0,
          usageCount: 0,
          groupId: null,
          sourceId: null,
          contentHash: 'V_VIDEO_HASH',
          createdAt: 2000,
          updatedAt: 2000,
          pipeline: {
            kind: 'video',
            logline: '梗概',
            targetDurationSec: 10,
            aspect: '16:9',
            style: '电影感',
            shots: [
              {
                id: 'sh_v1',
                durationSec: 5,
                camera: '特写',
                action: '推',
                dialogue: '',
                prompt: '镜1',
                status: 'draft',
              },
              {
                id: 'sh_v2',
                durationSec: 5,
                camera: '全景',
                action: '拉',
                dialogue: '',
                prompt: '镜2',
                status: 'draft',
              },
            ],
          },
        })
      } else {
        await legacy.table('projects').put({
          id: `prj_v${fromVersion}`,
          title: `v${fromVersion} 既有项目`,
          logline: '',
          targetDurationSec: 10,
          aspect: '16:9',
          style: '',
          status: 'draft',
          createdAt: 1000,
          updatedAt: 1000,
        })
      }
      legacy.close()

      await db.open()
      expect(db.verno).toBe(6)
      expect(db.isOpen()).toBe(true)

      const p = await db.prompts.get(promptId)
      expect(p).toBeDefined()
      expect(p!.content).toBe('legacy content ' + fromVersion)
      if (fromVersion < 3) {
        expect(p!.contentHash).not.toBe('STALE_PRE_V3_HASH')
        expect(p!.contentHash).toBe(promptHashOf(p!))
        expect(await db.tombstones.count()).toBe(0)
      } else if (fromVersion === 3) {
        // 从 v3 升到 v6 时，v3 upgrade 不再重跑（v3 内已完成哈希），行哈希保持原值但数据不丢
        expect(await db.tombstones.count()).toBe(0)
      }

      if (fromVersion <= 3) {
        const proj = await db.projects.where('legacyPromptId').equals('pm_v_video_legacy').first()
        expect(proj, 'v4 upgrade 应在升级到 v6 链上执行内嵌视频迁移').toBeDefined()
        expect(await db.shots.where('projectId').equals(proj!.id).count()).toBe(2)
      } else {
        expect((await db.projects.get(`prj_v${fromVersion}`))?.title).toBe(`v${fromVersion} 既有项目`)
      }

      // v5 projectVersions 与 v6 plans 表在目标 v6 上真实可读写
      expect(await db.projectVersions.count()).toBe(0)
      expect(await db.plans.count()).toBe(0)
      await db.plans.put({
        id: `plan_v${fromVersion}`,
        projectId: `prj_chk_${fromVersion}`,
        goal: 'check',
        status: 'draft',
        steps: [],
        createdAt: 1,
        updatedAt: 1,
      } as never)
      expect(await db.plans.count()).toBe(1)
      await db.plans.clear()
    }, 30_000)
  }
})
