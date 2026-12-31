import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProxyMode } from '../src/lib/importers.ts'

const mocks = vi.hoisted(() => ({
  autoSyncOnStart: vi.fn(async () => {}),
  startAutoSync: vi.fn(),
  stopAutoSync: vi.fn(),
  requestPersistence: vi.fn(async () => true),
  startAutoSnapshot: vi.fn(),
  stopAutoSnapshot: vi.fn(),
  runMaintenance: vi.fn(async () => ({})),
}))

vi.mock('../src/lib/sync.ts', () => ({
  autoSyncOnStart: mocks.autoSyncOnStart,
  startAutoSync: mocks.startAutoSync,
  stopAutoSync: mocks.stopAutoSync,
}))
vi.mock('../src/lib/persistence.ts', () => ({
  requestPersistence: mocks.requestPersistence,
  startAutoSnapshot: mocks.startAutoSnapshot,
  stopAutoSnapshot: mocks.stopAutoSnapshot,
}))
vi.mock('../src/lib/maintenance.ts', () => ({
  runMaintenance: mocks.runMaintenance,
}))

import { useAppStartup } from '../src/hooks/useAppStartup.ts'
import { getSetting, setSetting } from '../src/lib/db.ts'

describe('M-046 useAppStartup 启动副作用只执行一次，不随内联回调身份变化重启', () => {
  beforeEach(async () => {
    for (const m of Object.values(mocks)) m.mockClear()
    await setSetting('proxy', 'allorigins')
    await setSetting('net:allowPrivate', true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('每次渲染传入新的内联 setProxyMode 引用时，定时器与全套启动副作用不重启', async () => {
    const cb1 = vi.fn<(p: ProxyMode) => void>()
    const cb2 = vi.fn<(p: ProxyMode) => void>()
    const { rerender, unmount } = renderHook(({ cb }) => useAppStartup(cb), {
      initialProps: { cb: cb1 as (p: ProxyMode) => void },
    })

    await waitFor(() => expect(cb1).toHaveBeenCalledWith('allorigins'))
    expect(mocks.startAutoSync).toHaveBeenCalledTimes(1)
    expect(mocks.startAutoSnapshot).toHaveBeenCalledTimes(1)
    expect(mocks.runMaintenance).toHaveBeenCalledTimes(1)
    expect(mocks.requestPersistence).toHaveBeenCalledTimes(1)

    rerender({ cb: cb2 })
    rerender({ cb: (p: ProxyMode) => cb2(p) })
    rerender({ cb: (p: ProxyMode) => cb1(p) })

    expect(mocks.startAutoSync).toHaveBeenCalledTimes(1)
    expect(mocks.stopAutoSync).not.toHaveBeenCalled()
    expect(mocks.startAutoSnapshot).toHaveBeenCalledTimes(1)
    expect(mocks.stopAutoSnapshot).not.toHaveBeenCalled()
    expect(mocks.runMaintenance).toHaveBeenCalledTimes(1)
    expect(mocks.requestPersistence).toHaveBeenCalledTimes(1)

    unmount()
    expect(mocks.stopAutoSync).toHaveBeenCalledTimes(1)
    expect(mocks.stopAutoSnapshot).toHaveBeenCalledTimes(1)
    // 卸载后再触发也不应写已卸载组件状态（无副作用报错）
    expect(await getSetting('proxy', 'direct')).toBe('allorigins')
  })
})
