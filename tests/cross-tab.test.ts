import { afterEach, describe, expect, it, vi } from 'vitest'
import { runExclusive } from '../src/lib/cross-tab.ts'

const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')

function setLocks(value: unknown): void {
  Object.defineProperty(navigator, 'locks', { value, configurable: true, writable: true })
}

afterEach(() => {
  // 恢复 navigator.locks 原状（jsdom 默认没有该属性则删除自建属性）
  if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks)
  else Reflect.deleteProperty(navigator, 'locks')
})

describe('runExclusive 跨标签页互斥', () => {
  it('无 LockManager 时回退为直接执行', async () => {
    Reflect.deleteProperty(navigator, 'locks')
    const fn = vi.fn(async () => 'ok')
    await expect(runExclusive('pf:test', fn)).resolves.toEqual({ ran: true, value: 'ok' })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('ifAvailable 拿不到锁时返回 ran:false 且不执行任务', async () => {
    const request = vi.fn(async (_name: string, options: LockOptions, cb: (lock: Lock | null) => Promise<unknown>) => {
      expect(options).toEqual({ ifAvailable: true })
      return cb(null)
    })
    setLocks({ request })
    const fn = vi.fn(async () => 'should-not-run')
    await expect(runExclusive('pf:auto-sync', fn)).resolves.toEqual({ ran: false })
    expect(request).toHaveBeenCalledWith('pf:auto-sync', { ifAvailable: true }, expect.any(Function))
    expect(fn).not.toHaveBeenCalled()
  })

  it('拿到锁时执行任务并返回 value', async () => {
    const request = vi.fn(async (name: string, _options: LockOptions, cb: (lock: Lock | null) => Promise<unknown>) =>
      cb({ name, mode: 'exclusive' } as Lock),
    )
    setLocks({ request })
    const fn = vi.fn(async () => 42)
    await expect(runExclusive('pf:auto-snapshot', fn)).resolves.toEqual({ ran: true, value: 42 })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('LockManager.request 自身抛错时回退直接执行', async () => {
    const request = vi.fn(async () => {
      throw new Error('locks unavailable')
    })
    setLocks({ request })
    const fn = vi.fn(async () => 'fallback')
    await expect(runExclusive('pf:test', fn)).resolves.toEqual({ ran: true, value: 'fallback' })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('任务自身抛错时原样抛出且不重复执行', async () => {
    const request = vi.fn(async (_name: string, _options: LockOptions, cb: (lock: Lock | null) => Promise<unknown>) =>
      cb({ name: 'pf:test', mode: 'exclusive' } as Lock),
    )
    setLocks({ request })
    const fn = vi.fn(async () => {
      throw new Error('task failed')
    })
    await expect(runExclusive('pf:test', fn)).rejects.toThrow('task failed')
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
