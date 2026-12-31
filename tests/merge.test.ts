import { describe, expect, it } from 'vitest'
import { mergeBundles, rewriteTagRefs } from '../src/lib/merge.ts'
import type { Group, ProjectBundle, Prompt, Source, SyncBundle, Tag, Tombstone } from '../src/lib/types.ts'

function mkPrompt(id: string, extra: Partial<Prompt> = {}): Prompt {
  return {
    id,
    title: `标题-${id}`,
    content: `正文-${id}`,
    type: 'text',
    tags: [],
    groupId: null,
    sourceId: null,
    variables: [],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    contentHash: `hash-${id}`,
    createdAt: 100,
    updatedAt: 100,
    ...extra,
  }
}

function mkGroup(id: string, extra: Partial<Group> = {}): Group {
  return { id, name: `分组-${id}`, parentId: null, order: 0, createdAt: 100, ...extra }
}

function mkTag(id: string, name: string): Tag {
  return { id, name, color: '#ffffff', createdAt: 100 }
}

function mkSource(id: string, extra: Partial<Source> = {}): Source {
  return {
    id,
    name: `源-${id}`,
    url: `https://example.test/${id}`,
    format: 'json',
    kind: 'remote',
    enabled: 1,
    itemCount: 0,
    createdAt: 100,
    ...extra,
  }
}

function mkTomb(id: string, kind: Tombstone['kind'], deletedAt: number): Tombstone {
  return { id, kind, deletedAt }
}

function mkProject(id: string, updatedAt: number, title = `项目-${id}`): ProjectBundle {
  return {
    project: {
      id,
      title,
      logline: '',
      targetDurationSec: 60,
      aspect: '16:9',
      style: '',
      status: 'draft',
      createdAt: 100,
      updatedAt,
    },
    shots: [
      {
        id: `shot_${id}`,
        projectId: id,
        order: 0,
        durationSec: 5,
        camera: '',
        action: '动作',
        prompt: '',
        status: 'draft',
        createdAt: 100,
        updatedAt,
      },
    ],
  }
}

function bundle(partial: Partial<SyncBundle> = {}): SyncBundle {
  return {
    format: 'prompt-forge-sync',
    version: 2,
    deviceId: 'dev-local',
    deviceName: '本地设备',
    updatedAt: 500,
    prompts: [],
    groups: [],
    tags: [],
    sources: [],
    tombstones: [],
    ...partial,
  }
}

const idsOf = <T extends { id: string }>(items: T[]) => items.map((x) => x.id).sort()

