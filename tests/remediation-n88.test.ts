import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db, getSetting, migrateLegacyVideoProjects, setSetting } from '../src/lib/db.ts'
import { engine } from '../src/lib/search.ts'
import { diagnosticCount, installGlobalHandlers } from '../src/lib/diagnostics.ts'
import { pruneOrphanVersions, pruneRunPresetKeys, runMaintenance } from '../src/lib/maintenance.ts'
import type { Prompt, PromptVersion } from '../src/lib/types.ts'

const NOW = 1_700_000_000_000

function makePrompt(id: string, overrides: Partial<Prompt> = {}): Prompt {
  return {
    id,
    title: `标题 ${id}`,
    content: `正文 ${id}`,
    type: 'text',
    groupId: null,
    tags: [],
    sourceId: null,
    variables: [],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    contentHash: `hash_${id}`,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function makeLegacyVideoPrompt(id: string): Prompt {
  return makePrompt(id, {
    type: 'video',
    pipeline: {
      kind: 'video',
      logline: '测试故事',
      targetDurationSec: 5,
      aspect: '16:9',
      style: '',
      shots: [{ id: 'shot1', durationSec: 5, camera: '特写', action: '行走', prompt: 'a cat', status: 'draft' }],
    },
  })
}

async function settleEngine() {
  for (let i = 0; i < 200; i++) {
    if (engine.ready && engine.pending === 0) break
    await new Promise((r) => setTimeout(r, 5))
  }
  await new Promise((r) => setTimeout(r, 20))
}

function dispatchRejection(reason: unknown) {
  const ev = new Event('unhandledrejection', { cancelable: true })
  Object.defineProperty(ev, 'reason', { value: reason, configurable: true })
  window.dispatchEvent(ev)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('M-036 全局异常监听幂等、单一诊断写入与良性取消过滤', () => {
  it('installGlobalHandlers 重复调用不叠加监听；单次拒绝只落一条诊断且 AbortError 不记录', () => {
    localStorage.removeItem('pf:diag')
    installGlobalHandlers()
    installGlobalHandlers()
    installGlobalHandlers()

    const before = diagnosticCount()
    dispatchRejection(new Error('n88-idem-boom'))
    expect(diagnosticCount()).toBe(before + 1)

    const beforeAbort = diagnosticCount()
    dispatchRejection(new DOMException('The operation was aborted.', 'AbortError'))
    dispatchRejection({ name: 'GenerationCanceledError', message: '已取消' })
    expect(diagnosticCount()).toBe(beforeAbort)
  })

  it('App.tsx 的 unhandledrejection 兜底不再重复 recordDiag，并过滤良性取消拒绝', () => {
    const src = readFileSync(`${process.cwd()}/src/App.tsx`, 'utf8')
    const start = src.indexOf("window.addEventListener('unhandledrejection'")
    expect(start).toBeGreaterThan(-1)
    const blockStart = src.lastIndexOf('useEffect(() => {', start)
    const blockEnd = src.indexOf('}, [t])', start)
    const block = src.slice(blockStart, blockEnd > -1 ? blockEnd : start + 600)
    expect(block).not.toContain('recordDiag(')
    expect(block).toMatch(/AbortError|isBenignRejection|GenerationCanceledError/)
  })
})

describe('M-048 / F-26 DB complete 批量索引更新与非索引字段跳过', () => {
  beforeEach(async () => {
    await db.open()
    await db.prompts.clear()
    engine.setAll([])
    await settleEngine()
  })

  it('bulkPut 20 条在同一事务只触发一次批量 upsertMany 与一次 notify，不再逐行 upsert', async () => {
    const upsertSpy = vi.spyOn(engine, 'upsert')
    const upsertManySpy = vi.spyOn(engine, 'upsertMany')
    const listener = vi.fn()
    const unsub = engine.subscribe(listener)
    try {
      const rows = Array.from({ length: 20 }, (_, i) =>
        makePrompt(`n88_bulk_${i}`, { title: `批量标题${i}`, content: `zebraunique commonword ${i}` }),
      )
      await db.transaction('rw', db.prompts, async () => {
        await db.prompts.bulkPut(rows)
      })
      await settleEngine()

      expect(upsertSpy).not.toHaveBeenCalled()
      expect(upsertManySpy).toHaveBeenCalledTimes(1)
      expect(upsertManySpy.mock.calls[0][0]).toHaveLength(20)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(engine.searchScores('zebraunique')?.size).toBe(20)
    } finally {
      unsub()
    }
  })

  it('仅修改非索引字段（usageCount/lastUsedAt/rating）不触发索引更新与 notify；改 title 正常批量更新', async () => {
    await db.prompts.put(makePrompt('n88_nonidx', { title: 'alphafruit', usageCount: 0 }))
    await settleEngine()

    const upsertSpy = vi.spyOn(engine, 'upsert')
    const upsertManySpy = vi.spyOn(engine, 'upsertMany')
    const removeSpy = vi.spyOn(engine, 'remove')
    const listener = vi.fn()
    const unsub = engine.subscribe(listener)
    try {
      await db.prompts.update('n88_nonidx', { usageCount: 9, lastUsedAt: Date.now(), rating: 5 })
      await settleEngine()

      expect(upsertSpy).not.toHaveBeenCalled()
      expect(upsertManySpy).not.toHaveBeenCalled()
      expect(removeSpy).not.toHaveBeenCalled()
      expect(listener).not.toHaveBeenCalled()

      await db.prompts.update('n88_nonidx', { title: 'betafruit' })
      await settleEngine()
      expect(upsertManySpy).toHaveBeenCalledTimes(1)
      expect(engine.searchScores('betafruit')?.has('n88_nonidx')).toBe(true)
      expect(engine.searchScores('alphafruit')?.has('n88_nonidx') ?? false).toBe(false)
    } finally {
      unsub()
    }
  })

  it('同一事务多次覆盖同一 id 只应用最终值，删除走批量 removeMany', async () => {
    const upsertSpy = vi.spyOn(engine, 'upsert')
    const upsertManySpy = vi.spyOn(engine, 'upsertMany')
    const listener = vi.fn()
    const unsub = engine.subscribe(listener)
    try {
      await db.transaction('rw', db.prompts, async () => {
        await db.prompts.put(makePrompt('n88_coal', { content: 'firsttoken' }))
        await db.prompts.put(makePrompt('n88_coal', { content: 'middletoken' }))
        await db.prompts.put(makePrompt('n88_coal', { content: 'finaltoken' }))
        await db.prompts.put(makePrompt('n88_del_a', { content: 'deletetokenA' }))
        await db.prompts.put(makePrompt('n88_del_b', { content: 'deletetokenB' }))
        await db.prompts.delete('n88_del_a')
        await db.prompts.delete('n88_del_b')
      })
      await settleEngine()

      expect(upsertSpy).not.toHaveBeenCalled()
      expect(upsertManySpy).toHaveBeenCalledTimes(1)
      expect(upsertManySpy.mock.calls[0][0].map((p) => p.id)).toEqual(['n88_coal'])
      expect(engine.searchScores('finaltoken')?.has('n88_coal')).toBe(true)
      expect(engine.searchScores('firsttoken')?.has('n88_coal') ?? false).toBe(false)
      expect(engine.searchScores('deletetokenB')?.has('n88_del_b') ?? false).toBe(false)

      listener.mockClear()
      upsertManySpy.mockClear()
      if (typeof (engine as unknown as { removeMany?: unknown }).removeMany === 'function') {
        await db.prompts.bulkDelete(['n88_coal'])
        await settleEngine()
        expect(engine.searchScores('finaltoken')?.has('n88_coal') ?? false).toBe(false)
        expect(upsertManySpy).not.toHaveBeenCalled()
      } else {
        throw new Error('SearchEngine 缺少批量 removeMany 方法')
      }
    } finally {
      unsub()
    }
  })
})

describe('M-064 / M-065 维护节流优先、单次主键快照与迁移去 N+1', () => {
  beforeEach(async () => {
    await db.open()
    await Promise.all([
      db.prompts.clear(),
      db.versions.clear(),
      db.projects.clear(),
      db.shots.clear(),
      db.settings.clear(),
      db.tombstones.clear(),
    ])
  })

  it('节流窗口内或维护关闭时 runMaintenance 直接跳过，不先跑旧视频迁移事务', async () => {
    await db.prompts.put(makeLegacyVideoPrompt('legacy_throttle'))
    await setSetting('retention', {
      enabled: true,
      versionKeep: 20,
      versionDays: 180,
      trashDays: 30,
      versionMergeSec: 60,
    })
    await setSetting('lastMaintenanceAt', Date.now())

    const skipped = await runMaintenance(false)
    expect(skipped.skipped).toBe(true)
    expect(await db.projects.count()).toBe(0)

    // 关闭维护同样先跳过，不跑迁移
    await setSetting('lastMaintenanceAt', 0)
    await setSetting('retention', {
      enabled: false,
      versionKeep: 20,
      versionDays: 180,
      trashDays: 30,
      versionMergeSec: 60,
    })
    const disabled = await runMaintenance(false)
    expect(disabled.skipped).toBe(true)
    expect(await db.projects.count()).toBe(0)

    // 手动强制或到点执行时仍正常补跑迁移
    const forced = await runMaintenance(true)
    expect(forced.skipped).not.toBe(true)
    expect(await db.projects.count()).toBe(1)
  })

  it('migrateLegacyVideoProjects 批量预查已有 legacyPromptId，消除逐 prompt count() N+1 查询且幂等', async () => {
    const rows = Array.from({ length: 15 }, (_, i) => makeLegacyVideoPrompt(`legacy_n1_${i}`))
    await db.prompts.bulkPut(rows)

    const whereSpy = vi.spyOn(db.projects, 'where')
    const first = await migrateLegacyVideoProjects()
    expect(first.projects).toBe(15)
    expect(whereSpy.mock.calls.length).toBeLessThanOrEqual(2)

    const second = await migrateLegacyVideoProjects()
    expect(second).toEqual({ projects: 0, shots: 0 })
    expect(await db.projects.count()).toBe(15)
  })

  it('runMaintenance 共享一次 prompt 主键快照，且版本裁剪 keep/cutoff/孤儿/预设清理结果不变', async () => {
    const now = Date.now()
    await db.prompts.bulkPut([
      makePrompt('pm_keep', { title: '保留' }),
      makePrompt('pm_trash', {
        status: 'trashed',
        createdAt: now - 200 * 86_400_000,
        updatedAt: now - 200 * 86_400_000,
      }),
    ])
    const vers: PromptVersion[] = Array.from({ length: 5 }, (_, i) => ({
      id: `v_${i}`,
      promptId: 'pm_keep',
      version: i + 1,
      title: 't',
      content: 'c',
      createdAt: now - (i + 1) * 1000,
    }))
    // 再加一条超期版本（createdAt 很老）
    vers.push({
      id: 'v_old',
      promptId: 'pm_keep',
      version: 99,
      title: 'old',
      content: 'old',
      createdAt: now - 400 * 86_400_000,
    })
    await db.versions.bulkPut(vers)
    await db.versions.bulkPut([
      { id: 'v_orphan', promptId: 'pm_gone', version: 1, title: 'o', content: 'o', createdAt: now },
    ])
    await setSetting('runPresets:pm_gone', [{ name: 'preset1', values: { steps: 1 } }])
    // runPresets:* 真实形状为 RunPreset[]（DEV-18 起 getSetting 校验对象数组形状）
    await setSetting('runPresets:pm_keep', [{ name: 'preset2', values: { steps: 2 } }])
    await setSetting('lastMaintenanceAt', 0)

    const shared = new Set(['pm_keep', 'pm_trash'])
    const toCollectionSpy = vi.spyOn(db.prompts, 'toCollection')
    // 显式传入共享主键集合时，pruneOrphanVersions / pruneRunPresetKeys 不再自行重读 prompts 主键
    await pruneOrphanVersions(shared)
    await pruneRunPresetKeys(shared)
    expect(toCollectionSpy).not.toHaveBeenCalled()
    toCollectionSpy.mockClear()

    await db.versions.put({ id: 'v_orphan', promptId: 'pm_gone', version: 1, title: 'o', content: 'o', createdAt: now })
    await setSetting('runPresets:pm_gone', [{ name: 'preset1', values: { steps: 1 } }])
    const versionsEachSpy = vi.spyOn(db.versions, 'each')
    const stat = await runMaintenance(true)

    expect(versionsEachSpy).toHaveBeenCalledTimes(1)
    expect(toCollectionSpy.mock.calls.length).toBeLessThanOrEqual(2)
    // v_keep 6 条（5 新 + 1 超期老），keep=20 不超编但超期 400 天的那条应删 → versions=1
    expect(stat.versions).toBe(1)
    expect(stat.orphans).toBe(1)
    expect(stat.runPresets).toBe(1)
    expect(stat.trashed).toBe(1)
    expect(await db.versions.get('v_old')).toBeUndefined()
    expect(await db.versions.get('v_orphan')).toBeUndefined()
    expect(await getSetting('runPresets:pm_keep', null)).toEqual([{ name: 'preset2', values: { steps: 2 } }])
    expect(await getSetting('runPresets:pm_gone', null)).toBeNull()
  })
})
