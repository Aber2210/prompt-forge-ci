import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { db } from '../src/lib/db.ts'
import type { ProjectBundle, Prompt, SyncBundle, Tag, Tombstone, WebdavConfig } from '../src/lib/types.ts'
import { mergeBundles } from '../src/lib/merge.ts'
import { applyBundle } from '../src/lib/sync-apply.ts'
import { buildBundle } from '../src/lib/sync-config.ts'
import { addTombstones } from '../src/lib/actions-core.ts'
import { parseSyncBundleDetailed } from '../src/lib/sync-parse.ts'
import { parseDateVal, parseQuery } from '../src/lib/search-query.ts'
import { engine, type FilterOptions } from '../src/lib/search.ts'
import { updateFilteredList } from '../src/lib/filtered-list.ts'
import { upload } from '../src/lib/webdav.ts'
import { toWireTomb, tombRawId } from '../src/lib/tombstones.ts'
import { syncNow } from '../src/lib/sync-run.ts'

const httpState = vi.hoisted(() => ({
  handler: null as null | ((url: string, init?: Record<string, unknown>) => Promise<Response> | Response),
}))
const syncCfgState = vi.hoisted(() => ({ cfg: null as null | WebdavConfig }))
const applyHookState = vi.hoisted(() => ({
  afterApply: null as null | ((callNo: number) => Promise<void> | void),
  calls: 0,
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

vi.mock('../src/lib/sync-config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sync-config.ts')>()
  return {
    ...actual,
    getWebdavConfig: async (...args: Parameters<typeof actual.getWebdavConfig>) =>
      syncCfgState.cfg ?? actual.getWebdavConfig(...args),
  }
})

vi.mock('../src/lib/sync-apply.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sync-apply.ts')>()
  return {
    ...actual,
    applyBundle: async (...args: Parameters<typeof actual.applyBundle>) => {
      const r = await actual.applyBundle(...args)
      applyHookState.calls++
      if (applyHookState.afterApply) await applyHookState.afterApply(applyHookState.calls)
      return r
    },
  }
})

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

const mkTag = (id: string, name = id, updatedAt = 100): Tag =>
  ({ id, name, color: '', createdAt: 100, updatedAt }) as Tag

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

const validBundleJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: 'prompt-forge-sync',
    version: 2,
    deviceId: 'd',
    deviceName: 'd',
    updatedAt: Date.now(),
    prompts: [mkPrompt('ok_p')],
    groups: [{ id: 'g_ok', name: 'G', parentId: null }],
    tags: [{ id: 't_ok', name: 'T' }],
    sources: [{ id: 's_ok', name: 'S', url: 'https://example.com/a.json' }],
    tombstones: [{ id: 'tomb_ok', kind: 'prompt', deletedAt: 100 }],
    ...over,
  })

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  httpState.handler = null
  syncCfgState.cfg = null
  applyHookState.afterApply = null
  applyHookState.calls = 0
  localStorage.clear()
})

afterEach(() => {
  httpState.handler = null
  syncCfgState.cfg = null
  applyHookState.afterApply = null
  vi.restoreAllMocks()
})

