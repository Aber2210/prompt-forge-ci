/**
 * QA-10 覆盖补测（sync-run.ts 主流程/备份恢复/冲突留档/自动同步分支）。
 * mock 仅作用于 WebDAV 网络函数、配置/快照构建与 applyBundle 写入，保留真实 mergeBundles/验签/syncguard/留档持久化。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Prompt, SyncBundle, WebdavConfig } from '../src/lib/types.ts'
import {
  UNSIGNED_RESTORE_CONFIRM,
  autoSyncOnStart,
  clearConflict,
  listBackups,
  loadConflicts,
  restoreBackup,
  startAutoSync,
  stopAutoSync,
  syncNow,
} from '../src/lib/sync-run.ts'
import { WebdavError } from '../src/lib/webdav.ts'
import { signBundle } from '../src/lib/syncauth.ts'
import { db } from '../src/lib/db.ts'
import { setUiBridge } from '../src/lib/uibridge.ts'
import { setLang } from '../src/lib/i18n.ts'

const h = vi.hoisted(() => ({
  propfind: vi.fn(),
  download: vi.fn(),
  upload: vi.fn(),
  exists: vi.fn(),
  remove: vi.fn(),
  getWebdavConfig: vi.fn(),
  buildBundle: vi.fn(),
  isConfigured: vi.fn(),
  saveWebdavConfig: vi.fn(),
  applyBundle: vi.fn(),
}))

vi.mock('../src/lib/webdav.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    propfind: (...a: unknown[]) => h.propfind(...a),
    download: (...a: unknown[]) => h.download(...a),
    upload: (...a: unknown[]) => h.upload(...a),
    exists: (...a: unknown[]) => h.exists(...a),
    remove: (...a: unknown[]) => h.remove(...a),
    ensureDir: async () => undefined,
  }
})

vi.mock('../src/lib/sync-config.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    getWebdavConfig: (...a: unknown[]) => h.getWebdavConfig(...a),
    buildBundle: (...a: unknown[]) => h.buildBundle(...a),
    isConfigured: (...a: unknown[]) => h.isConfigured(...a),
    saveWebdavConfig: (...a: unknown[]) => h.saveWebdavConfig(...a),
    deviceName: () => 'test-device',
    getDeviceId: async () => 'dev-test',
  }
})

vi.mock('../src/lib/sync-apply.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, applyBundle: (...a: unknown[]) => h.applyBundle(...a) }
})

const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')

function mkPrompt(id: string, content: string, updatedAt = 1000): Prompt {
  return {
    id,
    title: 'T_' + id,
    content,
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
    updatedAt,
  } as Prompt
}

function mkBundle(prompts: Prompt[] = [], extra: Partial<SyncBundle> = {}): SyncBundle {
  return {
    format: 'prompt-forge-sync',
    version: 2,
    deviceId: 'dev',
    deviceName: 'd',
    updatedAt: 2000,
    prompts,
    groups: [],
    tags: [],
    sources: [],
    tombstones: [],
    ...extra,
  } as SyncBundle
}

function mkCfg(over: Partial<WebdavConfig> = {}): WebdavConfig {
  return {
    url: 'https://dav.example.com/dav/',
    remoteDir: 'PromptForge',
    username: 'u',
    password: 'p',
    mode: 'direct',
    proxyUrl: '',
    auto: false,
    intervalMin: 15,
    rotateBackups: false,
    keepBackups: 10,
    ...over,
  } as WebdavConfig
}

let toasts: { m: string; k?: string }[] = []
let syncStatus: 'idle' | 'syncing' | 'ok' | 'error' = 'idle'

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.settings.clear()
  for (const fn of Object.values(h)) fn.mockReset()
  h.getWebdavConfig.mockResolvedValue(mkCfg())
  h.isConfigured.mockReturnValue(true)
  h.buildBundle.mockResolvedValue(mkBundle([]))
  h.propfind.mockResolvedValue([])
  h.download.mockResolvedValue(JSON.stringify(mkBundle([])))
  h.exists.mockResolvedValue({
    href: 'dav/PromptForge/prompt-forge.json',
    displayName: 'prompt-forge.json',
    etag: '"e1"',
    isCollection: false,
    lastModified: 100,
  })
  h.upload.mockResolvedValue({ etag: '"w1"' })
  h.remove.mockResolvedValue(undefined)
  h.applyBundle.mockResolvedValue(undefined)
  toasts = []
  syncStatus = 'idle'
  setLang('zh')
  setUiBridge({
    toast: (m, k) => toasts.push({ m, k }),
    requestReload: () => {},
    setAllPrompts: () => {},
    pushUndo: () => {},
    removeUndo: () => {},
    setShortcutBindings: () => {},
    patchSync: (p) => {
      if (p.status) syncStatus = p.status
    },
    getSyncStatus: () => syncStatus,
  })
})

afterEach(() => {
  stopAutoSync()
  vi.useRealTimers()
  if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  setLang('zh')
})

describe('sync-run listBackups / 并发单飞与 push/pull/412 分支覆盖', () => {
  it('listBackups 过滤非 json 与目录并按修改时间倒序；404 返回空、其它错误抛出', async () => {
    h.propfind.mockResolvedValueOnce([
      { displayName: 'a.json', isCollection: false, lastModified: 100 },
      { displayName: 'dir.json', isCollection: true, lastModified: 500 },
      { displayName: 'b.json', isCollection: false, lastModified: 300 },
      { displayName: 'c.txt', isCollection: false, lastModified: 900 },
      { displayName: 'c.json', isCollection: false, lastModified: 200 },
    ])
    const list = await listBackups(mkCfg())
    expect(list.map((e) => e.displayName)).toEqual(['b.json', 'c.json', 'a.json'])

    h.propfind.mockRejectedValueOnce(new WebdavError(404, 'not found'))
    expect(await listBackups(mkCfg())).toEqual([])
    h.propfind.mockRejectedValueOnce(new WebdavError(500, 'srv'))
    await expect(listBackups(mkCfg())).rejects.toThrow('srv')
  })

  it('未配置服务器抛错；并发不同方向拒绝；同方向共享 single-flight', async () => {
    h.isConfigured.mockReturnValueOnce(false)
    await expect(syncNow('pull')).rejects.toThrow('还没有配置 WebDAV')

    let release: () => void = () => {}
    h.download.mockImplementationOnce(
      () =>
        new Promise<string>((r) => {
          release = () => r(JSON.stringify(mkBundle([])))
        }),
    )
    const p1 = syncNow('pull')
    await Promise.resolve()
    await expect(syncNow('push')).rejects.toThrow('正在进行其他方向')
    const pSame = syncNow('pull')
    expect(pSame).toBe(p1)
    release()
    await Promise.all([p1, pSame])
  })

  it('pull 合并与 applyBundle 调用及状态 ok；带签名口令的上下行验签与拒绝未签名远端', async () => {
    h.buildBundle.mockResolvedValue(mkBundle([mkPrompt('l1', 'local')]))
    h.download.mockResolvedValue(JSON.stringify(mkBundle([mkPrompt('r1', 'remote')])))
    const rep = await syncNow('pull')
    expect(rep.direction).toBe('pull')
    expect(h.applyBundle).toHaveBeenCalled()
    expect(syncStatus).toBe('ok')

    // 本机设置口令但远端未签名：拒绝合并
    h.getWebdavConfig.mockResolvedValue(mkCfg({ passphrase: 'pw123' } as Partial<WebdavConfig>))
    await expect(syncNow('pull')).rejects.toThrow(/未签名/)

    // 本机有口令且远端带正确签名：验签通过
    const signed = await signBundle(mkBundle([mkPrompt('r2', 'signed')]) as unknown as Record<string, unknown>, 'pw123')
    h.download.mockResolvedValue(JSON.stringify(signed))
    const okRep = await syncNow('pull')
    expect(okRep.direction).toBe('pull')

    // 本机无口令但远端带签名块：拒绝
    h.getWebdavConfig.mockResolvedValue(mkCfg({ passphrase: '' }))
    await expect(syncNow('pull')).rejects.toThrow(/已启用签名/)
  })

  it('push 覆盖前净删除守卫、404 免守卫、轮转备份失败 toast 继续；allowBulkDelete 用后复位', async () => {
    // push 远端有 30 条而本地空：净删除 30 > 阈值被拦
    const manyRemote = Array.from({ length: 30 }, (_, i) => mkPrompt('rm_' + i, 'c'))
    h.buildBundle.mockResolvedValue(mkBundle([]))
    h.download.mockResolvedValue(JSON.stringify(mkBundle(manyRemote)))
    await expect(syncNow('push')).rejects.toThrow()

    // push 正常小集合同步，rotateBackups=true 且备份下载非 404 失败 → toast 提示但 push 继续
    h.buildBundle.mockResolvedValue(mkBundle([mkPrompt('k1', 'keep')]))
    h.getWebdavConfig.mockResolvedValue(mkCfg({ rotateBackups: true }))
    h.download
      .mockRejectedValueOnce(new WebdavError(500, 'backup read fail'))
      .mockResolvedValue(JSON.stringify(mkBundle([mkPrompt('k1', 'keep')])))
    const pushRep = await syncNow('push')
    expect(pushRep.direction).toBe('push')
    expect(toasts.some((t) => t.k === 'error' || t.k === 'info' || typeof t.m === 'string')).toBe(true)

    // push 时远端 download 404 → 跳过净删除守卫成功上传
    h.getWebdavConfig.mockResolvedValue(mkCfg({ rotateBackups: false }))
    h.download.mockRejectedValue(new WebdavError(404, 'gone'))
    const p2 = await syncNow('push')
    expect(p2.direction).toBe('push')

    // 双向拉取远端墓碑净删除 30 条但已授权 allowBulkDelete=true → 执行并在 complete 复位开关
    const localMany = Array.from({ length: 30 }, (_, i) => mkPrompt('pm_' + i, 'x', 1000))
    const tombs = localMany.map((p) => ({ id: p.id, kind: 'prompt' as const, deletedAt: 5000, deviceId: 'd2' }))
    h.buildBundle.mockResolvedValue(mkBundle(localMany))
    h.getWebdavConfig.mockResolvedValue(mkCfg({ allowBulkDelete: true } as Partial<WebdavConfig>))
    h.download.mockResolvedValue(JSON.stringify(mkBundle([], { tombstones: tombs })))
    await syncNow('pull')
    expect(h.saveWebdavConfig).toHaveBeenCalledWith({ allowBulkDelete: false })
  })

  it('双向首次远端不存在初始化与 412 并发二次合并分支、冲突留档 50 上限与清理', async () => {
    // 远端不存在：exists 首次返回 null → If-None-Match 初始化路径
    h.exists.mockResolvedValueOnce(null)
    const initRep = await syncNow('bidirectional')
    expect(initRep.direction).toBe('bidirectional')
    expect(h.upload).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      undefined,
      expect.objectContaining({ ifNoneMatch: '*' }),
    )

    // 双向 upload 首次 412 后二次合并重试成功；构造同时间戳不同内容触发 conflictItems 留档
    await db.settings.put({
      key: 'sync:conflicts',
      value: Array.from({ length: 55 }, (_, i) => ({
        id: 'old_' + i,
        kind: 'prompt',
        label: 'l',
        localText: '',
        remoteText: '',
      })),
    })
    const lp = mkPrompt('same', 'local version', 5000)
    const rp = mkPrompt('same', 'remote version', 5000)
    h.buildBundle.mockResolvedValue(mkBundle([lp]))
    h.download.mockResolvedValue(JSON.stringify(mkBundle([rp])))
    h.upload.mockReset()
    h.upload.mockRejectedValueOnce(new WebdavError(412, 'etag conflict')).mockResolvedValue({ etag: '"ok"' })
    const rep = await syncNow('bidirectional')
    expect(h.upload.mock.calls.length).toBe(2)
    expect(rep.stats.conflicts).toBeGreaterThanOrEqual(1)
    const confs = await loadConflicts()
    expect(confs.length).toBeLessThanOrEqual(50)
    expect(confs.length).toBeGreaterThan(0)
    await clearConflict(confs[0]!.id)
    expect((await loadConflicts()).find((c) => c.id === confs[0]!.id)).toBeUndefined()
  })
})

describe('sync-run restoreBackup / 自动同步启动与定时分支覆盖', () => {
  it('restoreBackup：非法名拦截、未签名确认短语校验、带 versions 恢复 toast、签名包验签恢复', async () => {
    await expect(restoreBackup(mkCfg(), '../evil.json')).rejects.toThrow('备份文件名不合法')
    expect(h.download).not.toHaveBeenCalled()

    const unsignedJson = JSON.stringify({
      ...mkBundle([mkPrompt('u1', 'old')]),
      versions: [{ id: 'v1', promptId: 'u1', version: 1, title: 'T_u1', content: 'old', createdAt: 1000 }],
    })
    h.download.mockResolvedValue(unsignedJson)
    await expect(restoreBackup(mkCfg(), 'b.json', { allowUnsigned: true, confirm: 'WRONG' })).rejects.toThrow(
      '确认短语不匹配',
    )
    // 本机设口令且未显式跳过 → assertRemoteAuth 拒绝未签名备份
    await expect(restoreBackup(mkCfg({ passphrase: 'pw123' } as Partial<WebdavConfig>), 'b.json')).rejects.toThrow(
      /未签名/,
    )

    // 显式确认短语 + allowUnsigned 成功恢复
    await restoreBackup(mkCfg(), 'b.json', { allowUnsigned: true, confirm: UNSIGNED_RESTORE_CONFIRM })
    expect(h.applyBundle).toHaveBeenCalledWith(expect.anything(), 0, true, expect.any(Array))

    // 本机无口令但备份带签名块（伪造合法 auth 形状）→ 拒绝
    const fakeSigned = { ...JSON.parse(unsignedJson), auth: { v: 1, alg: 'HMAC-SHA256', salt: 's', sig: 'x' } }
    h.download.mockResolvedValue(JSON.stringify(fakeSigned))
    await expect(restoreBackup(mkCfg(), 'b.json')).rejects.toThrow(/已启用签名/)

    // 正确签名备份经 verifyBundle 验证通过并恢复
    const realSigned = await signBundle(JSON.parse(unsignedJson) as Record<string, unknown>, 'pw123')
    h.download.mockResolvedValue(JSON.stringify(realSigned))
    await restoreBackup(mkCfg({ passphrase: 'pw123' } as Partial<WebdavConfig>), 'b.json')
    expect(h.applyBundle).toHaveBeenCalledTimes(2)
  })

  it('autoSyncOnStart：auto 关闭/间隔未到写状态/过期执行/跨标签锁拿不到跳过', async () => {
    h.getWebdavConfig.mockResolvedValue(mkCfg({ auto: false }))
    await autoSyncOnStart()
    expect(h.exists).not.toHaveBeenCalled()

    h.getWebdavConfig.mockResolvedValue(mkCfg({ auto: true, intervalMin: 10 }))
    await db.settings.put({ key: 'webdav:lastSyncAt', value: Date.now() })
    await autoSyncOnStart()
    expect(h.exists).not.toHaveBeenCalled()

    await db.settings.put({ key: 'webdav:lastSyncAt', value: 0 })
    await autoSyncOnStart()
    expect(h.exists).toHaveBeenCalled()

    h.exists.mockClear()
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: async (_n: string, _o: unknown, cb: (l: null) => unknown) => cb(null) },
    })
    await autoSyncOnStart()
    expect(h.exists).not.toHaveBeenCalled()
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
  })

  it('startAutoSync / stopAutoSync 注册与清除定时器，回调触发自动同步并跨标签锁检查', async () => {
    let captured: (() => void) | null = null
    const clearSpy = vi.fn()
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((cb: () => void) => {
      captured = cb
      return 4242 as unknown as ReturnType<typeof setInterval>
    }) as unknown as typeof setInterval)
    vi.spyOn(globalThis, 'clearInterval').mockImplementation(clearSpy as unknown as typeof clearInterval)

    h.getWebdavConfig.mockResolvedValue(mkCfg({ auto: true, intervalMin: 1 }))
    await db.settings.put({ key: 'webdav:lastSyncAt', value: 0 })
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
    startAutoSync()
    expect(typeof captured).toBe('function')
    expect(captured).not.toBeNull()
    captured!()

    for (let i = 0; i < 100 && h.exists.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(h.exists.mock.calls.length).toBeGreaterThan(0)

    stopAutoSync()
    expect(clearSpy).toHaveBeenCalledWith(4242)
  })
})
