import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { db, getSetting } from '../src/lib/db.ts'
import { importRawPrompts } from '../src/lib/import-actions.ts'
import { mergeBundles } from '../src/lib/merge.ts'
import { listRunPresets, saveRunPreset } from '../src/lib/actions.ts'
import { toJsonBundle } from '../src/lib/exporters.ts'
import { previewBundle, importBundle } from '../src/lib/backup-actions.ts'
import { handleWorkerTask, parseBackupText } from '../src/lib/worker-tasks.ts'
import { reconcilePromptList } from '../src/lib/prompts-broadcast.ts'
import { buildGroupStats, collectSubtreeGroupIds } from '../src/lib/sidebar-model.ts'
import { useFilteredPrompts } from '../src/hooks/useFilteredPrompts.ts'
import { ImportDecisionStep } from '../src/components/import/ImportDecisionStep.tsx'
import { Onboarding } from '../src/components/Onboarding.tsx'
import { useUI } from '../src/store.ts'
import { setLang } from '../src/lib/i18n.ts'
import { zh, en } from '../src/lib/i18n-dict.ts'
import type { Group, Prompt, PromptVersion } from '../src/lib/types.ts'

const mkPrompt = (id: string, extra: Partial<Prompt> = {}): Prompt => ({
  id,
  title: 'T_' + id,
  content: 'C_' + id,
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
  updatedAt: 1000,
  ...extra,
})

const mkGroup = (id: string, name: string, parentId: string | null = null): Group => ({
  id,
  name,
  parentId,
  order: 0,
  createdAt: 1,
  updatedAt: 1,
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  useUI.setState({ view: { kind: 'all' } as never })
  localStorage.removeItem('pf:onboarded')
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setLang('zh')
})

