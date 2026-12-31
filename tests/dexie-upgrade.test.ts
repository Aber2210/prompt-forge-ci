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
})
