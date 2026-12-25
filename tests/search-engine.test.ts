import { describe, expect, it } from 'vitest'
import { SearchEngine } from '../src/lib/search.ts'
import type { Prompt } from '../src/lib/types.ts'

function mk(id: string, title: string, content: string): Prompt {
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
    createdAt: 1,
    updatedAt: 1,
  } as unknown as Prompt
}

describe('SearchEngine 实例隔离（T-03）', () => {
  it('独立实例的 setAll/upsert/remove/syncFrom 状态互不泄漏', () => {
    const a = new SearchEngine()
    const b = new SearchEngine()
    const base = [mk('p1', 'Alpha 猫', 'hello world'), mk('p2', 'Beta', 'drizzle rain')]
    a.setAll(base)
    b.setAll(base)
    expect(a.size).toBe(2)
    expect(b.size).toBe(2)

    // upsert 只影响 a
    a.upsert(mk('p3', 'Gamma', 'rainbow'))
    expect(a.searchScores('rainbow')?.has('p3')).toBe(true)
    expect(b.searchScores('rainbow')?.has('p3')).toBe(false)

    // remove 只影响 a
    a.remove('p1')
    expect(a.searchScores('Alpha')?.size ?? 0).toBe(0)
    expect(b.searchScores('Alpha')?.has('p1')).toBe(true)

    // syncFrom 增量：b 只重建发生变化的 p2，不牵连另一个实例
    const next = base.map((p) => (p.id === 'p2' ? mk('p2', 'Beta', 'changed zebra') : p))
    b.syncFrom(next)
    expect(b.searchScores('zebra')?.has('p2')).toBe(true)
    expect(b.searchScores('drizzle')?.has('p2') ?? false).toBe(false)
    expect(a.searchScores('zebra')?.has('p2') ?? false).toBe(false)
  })

  it('空查询返回 null；AND/OR 合并语义正确', () => {
    const e = new SearchEngine()
    e.setAll([mk('p1', '红色雨夜', 'neon rain night'), mk('p2', '蓝色海岸', 'ocean day')])
    expect(e.searchScores('')).toBeNull()
    expect(e.searchScores('rain')?.has('p1')).toBe(true)
    expect(e.searchScores('rain ocean', 'OR')?.has('p2')).toBe(true)
  })
})
