import { describe, expect, it } from 'vitest'

async function clearAllTables() {
  const { db } = await import('../src/lib/db.ts')
  await db.open()
  await Promise.all([
    db.prompts.clear(),
    db.groups.clear(),
    db.tags.clear(),
    db.sources.clear(),
    db.versions.clear(),
    db.tombstones.clear(),
    db.projects.clear(),
    db.shots.clear(),
    db.assets.clear(),
    db.runs.clear(),
    db.projectVersions.clear(),
    db.plans.clear(),
  ])
}

describe('备份包统一恢复管线（D-03）', () => {
  it('含版本历史与项目的备份包经统一入口合并还原，重复导入幂等', async () => {
    const { db } = await import('../src/lib/db.ts')
    const { toJsonBundle } = await import('../src/lib/exporters.ts')
    const { importBundle, previewBundle } = await import('../src/lib/backup-actions.ts')
    const { buildProjectBundles } = await import('../src/lib/project-bundles.ts')
    const { contentHashOf } = await import('../src/lib/utils.ts')
    await clearAllTables()

    const now = 1_700_000_000_000
    const prompt = {
      id: 'pm_bk_1',
      title: '备份条目',
      content: '正文 {{topic}}',
      type: 'text' as const,
      tags: ['标签甲'],
      groupId: 'grp_bk',
      sourceId: 'src_bk',
      favorite: 1 as const,
      pinned: 1 as const,
      status: 'archived' as const,
      rating: 4,
      usageCount: 7,
      variables: [{ name: 'topic', label: '主题', value: '模型', required: true }],
      contentHash: contentHashOf('备份条目', '正文 {{topic}}'),
      createdAt: now - 1000,
      updatedAt: now - 500,
    }
    const group = { id: 'grp_bk', name: '分组甲', parentId: null, order: 0, createdAt: now, updatedAt: now }
    const source = {
      id: 'src_bk',
      name: '源甲',
      url: 'https://example.com/p.json',
      format: 'auto' as const,
      kind: 'remote' as const,
      enabled: 1 as const,
      groupId: null,
      itemCount: 0,
      createdAt: now,
      updatedAt: now,
    }
    const version = {
      id: 'ver_bk_1',
      promptId: 'pm_bk_1',
      version: 1,
      title: '备份条目',
      content: '旧版正文',
      createdAt: now - 2000,
    }
    const project = {
      id: 'prj_bk_1',
      title: '备份项目',
      logline: '',
      targetDurationSec: 60,
      aspect: '16:9',
      style: '',
      status: 'draft' as const,
      createdAt: now,
      updatedAt: now,
    }
    const shot = {
      id: 'shot_bk_1',
      projectId: 'prj_bk_1',
      order: 0,
      durationSec: 5,
      camera: '固定',
      action: '开场',
      prompt: 'pa',
      status: 'draft' as const,
      createdAt: now,
      updatedAt: now,
    }
    const json = toJsonBundle([prompt], [group], [source], [version], buildProjectBundles([project], [shot]))

    const preview = await previewBundle(json)
    expect(preview.added).toBe(1)
    expect(preview.versions).toBe(1)
    expect(preview.projects).toBe(1)

    const res = await importBundle(json)
    expect(res.added).toBe(1)
    expect(res.versions).toBe(1)
    expect(res.projects).toBe(1)

    const p = await db.prompts.get('pm_bk_1')
    expect(p?.title).toBe('备份条目')
    expect(p?.status).toBe('archived')
    expect(p?.pinned).toBe(1)
    expect(p?.favorite).toBe(1)
    expect(p?.rating).toBe(4)
    expect(p?.groupId).toBe('grp_bk')
    expect(p?.sourceId).toBe('src_bk')
    expect(p?.variables[0]?.label).toBe('主题')
    expect(await db.versions.count()).toBe(1)
    expect((await db.projects.get('prj_bk_1'))?.title).toBe('备份项目')
    expect(await db.shots.where('projectId').equals('prj_bk_1').count()).toBe(1)

    const again = await previewBundle(json)
    expect(again.added).toBe(0)
    expect(again.updated).toBe(0)
    expect(again.skipped).toBe(1)
    const res2 = await importBundle(json)
    expect(res2.added).toBe(0)
    expect(await db.prompts.count()).toBe(1)
    expect(await db.versions.count()).toBe(1)
    expect(await db.projects.count()).toBe(1)
  })

  it('畸形或缺 id 的备份包在预览阶段即被严格校验拒绝', async () => {
    const { previewBundle } = await import('../src/lib/backup-actions.ts')
    await expect(previewBundle('not json')).rejects.toThrow()
    await expect(previewBundle(JSON.stringify({ format: 'prompt-forge', prompts: 'bad' }))).rejects.toThrow()
    await expect(
      previewBundle(JSON.stringify({ format: 'prompt-forge', prompts: [{ title: 't', content: 'c' }] })),
    ).rejects.toThrow()
  })
})