describe('M-068/F-02 跨 kind 墓碑身份隔离与存储/线格式', () => {
  it('mergeBundles 同裸 id 的 prompt 墓碑不误抑制 tag，合并输出保持线格式裸 id', () => {
    const shared = 'shared_id_1'
    const local = mkBundle({
      prompts: [mkPrompt(shared, { updatedAt: 100 })],
      tags: [mkTag(shared, '同名标签', 100)],
      tombstones: [{ id: shared, kind: 'prompt', deletedAt: 500 }],
    })
    const { bundle: merged } = mergeBundles(local, mkBundle())
    expect(merged.prompts.map((p) => p.id)).toEqual([])
    expect(merged.tags.map((t) => t.id)).toEqual([shared])
    // 只有存活的 tag 未删，prompt 墓碑保留且不挤掉 tag
    const tagTombs = merged.tombstones.filter((t) => t.kind === 'tag')
    const promptTombs = merged.tombstones.filter((t) => t.kind === 'prompt')
    expect(promptTombs).toHaveLength(1)
    expect(promptTombs[0].id).toBe(shared)
    expect('entityId' in promptTombs[0]).toBe(false)
    expect(tagTombs).toHaveLength(0)
  })

  it('applyBundle 存储两条同裸 id 不同 kind 墓碑不互相覆盖，buildBundle 输出线格式裸 id 且无 entityId', async () => {
    const shared = 'dup_key'
    await db.prompts.put(mkPrompt(shared, { updatedAt: 100 }))
    await db.tags.put(mkTag(shared, 'T-dup', 1000))
    await applyBundle(
      mkBundle({
        tombstones: [
          { id: shared, kind: 'prompt', deletedAt: 600 },
          { id: shared, kind: 'tag', deletedAt: 200 },
        ],
      }),
      0,
      false,
    )
    // prompt 被 600 墓碑删；tag updatedAt=1000 晚于 tag 墓碑 200 保留
    expect(await db.prompts.get(shared)).toBeUndefined()
    expect(await db.tags.get(shared)).toBeDefined()

    const stored = await db.tombstones.toArray()
    expect(stored).toHaveLength(2)
    expect(stored.every((t) => typeof t.entityId === 'string' && t.entityId === shared)).toBe(true)

    const wire = await buildBundle()
    expect(wire.tombstones).toHaveLength(2)
    for (const t of wire.tombstones) {
      expect(t.id).toBe(shared)
      expect('entityId' in t).toBe(false)
    }
    const asLines = toWireTomb(stored[0])
    expect(asLines.id).toBe(shared)
  })

  it('兼容历史裸 id 存储行：同 kind 重写时替换为复合行不重复，异 kind 裸行不误删', async () => {
    await db.tombstones.put({ id: 'leg_x', kind: 'tag', deletedAt: 100 })
    // 先写一个不同 kind（prompt）同裸 id 墓碑：旧 tag 裸行不能被挤掉
    await addTombstones(['leg_x'], 'prompt')
    let all = await db.tombstones.toArray()
    expect(all).toHaveLength(2)
    expect(all.map((t) => tombRawId(t)).sort()).toEqual(['leg_x', 'leg_x'])
    expect(new Set(all.map((t) => t.kind))).toEqual(new Set(['tag', 'prompt']))

    // 再写同 kind（tag）墓碑：应替换旧 tag 裸行，tag 仍只有 1 条且带 entityId
    await addTombstones(['leg_x'], 'tag')
    all = await db.tombstones.toArray()
    expect(all).toHaveLength(2)
    const tagRow = all.find((t) => t.kind === 'tag')
    expect(tagRow?.entityId).toBe('leg_x')
    expect(tagRow?.id).not.toBe('leg_x')
    expect(toWireTomb(tagRow!).id).toBe('leg_x')
  })
})

describe('M-069 墓碑 stats.deleted 统计本次实际抑制/删除而非历史墓碑总数', () => {
  it('数百条历史墓碑无存活实体时 stats.deleted=0；仅本次被墓碑压掉的现存行计数', () => {
    const historyTombs: Tombstone[] = Array.from({ length: 300 }, (_, i) => ({
      id: `hist_${i}`,
      kind: 'prompt',
      deletedAt: 50,
    }))
    const empty = mergeBundles(mkBundle({ tombstones: historyTombs }), mkBundle())
    expect(empty.bundle.tombstones.length).toBe(300)
    expect(empty.stats.deleted).toBe(0)

    const local = mkBundle({
      prompts: [mkPrompt('p_gone1', { updatedAt: 100 }), mkPrompt('p_alive', { updatedAt: 500 })],
      tombstones: [
        ...historyTombs,
        { id: 'p_gone1', kind: 'prompt', deletedAt: 300 },
        { id: 'p_alive', kind: 'prompt', deletedAt: 200 },
      ],
    })
    const r = mergeBundles(local, mkBundle())
    expect(r.bundle.prompts.map((p) => p.id)).toEqual(['p_alive'])
    expect(r.stats.deleted).toBe(1)
  })
})