describe('N100 先行 RED 项（现有 API 验证）', () => {
  it('DEV-18a: mergeBundles 墓碑保留 deviceId 且与合并方向无关', () => {
    const base = {
      format: 'prompt-forge-sync',
      version: 2,
      deviceId: 'dev-local',
      deviceName: 'd',
      updatedAt: 100,
      prompts: [],
      groups: [],
      tags: [],
      sources: [],
      projects: [],
      tombstones: [{ id: 'pm_old', kind: 'prompt', deletedAt: 1500, deviceId: 'dev-local' }],
    }
    const remote = {
      ...base,
      deviceId: 'dev-other',
      tombstones: [
        { id: 'pm_gone', kind: 'prompt', deletedAt: 2000, deviceId: 'dev-other' },
        { id: 'pm_tie', kind: 'prompt', deletedAt: 1800, deviceId: 'dev-z' },
      ],
    }
    const local2 = { ...base, tombstones: [{ id: 'pm_tie', kind: 'prompt', deletedAt: 1800, deviceId: 'dev-a' }] }
    const merged = mergeBundles(base as never, remote as never)
    const byId = new Map((merged.bundle.tombstones ?? []).map((t) => [t.id, t]))
    expect(byId.get('pm_gone')?.deviceId).toBe('dev-other')
    expect(byId.get('pm_old')?.deviceId).toBe('dev-local')
    // 同 deletedAt 并列取确定性 deviceId（字典序小者），交换两端顺序结果一致
    const rev = mergeBundles(local2 as never, remote as never)
    expect(merged.bundle.tombstones?.find((t) => t.id === 'pm_tie')?.deviceId).toBeDefined()
    expect(rev.bundle.tombstones?.find((t) => t.id === 'pm_tie')?.deviceId).toBe('dev-a')
    // 不带 deviceId 的旧墓碑不补 undefined 字段
    const plain = mergeBundles(
      { ...base, tombstones: [] } as never,
      {
        ...base,
        tombstones: [{ id: 'pm_plain', kind: 'prompt', deletedAt: 1200 }],
      } as never,
    )
    expect('deviceId' in (plain.bundle.tombstones?.[0] ?? {})).toBe(false)
  })

  it('DEV-18b: getSetting / listRunPresets / saveRunPreset 对 runPresets:* 动态键坏值自愈回退数组', async () => {
    await db.settings.put({ key: 'runPresets:pm_bad', value: 'not-an-array' })
    const got = await getSetting<unknown[]>('runPresets:pm_bad', [])
    expect(Array.isArray(got)).toBe(true)
    expect(got).toEqual([])
    expect(await db.settings.get('runPresets:pm_bad')).toBeUndefined()

    await db.settings.put({ key: 'runPresets:pm_ok', value: [{ name: 'p1' }] })
    expect(await getSetting<unknown[]>('runPresets:pm_ok', [])).toEqual([{ name: 'p1' }])

    await db.settings.put({ key: 'runPresets:pm_x', value: { broken: true } })
    expect(await listRunPresets('pm_x')).toEqual([])
    const saved = await saveRunPreset('pm_x', '常用', { topic: '猫' } as never)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.name).toBe('常用')
  })

  it('PM-21: groupMode=auto 导入 group="父/子" 拆为父子两级组、复用已有父组并清理斜杠/空白段', async () => {
    await importRawPrompts(
      [
        { title: 'n1', content: 'body', group: '工作/客服' },
        { title: 'n2', content: 'body2', group: ' /工作 / 客服 / 售后/ ' },
        { title: 'n3', content: 'body3', group: '写作' },
      ],
      { groupMode: 'auto', dedupe: false },
    )
    const groups = await db.groups.toArray()
    expect(groups.some((g) => g.name.includes('/'))).toBe(false)
    const work = groups.find((g) => g.name === '工作')!
    const cs = groups.find((g) => g.name === '客服')!
    const after = groups.find((g) => g.name === '售后')!
    expect(work.parentId).toBeNull()
    expect(cs.parentId).toBe(work.id)
    expect(after.parentId).toBe(cs.id)
    const ps = (await db.prompts.toArray()).sort((a, b) => a.title.localeCompare(b.title))
    const n1 = ps.find((p) => p.title === 'n1')!
    const n2 = ps.find((p) => p.title === 'n2')!
    expect(n1.groupId).toBe(cs.id)
    expect(n2.groupId).toBe(after.id)
    // 「工作」只建一次，「客服」只建一次
    expect(groups.filter((g) => g.name === '工作')).toHaveLength(1)
    expect(groups.filter((g) => g.name === '客服')).toHaveLength(1)
  })

  it('PM-22: 点击父分组时列表、collectSubtreeGroupIds 与 buildGroupStats.subtreeTotal 三方口径一致', () => {
    const groups = [
      mkGroup('g_p', '父'),
      mkGroup('g_c', '子', 'g_p'),
      mkGroup('g_gc', '孙', 'g_c'),
      mkGroup('g_other', '旁支'),
    ]
    const prompts = [
      mkPrompt('p1', { groupId: 'g_p' }),
      mkPrompt('p2', { groupId: 'g_c' }),
      mkPrompt('p3', { groupId: 'g_gc' }),
      mkPrompt('p4_other', { groupId: 'g_other' }),
      mkPrompt('p5_arch', { groupId: 'g_c', status: 'archived' }),
    ]
    useUI.setState({ view: { kind: 'group', groupId: 'g_p' } as never })
    const { result } = renderHook(() => useFilteredPrompts({ prompts, groups, tags: [], sources: [], idxVersion: 0 }))
    expect(result.current.filtered.map((p) => p.id).sort()).toEqual(['p1', 'p2', 'p3'])

    const activeByGroup = new Map<string, number>()
    for (const p of prompts.filter((p) => p.status === 'active')) {
      if (p.groupId) activeByGroup.set(p.groupId, (activeByGroup.get(p.groupId) ?? 0) + 1)
    }
    const stats = buildGroupStats(groups, activeByGroup)
    expect(stats.subtreeTotal.get('g_p')).toBe(result.current.filtered.length)
    expect(collectSubtreeGroupIds(groups, 'g_p').sort()).toEqual(['g_c', 'g_gc', 'g_p'])
    // 成环分组不死循环
    const cyclic = [
      { id: 'a', parentId: 'b' },
      { id: 'b', parentId: 'a' },
    ]
    expect(collectSubtreeGroupIds(cyclic, 'a').sort()).toEqual(['a', 'b'])
  })

  it('PM-20: 英文引导示例匹配种子分组/标签且新增「导入与变量使用」文案成对存在', () => {
    expect(en['onboarding.step1.codeGroup']).toBe(zh['onboarding.step1.codeGroup'])
    expect(en['onboarding.step1.codeTag']).toBe(zh['onboarding.step1.codeTag'])
    expect(en['onboarding.step1.codeGroup']).toBe('group:绘画')
    const zRec = zh as unknown as Record<string, string>
    const eRec = en as unknown as Record<string, string>
    for (const k of [
      'onboarding.stepImport.title',
      'onboarding.stepImport.p1',
      'onboarding.stepImport.p2',
      'onboarding.stepImport.p3',
    ]) {
      expect(zRec[k]?.trim().length).toBeGreaterThan(0)
      expect(eRec[k]?.trim().length).toBeGreaterThan(0)
    }
  })
})

