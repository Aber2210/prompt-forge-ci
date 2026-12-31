import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { Label, Input } from '../src/components/ui.tsx'
import { ImportDecisionStep } from '../src/components/import/ImportDecisionStep.tsx'
import { ExportDialog } from '../src/components/ExportDialog.tsx'
import { SourcesDialog } from '../src/components/SourcesDialog.tsx'
import { CSV_COLUMNS } from '../src/lib/exporters.ts'
import { fetchText } from '../src/lib/importers.ts'
import { syncSource } from '../src/lib/import-actions.ts'
import { db } from '../src/lib/db.ts'
import { useUI } from '../src/store.ts'
import { setLang } from '../src/lib/i18n.ts'
import { zh, en } from '../src/lib/i18n-dict.ts'
import { setUiBridge } from '../src/lib/uibridge.ts'

const h = vi.hoisted(() => ({
  httpFetchMock: vi.fn(),
  getWebdavConfigMock: vi.fn(),
  buildBundleMock: vi.fn(),
}))

vi.mock('../src/lib/http.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    httpFetch: (...args: unknown[]) => h.httpFetchMock(...args),
  }
})

vi.mock('../src/lib/sync-config.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    getWebdavConfig: (...args: unknown[]) => h.getWebdavConfigMock(...args),
    buildBundle: (...args: unknown[]) => h.buildBundleMock(...args),
  }
})

vi.mock('../src/lib/webdav.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ensureDir: async () => undefined,
    exists: async () => null,
    upload: async () => ({ etag: '"mock-etag"' }),
  }
})

const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')

function restoreBridge() {
  setUiBridge({
    toast: () => {},
    requestReload: () => {},
    setAllPrompts: () => {},
    pushUndo: () => {},
    removeUndo: () => {},
    setShortcutBindings: () => {},
    patchSync: () => {},
    getSyncStatus: () => 'idle',
  })
}

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  h.httpFetchMock.mockReset()
  h.getWebdavConfigMock.mockReset()
  h.buildBundleMock.mockReset()
  h.getWebdavConfigMock.mockResolvedValue({
    url: 'https://dav.example.com/dav/',
    remoteDir: 'PromptForge',
    username: 'u',
    password: 'p',
    mode: 'direct',
    proxyUrl: '',
    auto: false,
    intervalMin: 15,
    rotateBackups: false,
    keepBackups: 5,
  })
  const baseBundle = {
    format: 'prompt-forge-sync',
    version: 2,
    deviceId: 'dev1',
    deviceName: 'Test',
    updatedAt: 1000,
    prompts: [],
    groups: [],
    tags: [],
    sources: [],
    tombstones: [],
  }
  h.buildBundleMock.mockResolvedValue(baseBundle)
  setLang('zh')
  restoreBridge()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  setLang('zh')
  restoreBridge()
})