describe('M-067 mergeProjects 与 mergeEntities 复用同一合并主循环（去重 55 行复制）', () => {
  it('mergeProjects 收敛为薄封装（源码行数 < 35 行）且项目合并行为不变', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/lib/merge.ts'), 'utf8')
    const m = src.match(/function mergeProjects\([\s\S]*?\n\}/)
    expect(m).toBeTruthy()
    const lines = m![0].split('\n').length
    expect(lines).toBeLessThan(35)

    // 行为护栏：项目 LWW、墓碑抑制与并列冲突 label 取项目 title
    const b1 = {
      id: 'pj1',
      project: { id: 'pj1', title: '本地项目', updatedAt: 200 } as never,
      shots: [],
    } as ProjectBundle
    const b2 = {
      id: 'pj1',
      project: { id: 'pj1', title: '远端项目', updatedAt: 100 } as never,
      shots: [],
    } as ProjectBundle
    const eqA = {
      id: 'pj2',
      project: { id: 'pj2', title: '并列本地', updatedAt: 100 } as never,
      shots: [],
    } as ProjectBundle
    const eqB = {
      id: 'pj2',
      project: { id: 'pj2', title: '并列远端', updatedAt: 100 } as never,
      shots: [],
    } as ProjectBundle
    const r = mergeBundles(
      mkBundle({ projects: [b1, eqA], tombstones: [{ id: 'pj_del', kind: 'project', deletedAt: 500 }] }),
      mkBundle({
        projects: [
          b2,
          eqB,
          {
            id: 'pj_del',
            project: { id: 'pj_del', title: '被删项目', updatedAt: 100 } as never,
            shots: [],
          } as ProjectBundle,
        ],
      }),
    )
    expect(r.bundle.projects?.map((p) => p.project.id)).toEqual(['pj1', 'pj2'])
    const c = r.stats.conflictItems.find((x) => x.kind === 'project')
    expect(c?.label).toBe('并列本地')
    expect(r.stats.deleted).toBe(1)
  })
})

describe('M-078 parseDateVal 公元 0000–0099 年份映射', () => {
  it('0026-01-01 返回公元 26 年当天零点而非 1926 年，非法溢出日期仍拒绝', () => {
    const now = Date.now()
    const ts26 = parseDateVal('0026-01-01', now)
    expect(ts26).not.toBeNull()
    const d26 = new Date(ts26!)
    expect(d26.getFullYear()).toBe(26)
    expect(d26.getMonth()).toBe(0)
    expect(d26.getDate()).toBe(1)

    const ts99 = parseDateVal('0099-12-31', now)
    expect(new Date(ts99!).getFullYear()).toBe(99)
    expect(parseDateVal('0026-02-29', now)).toBeNull()
    expect(parseDateVal('0000-02-29', now)).not.toBeNull()
  })
})

