import { describe, expect, it } from 'vitest'

describe('领域动作（真实 Dexie + fake-indexeddb）', () => {
  it('addTagToPrompts 合并去重、幂等且返回实际更新条数', async () => {
    const { db } = await import('../src/lib/db.ts')
    const { addTagToPrompts } = await import('../src/lib/prompt-batch-actions.ts')
    await db.open()
    await db.prompts.clear()
    await db.prompts.put({
      id: 'p1',
      title: 'A',
      content: 'x',
      tags: ['a'],
      type: 'text',
      status: 'active',
      favorite: 0,
      pinned: 0,
      createdAt: 1,
      updatedAt: 1,
    } as never)

    const n = await addTagToPrompts(['p1'], ['b', ' b ', 'a'])
    expect(n).toBe(1)
    expect((await db.prompts.get('p1'))?.tags).toEqual(['a', 'b'])

    const again = await addTagToPrompts(['p1'], ['b'])
    expect(again).toBe(0)

    const missing = await addTagToPrompts(['not-exist'], ['b'])
    expect(missing).toBe(0)
  })

  it('batchPatch 写入 updatedAt 并保留其他字段', async () => {
    const { db } = await import('../src/lib/db.ts')
    const { batchPatch } = await import('../src/lib/prompt-batch-actions.ts')
    await db.open()
    await db.prompts.clear()
    await db.prompts.put({
      id: 'p2',
      title: 'B',
      content: 'y',
      tags: [],
      type: 'text',
      status: 'active',
      favorite: 0,
      pinned: 0,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await batchPatch(['p2'], { favorite: 1 }, { undoable: false })
    const p = await db.prompts.get('p2')
    expect(p?.favorite).toBe(1)
    expect(p?.title).toBe('B')
    expect((p?.updatedAt ?? 0) > 1).toBe(true)
  })
})
