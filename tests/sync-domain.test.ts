import { beforeEach, describe, expect, it } from 'vitest'
import type { Prompt } from '../src/lib/types.ts'

function mkPrompt(id: string, title: string, content: string, updatedAt = 100): Prompt {
  return {
    id,
    title,
    content,
    type: 'text',
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    tags: [],
    createdAt: 100,
    updatedAt,
  } as unknown as Prompt
}

async function resetDomain() {
  const { db } = await import('../src/lib/db.ts')
  await db.open()
  await Promise.all([
    db.prompts.clear(),
    db.groups.clear(),
    db.tags.clear(),
    db.sources.clear(),
    db.versions.clear(),
    db.tombstones.clear(),
    db.settings.clear(),
  ])
}

describe('同步冲突改判与提示词更新（T-03 领域层快速断言）', () => {
  beforeEach(async () => {
    await resetDomain()
  })

  it('takeRemote 提升 updatedAt 写回远端版并清除冲突留档', async () => {
    const { db } = await import('../src/lib/db.ts')
    const { resolveSyncConflict } = await import('../src/lib/prompt-batch-actions.ts')
    const local = mkPrompt('pm_1', '本地版', 'local')
    const remote = mkPrompt('pm_1', '远端版', 'remote')
    await db.prompts.put(local)
    const cf = {
      id: 'cf_1',
      kind: 'prompt' as const,
      label: '本地版',
      localText: 'local',
      remoteText: 'remote',
      localEntity: local,
      remoteEntity: remote,
    }
    await db.settings.put({ key: 'sync:conflicts', value: [cf] })

    const res = await resolveSyncConflict(cf, 'takeRemote')
    expect(res).toBe('applied')
    const p = await db.prompts.get('pm_1')
    expect(p?.content).toBe('remote')
    expect(p?.title).toBe('远端版')
    expect((p?.updatedAt ?? 0) > 100).toBe(true)
    expect((await db.settings.get('sync:conflicts'))?.value).toEqual([])
  })

  it('keepBoth 另存远端版副本并保留本地；keepLocal 不动库；均清除留档', async () => {
    const { db } = await import('../src/lib/db.ts')
    const { resolveSyncConflict } = await import('../src/lib/prompt-batch-actions.ts')
    const local = mkPrompt('pm_2', '本地版', 'local')
    const remote = mkPrompt('pm_2', '远端版', 'remote')
    await db.prompts.put(local)
    const cf = {
      id: 'cf_2',
      kind: 'prompt' as const,
      label: '本地版',
      localText: 'local',
      remoteText: 'remote',
      localEntity: local,
      remoteEntity: remote,
    }
    await db.settings.put({ key: 'sync:conflicts', value: [cf] })

    const res = await resolveSyncConflict(cf, 'keepBoth')
    expect(res).toBe('applied')
    const all = await db.prompts.toArray()
    expect(all.length).toBe(2)
    expect(all.find((p) => p.id === 'pm_2')?.content).toBe('local')
    const copy = all.find((p) => p.id !== 'pm_2')
    expect(copy?.title).toContain('（远端版）')
    expect(copy?.content).toBe('remote')

    await db.settings.put({ key: 'sync:conflicts', value: [{ ...cf, id: 'cf_3' }] })
    const res2 = await resolveSyncConflict({ ...cf, id: 'cf_3' }, 'keepLocal')
    expect(res2).toBe('unchanged')
    expect((await db.prompts.get('pm_2'))?.content).toBe('local')
    expect((await db.settings.get('sync:conflicts'))?.value).toEqual([])
  })

  it('updatePrompt 内容变更生成版本快照，纯元数据变更不生成', async () => {
    const { db } = await import('../src/lib/db.ts')
    const { updatePrompt } = await import('../src/lib/prompt-actions.ts')
    await db.prompts.put(mkPrompt('pm_u1', '原标题', '原正文'))

    await updatePrompt('pm_u1', { title: '新标题', content: '新正文' })
    const versions = await db.versions.where('promptId').equals('pm_u1').toArray()
    expect(versions.length).toBe(1)
    expect(versions[0].content).toBe('原正文')

    await updatePrompt('pm_u1', { description: '仅改描述' })
    expect(await db.versions.where('promptId').equals('pm_u1').count()).toBe(1)
    const after = await db.prompts.get('pm_u1')
    expect(after?.content).toBe('新正文')
    expect(after?.description).toBe('仅改描述')
  })
})