describe('M-079/F-22 与 M-080/F-23 精确短语、排除词与 notes/model 覆盖', () => {
  const baseOpts: FilterOptions = {
    query: '',
    types: [],
    tags: [],
    groupIds: null,
    sourceId: null,
    status: 'active',
    favoriteOnly: false,
    sort: 'updated',
    sortDir: 'desc',
    groupNames: new Map(),
    sourceNames: new Map(),
  }

  async function filterIds(all: Prompt[], query: string): Promise<string[]> {
    engine.setAll(all)
    for (let i = 0; i < 300 && !engine.ready; i++) await new Promise((r) => setTimeout(r, 10))
    expect(engine.ready).toBe(true)
    return updateFilteredList(null, all, { ...baseOpts, query }, 0)
      .list.map((p) => p.id)
      .sort()
  }

  it('"精确短语" 只命中词序与相邻均一致的文档，逆序与隔词文档被排除', async () => {
    const docs = [
      mkPrompt('ph_exact', { content: 'alpha beta gamma' }),
      mkPrompt('ph_rev', { content: 'beta alpha gamma' }),
      mkPrompt('ph_gap', { content: 'alpha middle beta' }),
      mkPrompt('ph_case', { content: 'ALPHA BETA' }),
    ]
    expect(await filterIds(docs, '"alpha beta"')).toEqual(['ph_case', 'ph_exact'])
    expect(parseQuery('"alpha beta"').text).toBe('alpha beta')
  })

  it('排除词覆盖 notes 与 model，且 -"foo bar" 作为完整短语排除不产生引号碎片', async () => {
    const docs = [
      mkPrompt('ex_note', { title: '普通甲', notes: 'secretwordnote' }),
      mkPrompt('ex_model', { title: '普通乙', model: 'model-exclude-x' }),
      mkPrompt('ex_p1', { title: '普通丙', content: 'alpha beta gamma' }),
      mkPrompt('ex_p2', { title: '普通丁', content: 'alpha middle beta' }),
    ]
    expect(await filterIds(docs, '-secretwordnote')).not.toContain('ex_note')
    expect(await filterIds(docs, '-model-exclude-x')).not.toContain('ex_model')

    const q = parseQuery('-"alpha beta" -solo')
    expect(q.notTerms).toContain('alpha beta')
    expect(q.notTerms).toContain('solo')
    expect(q.notTerms.some((t) => t.includes('"'))).toBe(false)

    const ids = await filterIds(docs, '-"alpha beta"')
    expect(ids).toContain('ex_p2')
    expect(ids).not.toContain('ex_p1')
  })
})

describe('M-089 与 M-090/F-08 sync-parse 先截断再 map 与全实体非空 id 拒绝', () => {
  it('messages/variables/tags 先 slice 上限再 map，不在原始超大数组上做对象分配', () => {
    const msgs = Array.from({ length: 20000 }, (_, i) => ({ role: 'user' as const, content: `m${i}` }))
    const vars = Array.from({ length: 5000 }, (_, i) => ({ name: `v${i}` }))
    const tags = Array.from({ length: 5000 }, (_, i) => `tag${i}`)
    const json = validBundleJson({
      prompts: [mkPrompt('big_p', { type: 'chat', messages: msgs, variables: vars, tags })],
    })

    const origMap = Array.prototype.map
    let mapOnHugeArrays = 0
    const spy = vi.spyOn(Array.prototype, 'map').mockImplementation(function (
      this: unknown[],
      cb: (...cbArgs: never[]) => unknown,
      ...rest: unknown[]
    ) {
      if (Array.isArray(this) && this.length > 1000) mapOnHugeArrays++
      return origMap.call(this, cb as never, ...(rest as never[]))
    } as never)
    let parsed: ReturnType<typeof parseSyncBundleDetailed>
    try {
      parsed = parseSyncBundleDetailed(json)
    } finally {
      spy.mockRestore()
    }
    expect(mapOnHugeArrays).toBe(0)
    expect(parsed!.bundle.prompts[0].messages?.length).toBe(1000)
    expect(parsed!.bundle.prompts[0].variables?.length).toBe(500)
    expect(parsed!.bundle.prompts[0].tags?.length).toBe(200)
  })

  it('groups/tags/sources/tombstones 的 id 为空串或缺失时整包拒收（与 prompts 一致）', () => {
    const cases: Record<string, unknown>[] = [
      { groups: [{ id: '', name: 'G', parentId: null }] },
      { groups: [{ name: 'G_no_id', parentId: null }] },
      { tags: [{ id: '', name: 'T' }] },
      { sources: [{ id: '', name: 'S', url: 'https://example.com' }] },
      { tombstones: [{ id: '', kind: 'prompt', deletedAt: 100 }] },
      { tombstones: [{ kind: 'prompt', deletedAt: 100 }] },
    ]
    for (const over of cases) {
      expect(() => parseSyncBundleDetailed(validBundleJson(over))).toThrow(/id/)
    }
    // 合法包仍正常解析
    expect(parseSyncBundleDetailed(validBundleJson()).bundle.groups[0].id).toBe('g_ok')
  })
})

