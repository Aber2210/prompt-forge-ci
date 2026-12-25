import { describe, expect, it } from 'vitest'
import { buildGroupStats, countPrompts } from '../src/lib/sidebar-model.ts'
import type { Group, Prompt } from '../src/lib/types.ts'

function mkPrompt(id: string, extra: Partial<Prompt> = {}): Prompt {
  return {
    id,
    title: `标题${id}`,
    content: '',
    type: 'text',
    groupId: null,
    tags: [],
    sourceId: null,
    variables: [],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    contentHash: `h-${id}`,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }
}

function mkGroup(id: string, parentId: string | null, order: number, extra: Partial<Group> = {}): Group {
  return { id, name: id, parentId, order, createdAt: 1, ...extra }
}

describe('sidebar-model 侧栏统计', () => {
  describe('countPrompts', () => {
    it('只统计 active 条目的分组/标签/收藏/最近使用，同时汇总归档与回收站数量', () => {
      const prompts = [
        mkPrompt('p1', { groupId: 'g1', tags: ['写作', '教程'], favorite: 1, usageCount: 3 }),
        mkPrompt('p2', { groupId: 'g1', tags: ['写作'] }),
        mkPrompt('p3', { groupId: null, tags: ['教程'], usageCount: 1 }),
        mkPrompt('p4', { groupId: 'g2', tags: ['写作'], status: 'archived', favorite: 1, usageCount: 9 }),
        mkPrompt('p5', { groupId: 'g2', tags: [], status: 'trashed' }),
        mkPrompt('p6', { status: 'archived' }),
        mkPrompt('p7', { status: 'trashed', tags: ['写作'] }),
      ]
      const counts = countPrompts(prompts)

      expect(counts.byGroup).toEqual(new Map([['g1', 2]]))
      expect(counts.byTag).toEqual(
        new Map([
          ['写作', 2],
          ['教程', 2],
        ]),
      )
      expect(counts.favCount).toBe(1)
      expect(counts.recentCount).toBe(2)
      expect(counts.ungroupedCount).toBe(1)
      expect(counts.archivedCount).toBe(2)
      expect(counts.trashedCount).toBe(2)
    })

    it('空列表返回全零与空 Map', () => {
      expect(countPrompts([])).toEqual({
        byGroup: new Map(),
        byTag: new Map(),
        favCount: 0,
        recentCount: 0,
        ungroupedCount: 0,
        archivedCount: 0,
        trashedCount: 0,
      })
    })
  })

  describe('buildGroupStats', () => {
    it('按 order 排序根与子节点，并聚合子树总数与后代数', () => {
      const groups = [
        mkGroup('grp_b', null, 2),
        mkGroup('grp_a', null, 1),
        mkGroup('grp_c', 'grp_a', 2),
        mkGroup('grp_d', 'grp_a', 1),
        mkGroup('grp_e', 'grp_d', 1),
        mkGroup('grp_f', 'grp_b', 1),
      ]
      // 刻意混用 parentId=null 与 '' 表示根节点；byGroup 含不存在的 id 也不应影响结果
      const byGroup = new Map([
        ['grp_a', 2],
        ['grp_b', 1],
        ['grp_e', 3],
        ['grp_unknown', 5],
      ])
      const stats = buildGroupStats(groups, byGroup)

      expect(stats.roots.map((g) => g.id)).toEqual(['grp_a', 'grp_b'])
      expect(stats.childrenOf.get('grp_a')?.map((g) => g.id)).toEqual(['grp_d', 'grp_c'])
      expect(stats.childrenOf.get('grp_b')?.map((g) => g.id)).toEqual(['grp_f'])

      expect(stats.subtreeTotal.get('grp_a')).toBe(5)
      expect(stats.subtreeTotal.get('grp_b')).toBe(1)
      expect(stats.subtreeTotal.get('grp_c')).toBe(0)
      expect(stats.subtreeTotal.get('grp_d')).toBe(3)
      expect(stats.subtreeTotal.get('grp_e')).toBe(3)
      expect(stats.subtreeTotal.get('grp_f')).toBe(0)

      expect(stats.descendantCount.get('grp_a')).toBe(3)
      expect(stats.descendantCount.get('grp_b')).toBe(1)
      expect(stats.descendantCount.get('grp_d')).toBe(1)
      expect(stats.descendantCount.get('grp_e')).toBe(0)
      expect(stats.descendantCount.get('grp_f')).toBe(0)
    })

    it('parentId 为空串也视为根节点', () => {
      const stats = buildGroupStats([mkGroup('grp_root', '', 0)], new Map([['grp_root', 4]]))
      expect(stats.roots.map((g) => g.id)).toEqual(['grp_root'])
      expect(stats.subtreeTotal.get('grp_root')).toBe(4)
      expect(stats.descendantCount.get('grp_root')).toBe(0)
    })

    it('脏数据成环时被 visiting 拦截，不会无限递归', () => {
      const cyclic = [mkGroup('grp_x', 'grp_y', 0), mkGroup('grp_y', 'grp_x', 0)]
      const stats = buildGroupStats(
        cyclic,
        new Map([
          ['grp_x', 2],
          ['grp_y', 3],
        ]),
      )
      expect(stats.roots).toEqual([])
      expect(stats.subtreeTotal.get('grp_x')).toBe(5)
      expect(stats.descendantCount.get('grp_x')).toBe(2)
      expect(stats.subtreeTotal.get('grp_y')).toBe(3)
      expect(stats.descendantCount.get('grp_y')).toBe(1)

      const self = buildGroupStats([mkGroup('grp_self', 'grp_self', 0)], new Map([['grp_self', 4]]))
      expect(self.subtreeTotal.get('grp_self')).toBe(4)
      expect(self.descendantCount.get('grp_self')).toBe(1)
    })
  })
})