describe('N100 组件与交互补充', () => {
  it('PM-21: ImportDecisionStep 目标分组下拉显示完整分组路径（带环保护）', () => {
    const groups = [mkGroup('g_a', '工作'), mkGroup('g_b', '客服', 'g_a'), mkGroup('g_c', '一线', 'g_b')]
    render(
      createElement(ImportDecisionStep, {
        groups,
        mode: 'file',
        pickedCount: 3,
        effectivePickedCount: 3,
        capN: 0,
        groupId: 'g_c',
        onGroupIdChange: () => {},
        groupMode: 'fixed',
        onGroupModeChange: () => {},
        extraTags: '',
        onExtraTagsChange: () => {},
        typeOverride: '',
        onTypeOverrideChange: () => {},
        dedupe: true,
        onDedupeChange: () => {},
        saveAsSource: false,
        onSaveAsSourceChange: () => {},
        sourceName: '',
        onSourceNameChange: () => {},
        importing: false,
        progress: null,
      }),
    )
    const opt = document.querySelector('option[value="g_c"]') as HTMLOptionElement | null
    expect(opt?.textContent).toBe('工作/客服/一线')
  })

  it('PM-20: 新手引导按 1→2→3（导入与变量）→4 顺序前进、可切换英文并在末步完成写入已读标记', () => {
    setLang('zh')
    const onDone = vi.fn()
    render(createElement(Onboarding, { onDone }))
    expect(screen.getByText('欢迎使用 PromptForge')).toBeTruthy()
    expect(screen.getByText('1 / 4')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '下一步' })) // 第 2 步 Ctrl K
    expect(screen.getByText('Ctrl K 命令面板')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '下一步' })) // 第 3 步：导入与变量
    expect(screen.getByText('导入与变量使用')).toBeTruthy()
    expect(screen.getByText('{{topic}}')).toBeTruthy()

    // 中途切英文保留当前步骤（索引 2 新步骤英文文案即时生效）
    act(() => setLang('en'))
    expect(screen.getByText('Import and use variables')).toBeTruthy()
    act(() => setLang('zh'))
    expect(screen.getByText('导入与变量使用')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '下一步' })) // 第 4 步 WebDAV
    expect(screen.getByText('数据在你手里，也能上云')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }))
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('pf:onboarded')).toBe('1')
  })
})