describe('PM-25 Label 语义关联与 CSV 列可访问名称', () => {
  it('Label 渲染原生 <label> 并支持 htmlFor 与 Input id 关联（getByLabelText 可命中）', () => {
    const { container } = render(
      createElement(
        'div',
        null,
        createElement(Label, { htmlFor: 'pm25-field' } as never, '测试字段名'),
        createElement(Input, { id: 'pm25-field' }),
      ),
    )
    const lbl = container.querySelector('label')
    expect(lbl).not.toBeNull()
    expect(lbl!.getAttribute('for')).toBe('pm25-field')
    expect((screen.getByLabelText('测试字段名') as HTMLElement).id).toBe('pm25-field')
  })

  it('ImportDecisionStep 各表单 Label htmlFor 与相邻 Select/Input id 配对', () => {
    render(
      createElement(ImportDecisionStep, {
        groups: [],
        mode: 'url',
        pickedCount: 1,
        effectivePickedCount: 1,
        capN: 0,
        groupId: '',
        onGroupIdChange: () => {},
        groupMode: 'fixed',
        onGroupModeChange: () => {},
        extraTags: '',
        onExtraTagsChange: () => {},
        typeOverride: '',
        onTypeOverrideChange: () => {},
        dedupe: true,
        onDedupeChange: () => {},
        saveAsSource: true,
        onSaveAsSourceChange: () => {},
        sourceName: '',
        onSourceNameChange: () => {},
        importing: false,
        progress: null,
      }),
    )
    expect((screen.getByLabelText(zh['import.decision.groupLabel']) as HTMLElement).tagName).toBe('SELECT')
    expect((screen.getByLabelText(zh['import.decision.groupMode']) as HTMLElement).tagName).toBe('SELECT')
    expect((screen.getByLabelText(zh['import.decision.extraTags']) as HTMLElement).tagName).toBe('INPUT')
    expect((screen.getByLabelText(zh['import.decision.typeOverride']) as HTMLElement).tagName).toBe('SELECT')
    expect((screen.getByLabelText(zh['import.decision.sourceName']) as HTMLElement).tagName).toBe('INPUT')
  })

  it('ExportDialog 范围/格式标签关联 select；CSV 列每个仅一个带可读名称的 checkbox 且标签已双语', () => {
    render(
      createElement(ExportDialog, {
        open: true,
        onClose: () => {},
        scoped: [],
        all: [],
        groups: [],
        sources: [],
        scopeLabel: '全部',
      }),
    )
    expect((screen.getByLabelText(zh['export.scope']) as HTMLElement).tagName).toBe('SELECT')
    expect((screen.getByLabelText(zh['common.format']) as HTMLElement).tagName).toBe('SELECT')

    const sels = document.querySelectorAll('select')
    fireEvent.change(sels[1], { target: { value: 'csv' } })
    // 每个 CSV 列恰有一个 checkbox（去掉外层重复 role=checkbox 包装），且带可读名称
    const cbs = screen.getAllByRole('checkbox')
    expect(cbs.length).toBe(CSV_COLUMNS.length)
    const firstCol = CSV_COLUMNS[0]
    expect((firstCol as { labelKey?: string }).labelKey).toBe(`export.csvCol.${firstCol.key}`)
    const firstCb = screen.getByRole('checkbox', {
      name: zh[`export.csvCol.${firstCol.key}` as keyof typeof zh],
    })
    const before = firstCb.getAttribute('aria-checked')
    fireEvent.click(firstCb)
    const after = screen
      .getByRole('checkbox', { name: zh[`export.csvCol.${firstCol.key}` as keyof typeof zh] })
      .getAttribute('aria-checked')
    expect(after).toBe(before === 'true' ? 'false' : 'true')
  })
})