describe('merge 同步合并纯逻辑', () => {
  describe('LWW 与统计', () => {
    it('更新时间较新的一方胜出，并累计 pulled / pushed', () => {
      const local = bundle({
        prompts: [
          mkPrompt('p_local_newer', { title: '本地新', updatedAt: 300 }),
          mkPrompt('p_remote_newer', { title: '本地旧', updatedAt: 100 }),
          mkPrompt('p_local_only', { updatedAt: 100 }),
        ],
      })
      const remote = bundle({
        prompts: [
          mkPrompt('p_local_newer', { title: '远端旧', updatedAt: 200 }),
          mkPrompt('p_remote_newer', { title: '远端新', updatedAt: 300 }),
          mkPrompt('p_remote_only', { updatedAt: 100 }),
        ],
      })

      const { bundle: merged, stats } = mergeBundles(local, remote)
      const byId = new Map(merged.prompts.map((p) => [p.id, p]))

      expect(byId.get('p_local_newer')?.title).toBe('本地新')
      expect(byId.get('p_remote_newer')?.title).toBe('远端新')
      expect(byId.get('p_local_only')?.title).toBe('标题-p_local_only')
      expect(byId.get('p_remote_only')?.title).toBe('标题-p_remote_only')
      expect(stats).toMatchObject({ pulled: 2, pushed: 2, conflicts: 0, deleted: 0 })
      expect(stats.conflictItems).toEqual([])
      expect(merged.prompts).toHaveLength(4)
      expect(merged.format).toBe('prompt-forge-sync')
      expect(merged.version).toBe(2)
      expect(merged.deviceId).toBe('dev-local')
      expect(merged.deviceName).toBe('本地设备')
      expect(merged.updatedAt).toBeGreaterThan(500)
    })

    it('时间戳不同时视为一次远端写入：即使其余字段相同也计入 pulled', () => {
      const local = bundle({ prompts: [mkPrompt('p1', { title: '相同', content: '相同', updatedAt: 100 })] })
      const remote = bundle({ prompts: [mkPrompt('p1', { title: '相同', content: '相同', updatedAt: 200 })] })

      const { bundle: merged, stats } = mergeBundles(local, remote)
      expect(merged.prompts).toHaveLength(1)
      expect(merged.prompts[0].updatedAt).toBe(200)
      expect(stats).toMatchObject({ pulled: 1, pushed: 0, conflicts: 0 })
    })

    it('同分但对象键序不同视为同一内容：不计数、不冲突', () => {
      const base = mkPrompt('p1', { title: '相同', content: '相同', updatedAt: 100 })
      const reordered = Object.fromEntries(Object.entries(base).reverse()) as unknown as Prompt
      expect(Object.keys(base)[0]).not.toBe(Object.keys(reordered)[0])

      const { bundle: merged, stats } = mergeBundles(bundle({ prompts: [base] }), bundle({ prompts: [reordered] }))
      expect(stats.conflicts).toBe(0)
      expect(stats.conflictItems).toEqual([])
      expect(stats.pushed).toBe(0)
      expect(stats.pulled).toBe(0)
      // 同分时本地胜出，合并结果与本地内容一致
      expect(merged.prompts[0]).toEqual(base)
    })

    it('时间戳回退：缺 updatedAt 用 createdAt，两者皆无按 0 处理', () => {
      const local = bundle({
        groups: [
          { id: 'grp_a', name: '本地A', parentId: null, order: 0, createdAt: 300 },
          { id: 'grp_b', name: '本地B', parentId: null, order: 1, createdAt: 100 },
          { id: 'grp_c', name: '本地C', parentId: null, order: 2, createdAt: 0 },
          { id: 'grp_d', name: '无时间本地', parentId: null, order: 3 } as unknown as Group,
        ],
      })
      const remote = bundle({
        groups: [
          { id: 'grp_a', name: '远端A', parentId: null, order: 0, createdAt: 100 },
          { id: 'grp_b', name: '远端B', parentId: null, order: 1, createdAt: 100 },
          { id: 'grp_e', name: '无时间远端', parentId: null, order: 4 } as unknown as Group,
        ],
      })

      const { bundle: merged, stats } = mergeBundles(local, remote)
      const byId = new Map(merged.groups.map((g) => [g.id, g]))
      expect(byId.get('grp_a')?.name).toBe('本地A')
      expect(byId.get('grp_b')?.name).toBe('本地B')
      expect(byId.get('grp_c')?.name).toBe('本地C')
      expect(byId.get('grp_d')?.name).toBe('无时间本地')
      expect(byId.get('grp_e')?.name).toBe('无时间远端')
      expect(stats.conflicts).toBe(1)
      expect(stats.conflictItems[0].kind).toBe('group')
      expect(stats.conflictItems[0].label).toBe('本地B')
    })

    it('未来时间戳先被钳制，不会以超大时间永久压过本地', () => {
      const now = Date.now()
      const farFuture = now + 365 * 24 * 3600 * 1000
      const local = bundle({ prompts: [mkPrompt('p1', { title: '本地', updatedAt: now - 1000 })] })
      const remote = bundle({
        prompts: [mkPrompt('p1', { title: '远端', createdAt: farFuture, updatedAt: farFuture })],
      })

      const { bundle: merged } = mergeBundles(local, remote)
      expect(merged.prompts[0].title).toBe('远端')
      expect(merged.prompts[0].updatedAt).toBeLessThanOrEqual(Date.now())
      expect(merged.prompts[0].updatedAt).toBeGreaterThan(Date.now() - 60_000)
    })
  })

  describe('同分冲突', () => {
    it('同时间戳内容不同：本地胜出并留档双版本，明细上限 20 条', () => {
      const localPrompts = Array.from({ length: 25 }, (_, i) =>
        mkPrompt(`p${i}`, { title: `本地-${i}`, content: `本地正文-${i}`, updatedAt: 100 }),
      )
      const remotePrompts = Array.from({ length: 25 }, (_, i) =>
        mkPrompt(`p${i}`, { title: `远端-${i}`, content: `远端正文-${i}`, updatedAt: 100 }),
      )

      const { bundle: merged, stats } = mergeBundles(
        bundle({ prompts: localPrompts }),
        bundle({ prompts: remotePrompts }),
      )

      expect(stats.conflicts).toBe(25)
      expect(stats.conflictItems).toHaveLength(20)
      expect(stats.pushed).toBe(25)
      expect(stats.pulled).toBe(0)
      expect(stats.conflictItems[0]).toMatchObject({
        id: 'p0',
        kind: 'prompt',
        label: '本地-0',
        localText: '本地-0\n\n本地正文-0',
        remoteText: '远端-0\n\n远端正文-0',
      })
      expect((stats.conflictItems[0].localEntity as Prompt).title).toBe('本地-0')
      expect((stats.conflictItems[0].remoteEntity as Prompt).title).toBe('远端-0')
      expect((stats.conflictItems[0].remoteEntity as Prompt).content).toBe('远端正文-0')
      expect(merged.prompts.every((p) => p.title.startsWith('本地-'))).toBe(true)
    })

    it('非 prompt 实体的冲突文本使用缩进 JSON，label 回退 name', () => {
      const localGroup = mkGroup('grp_1', { name: '本地组', updatedAt: 500 })
      const remoteGroup = mkGroup('grp_1', { name: '远端组', updatedAt: 500 })
      const { stats } = mergeBundles(bundle({ groups: [localGroup] }), bundle({ groups: [remoteGroup] }))

      expect(stats.conflicts).toBe(1)
      const conflict = stats.conflictItems[0]
      expect(conflict).toMatchObject({ id: 'grp_1', kind: 'group', label: '本地组' })
      expect(conflict.localText).toBe(JSON.stringify(localGroup, null, 2))
      expect(conflict.remoteText).toBe(JSON.stringify(remoteGroup, null, 2))
      expect(JSON.parse(conflict.localText).name).toBe('本地组')
    })

    it('非标准 prompt 冲突文本回退缩进 JSON，label 回退 id', () => {
      const local = { id: 'p_bad', updatedAt: 100 } as unknown as Prompt
      const remote = { id: 'p_bad', title: '远端残缺', updatedAt: 100 } as unknown as Prompt
      const { stats } = mergeBundles(bundle({ prompts: [local] }), bundle({ prompts: [remote] }))

      expect(stats.conflicts).toBe(1)
      expect(stats.conflictItems[0]).toMatchObject({
        id: 'p_bad',
        kind: 'prompt',
        label: 'p_bad',
        localText: JSON.stringify(local, null, 2),
        remoteText: JSON.stringify(remote, null, 2),
      })
    })
  })

  describe('墓碑', () => {
    it('墓碑晚于现存版本则保持删除；等于或早于则保留实体；仅保留未存活条目的墓碑', () => {
      const local = bundle({
        prompts: [
          mkPrompt('p_deleted', { updatedAt: 100 }),
          mkPrompt('p_equal', { updatedAt: 300 }),
          mkPrompt('p_old_tomb', { updatedAt: 400 }),
        ],
        tombstones: [mkTomb('p_old_tomb', 'prompt', 200)],
      })
      const remote = bundle({
        prompts: [mkPrompt('p_deleted', { updatedAt: 100 })],
        tombstones: [
          mkTomb('p_deleted', 'prompt', 300),
          mkTomb('p_equal', 'prompt', 300),
          mkTomb('p_only_tomb', 'prompt', 500),
        ],
      })

      const { bundle: merged, stats } = mergeBundles(local, remote)
      expect(idsOf(merged.prompts)).toEqual(['p_equal', 'p_old_tomb'])

      const tomb = new Map(merged.tombstones.map((t) => [t.id, t]))
      expect(tomb.get('p_deleted')?.deletedAt).toBe(300)
      expect(tomb.get('p_deleted')?.kind).toBe('prompt')
      expect(tomb.has('p_equal')).toBe(false)
      expect(tomb.has('p_old_tomb')).toBe(false)
      expect(tomb.get('p_only_tomb')?.deletedAt).toBe(500)
      // M-069：本次只有 p_deleted 一行现存实体被墓碑抑制（p_only_tomb 无实体不删除行）；历史墓碑总数不计入 deleted
      expect(stats.deleted).toBe(1)
      expect(merged.tombstones).toHaveLength(2)
    })

    it('墓碑 kind 优先取原始墓碑，缺失时按 id 前缀推断', () => {
      const local = bundle({ tombstones: [mkTomb('grp_keep', 'group', 10)] })
      const remote = bundle({
        tombstones: [
          mkTomb('grp_1', 'group', 10),
          mkTomb('tag_1', 'tag', 10),
          mkTomb('src_1', 'source', 10),
          mkTomb('pm_1', 'prompt', 10),
          { id: 'grp_nokind', deletedAt: 10 } as unknown as Tombstone,
          { id: 'tag_nokind', deletedAt: 10 } as unknown as Tombstone,
          { id: 'src_nokind', deletedAt: 10 } as unknown as Tombstone,
          { id: 'custom_1', deletedAt: 10 } as unknown as Tombstone,
          mkTomb('weird_x', 'project', 10),
        ],
      })

      const { bundle: merged } = mergeBundles(local, remote)
      const kindOf = new Map(merged.tombstones.map((t) => [t.id, t.kind]))

      expect(kindOf.get('grp_keep')).toBe('group')
      expect(kindOf.get('grp_1')).toBe('group')
      expect(kindOf.get('tag_1')).toBe('tag')
      expect(kindOf.get('src_1')).toBe('source')
      expect(kindOf.get('pm_1')).toBe('prompt')
      expect(kindOf.get('grp_nokind')).toBe('group')
      expect(kindOf.get('tag_nokind')).toBe('tag')
      expect(kindOf.get('src_nokind')).toBe('source')
      expect(kindOf.get('custom_1')).toBe('prompt')
      expect(kindOf.get('weird_x')).toBe('project')
    })

    it('两端同 id 墓碑取最晚删除时间', () => {
      const local = bundle({ tombstones: [mkTomb('p_gone', 'prompt', 100)] })
      const remote = bundle({ tombstones: [mkTomb('p_gone', 'prompt', 400)] })
      const { bundle: merged } = mergeBundles(local, remote)
      expect(merged.tombstones).toEqual([{ id: 'p_gone', deletedAt: 400, kind: 'prompt' }])

      const reverse = mergeBundles(remote, local).bundle
      expect(reverse.tombstones).toEqual([{ id: 'p_gone', deletedAt: 400, kind: 'prompt' }])
    })
  })

  describe('标签折叠与引用改写', () => {
    it('同名标签保留 id 最小者为正主，别名记为墓碑并改写 prompt.tags', () => {
      const local = bundle({
        tags: [mkTag('tag_2', 'work'), mkTag('tag_1', 'Work'), mkTag('tag_3', '工作')],
        prompts: [
          mkPrompt('p1', { tags: ['work', 'WORK', '其他'] }),
          mkPrompt('p2', { tags: ['工作', '  工作  ', 'Work'] }),
          mkPrompt('p3', { tags: [] }),
        ],
      })
      const remote = bundle({
        tags: [mkTag('tag_5', 'WORK'), mkTag('tag_4', '  工作  ')],
      })

      const before = Date.now()
      const { bundle: merged, stats } = mergeBundles(local, remote)
      const after = Date.now()

      expect(merged.tags.map((t) => [t.id, t.name])).toEqual([
        ['tag_1', 'Work'],
        ['tag_3', '工作'],
      ])
      const byId = new Map(merged.prompts.map((p) => [p.id, p]))
      expect(byId.get('p1')?.tags).toEqual(['Work', '其他'])
      expect(byId.get('p2')?.tags).toEqual(['工作', 'Work'])
      expect(byId.get('p3')?.tags).toEqual([])

      const aliasTombs = merged.tombstones.filter((t) => t.id.startsWith('tag_'))
      expect(idsOf(aliasTombs)).toEqual(['tag_2', 'tag_4', 'tag_5'])
      for (const t of aliasTombs) {
        expect(t.kind).toBe('tag')
        expect(t.deletedAt).toBeGreaterThanOrEqual(before)
        expect(t.deletedAt).toBeLessThanOrEqual(after)
      }
      expect(stats.deleted).toBe(3)
    })

    it('rewriteTagRefs 原样返回无标签条目，别名改写并去重，未命中原样保留', () => {
      const prompts = [{ id: 'a', tags: ['work', '  WORK ', '其他'] }, { id: 'b', tags: [] }, { id: 'c' }]
      const out = rewriteTagRefs(prompts, new Map([['work', 'Work']]))

      expect(out[0].tags).toEqual(['Work', '其他'])
      expect(out[1]).toBe(prompts[1])
      expect(out[2]).toBe(prompts[2])
      expect(out).not.toBe(prompts)
      expect(prompts[0].tags).toEqual(['work', '  WORK ', '其他'])
    })
  })

  describe('项目聚合', () => {
    it('项目级 LWW、墓碑、冲突留档与 stats 统计', () => {
      const local = bundle({
        prompts: [mkPrompt('p1')],
        projects: [
          mkProject('pr_local_new', 300, '本地新项目'),
          mkProject('pr_remote_new', 100, '本地旧项目'),
          mkProject('pr_conflict', 200, '本地冲突项目'),
          mkProject('pr_same', 200, '相同项目'),
          mkProject('pr_deleted', 100),
          mkProject('pr_local_only', 100),
        ],
        tombstones: [mkTomb('pr_deleted', 'project', 250)],
      })
      const remote = bundle({
        prompts: [mkPrompt('p1')],
        projects: [
          mkProject('pr_local_new', 200, '远端旧项目'),
          mkProject('pr_remote_new', 300, '远端新项目'),
          mkProject('pr_conflict', 200, '远端冲突项目'),
          mkProject('pr_same', 200, '相同项目'),
          mkProject('pr_remote_only', 100),
        ],
      })

      const { bundle: merged, stats } = mergeBundles(local, remote)
      const byId = new Map((merged.projects ?? []).map((b) => [b.project.id, b]))

      expect(byId.get('pr_local_new')?.project.title).toBe('本地新项目')
      expect(byId.get('pr_remote_new')?.project.title).toBe('远端新项目')
      expect(byId.get('pr_conflict')?.project.title).toBe('本地冲突项目')
      expect(byId.get('pr_same')?.project.title).toBe('相同项目')
      expect(byId.has('pr_deleted')).toBe(false)
      expect(byId.has('pr_local_only')).toBe(true)
      expect(byId.has('pr_remote_only')).toBe(true)
      expect(byId.get('pr_local_new')?.shots).toHaveLength(1)

      expect(stats.pulled).toBe(2)
      expect(stats.pushed).toBe(3)
      expect(stats.conflicts).toBe(1)
      const conflict = stats.conflictItems[0]
      expect(conflict).toMatchObject({ id: 'pr_conflict', kind: 'project', label: '本地冲突项目' })
      expect(JSON.parse(conflict.localText).project.title).toBe('本地冲突项目')
      expect(JSON.parse(conflict.remoteText).project.title).toBe('远端冲突项目')
      expect((conflict.localEntity as ProjectBundle).project.title).toBe('本地冲突项目')
      expect((conflict.remoteEntity as ProjectBundle).project.title).toBe('远端冲突项目')
      expect(merged.tombstones.find((t) => t.id === 'pr_deleted')?.kind).toBe('project')
    })

    it('旧包不含 projects 字段时结果也不输出该字段；任一端声明过则输出数组', () => {
      const noProjects = mergeBundles(
        bundle({ prompts: [mkPrompt('p1')] }),
        bundle({ prompts: [mkPrompt('p1')] }),
      ).bundle
      expect('projects' in noProjects).toBe(false)

      const declaredEmpty = mergeBundles(bundle({ projects: [] }), bundle({})).bundle
      expect(declaredEmpty.projects).toEqual([])
      expect('projects' in declaredEmpty).toBe(true)

      const declaredRemote = mergeBundles(bundle({}), bundle({ projects: [mkProject('pr_r', 100)] })).bundle
      expect(declaredRemote.projects?.map((b) => b.project.id)).toEqual(['pr_r'])
    })
  })

  it('sources 也参与合并：本地/远端独有条目均保留，较新者胜出', () => {
    const local = bundle({
      sources: [
        mkSource('src_local', { name: '本地源', updatedAt: 300 }),
        mkSource('src_both', { name: '本地旧', updatedAt: 100 }),
      ],
    })
    const remote = bundle({
      sources: [
        mkSource('src_remote', { name: '远端源', updatedAt: 100 }),
        mkSource('src_both', { name: '远端新', updatedAt: 200 }),
      ],
    })

    const { bundle: merged, stats } = mergeBundles(local, remote)
    expect(idsOf(merged.sources)).toEqual(['src_both', 'src_local', 'src_remote'])
    expect(merged.sources.find((s) => s.id === 'src_both')?.name).toBe('远端新')
    expect(merged.sources.find((s) => s.id === 'src_local')?.name).toBe('本地源')
    expect(stats.pushed).toBe(1)
    expect(stats.pulled).toBe(2)
  })
})
