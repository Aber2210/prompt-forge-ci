import { beforeEach, describe, expect, it, vi } from 'vitest'

const { checkMock } = vi.hoisted(() => ({ checkMock: vi.fn() }))

vi.mock('../src/lib/platform.ts', () => ({
  IS_TAURI: true,
  RUNTIME: 'tauri',
  getDataDirInfo: async () => ({ path: 'C:\\PF', isPortable: false, isFallback: true, canAutoUpdate: true }),
}))
vi.mock('@tauri-apps/plugin-updater', () => ({ check: checkMock }))

import { checkForUpdates } from '../src/lib/updater.ts'

function makeHandle(version: string, downloadImpl?: () => Promise<void>) {
  return {
    version,
    currentVersion: '1.0.0',
    body: 'notes',
    date: '2026-01-01T00:00:00Z',
    close: vi.fn(async () => {}),
    downloadAndInstall: vi.fn(downloadImpl ?? (async () => {})),
  }
}

beforeEach(() => {
  checkMock.mockReset()
})

describe('M-094 Update 句柄生命周期与 install 并发防重入', () => {
  it('再次检查出新 Update（或已最新 null）时释放上一次未安装的 Update 句柄，不累积在 Rust 资源表', async () => {
    const a = makeHandle('1.1.0')
    const b = makeHandle('1.2.0')
    checkMock.mockResolvedValueOnce(a).mockResolvedValueOnce(b).mockResolvedValueOnce(null)

    const r1 = await checkForUpdates()
    expect(r1.status).toBe('update')
    expect(a.close).not.toHaveBeenCalled()

    const r2 = await checkForUpdates()
    expect(r2.status).toBe('update')
    expect(a.close).toHaveBeenCalledTimes(1)
    expect(b.close).not.toHaveBeenCalled()

    const r3 = await checkForUpdates()
    expect(r3.status).toBe('latest')
    expect(b.close).toHaveBeenCalledTimes(1)
  })

  it('并发重复调用同一 UpdateInfo.install 只执行一次 downloadAndInstall 且句柄关闭恰好一次', async () => {
    let resolveDl: () => void = () => {}
    const gate = new Promise<void>((r) => {
      resolveDl = r
    })
    const h = makeHandle('1.3.0', () => gate)
    checkMock.mockResolvedValueOnce(h)

    const r = await checkForUpdates()
    if (r.status !== 'update') throw new Error('expected update')
    const p1 = r.update.install()
    const p2 = r.update.install()
    expect(h.downloadAndInstall).toHaveBeenCalledTimes(1)

    resolveDl()
    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1.ok).toBe(true)
    expect(res2.ok).toBe(true)
    expect(h.downloadAndInstall).toHaveBeenCalledTimes(1)
    expect(h.close).toHaveBeenCalledTimes(1)
  })

  it('install 失败时句柄关闭一次且并发调用不重复触发 downloadAndInstall', async () => {
    const h = makeHandle('1.4.0', async () => {
      throw new Error('network timeout while downloading')
    })
    checkMock.mockResolvedValueOnce(h)
    const r = await checkForUpdates()
    if (r.status !== 'update') throw new Error('expected update')

    const [r1, r2] = await Promise.all([r.update.install(), r.update.install()])
    expect(r1.ok).toBe(false)
    expect(r2.ok).toBe(false)
    expect(h.downloadAndInstall).toHaveBeenCalledTimes(1)
    expect(h.close).toHaveBeenCalledTimes(1)
  })
})