describe('PM-24 CSV labelKey 与 sync-run / lastSyncMessage 双语', () => {
  it('CSV_COLUMNS 每项含 labelKey，zh 翻译保持原 label 不变、en 翻译为非中文英文标签', () => {
    const enValues: string[] = []
    for (const c of CSV_COLUMNS) {
      const lk = (c as { labelKey?: string }).labelKey
      expect(typeof lk).toBe('string')
      expect(lk!.startsWith('export.csvCol.')).toBe(true)
      const zk = lk as keyof typeof zh
      const ek = lk as keyof typeof en
      expect(zh[zk]).toBe(c.label)
      expect(typeof en[ek]).toBe('string')
      expect(en[ek].trim().length).toBeGreaterThan(0)
      enValues.push(en[ek])
    }
    expect(new Set(enValues).size).toBe(CSV_COLUMNS.length)
  })

  it('英文语言下 syncNow 状态栏「正在同步…」与完成消息使用英文（不弹中文）', async () => {
    const syncMsgs: string[] = []
    setUiBridge({
      toast: () => {},
      requestReload: () => {},
      setAllPrompts: () => {},
      pushUndo: () => {},
      removeUndo: () => {},
      setShortcutBindings: () => {},
      patchSync: (p) => {
        if (p.message) syncMsgs.push(p.message)
        useUI.setState((s) => ({ sync: { ...s.sync, ...p } }))
      },
      getSyncStatus: () => useUI.getState().sync.status,
    })
    setLang('en')
    const report = await (await import('../src/lib/sync-run.ts')).syncNow('bidirectional')
    expect(syncMsgs.some((m) => /syncing/i.test(m) && !m.includes('正在同步'))).toBe(true)
    expect(useUI.getState().sync.message).not.toContain('已初始化远端')
    expect(String(report.message)).not.toContain('已初始化远端')
  })

  it('syncSource 持久化结构化 lastSyncKey/lastSyncParams，SourcesDialog 在 zh/en 间切换即时重译同一源状态消息', async () => {
    await db.sources.put({
      id: 'src_i18n_pm24',
      name: 'S1',
      url: 'https://example.com/feed.json',
      format: 'json',
      kind: 'remote',
      enabled: 1,
      groupId: null,
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    h.httpFetchMock.mockResolvedValue(
      new Response(JSON.stringify([{ title: 'RemoteA', content: 'BodyA' }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    setLang('en')
    await syncSource('src_i18n_pm24', { silent: true })
    const row = (await db.sources.get('src_i18n_pm24'))!
    expect(row.lastSyncStatus).toBe('ok')
    expect(row.lastSyncKey).toBeTruthy()
    expect(row.lastSyncParams && typeof row.lastSyncParams).toBe('object')

    setLang('zh')
    render(
      createElement(SourcesDialog, {
        open: true,
        onClose: () => {},
        sources: [row],
        groups: [],
      }),
    )
    expect(document.body.textContent).toContain('新增 1')
    act(() => setLang('en'))
    expect(document.body.textContent).not.toContain('新增 1，更新')
    expect(document.body.textContent).toMatch(/Added 1/i)
  })
})

describe('PM-23 429 + Retry-After 有界退避、源定时同步与远端移除入回收站策略', () => {
  it('parseRetryAfterMs 解析秒数与 HTTP-date，拒绝非法/空值', async () => {
    const mod = (await import('../src/lib/importers.ts')) as unknown as Record<string, unknown>
    const fn = mod['parseRetryAfterMs'] as ((v: string | null | undefined, now?: number) => number | null) | undefined
    expect(typeof fn).toBe('function')
    const now = 1_800_000_000_000
    expect(fn!('2', now)).toBe(2000)
    expect(fn!('0', now)).toBe(0)
    expect(fn!('garbage', now)).toBeNull()
    expect(fn!('', now)).toBeNull()
    expect(fn!(null, now)).toBeNull()
    const httpDate = new Date(now + 4000).toUTCString()
    const ms = fn!(httpDate, now)!
    expect(ms).toBeGreaterThanOrEqual(3900)
    expect(ms).toBeLessThanOrEqual(4100)
  })

  it('fetchText 遇 429（含 Retry-After: 0）有界重试后成功；非 429 不重试；连续 429 达上限报错且不超预算', async () => {
    // 第 1 次 429 带 Retry-After: 0，第 2 次 200 成功
    h.httpFetchMock
      .mockResolvedValueOnce(
        new Response('rate limit', { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '0' } }),
      )
      .mockResolvedValueOnce(new Response('[{"title":"ok"}]', { status: 200 }))
    const txt = await fetchText('https://example.com/a.json')
    expect(txt).toBe('[{"title":"ok"}]')
    expect(h.httpFetchMock).toHaveBeenCalledTimes(2)

    // 非 429（500）不重试
    h.httpFetchMock.mockReset()
    h.httpFetchMock.mockResolvedValue(new Response('err', { status: 500, statusText: 'Server Error' }))
    await expect(fetchText('https://example.com/b.json')).rejects.toThrow('HTTP 500')
    expect(h.httpFetchMock).toHaveBeenCalledTimes(1)

    // 连续 429：默认重试次数有界（总尝试 ≤4 次），retryAfter 巨大时单段等待受上限约束
    h.httpFetchMock.mockReset()
    h.httpFetchMock.mockImplementation(
      async () =>
        new Response('limit', { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '3600' } }),
    )
    const t0 = Date.now()
    await expect(
      fetchText('https://example.com/c.json', undefined, 'direct', {
        maxRetries: 2,
        retryMaxWaitMs: 50,
      } as never),
    ).rejects.toThrow('HTTP 429')
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(h.httpFetchMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(h.httpFetchMock.mock.calls.length).toBeLessThanOrEqual(4)
  })

  it('fetchText 在 429 退避等待期间响应外部 AbortSignal 取消，不再发出后续请求', async () => {
    h.httpFetchMock.mockReset()
    h.httpFetchMock.mockImplementation(
      async () =>
        new Response('limit', { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '30' } }),
    )
    const ac = new AbortController()
    const p = fetchText('https://example.com/d.json', undefined, 'direct', { signal: ac.signal } as never)
    p.catch(() => {})
    setTimeout(() => ac.abort(), 30)
    const t0 = Date.now()
    let caught: unknown = null
    try {
      await p
    } catch (e) {
      caught = e
    }
    expect(caught).toBeTruthy()
    expect(
      (caught as Error).name === 'AbortError' ||
        String((caught as Error).message)
          .toLowerCase()
          .includes('abort') ||
        String((caught as Error).message).includes('取消'),
    ).toBe(true)
    expect(String((caught as Error).message)).not.toContain('HTTP 429')
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(h.httpFetchMock).toHaveBeenCalledTimes(1)
  })

  it('可选 pruneMissingToTrash 策略：只把本源且远端已消失的 active 条目移入回收站；默认关闭不删本地', async () => {
    await db.sources.put({
      id: 'src_prune',
      name: 'SP',
      url: 'https://example.com/p.json',
      format: 'json',
      kind: 'remote',
      enabled: 1,
      groupId: null,
      itemCount: 2,
      lastSyncAt: 0,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    const mk = (id: string, title: string, content: string, extra: Record<string, unknown> = {}) => ({
      id,
      title,
      content,
      type: 'text',
      tags: [],
      variables: [],
      status: 'active',
      favorite: 0,
      pinned: 0,
      usageCount: 0,
      groupId: null,
      sourceId: 'src_prune',
      contentHash: 'hc_' + id,
      createdAt: 1,
      updatedAt: 10,
      ...extra,
    })
    await db.prompts.bulkPut([
      mk('p_keep', 'KeepTitle', 'KeepBody'),
      mk('p_gone', 'GoneTitle', 'GoneBody'),
      mk('p_other', 'LocalOther', 'OtherBody', { sourceId: null }),
      mk('p_trash', 'AlreadyTrash', 'TrashBody', { status: 'trashed' }),
    ] as never)
    h.httpFetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify([{ title: 'KeepTitle', content: 'KeepBody' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )

    // 默认（未开启策略）：远端消失项不移除
    await syncSource('src_prune', { silent: true })
    expect((await db.prompts.get('p_gone'))?.status).toBe('active')

    // 开启 pruneMissingToTrash：本源远端已消失的 p_gone 进入回收站（非彻底删除），其它源/本地不动
    const res = await syncSource('src_prune', { silent: true, pruneMissingToTrash: true } as never)
    expect((await db.prompts.get('p_gone'))?.status).toBe('trashed')
    expect((await db.prompts.get('p_gone'))?.sourceId).toBe('src_prune')
    expect((await db.prompts.get('p_keep'))?.status).toBe('active')
    expect((await db.prompts.get('p_other'))?.status).toBe('active')
    expect((res as { pruned?: number }).pruned).toBe(1)
  })

  it('源定时同步：纯间隔判定 + 设置开关 + 跨标签锁不可用时不执行 + 时间到点才执行', async () => {
    const mod = (await import('../src/lib/import-actions.ts')) as unknown as Record<string, unknown>
    const shouldRun = mod['shouldRunSourceAutoSync'] as
      ((lastAt: number, intervalMs: number, now?: number) => boolean) | undefined
    const tick = mod['runSourceAutoSyncTick'] as (() => Promise<{ ran: boolean; count?: number }>) | undefined
    expect(typeof shouldRun).toBe('function')
    expect(typeof tick).toBe('function')
    expect(shouldRun!(0, 60_000, 30_000)).toBe(false)
    expect(shouldRun!(0, 60_000, 60_000)).toBe(true)

    await db.sources.put({
      id: 'src_auto1',
      name: 'Auto1',
      url: 'https://example.com/auto.json',
      format: 'json',
      kind: 'remote',
      enabled: 1,
      groupId: null,
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await db.settings.put({ key: 'sources:autoSync', value: { enabled: true, intervalMin: 15 } })

    h.httpFetchMock.mockResolvedValue(
      new Response(JSON.stringify([{ title: 'AutoItem', content: 'AutoBody' }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    // 模拟其它标签正持有命名锁：tick 不执行下载
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: async (_n: string, _o: unknown, cb: (l: null) => unknown) => cb(null) },
    })
    h.httpFetchMock.mockClear()
    const blocked = await tick!()
    expect(blocked.ran).toBe(false)
    expect(h.httpFetchMock).not.toHaveBeenCalled()

    // 锁空闲（真实 LockManager 回退无锁环境直接执行）：首次 tick 执行，紧接第二次因间隔未到跳过
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
    const first = await tick!()
    expect(first.ran).toBe(true)
    expect(h.httpFetchMock.mock.calls.length).toBeGreaterThan(0)
    h.httpFetchMock.mockClear()
    const second = await tick!()
    expect(second.ran).toBe(false)
    expect(h.httpFetchMock).not.toHaveBeenCalled()
  })
})
