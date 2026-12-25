import { describe, expect, it } from 'vitest'
import type { FilterOptions } from '../src/lib/search.ts'
import { updateFilteredList, type FilteredListCache } from '../src/lib/filtered-list.ts'
import type { Prompt } from '../src/lib/types.ts'

function mk(id: string, extra: Partial<Prompt> = {}): Prompt {
  return {
    id,
    title: `标题${id}`,
    content: `内容${id}`,
    type: 'text',
    tags: [],
    groupId: null,
    sourceId: null,
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...extra,
  } as unknown as Prompt
}

const baseOpts = (extra: Partial<FilterOptions> = {}): FilterOptions => ({
  query: '',
  types: [],
  tags: [],
  groupIds: null,
  sourceId: null,
  status: 'active',
  favoriteOnly: false,
  sort: 'updated',
  sortDir: 'desc',
  ...extra,
})

const ids = (list: Prompt[]) => list.map((p) => p.id)

function fresh(prompts: Prompt[], opts: FilterOptions) {
  return ids(updateFilteredList(null, prompts, opts, 0).list)
}

describe('updateFilteredList 增量派生列表（P-05）', () => {
  it('单条编辑（标题/置顶/状态/标签/收藏/使用次数/最近使用）与整表重算结果一致', () => {
    const seed = [
      mk('a', { title: '乙', pinned: 0, updatedAt: 10, usageCount: 2 }),
      mk('b', { title: '甲', pinned: 1, updatedAt: 20, favorite: 1, tags: ['工作'] }),
      mk('c', { title: '丙', pinned: 0, updatedAt: 30, type: 'image', lastUsedAt: 5 }),
      mk('d', { title: '丁', pinned: 0, updatedAt: 40, status: 'archived' }),
    ]
    const patches: Array<Partial<Prompt>> = [
      { title: '阿', updatedAt: 50 },
      { pinned: 1, updatedAt: 51 },
      { pinned: 0 },
      { status: 'archived' },
      { tags: ['工作'], favorite: 1 },
      { tags: [] },
      { usageCount: 99 },
      { lastUsedAt: 60 },
      { type: 'image' },
      { title: '乙', updatedAt: 1, pinned: 0 },
    ]
    const optionSets: FilterOptions[] = [
      baseOpts({ sort: 'updated', sortDir: 'desc' }),
      baseOpts({ sort: 'title', sortDir: 'asc' }),
      baseOpts({ sort: 'usage', sortDir: 'desc' }),
      baseOpts({ sort: 'created', sortDir: 'asc' }),
      baseOpts({ sort: 'updated', recent: true }),
      baseOpts({ favoriteOnly: true }),
      baseOpts({ types: ['image'] }),
      baseOpts({ tags: ['工作'] }),
      baseOpts({ query: 'type:image' }),
    ]
    for (const opts of optionSets) {
      for (const patch of patches) {
        const prompts = seed.slice()
        let cache: FilteredListCache | null = updateFilteredList(null, prompts, opts, 0)
        expect(ids(cache.list)).toEqual(fresh(prompts, opts))
        // 逐条应用补丁：每次只替换一个数组元素引用
        for (const idx of [0, 1, 2, 3]) {
          const next = prompts.slice()
          next[idx] = { ...next[idx], ...patch } as Prompt
          cache = updateFilteredList(cache, next, opts, 0)
          prompts[idx] = next[idx]
          expect(ids(cache.list)).toEqual(fresh(next, opts))
        }
      }
    }
  })

  it('增删/多条变化/选项变化时整表重算，无变化与纯索引版本变化复用缓存', () => {
    const prompts = [mk('a', { updatedAt: 1 }), mk('b', { updatedAt: 2 }), mk('c', { updatedAt: 3 })]
    const opts = baseOpts()
    const c1 = updateFilteredList(null, prompts, opts, 0)
    expect(updateFilteredList(c1, prompts, opts, 0)).toBe(c1)
    const c2 = updateFilteredList(c1, prompts, opts, 7)
    expect(c2.list).toBe(c1.list)
    expect(c2.idxVersion).toBe(7)
    // 选项引用变化 → 重算
    const opts2 = baseOpts({ sort: 'title', sortDir: 'asc' })
    const c3 = updateFilteredList(c2, prompts, opts2, 7)
    expect(ids(c3.list)).toEqual(fresh(prompts, opts2))
    expect(c3).not.toBe(c2)
    // 两条同时变化 → 整表重算
    const two = prompts.slice()
    two[0] = { ...two[0], updatedAt: 99 } as Prompt
    two[1] = { ...two[1], updatedAt: 98 } as Prompt
    expect(ids(updateFilteredList(c3, two, opts2, 7).list)).toEqual(fresh(two, opts2))
    // 新增/删除 → 整表重算
    const added = [...two, mk('d', { updatedAt: 500 })]
    expect(ids(updateFilteredList(c3, added, opts2, 7).list)).toEqual(fresh(added, opts2))
    const removed = added.filter((p) => p.id !== 'a')
    expect(ids(updateFilteredList(c3, removed, opts2, 7).list)).toEqual(fresh(removed, opts2))
  })

  it('最近使用视图只保留有 lastUsedAt 的条目并按最近使用倒序', () => {
    const prompts = [
      mk('a', { lastUsedAt: 10, pinned: 1 }),
      mk('b', { updatedAt: 5 }),
      mk('c', { lastUsedAt: 30 }),
      mk('d', { lastUsedAt: 20 }),
    ]
    const opts = baseOpts({ recent: true })
    const cache = updateFilteredList(null, prompts, opts, 0)
    expect(ids(cache.list)).toEqual(['c', 'd', 'a'])
    expect(ids(cache.list)).toEqual(fresh(prompts, opts))
    const next = prompts.slice()
    next[1] = { ...next[1], lastUsedAt: 40 } as Prompt
    expect(ids(updateFilteredList(cache, next, opts, 0).list)).toEqual(['b', 'c', 'd', 'a'])
    expect(ids(updateFilteredList(cache, next, opts, 0).list)).toEqual(fresh(next, opts))
  })
})
