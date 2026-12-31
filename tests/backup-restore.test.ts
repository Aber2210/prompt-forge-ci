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

describe('QA-09 / LR-34 v1/v2 独立备份夹具与 projects 缺省保留语义', () => {
  const legacyPrompt = (id: string, title: string, updatedAt = 1000) => ({
    id,
    title,
    content: `内容 ${title}`,
    type: 'text',
    tags: [],
    variables: [],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    groupId: null,
    sourceId: null,
    contentHash: 'h_' + id,
    createdAt: 1000,
    updatedAt,
  })

  const seedLocalProject = async (projectId: string, shotId: string) => {
    const { db } = await import('../src/lib/db.ts')
    await db.projects.put({
      id: projectId,
      title: '本地既有项目_' + projectId,
      logline: '',
      targetDurationSec: 30,
      aspect: '16:9',
      style: '',
      status: 'draft',
      createdAt: 1000,
      updatedAt: 1000,
    })
    await db.shots.put({
      id: shotId,
      projectId,
      order: 0,
      durationSec: 5,
      camera: '',
      action: '',
      prompt: '本地镜头',
      status: 'draft',
      createdAt: 1000,
      updatedAt: 1000,
    })
  }

  it('v1 独立夹具（无 projects 字段）还原合并新增提示词且完整保留本地既有项目/镜头', async () => {
    const { db } = await import('../src/lib/db.ts')
    const { importBundle } = await import('../src/lib/backup-actions.ts')
    await clearAllTables()
    await seedLocalProject('prj_v1_keep', 'shot_v1_keep')
    await db.prompts.put(legacyPrompt('pm_v1_local', '本地原有提示词') as never)

    const v1Bundle = {
      format: 'prompt-forge',
      version: 1,
      deviceId: 'legacy-v1-device',
      deviceName: '旧版设备',
      updatedAt: 2000,
      prompts: [legacyPrompt('pm_v1_imported', 'v1 导入条目', 1500)],
      groups: [],
      tags: [],
      sources: [],
      tombstones: [],
    }
    const json = JSON.stringify(v1Bundle)
    expect(JSON.parse(json)).not.toHaveProperty('projects')

    await importBundle(json)
    expect(await db.prompts.get('pm_v1_imported')).toBeDefined()
    expect(await db.prompts.get('pm_v1_local')).toBeDefined()
    expect((await db.projects.get('prj_v1_keep'))?.title).toBe('本地既有项目_prj_v1_keep')
    expect(await db.shots.where('projectId').equals('prj_v1_keep').count()).toBe(1)
  })

  it('v2 独立夹具省略 projects 字段时，合并导入与 authoritative 整库还原均保留本地项目', async () => {
    const { db } = await import('../src/lib/db.ts')
    const { importBundle } = await import('../src/lib/backup-actions.ts')
    const { parseSyncBundleDetailed } = await import('../src/lib/sync-parse.ts')
    const { applyBundle } = await import('../src/lib/sync-apply.ts')
    await clearAllTables()
    await seedLocalProject('prj_v2_keep', 'shot_v2_keep')

    const v2Obj: Record<string, unknown> = {
      format: 'prompt-forge',
      version: 2,
      deviceId: 'legacy-v2-device',
      deviceName: 'v2 设备',
      updatedAt: 2000,
      prompts: [legacyPrompt('pm_v2_in', 'v2 条目', 1500)],
      groups: [],
      tags: [],
      sources: [],
    }
    const json = JSON.stringify(v2Obj)
    const parsed = parseSyncBundleDetailed(json)
    expect(parsed.bundle.projects).toBeUndefined()

    await importBundle(json)
    expect(await db.projects.get('prj_v2_keep')).toBeDefined()
    expect(await db.shots.where('projectId').equals('prj_v2_keep').count()).toBe(1)

    // authoritative 整库还原同样不得把「字段未知」当成空数组清空项目
    await applyBundle(parsed.bundle, 0, true)
    expect(await db.projects.get('prj_v2_keep')).toBeDefined()
    expect(await db.shots.where('projectId').equals('prj_v2_keep').count()).toBe(1)
    expect(await db.prompts.get('pm_v2_in')).toBeDefined()
  })

  it('备份恢复入口 previewBundle/importBundle 明确拒绝 version=99 等不支持版本', async () => {
    const { previewBundle, importBundle } = await import('../src/lib/backup-actions.ts')
    await clearAllTables()
    const bad = JSON.stringify({ format: 'prompt-forge', version: 99, prompts: [], groups: [], tags: [], sources: [] })
    await expect(previewBundle(bad)).rejects.toThrow()
    await expect(importBundle(bad)).rejects.toThrow()
  })
})