/* ---------------- WebDAV mock 服务器（内存实现条件 PUT / 404 / ETag） ---------------- */

interface MockDavServer {
  fileText: string | null
  etag: string
  etagSeq: number
  requests: { method: string; url: string; headers: Record<string, string>; body?: string }[]
}

function installDavServer(opts: {
  initialFile: SyncBundle | null
  initialEtag?: string
  onPutBeforeCheck?: (server: MockDavServer, putNo: number) => void
  failFirstConditionalPutWith412?: boolean
}) {
  const server: MockDavServer = {
    fileText: opts.initialFile ? JSON.stringify(opts.initialFile) : null,
    etag: opts.initialEtag ?? 'etag_1',
    etagSeq: 1,
    requests: [],
  }
  let putNo = 0
  const normPath = (u: string) => new URL(u).pathname.replace(/\/+$/, '')
  httpState.handler = (rawUrl, init) => {
    const method = String(init?.method ?? 'GET')
    const headers = (init?.headers ?? {}) as Record<string, string>
    const body = typeof init?.body === 'string' ? init.body : undefined
    server.requests.push({ method, url: rawUrl, headers, body })
    const p = normPath(rawUrl)

    if (method === 'MKCOL') return new Response(null, { status: 201 })
    if (method === 'PROPFIND') {
      if (p.endsWith('/prompt-forge.json')) {
        if (server.fileText === null) return new Response('not found', { status: 404 })
        return new Response(
          `<D:multistatus xmlns:D="DAV:"><D:response><D:href>${new URL(rawUrl).pathname}</D:href><D:propstat><D:prop><D:getetag>"${server.etag}"</D:getetag></D:prop></D:propstat></D:response></D:multistatus>`,
          { status: 207 },
        )
      }
      // 目录存在
      return new Response(
        `<D:multistatus xmlns:D="DAV:"><D:response><D:href>${new URL(rawUrl).pathname}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response></D:multistatus>`,
        { status: 207 },
      )
    }
    if (method === 'GET') {
      if (server.fileText === null) return new Response('nf', { status: 404 })
      return new Response(server.fileText, { status: 200, headers: { ETag: `"${server.etag}"` } })
    }
    if (method === 'PUT') {
      putNo++
      opts.onPutBeforeCheck?.(server, putNo)
      if (opts.failFirstConditionalPutWith412 && putNo === 1 && headers['If-Match']) {
        return new Response('precondition failed', { status: 412 })
      }
      const inm = headers['If-None-Match']
      if (inm === '*' && server.fileText !== null) {
        return new Response('already exists', { status: 412 })
      }
      const im = headers['If-Match']
      if (im && im !== `"${server.etag}"`) {
        return new Response('etag mismatch', { status: 412 })
      }
      server.fileText = body ?? ''
      server.etagSeq++
      server.etag = `etag_${server.etagSeq}`
      return new Response(null, { status: 201, headers: { ETag: `"${server.etag}"` } })
    }
    if (method === 'DELETE') return new Response(null, { status: 204 })
    return new Response('', { status: 200 })
  }
  return server
}

const baseWebdavCfg = (over: Partial<WebdavConfig> = {}): WebdavConfig =>
  ({
    url: 'https://dav.example.com/dav',
    remoteDir: 'PromptForge',
    username: 'u',
    password: '',
    mode: 'direct',
    proxyUrl: '',
    auto: false,
    intervalMin: 30,
    rotateBackups: false,
    keepBackups: 5,
    allowBulkDelete: false,
    hasPassword: false,
    hasHeaders: false,
    hasPassphrase: false,
    ...over,
  }) as WebdavConfig