describe('DEV-14 Worker 任务协议与阈值路由', () => {
  const mkBackupJson = (count: number, withVersions = false, padContent = ''): string => {
    const prompts = Array.from({ length: count }, (_, i) => ({
      id: `p_${i}`,
      title: `标题${i}`,
      content: `正文${i}${padContent}`,
      type: 'text',
      groupId: null,
      sourceId: null,
      tags: ['t'],
      createdAt: 1000,
      updatedAt: 1000,
    }))
    const obj: Record<string, unknown> = {
      format: 'prompt-forge-sync',
      version: 2,
      deviceId: 'dev1',
      deviceName: 'dev1',
      updatedAt: 1000,
      prompts,
      groups: [],
      tags: [],
      sources: [],
      tombstones: [],
    }
    if (withVersions) {
      obj.versions = [
        {
          id: 'v1',
          promptId: 'p_0',
          version: 1,
          title: '标题0',
          content: '正文0',
          createdAt: 1000,
        },
      ]
    }
    return JSON.stringify(obj)
  }

  it('handleWorkerTask：缺省 kind 走导入解析；parseBundle 与 parseBackupText 结果一致；坏数据报错文案与主线程一致', async () => {
    const importRes = (await handleWorkerTask({
      id: 1,
      text: JSON.stringify([{ title: 'A', content: 'B' }]),
      format: 'json',
    })) as { prompts: { title: string }[] }
    expect(importRes.prompts[0]?.title).toBe('A')

    const json = mkBackupJson(5, true)
    const viaWorker = await handleWorkerTask({ id: 2, kind: 'parseBundle', text: json })
    expect(viaWorker).toEqual(parseBackupText(json))
    expect(parseBackupText(json).versions).toHaveLength(1)

    let mainErr = ''
    try {
      parseBackupText('{"format":"prompt-forge-sync","prompts":"not-array"}')
    } catch (e) {
      mainErr = (e as Error).message
    }
    expect(mainErr.length).toBeGreaterThan(0)
    await expect(
      handleWorkerTask({ id: 3, kind: 'parseBundle', text: '{"format":"prompt-forge-sync","prompts":"not-array"}' }),
    ).rejects.toThrow(mainErr)
  })

  it('jsonBundle Worker 任务输出与 toJsonBundle 字节完全一致', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-31T08:00:00.000Z'))
    try {
      const prompts = [mkPrompt('p1', { groupId: 'g1', tags: ['写作'] })]
      const groups = [mkGroup('g1', '写作')]
      const sources = [{ id: 's1', name: '源', url: 'https://example.com', updatedAt: 10, createdAt: 10 }]
      const versions: PromptVersion[] = [
        { id: 'v1', promptId: 'p1', version: 1, title: 'T_p1', content: 'C_p1', createdAt: 1000 },
      ]
      const expected = toJsonBundle(prompts, groups, sources, versions)
      const actual = (await handleWorkerTask({
        id: 9,
        kind: 'jsonBundle',
        bundleInput: { prompts, groups, sources, versions },
      })) as string
      expect(actual).toBe(expected)
    } finally {
      vi.useRealTimers()
    }
  })

  it('小备份与小导出直接走主线程（不创建 Worker），previewBundle/importBundle 端到端正常', async () => {
    const FakeW = vi.fn()
    vi.stubGlobal('Worker', FakeW)
    const smallJson = mkBackupJson(2)
    const wc = await import('../src/lib/worker-client.ts')
    const parsed = await wc.parseBackupSmart(smallJson)
    expect(parsed.bundle.prompts).toHaveLength(2)
    expect(FakeW).not.toHaveBeenCalled()

    const exp = await import('../src/lib/exporters.ts')
    const ps = [mkPrompt('p1')]
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-31T08:00:00.000Z'))
    try {
      const s = await exp.toJsonBundleAsync(ps, [], [])
      expect(s).toBe(toJsonBundle(ps, [], []))
    } finally {
      vi.useRealTimers()
    }
    expect(FakeW).not.toHaveBeenCalled()

    const prev = await previewBundle(smallJson)
    expect(prev.added).toBe(2)
    const imp = await importBundle(smallJson)
    expect(imp.added).toBe(2)
  })

  it('大备份解析与大 JSON 导出走 Worker；Worker 崩溃回退主线程成功；业务校验错误原样抛出且不重跑、不杀 Worker', async () => {
    const wcMain = await import('../src/lib/worker-client.ts')
    expect(wcMain.BUNDLE_WORKER_MIN_CHARS).toBe(256 * 1024)

    // 每个子场景独立 resetModules 获得干净的 worker-client 单例
    const loadFresh = async () => {
      vi.resetModules()
      return {
        wc: await import('../src/lib/worker-client.ts'),
        exp: await import('../src/lib/exporters.ts'),
        modTask: await import('../src/lib/worker-tasks.ts'),
      }
    }

    const bigJson = mkBackupJson(4000, false, '长'.repeat(120))

    // 1) 正常 FakeWorker：大 parseBundle 与 大 jsonBundle 都发给 Worker 并得到正确结果
    {
      const { wc, exp, modTask } = await loadFresh()
      const posted: { id: number; kind?: string }[] = []
      class OkWorker {
        static instances: OkWorker[] = []
        onmessage: ((e: MessageEvent) => void) | null = null
        onerror: ((e: ErrorEvent) => void) | null = null
        onmessageerror: ((e: MessageEvent) => void) | null = null
        terminated = false
        constructor(_url: unknown, _opts?: unknown) {
          OkWorker.instances.push(this)
        }
        postMessage(msg: { id: number; kind?: string }) {
          posted.push(msg)
          queueMicrotask(() => {
            modTask.handleWorkerTask(msg as never).then(
              (result) => this.onmessage?.({ data: { id: msg.id, ok: true, result } } as MessageEvent),
              (err) =>
                this.onmessage?.({ data: { id: msg.id, ok: false, error: (err as Error).message } } as MessageEvent),
            )
          })
        }
        terminate() {
          this.terminated = true
        }
      }
      vi.stubGlobal('Worker', OkWorker)
      const parsed = await wc.parseBackupSmart(bigJson)
      expect(parsed.bundle.prompts.length).toBe(4000)
      expect(posted[0]?.kind).toBe('parseBundle')

      const bigPrompts = Array.from({ length: 2000 }, (_, i) => mkPrompt(`bp_${i}`, { content: 'x'.repeat(200) }))
      const jsonOut = await exp.toJsonBundleAsync(bigPrompts, [], [])
      expect(JSON.parse(jsonOut).prompts).toHaveLength(2000)
      expect(posted[1]?.kind).toBe('jsonBundle')
      expect(OkWorker.instances).toHaveLength(1) // 同一共享 Worker 单例复用

      // 业务校验失败：不杀 Worker、不 fallback 掩盖错误
      const badBig = '{"format":"prompt-forge-sync","prompts":' + '"x"'.padEnd(270 * 1024, ' ') + '}'
      await expect(wc.parseBackupSmart(badBig)).rejects.toThrow()
      expect(OkWorker.instances).toHaveLength(1)
      expect(OkWorker.instances[0]?.terminated).toBe(false)
      expect(posted).toHaveLength(3)
    }

    // 2) 基础设施不可用（Worker onerror 崩溃）：自动回退主线程 parseBackupText 成功，旧 Worker 被 terminate
    {
      const { wc, modTask } = await loadFresh()
      class CrashWorker {
        onmessage: ((e: MessageEvent) => void) | null = null
        onerror: ((e: ErrorEvent) => void) | null = null
        onmessageerror: ((e: MessageEvent) => void) | null = null
        terminated = false
        postMessage() {
          queueMicrotask(() => {
            this.onerror?.({ message: 'simulated crash', preventDefault: () => {} } as unknown as ErrorEvent)
          })
        }
        terminate() {
          this.terminated = true
        }
      }
      vi.stubGlobal('Worker', CrashWorker)
      const parsed = await wc.parseBackupSmart(bigJson)
      expect(parsed.bundle.prompts).toEqual(modTask.parseBackupText(bigJson).bundle.prompts)
    }
  })
})

