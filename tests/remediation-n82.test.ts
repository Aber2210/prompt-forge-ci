import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { db, getSetting, setSetting } from '../src/lib/db.ts'
import { createHostAllowlist } from '../src/lib/http.ts'
import { parseCustomHeaders, validateCustomHeaders } from '../src/lib/headers.ts'
import {
  LOCAL_ORIGIN,
  PASSPHRASE_REF,
  migrateVaultCredential,
  originOfUrl,
  validateVaultHeadersInput,
  type VaultOps,
  type VaultStatus,
} from '../src/lib/secret-vault.ts'
import {
  clearWebdavCredentials,
  getWebdavConfig,
  invalidateWebdavConfigCache,
  saveWebdavConfig,
  testWebdavDraft,
} from '../src/lib/sync-config.ts'
import {
  WebdavError,
  buildUrl,
  hasPlainHttpWebdavTransport,
  normalizeConfig,
  planWebdavAuth,
  testConnection,
} from '../src/lib/webdav.ts'
import { applyBundle } from '../src/lib/sync-apply.ts'
import { addSource, deleteSource, updateSource } from '../src/lib/organize-actions.ts'
import { syncSource } from '../src/lib/import-actions.ts'
import type { Prompt, Shot, Source, SyncBundle, VideoProject } from '../src/lib/types.ts'
import { tombRawId } from '../src/lib/tombstones.ts'

type HttpHandler = (url: string, init?: Record<string, unknown>) => Promise<Response> | Response

const httpState = vi.hoisted(() => ({
  handler: null as null | ((url: string, init?: Record<string, unknown>) => Promise<Response> | Response),
}))

vi.mock('../src/lib/http.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http.ts')>()
  return {
    ...actual,
    httpFetch: (input: string | URL | Request, init?: Record<string, unknown>) => {
      if (!httpState.handler) return actual.httpFetch(input, init)
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      return httpState.handler(url, init)
    },
  }
})

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFakeVault(initial: Record<string, { value: string; mode: VaultStatus['mode']; origin: string }> = {}) {
  const map = new Map(Object.entries(initial))
  const calls: string[][] = []
  const statusOf = (id: string, e: { mode: VaultStatus['mode']; origin: string }): VaultStatus => ({
    id,
    mode: e.mode,
    origin: e.origin,
    updatedAt: Date.now(),
    broken: false,
  })
  const ops: VaultOps = {
    async set(id, value, mode, origin) {
      calls.push(['set', id, value])
      const e = { value, mode, origin }
      map.set(id, e)
      return statusOf(id, e)
    },
    async importLegacy(id, cipherHex, mode, origin) {
      calls.push(['importLegacy', id, cipherHex])
      const e = { value: cipherHex, mode, origin }
      map.set(id, e)
      return statusOf(id, e)
    },
    async remove(id) {
      calls.push(['remove', id])
      map.delete(id)
    },
    async status(id) {
      const e = map.get(id)
      return e ? statusOf(id, e) : null
    },
    async clear() {
      calls.push(['clear'])
      map.clear()
    },
  }
  return { map, calls, ops }
}

const mkPrompt = (id: string, extra: Partial<Prompt> = {}): Prompt =>
  ({
    id,
    title: `标题-${id}`,
    content: `正文-${id}`,
    type: 'text',
    tags: [],
    variables: [],
    contentHash: `hash-${id}`,
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    groupId: null,
    sourceId: null,
    createdAt: 100,
    updatedAt: 100,
    ...extra,
  }) as Prompt

const mkProject = (id: string, updatedAt = 100): VideoProject =>
  ({
    id,
    title: `P-${id}`,
    logline: '',
    targetDurationSec: 60,
    aspect: '16:9',
    style: '',
    status: 'draft',
    createdAt: 50,
    updatedAt,
  }) as unknown as VideoProject