describe('M-091/F-06 首次上传 If-None-Match 与 M-092/F-07 最新 DB 上传', () => {
  it('upload 支持显式 opts.ifNoneMatch 发送 If-None-Match 头（不与 If-Match 混用）', async () => {
    const seen: { method: string; headers: Record<string, string> }[] = []
    httpState.handler = (_u, init) => {
      seen.push({
        method: String(init?.method ?? 'GET'),
        headers: (init?.headers ?? {}) as Record<string, string>,
      })
      return new Response(null, { status: 201, headers: { ETag: '"x"' } })
    }
    const cfg = baseWebdavCfg()
    await upload(cfg, 'a.json', '{}', undefined, { ifNoneMatch: '*' })
    const putCalls = seen.filter((x) => x.method === 'PUT')
    expect(putCalls).toHaveLength(1)
    expect(putCalls[0].headers['If-None-Match']).toBe('*')
    expect(putCalls[0].headers['If-Match']).toBeUndefined()
  })

  it('首次上传在 PROPFIND 404 后遇到并发创建者：带 If-None-Match:* 被 412 拒后转合并而非覆盖对方数据', async () => {
    await db.prompts.put(mkPrompt('local_only_p', { title: 'Local P' }))
    const remoteBundle = mkBundle({
      deviceId: 'other_dev',
      prompts: [mkPrompt('remote_concurrent_p', { title: 'Concurrent P', content: 'from other device' })],
    })

    let fileText: string | null = null
    let etag = 'ce1'
    const puts: Record<string, string>[] = []
    // 在首次 PROPFIND 确认文件不存在后、我们的首个 PUT 到达前，模拟对端抢先写入
    httpState.handler = (rawUrl, init) => {
      const method = String(init?.method ?? 'GET')
      const headers = (init?.headers ?? {}) as Record<string, string>
      const p = new URL(rawUrl).pathname.replace(/\/+$/, '')
      if (method === 'MKCOL') return new Response(null, { status: 201 })
      if (method === 'PROPFIND') {
        if (p.endsWith('/prompt-forge.json')) {
          if (fileText === null) {
            // 首次 PROPFIND 返回 404 后由并发创建者写入远端文件
            fileText = JSON.stringify(remoteBundle)
            etag = 'ce_competitor'
            return new Response('nf', { status: 404 })
          }
          return new Response(
            `<D:multistatus xmlns:D="DAV:"><D:response><D:href>${p}</D:href><D:propstat><D:prop><D:getetag>"${etag}"</D:getetag></D:prop></D:propstat></D:response></D:multistatus>`,
            { status: 207 },
          )
        }
        return new Response(
          `<D:multistatus xmlns:D="DAV:"><D:response><D:href>${p}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response></D:multistatus>`,
          { status: 207 },
        )
      }
      if (method === 'GET') return new Response(fileText ?? '', { status: 200 })
      if (method === 'PUT') {
        puts.push(headers)
        const inm = headers['If-None-Match']
        if (inm === '*' && fileText !== null) return new Response('exists', { status: 412 })
        const im = headers['If-Match']
        if (im && im !== `"${etag}"`) return new Response('mismatch', { status: 412 })
        fileText = String(init?.body ?? '')
        etag = 'etag_' + (puts.length + 100)
        return new Response(null, { status: 201, headers: { ETag: `"${etag}"` } })
      }
      if (method === 'DELETE') return new Response(null, { status: 204 })
      return new Response('', { status: 200 })
    }
    syncCfgState.cfg = baseWebdavCfg()

    const report = await syncNow('bidirectional')
    expect(report.direction).toBe('bidirectional')
    expect(puts[0]['If-None-Match']).toBe('*')
    expect(puts.length).toBeGreaterThanOrEqual(2)
    expect(fileText).toBeTruthy()
    const finalRemote = JSON.parse(fileText!)
    const remoteIds = finalRemote.prompts.map((p: Prompt) => p.id).sort()
    expect(remoteIds).toEqual(['local_only_p', 'remote_concurrent_p'].sort())
    const localIds = (await db.prompts.toArray()).map((p) => p.id).sort()
    expect(localIds).toEqual(['local_only_p', 'remote_concurrent_p'].sort())
  })

  it('M-092: 双向合并上传与 412 重试用上传时刻最新 DB 构造 payload，不丢窗口内本地新编辑', async () => {
    // 远端初始包含 remote_base；本地包含 local_base 与将被窗口内新编辑的 shared_edit
    const pSharedLocal = mkPrompt('shared_w', { title: 'SharedV1', content: 'shared body', updatedAt: 100 })
    await db.prompts.put(pSharedLocal)
    const remoteBundle = mkBundle({
      deviceId: 'other',
      prompts: [mkPrompt('shared_w', { title: 'SharedV1', content: 'shared body', updatedAt: 100 })],
      tombstones: [{ id: 'old_remote_tomb', kind: 'prompt', deletedAt: 10 }],
    })
    const server = installDavServer({
      initialFile: remoteBundle,
      initialEtag: 'w_etag_1',
      failFirstConditionalPutWith412: true,
    })
    syncCfgState.cfg = baseWebdavCfg()

    applyHookState.afterApply = async (callNo) => {
      if (callNo === 1) {
        // 首次 applyBundle 之后、t0 payload 上传之前，用户本地产生了新编辑
        await db.prompts.put(mkPrompt('late_local_1', { title: 'LATE_EDIT_AFTER_APPLY_1', updatedAt: Date.now() }))
      } else if (callNo === 2) {
        await db.prompts.put(mkPrompt('late_local_2', { title: 'LATE_EDIT_AFTER_APPLY_2', updatedAt: Date.now() }))
      }
    }

    await syncNow('bidirectional')
    expect(server.fileText).toBeTruthy()
    const remoteJson = JSON.parse(server.fileText!)
    const remotePromptIds = remoteJson.prompts.map((p: Prompt) => p.id)
    expect(remotePromptIds).toContain('late_local_1')
    expect(remotePromptIds).toContain('late_local_2')
    expect(remotePromptIds).toContain('shared_w')
  })
})