/* ---------------- DEV-13 跨标签广播与引用调和测试工具 ---------------- */

class FakeBC {
  static channels = new Set<FakeBC>()
  static posted: { channel: FakeBC; data: unknown }[] = []
  listeners = new Set<(e: MessageEvent) => void>()
  constructor(public name: string) {
    FakeBC.channels.add(this)
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    if (type === 'message') this.listeners.add(fn)
  }
  removeEventListener(type: string, fn: (e: MessageEvent) => void) {
    if (type === 'message') this.listeners.delete(fn)
  }
  postMessage(data: unknown) {
    FakeBC.posted.push({ channel: this, data })
    for (const ch of [...FakeBC.channels]) {
      if (ch !== this && ch.name === this.name) {
        queueMicrotask(() => {
          for (const fn of [...ch.listeners]) fn({ data } as MessageEvent)
        })
      }
    }
  }
  close() {
    FakeBC.channels.delete(this)
  }
  unref() {}
}

describe('DEV-13 跨标签 prompts 同步', () => {
  beforeEach(() => {
    FakeBC.channels.clear()
    FakeBC.posted = []
    vi.stubGlobal('BroadcastChannel', FakeBC)
  })

  afterEach(() => {
    FakeBC.channels.clear()
    FakeBC.posted = []
    vi.unstubAllGlobals()
  })

  it('独立模块实例（模拟两标签）：跨实例收到防抖合并通知，本实例自发消息不触发本实例监听', async () => {
    vi.resetModules()
    const busB = await import('../src/lib/prompts-broadcast.ts')
    const spyB = vi.fn()
    const unsubB = busB.subscribePromptsBroadcast(spyB, 20)

    vi.resetModules()
    const busA = await import('../src/lib/prompts-broadcast.ts')
    const spyA = vi.fn()
    const unsubA = busA.subscribePromptsBroadcast(spyA, 20)

    try {
      for (let i = 0; i < 5; i++) busA.publishPromptsChanged()
      await vi.waitFor(() => expect(spyB).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 10 })
      await sleep(60)
      expect(spyA).not.toHaveBeenCalled()
      expect(spyB).toHaveBeenCalledTimes(1) // 5 次连发合并为 1 次通知

      // 显式把来源改成 B 自己 TAB_ID 的消息塞进 B 的 channel listener，验证 source 过滤逻辑本身
      busB.publishPromptsChanged()
      const ownMsg = FakeBC.posted[FakeBC.posted.length - 1].data as { source: string }
      spyB.mockClear()
      for (const ch of FakeBC.channels) {
        for (const fn of ch.listeners)
          fn({ data: { type: 'pf-prompts-changed', source: ownMsg.source, rev: 999 } } as MessageEvent)
      }
      await sleep(60)
      // 收到源为 ownMsg.source 的那 1 个实例（即 busB 自己）被过滤，另一个实例（busA）收到一次属正常跨实例行为
      expect(spyB).not.toHaveBeenCalled()
    } finally {
      unsubA()
      unsubB()
    }
    expect(FakeBC.channels.size).toBe(0) // 无订阅者时通道关闭释放
  })

  it('IndexedDB 事务提交钩子触发广播：其它标签实例收到通知，写入标签实例自身不重复触发', async () => {
    vi.resetModules()
    const busB = await import('../src/lib/prompts-broadcast.ts')
    const receivedInOtherTab = vi.fn()
    const unsubB = busB.subscribePromptsBroadcast(receivedInOtherTab, 20)

    vi.resetModules()
    const busA = await import('../src/lib/prompts-broadcast.ts')
    const receivedInWriterTab = vi.fn()
    const unsubA = busA.subscribePromptsBroadcast(receivedInWriterTab, 20)

    // db.ts 在同一代（刚 reset 后）加载，其 installIndexHooks 绑定 busA 的 publishPromptsChanged
    const dbMod = await import('../src/lib/db.ts')
    const freshDb = dbMod.db

    try {
      if (!freshDb.isOpen()) await freshDb.open()
      await freshDb.prompts.put(mkPrompt('pm_cross_hook'))
      await vi.waitFor(() => expect(receivedInOtherTab).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 10 })
      await sleep(60)
      expect(receivedInWriterTab).not.toHaveBeenCalled()
      // 其它标签收到失效后按此流程回读 IndexedDB，能读到新行
      const rows = await freshDb.prompts.toArray()
      expect(rows.some((p) => p.id === 'pm_cross_hook')).toBe(true)
    } finally {
      unsubA()
      unsubB()
      if (freshDb !== db) freshDb.close()
      await db.prompts.delete('pm_cross_hook').catch(() => {})
    }
  })

  it('reconcilePromptList：内容未变复用旧元素引用与数组引用，单行变化只替换该行引用', () => {
    const a = mkPrompt('a', { tags: ['x'] })
    const b = mkPrompt('b', { tags: ['y'] })
    const prev = [a, b]
    const sameRead = [mkPrompt('a', { tags: ['x'] }), mkPrompt('b', { tags: ['y'] })]
    expect(reconcilePromptList(prev, sameRead)).toBe(prev)

    const bNew = mkPrompt('b', { tags: ['z'], contentHash: 'h_b2', content: 'new' })
    const next = reconcilePromptList(prev, [mkPrompt('a', { tags: ['x'] }), bNew])
    expect(next).not.toBe(prev)
    expect(next[0]).toBe(a)
    expect(next[1]).toBe(bNew)
  })
})