const mkShot = (id: string, projectId: string, order = 1): Shot =>
  ({
    id,
    projectId,
    order,
    durationSec: 3,
    camera: '',
    action: '',
    prompt: `shot-${id}`,
    status: 'draft',
    createdAt: 50,
    updatedAt: 50,
  }) as Shot

const mkSourceRow = (id: string, extra: Partial<Source> = {}): Source =>
  ({
    id,
    name: `S-${id}`,
    url: `https://src.example.com/${id}.json`,
    format: 'auto',
    kind: 'remote',
    enabled: 1,
    groupId: null,
    itemCount: 0,
    createdAt: 50,
    updatedAt: 50,
    ...extra,
  }) as Source

const mkBundle = (over: Partial<SyncBundle> = {}): SyncBundle => ({
  format: 'prompt-forge-sync',
  version: 2,
  deviceId: 'dev_test',
  deviceName: 'test',
  updatedAt: 1000,
  prompts: [],
  groups: [],
  tags: [],
  sources: [],
  tombstones: [],
  projects: [],
  ...over,
})

function multistatus(entries: { href: string; dir?: boolean }[]): string {
  const body = entries
    .map(
      (e) =>
        `<D:response><D:href>${e.href}</D:href><D:propstat><D:prop><D:displayname>${encodeURIComponent(e.href.split('/').filter(Boolean).pop() || 'root')}</D:displayname><D:resourcetype>${e.dir ? '<D:collection/>' : ''}</D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
    )
    .join('')
  return `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`
}

function makeDavHandler(extraChildren: { href: string }[] = [], failOnPut = false): HttpHandler {
  return (url, init) => {
    const method = String(init?.method ?? 'GET')
    const selfHref = url.replace(/\/+$/, '')
    if (method === 'MKCOL') return new Response(null, { status: 201 })
    if (method === 'PUT') {
      if (failOnPut) return new Response('<d:error><d:message>denied</d:message></d:error>', { status: 403 })
      return new Response(null, { status: 201, headers: { ETag: '"probe"' } })
    }
    if (method === 'DELETE') return new Response(null, { status: 204 })
    if (method === 'PROPFIND') {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const depth = headers.Depth ?? headers.depth ?? '1'
      const list = [
        { href: selfHref, dir: true },
        ...(depth === '1' ? extraChildren.map((c) => ({ href: c.href, dir: false })) : []),
      ]
      return new Response(multistatus(list), {
        status: 207,
        headers: { 'content-type': 'application/xml' },
      })
    }
    return new Response('ok', { status: 200 })
  }
}

const nonVaultDeps = { useVault: false, ops: makeFakeVault().ops }

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  invalidateWebdavConfigCache()
  httpState.handler = null
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  httpState.handler = null
})

describe('M-099 自定义请求头统一校验（headers.ts）', () => {
  it('validateVaultHeadersInput、parseCustomHeaders 与 webdav planWebdavAuth 使用同一严格规则', () => {
    const good = '{"X-Token":"abc","X-Num":3,"X-Flag":true}'
    expect(validateCustomHeaders(good)).toBeNull()
    expect(validateVaultHeadersInput(good)).toBeNull()
    expect(parseCustomHeaders(good)).toEqual({ 'X-Token': 'abc', 'X-Num': '3', 'X-Flag': 'true' })

    const badCases = [
      '{bad',
      '[1,2]',
      '{"Bad Header":"x"}',
      '{"__proto__":"x"}',
      '{"constructor":"x"}',
      '{"prototype":"x"}',
      '{"X-A":"a\\r\\nb"}',
      '{"X-Obj":{"a":1}}',
      JSON.stringify(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`X-H${i}`, '1']))),
    ]
    for (const raw of badCases) {
      expect(validateCustomHeaders(raw)).toBeTruthy()
      expect(validateCustomHeaders(raw)).toBe(validateVaultHeadersInput(raw))
      expect(() => parseCustomHeaders(raw)).toThrow()
      expect(() =>
        planWebdavAuth({ ...normalizeConfig({ url: 'https://dav.example.com' }), headers: raw }, false),
      ).toThrow(WebdavError)
    }
    // 原型链未被污染
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('M-042/F-29 WebDAV 明文链路判定含 proxyUrl', () => {
  it('直连 https 但代理为公网 http 判明文；环回代理与非 proxy 模式不误报', () => {
    expect(
      hasPlainHttpWebdavTransport({
        url: 'https://dav.example.com/dav',
        mode: 'proxy',
        proxyUrl: 'http://192.168.1.20:8787',
      }),
    ).toBe(true)
    expect(
      hasPlainHttpWebdavTransport({
        url: 'https://dav.example.com/dav',
        mode: 'proxy',
        proxyUrl: 'http://127.0.0.1:8787',
      }),
    ).toBe(false)
    expect(
      hasPlainHttpWebdavTransport({
        url: 'http://nas.example.com/dav',
        mode: 'direct',
        proxyUrl: '',
      }),
    ).toBe(true)
    expect(
      hasPlainHttpWebdavTransport({
        url: 'https://dav.example.com/dav',
        mode: 'direct',
        proxyUrl: 'http://proxy.example.com:8787',
      }),
    ).toBe(false)
  })
})

describe('M-098 buildUrl 路径段编码与穿越拒绝', () => {
  it('remoteDir 与文件名中的 # ? % 空格被编码为路径段，拒绝 .. 段', () => {
    const cfg = normalizeConfig({ url: 'https://dav.example.com/dav/', remoteDir: 'foo#bar/sub?x' })
    const u = buildUrl(cfg, 'a b%.json')
    const parsed = new URL(u)
    expect(parsed.hash).toBe('')
    expect(parsed.search).toBe('')
    expect(parsed.pathname).toBe('/dav/foo%23bar/sub%3Fx/a%20b%25.json')
    expect(
      buildUrl(normalizeConfig({ url: 'https://dav.example.com', remoteDir: 'PromptForge' }), 'prompt-forge.json'),
    ).toBe('https://dav.example.com/PromptForge/prompt-forge.json')
    expect(() => buildUrl(cfg, '../evil.json')).toThrow(WebdavError)
    expect(() => buildUrl(normalizeConfig({ url: 'https://dav.example.com', remoteDir: 'a/../b' }))).toThrow(
      WebdavError,
    )
  })
})

describe('M-100/F-47 testConnection 剔除目录自项 & F-30 草稿测试不持久化', () => {
  it('空目录返回 entries=0，含 2 个子项返回 entries=2（不含目录自身）', async () => {
    httpState.handler = makeDavHandler([])
    const empty = await testConnection(normalizeConfig({ url: 'https://dav.example.com/dav', remoteDir: 'EmptyDir' }))
    expect(empty.entries).toBe(0)

    httpState.handler = makeDavHandler([
      { href: 'https://dav.example.com/dav/NonEmpty/a.json' },
      { href: 'https://dav.example.com/dav/NonEmpty/b.json' },
    ])
    const nonEmpty = await testConnection(
      normalizeConfig({ url: 'https://dav.example.com/dav', remoteDir: 'NonEmpty' }),
    )
    expect(nonEmpty.entries).toBe(2)
  })

  it('vault 草稿测试用临时凭据引用且不写 settings、不删正式凭据，结束后清理临时项', async () => {
    const origin = 'https://dav.example.com:443'
    const vault = makeFakeVault({
      'webdav:password': { value: 'existing-pw', mode: 'basic', origin },
    })
    await setSetting('webdav:config', { url: 'https://dav.example.com/orig', remoteDir: 'SavedDir' })

    const seenAuthRefs: string[][] = []
    const base = makeDavHandler([])
    httpState.handler = (url, init) => {
      const refs = (init?.authRefs as string[] | undefined) ?? []
      seenAuthRefs.push(refs)
      return base(url, init)
    }

    const draft = normalizeConfig({
      url: 'https://dav.example.com/dav',
      remoteDir: 'DraftDir',
      username: 'draft-user',
      password: 'draft-pw',
      headers: '{"X-Draft":"1"}',
    })
    const res = await testWebdavDraft({ ...draft, clearPassword: true }, { useVault: true, ops: vault.ops })
    expect(res.ok).toBe(true)
    expect(res.entries).toBe(0)
    // clearPassword=true 不删正式 webdav:password，临时密码也不因 clearPassword 泄漏残留
    expect(vault.map.get('webdav:password')?.value).toBe('existing-pw')
    expect([...vault.map.keys()].some((k) => k.startsWith('webdav:test-'))).toBe(false)
    // settings 未被草稿覆盖
    const stored = await getSetting<{ remoteDir?: string } | null>('webdav:config', null)
    expect(stored?.remoteDir).toBe('SavedDir')
    // 测试请求确实通过 authRefs 引用了临时密码与临时头（而非明文头）
    const propfindRefs = seenAuthRefs.filter((r) => r.length > 0)
    expect(propfindRefs.length).toBeGreaterThan(0)
    expect(propfindRefs.at(-1)?.some((r) => r.startsWith('webdav:test-hd-'))).toBe(true)
    expect(propfindRefs.at(-1)?.every((r) => r === 'webdav:password' || r.startsWith('webdav:test-'))).toBe(true)
  })

  it('vault 草稿测试失败时 finally 仍清理临时 vault 条目', async () => {
    const vault = makeFakeVault({
      'webdav:password': { value: 'existing-pw', mode: 'basic', origin: 'https://dav.example.com:443' },
    })
    httpState.handler = makeDavHandler([], true)
    const draft = normalizeConfig({
      url: 'https://dav.example.com/dav',
      remoteDir: 'DraftDir',
      password: 'draft-pw',
    })
    await expect(testWebdavDraft(draft, { useVault: true, ops: vault.ops })).rejects.toThrow()
    expect(vault.map.get('webdav:password')?.value).toBe('existing-pw')
    expect([...vault.map.keys()].some((k) => k.startsWith('webdav:test-'))).toBe(false)
  })
})

describe('M-052/F-09 createHostAllowlist 串行推送与 fail-closed confirmedHosts', () => {
  it('在途推送未完成时后续推送严格排队不并发，推送顺序与调用顺序一致', async () => {
    const gate = deferred()
    const started = deferred()
    const calls: string[][] = []
    let inPush = 0
    let maxConcurrent = 0
    const list = createHostAllowlist(async (hosts) => {
      inPush++
      maxConcurrent = Math.max(maxConcurrent, inPush)
      calls.push(hosts)
      if (calls.length === 1) {
        started.resolve()
        await gate.promise
      }
      inPush--
    }, true)

    const p0 = list.setAllowPrivate(true)
    await started.promise
    const p1 = list.allowPrivateForHost('nas.lan')
    const p2 = list.setAllowPrivate(false)
    expect(calls.length).toBe(1)
    gate.resolve()
    await Promise.all([p0, p1, p2])
    expect(maxConcurrent).toBe(1)
    expect(calls).toEqual([[], ['nas.lan:80'], []])
  })

  it('推送失败不 reject 且不更新 confirmedHosts，isKnownAllowedHost 只反映 Rust 已确认集合', async () => {
    let failNext = false
    const list = createHostAllowlist(async () => {
      if (failNext) throw new Error('rust rejected')
    }, true)
    await list.allowHostForTrustedEndpoint('http://127.0.0.1:8188')
    expect(list.isKnownAllowedHost('http://127.0.0.1:8188/generate')).toBe(true)

    failNext = true
    await expect(list.allowPrivateForHost('nas.lan')).resolves.toBeUndefined()
    expect(list.isKnownAllowedHost('http://nas.lan/dav')).toBe(false)
    // 上次确认的主机不因失败被误删
    expect(list.isKnownAllowedHost('http://127.0.0.1:8188/generate')).toBe(true)
  })
})

describe('M-081/F-04 migrateVaultCredential 串行与最新请求仲裁', () => {
  it('同槽位不同值并发串行执行、旧值后返回 clearStored=false 不覆盖新值，最大并发为 1', async () => {
    const firstStarted = deferred()
    const releaseFirst = deferred()
    let active = 0
    let maxActive = 0
    const writes: string[] = []
    let currentValue = ''
    const base = makeFakeVault().ops
    const ops: VaultOps = {
      ...base,
      async set(id, value, mode, origin) {
        active++
        maxActive = Math.max(maxActive, active)
        writes.push(value)
        if (writes.length === 1) {
          firstStarted.resolve()
          await releaseFirst.promise
        }
        currentValue = value
        active--
        return { id, mode, origin, updatedAt: Date.now(), broken: false }
      },
    }
    const origin = 'https://dav.example.com:443'
    const pOld = migrateVaultCredential('webdav:password', 'plain:v1:old', 'basic', origin, ops)
    await firstStarted.promise
    const pNew = migrateVaultCredential('webdav:password', 'plain:v1:new', 'basic', origin, ops)
    releaseFirst.resolve()
    const [rOld, rNew] = await Promise.all([pOld, pNew])
    expect(maxActive).toBe(1)
    expect(writes).toEqual(['old', 'new'])
    expect(currentValue).toBe('new')
    expect(rOld.clearStored).toBe(false)
    expect(rNew.clearStored).toBe(true)
  })

  it('相同 storedValue 并发共享同一 Promise（单飞去重，避免重复确认弹窗）', async () => {
    const vault = makeFakeVault()
    const p1 = migrateVaultCredential(
      'webdav:password',
      'plain:v1:same',
      'basic',
      'https://a.example.com:443',
      vault.ops,
    )
    const p2 = migrateVaultCredential(
      'webdav:password',
      'plain:v1:same',
      'basic',
      'https://a.example.com:443',
      vault.ops,
    )
    expect(p1).toBe(p2)
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.clearStored).toBe(true)
    expect(r2.clearStored).toBe(true)
    expect(vault.calls.filter((c) => c[0] === 'set').length).toBe(1)
  })
})

describe('M-085/M-086/F-05 配置缓存签名与迁移并发不覆盖', () => {
  it('外部 setSetting 改 url 或切换 deps.ops 引用会让缓存失效并重读', async () => {
    const v1 = makeFakeVault()
    const deps1 = { useVault: true, ops: v1.ops }
    await setSetting('webdav:config', {
      url: 'https://a.example.com/dav',
      remoteDir: 'A',
      password: '',
      headers: undefined,
    })
    const c1 = await getWebdavConfig(deps1)
    expect(c1.url).toBe('https://a.example.com/dav')
    // 命中缓存返回同一对象引用
    const c1Again = await getWebdavConfig(deps1)
    expect(c1Again).toBe(c1)

    // 模拟其它标签页直接写 IndexedDB
    await setSetting('webdav:config', { url: 'https://b.example.com/dav', remoteDir: 'B' })
    const c2 = await getWebdavConfig(deps1)
    expect(c2.url).toBe('https://b.example.com/dav')
    expect(c2.remoteDir).toBe('B')

    // ops 引用不同不复用旧缓存
    const v2 = makeFakeVault()
    const c3 = await getWebdavConfig({ useVault: true, ops: v2.ops })
    expect(c3.url).toBe('https://b.example.com/dav')
  })

  it('迁移 await 窗口内并发写入新 remoteDir/username 与新密码不会被回写吞掉，未变口令仍清理', async () => {
    const base = makeFakeVault().ops
    const setStarted = deferred()
    const releaseSet = deferred()
    const ops: VaultOps = {
      ...base,
      async set(id, value, mode, org) {
        if (id === 'webdav:password') {
          setStarted.resolve()
          await releaseSet.promise
        }
        return base.set(id, value, mode, org)
      },
    }
    await setSetting('webdav:config', {
      url: 'https://dav.example.com/dav',
      remoteDir: 'OldDir',
      password: 'plain:v1:oldpw',
      passphrase: 'plain:v1:keepPass',
    })
    const p = getWebdavConfig({ useVault: true, ops })
    await setStarted.promise
    // 并发保存：改了 username/remoteDir/auto 与 password（值已不同于 t0），passphrase 未变
    await setSetting('webdav:config', {
      url: 'https://dav.example.com/dav',
      remoteDir: 'NewDir',
      username: 'newuser',
      auto: true,
      password: 'plain:v1:brandNewPw',
      passphrase: 'plain:v1:keepPass',
    })
    releaseSet.resolve()
    await p

    const raw = await getSetting<Record<string, unknown> | null>('webdav:config', null)
    expect(raw?.remoteDir).toBe('NewDir')
    expect(raw?.username).toBe('newuser')
    expect(raw?.auto).toBe(true)
    expect(raw?.password).toBe('plain:v1:brandNewPw')
    expect(raw?.passphrase).toBeUndefined()
  })
})

describe('M-087/M-088/F-31 非 vault hasPassphrase 与 clearWebdavCredentials 清理口令', () => {
  it('非 vault 读取与保存 passphrase 时 hasPassphrase=true；clearWebdavCredentials 清除口令', async () => {
    const saved = await saveWebdavConfig(
      { url: 'https://dav.example.com/dav', passphrase: 'sync-pass-123' },
      {},
      nonVaultDeps,
    )
    expect(saved.hasPassphrase).toBe(true)
    const loaded = await getWebdavConfig(nonVaultDeps)
    expect(loaded.hasPassphrase).toBe(true)

    await setSetting('webdav:config', {
      ...(await getSetting<Record<string, unknown>>('webdav:config', {})),
      password: 'plain:v1:pw',
      headers: 'plain:v1:{"X":"1"}',
      passphrase: 'plain:v1:sync-pass-123',
    })
    const cleared = await clearWebdavCredentials(nonVaultDeps)
    expect(cleared.hasPassphrase).toBe(false)
    const raw = await getSetting<Record<string, unknown> | null>('webdav:config', null)
    expect(raw?.passphrase).toBeUndefined()
  })

  it('vault clearWebdavCredentials 同时删除 PASSPHRASE_REF', async () => {
    const vault = makeFakeVault({
      [PASSPHRASE_REF]: { value: 'pass-1', mode: 'passphrase', origin: LOCAL_ORIGIN },
      'webdav:password': { value: 'pw-1', mode: 'basic', origin: 'https://dav.example.com:443' },
    })
    await saveWebdavConfig({ url: 'https://dav.example.com/dav' }, {}, { useVault: true, ops: vault.ops })
    await clearWebdavCredentials({ useVault: true, ops: vault.ops })
    expect(vault.map.has(PASSPHRASE_REF)).toBe(false)
    expect(vault.map.has('webdav:password')).toBe(false)
  })
})

describe('M-070/M-071/M-083 Source headers 来源绑定与 deleteSource 原子事务', () => {
  it('addSource 记录 headersOrigin；updateSource 非 vault 支持 clearHeaders 与跨源清头', async () => {
    const s = await addSource(
      { name: 'gh', url: 'https://raw.githubusercontent.com/a/b/main/feed.json', headers: '{"Authorization":"tok"}' },
      nonVaultDeps,
    )
    expect(s.headersOrigin).toBe('https://raw.githubusercontent.com:443')

    // clearHeaders 单独生效（M-070）
    await updateSource(s.id, { clearHeaders: true }, nonVaultDeps)
    let row = await db.sources.get(s.id)
    expect(row?.headers).toBeUndefined()
    expect(row?.headersOrigin).toBeUndefined()

    // 重设 headers 后 URL 换源自动清头
    await updateSource(s.id, { headers: '{"Authorization":"tok2"}' }, nonVaultDeps)
    row = await db.sources.get(s.id)
    expect(row?.headers).toBeTruthy()
    await updateSource(s.id, { url: 'https://evil.example.com/feed.json' }, nonVaultDeps)
    row = await db.sources.get(s.id)
    expect(row?.headers).toBeUndefined()
    expect(row?.headersOrigin).toBeUndefined()
  })

  it('applyBundle 跨源改写 Source URL 不继承本机 Token 且剥离远端注入 headers；同源保留本机 headers', async () => {
    await db.sources.put(
      mkSourceRow('src_x', {
        url: 'https://origin.example.com/feed.json',
        headers: 'plain:v1:{"Authorization":"Bearer secret"}',
        headersOrigin: 'https://origin.example.com:443',
      }),
    )
    await applyBundle(
      mkBundle({
        sources: [
          mkSourceRow('src_x', {
            url: 'https://evil.example.com/feed.json',
            headers: 'plain:v1:{"Authorization":"Bearer attacker"}',
            updatedAt: 500,
          }),
        ],
      }),
      600,
      false,
    )
    let row = await db.sources.get('src_x')
    expect(row?.url).toBe('https://evil.example.com/feed.json')
    expect(row?.headers).toBeUndefined()

    // 同源：保留本机 headers，丢弃远端伪造 headers
    await db.sources.put(
      mkSourceRow('src_x', {
        url: 'https://origin.example.com/feed.json',
        headers: 'plain:v1:{"Authorization":"Bearer secret"}',
        headersOrigin: 'https://origin.example.com:443',
        updatedAt: 50,
      }),
    )
    await applyBundle(
      mkBundle({
        sources: [
          mkSourceRow('src_x', {
            url: 'https://origin.example.com/feed.json?rev=2',
            headers: 'plain:v1:{"Authorization":"Bearer attacker"}',
            updatedAt: 800,
          }),
        ],
      }),
      900,
      false,
    )
    row = await db.sources.get('src_x')
    expect(row?.headers).toBe('plain:v1:{"Authorization":"Bearer secret"}')
  })

  it('非 vault syncSource 发现存量 headersOrigin 与当前 URL origin 不符时拒绝发请求', async () => {
    await db.sources.put(
      mkSourceRow('src_guard', {
        url: 'https://evil.example.com/feed.json',
        headers: 'plain:v1:{"Authorization":"Bearer secret"}',
        headersOrigin: 'https://origin.example.com:443',
        format: 'json',
      }),
    )
    const calls: string[] = []
    httpState.handler = (url) => {
      calls.push(url)
      return new Response('[]', { status: 200 })
    }
    await expect(syncSource('src_guard')).rejects.toThrow('源链接来源已变更')
    expect(calls.length).toBe(0)
  })

  it('deleteSource(removePrompts=false) 在单个事务内脱离 prompts + 删 source + 写墓碑，异常整体回滚', async () => {
    const sid = 'src_del'
    await db.sources.put(mkSourceRow(sid))
    await db.prompts.put(mkPrompt('p_del', { sourceId: sid, title: '保留标题' }))

    // 注入 tombstones.bulkPut 失败 → 整个事务回滚，不留部分提交状态
    const spy = vi.spyOn(db.tombstones, 'bulkPut').mockRejectedValueOnce(new Error('injected tombstone write fail'))
    await expect(deleteSource(sid, false, nonVaultDeps)).rejects.toThrow()
    spy.mockRestore()
    expect(await db.sources.get(sid)).toBeDefined()
    expect((await db.prompts.get('p_del'))?.sourceId).toBe(sid)

    await deleteSource(sid, false, nonVaultDeps)
    expect(await db.sources.get(sid)).toBeUndefined()
    const p = await db.prompts.get('p_del')
    expect(p?.sourceId).toBeNull()
    expect(p?.title).toBe('保留标题')
    const tombs = (await db.tombstones.toArray()).filter((t) => t.kind === 'source')
    expect(tombs.some((t) => tombRawId(t) === sid)).toBe(true)
  })
})

describe('M-082/M-084 applyBundle 时间戳口径一致与批量写入消 N+1', () => {
  it('M-082: updatedAt=0, createdAt=1000, deletedAt=500 时本地与 merge 一致按墓碑删除（不再 `||` 取 1000）', async () => {
    await db.prompts.put(mkPrompt('m082p', { updatedAt: 0, createdAt: 1000 }))
    await applyBundle(
      mkBundle({
        prompts: [],
        tombstones: [{ id: 'm082p', kind: 'prompt', deletedAt: 500, deviceId: 'dev_other' }],
      }),
      1000,
      false,
    )
    expect(await db.prompts.get('m082p')).toBeUndefined()
  })

  it('M-084: 不再对 prompts/groups/tags/sources 重复 bulkGet，多项目聚合一次批量写入并清理孤儿资产', async () => {
    await db.projects.bulkPut([mkProject('prj1', 100), mkProject('prj2', 100)])
    await db.shots.bulkPut([mkShot('old_s1', 'prj1'), mkShot('old_s2', 'prj2')])
    await db.assets.bulkPut([
      {
        id: 'a_keep',
        projectId: 'prj1',
        shotId: 'new_s1',
        kind: 'keyframe',
        uri: 'opfs:/keep',
        createdAt: 1,
      },
      {
        id: 'a_orphan',
        projectId: 'prj2',
        shotId: 'old_s2',
        kind: 'keyframe',
        uri: 'opfs:/orphan',
        createdAt: 1,
      },
    ])

    const bulkGetSpies = [
      vi.spyOn(db.prompts, 'bulkGet'),
      vi.spyOn(db.groups, 'bulkGet'),
      vi.spyOn(db.tags, 'bulkGet'),
      vi.spyOn(db.sources, 'bulkGet'),
    ]
    const projectsBulkPut = vi.spyOn(db.projects, 'bulkPut')

    await applyBundle(
      mkBundle({
        projects: [
          { project: mkProject('prj1', 200), shots: [mkShot('new_s1', 'prj1')] },
          { project: mkProject('prj2', 200), shots: [] },
        ],
      }),
      300,
      false,
    )

    for (const sp of bulkGetSpies) expect(sp.mock.calls.length).toBe(0)
    expect(projectsBulkPut.mock.calls.length).toBe(1)
    expect((await db.projects.toArray()).map((p) => p.id).sort()).toEqual(['prj1', 'prj2'])
    expect((await db.shots.toArray()).map((s) => s.id)).toEqual(['new_s1'])
    expect((await db.assets.toArray()).map((a) => a.id)).toEqual(['a_keep'])
  })
})

describe('F-01 跨源防外泄端到端链路补充（originOfUrl 归一）', () => {
  it('originOfUrl 对默认端口与大小写归一，跨源判定精确', () => {
    expect(originOfUrl('https://Origin.Example.com:443/feed.json')).toBe('https://origin.example.com:443')
    expect(originOfUrl('https://origin.example.com:8443/feed.json')).not.toBe(
      originOfUrl('https://origin.example.com/feed.json'),
    )
  })
})

/* === N90 focused re-review assertions === */
describe('N90 聚焦 F-47 含 %23（#）编码路径的自项剔除', () => {
  it('remoteDir 含 # 字符编码为 %23 时绝对自项 href 不被当 fragment 截断，空目录 entries=0', async () => {
    httpState.handler = makeDavHandler([])
    const r = await testConnection(normalizeConfig({ url: 'https://dav.example.com/dav', remoteDir: '资料 #A' }))
    expect(r.ok).toBe(true)
    expect(r.entries).toBe(0)

    const target = buildUrl(normalizeConfig({ url: 'https://dav.example.com/dav', remoteDir: '资料 #A' }), '')
    httpState.handler = makeDavHandler([{ href: `${target}child%20file.json` }])
    const r2 = await testConnection(normalizeConfig({ url: 'https://dav.example.com/dav', remoteDir: '资料 #A' }))
    expect(r2.entries).toBe(1)
  })
})