describe('M-093 persistConflicts 按 id 去重刷新并保留新冲突不被旧积压挤出 50 上限', () => {
  it('存量 50 条冲突时再遇同 id 冲突去重刷新，新冲突不被截断丢失', async () => {
    const mkConflictRow = (id: string, remoteText: string) => ({
      id,
      kind: 'prompt',
      label: id,
      localText: 'local',
      remoteText,
      localEntity: {},
      remoteEntity: {},
    })
    const existing50 = [
      mkConflictRow('conf_dup', 'STALE_REMOTE_TEXT'),
      ...Array.from({ length: 49 }, (_, i) => mkConflictRow(`conf_old_${i}`, `old-${i}`)),
    ]
    await db.settings.put({ key: 'sync:conflicts', value: existing50 })

    // 本地两行与远端同 updatedAt 不同内容 → 产生两个冲突：conf_dup（已存在）与 conf_new（新出现）
    await db.prompts.bulkPut([
      mkPrompt('conf_dup', { content: 'local dup body', updatedAt: 1000 }),
      mkPrompt('conf_new', { content: 'local new body', updatedAt: 1000 }),
    ])
    const remote = mkBundle({
      deviceId: 'remote_dev',
      prompts: [
        mkPrompt('conf_dup', { content: 'REMOTE_FRESH_DUP_BODY', updatedAt: 1000 }),
        mkPrompt('conf_new', { content: 'remote new body', updatedAt: 1000 }),
      ],
    })
    installDavServer({ initialFile: remote, initialEtag: 'c_etag_1' })
    syncCfgState.cfg = baseWebdavCfg()

    await syncNow('bidirectional')

    const saved = (await db.settings.get('sync:conflicts'))?.value as {
      id: string
      remoteText: string
    }[]
    expect(saved.length).toBeLessThanOrEqual(50)
    const dupRows = saved.filter((c) => c.id === 'conf_dup')
    expect(dupRows).toHaveLength(1)
    expect(dupRows[0].remoteText).toContain('REMOTE_FRESH_DUP_BODY')
    expect(saved.some((c) => c.id === 'conf_new')).toBe(true)
  })
})
