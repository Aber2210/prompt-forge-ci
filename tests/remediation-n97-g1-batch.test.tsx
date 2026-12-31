import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import net from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db, setSetting } from '../src/lib/db.ts'
import { undoEvent } from '../src/lib/actions-core.ts'
import { checkBulkDeletionByIds } from '../src/lib/syncguard.ts'
import { mergeBundles } from '../src/lib/merge.ts'
import { buildBundle } from '../src/lib/sync-config.ts'
import { testConnection } from '../src/lib/webdav.ts'
import { useUI } from '../src/store.ts'
import { WebdavPanel } from '../src/components/WebdavPanel.tsx'
import type { Prompt } from '../src/lib/types.ts'

const ctl = vi.hoisted(() => ({
  webdavCfg: null as null | Record<string, unknown>,
  syncNowMock: vi.fn(),
}))

vi.mock('../src/lib/sync.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sync.ts')>()
  return {
    ...actual,
    syncNow: (...args: unknown[]) => ctl.syncNowMock(...args),
    saveWebdavConfig: async (c: unknown) => c,
  }
})

vi.mock('../src/lib/markdown.ts', () => ({ renderMarkdown: async (s: string) => `<p>${s}</p>` }))

vi.mock('../src/lib/sync-config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sync-config.ts')>()
  return {
    ...actual,
    getWebdavConfig: async () => (ctl.webdavCfg ? ctl.webdavCfg : actual.getWebdavConfig()),
    isConfigured: (c: { url?: string } | null | undefined) => (ctl.webdavCfg ? true : actual.isConfigured(c as never)),
  }
})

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
  createdAt: 10_000,
  updatedAt: 10_000,
  ...extra,
})

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      const port = typeof a === 'object' && a ? a.port : 0
      s.close(() => (port ? resolve(port) : reject(new Error('no port'))))
    })
  })
}

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  ctl.webdavCfg = null
  useUI.setState({
    dialog: null,
    conflicts: undefined,
    conflictCount: 0,
    undoStack: [],
    sync: { status: 'idle', message: '' },
    toasts: [],
  } as never)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('N97 G1 安全与一致性收敛', () => {
  it('PM-18a: 小库整库清空也触发保护，但小库部分删除仍尊重下限不滥报', () => {
    const ids = (n: number, p = 'a') => Array.from({ length: n }, (_, i) => `${p}_${i}`)
    expect(checkBulkDeletionByIds(ids(10), []).blocked).toBe(true) // 10 条全删拦截
    expect(checkBulkDeletionByIds(ids(10), ids(5)).blocked).toBe(false) // 10 删 5 不滥报
    expect(checkBulkDeletionByIds(ids(1), []).blocked).toBe(false) // 单条删除不算批量
    // 既有大库规则不变
    expect(checkBulkDeletionByIds(ids(100), ids(70)).blocked).toBe(true)
    expect(checkBulkDeletionByIds(ids(100), ids(90)).blocked).toBe(false)
    expect(checkBulkDeletionByIds(ids(1000), ids(600)).blocked).toBe(true)
  })

  it('DEV-08: 撤销彻底删除把恢复行 updatedAt 提升到删除墓碑之后，下次同步不被旧墓碑再删', async () => {
    let nowV = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => nowV)
    const pu = mkPrompt('pu_undo', { content: 'must survive', createdAt: 10_000, updatedAt: 10_000 })
    await db.prompts.put(pu)

    nowV = 20_000
    // 构造与 deleteForever 写入一致的撤销事件（before 为删除前快照 + tombstoneRefs），
    // 直接驱动 undoEvent（uibridge 未挂载 App 时不压栈属正常桥接行为）
    await db.prompts.delete('pu_undo')
    await db.tombstones.put({ id: 'prompt\u0000pu_undo', entityId: 'pu_undo', kind: 'prompt', deletedAt: 20_000 })
    await db.prompts.bulkPut([])

    // 远端在对端仍保存 deletedAt=23_000 的旧墓碑（时钟差/并发同步场景）
    nowV = 25_000
    await undoEvent({
      id: 'undo_n97_1',
      before: [pu],
      tombstoneRefs: [{ id: 'pu_undo', kind: 'prompt' }],
    })
    const restored = await db.prompts.get('pu_undo')
    expect(restored).toBeDefined()
    expect(restored!.updatedAt).toBeGreaterThan(20_000)

    const localB = await buildBundle()
    const remoteB = { ...localB, prompts: [], tombstones: [{ id: 'pu_undo', kind: 'prompt', deletedAt: 23_000 }] }
    const merged = mergeBundles(localB, remoteB as never)
    expect(merged.bundle.prompts.some((p) => p.id === 'pu_undo')).toBe(true)
  })

  it('PM-18c: 启动补跑自动同步 autoSyncOnStart 走 pf:auto-sync 跨标签锁，锁被占用时不执行同步', async () => {
    ctl.webdavCfg = {
      url: 'https://dav.example.com/dav/',
      username: 'u',
      password: 'p',
      remoteDir: 'PromptForge',
      auto: true,
      intervalMin: 5,
    }
    const lastBefore = 1_000
    await setSetting('webdav:lastSyncAt', lastBefore)
    const lockReq = vi.fn(async (_name: string, _opts: unknown, cb: (lock: null) => unknown) => cb(null))
    Object.defineProperty(navigator, 'locks', { value: { request: lockReq }, configurable: true })

    const { autoSyncOnStart } = await import('../src/lib/sync-run.ts')
    await autoSyncOnStart()

    expect(lockReq).toHaveBeenCalled()
    expect(lockReq.mock.calls[0]?.[0]).toBe('pf:auto-sync')
    // 未拿到锁时跳过执行，状态栏不会进入 syncing
    expect(useUI.getState().sync.status).not.toBe('syncing')
    expect(await db.settings.get('webdav:lastSyncAt')).toBeDefined()
    expect((await db.settings.get('webdav:lastSyncAt'))?.value).toBe(lastBefore)
  })

  it('PM-17: testConnection 探针 DELETE 失败时不再误报「写入失败」，提示探针清理失败与残留文件名', async () => {
    const port = await getFreePort()
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const auth = req.headers.authorization
        if (auth !== 'Basic ' + Buffer.from('u:p').toString('base64')) {
          res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="t"' })
          res.end()
          return
        }
        const u = req.url || '/'
        if (req.method === 'MKCOL') {
          res.writeHead(201)
          res.end()
          return
        }
        if (req.method === 'PROPFIND') {
          res.writeHead(207, { 'Content-Type': 'application/xml' })
          res.end(
            `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/</D:href><D:propstat><D:prop><D:displayname>dav</D:displayname><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
          )
          return
        }
        if (req.method === 'PUT') {
          res.writeHead(201)
          res.end()
          return
        }
        if (req.method === 'DELETE' && u.includes('__pf_probe_')) {
          // 模拟探针文件被占用/权限导致删除失败
          res.writeHead(500)
          res.end('locked probe')
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()))
    try {
      let errMsg = ''
      try {
        await testConnection({
          url: `http://127.0.0.1:${port}/dav/`,
          username: 'u',
          password: 'p',
          remoteDir: '',
          auth: undefined,
        } as never)
      } catch (e) {
        errMsg = (e as Error).message
      }
      expect(errMsg.length).toBeGreaterThan(0)
      expect(errMsg).toContain('探针')
      expect(errMsg).not.toContain('目录可访问但写入失败')
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>((r) => server.close(() => r()))
    }
  }, 20_000)

  it('PM-16: WebdavPanel 打开即加载落盘冲突留档，改判后同步顶栏 conflictCount', async () => {
    const cf = {
      id: 'pm_wp1',
      kind: 'prompt',
      label: '面板重开可见冲突',
      localText: '本地',
      remoteText: '远端',
      localEntity: mkPrompt('pm_wp1', { title: '面板重开可见冲突' }),
      remoteEntity: mkPrompt('pm_wp1', { title: '远端版标题' }),
    }
    const cf2 = { ...cf, id: 'pm_wp2', label: '第二条留档冲突' }
    await setSetting('sync:conflicts', [cf, cf2])
    useUI.setState({ conflictCount: 99 } as never)

    render(<WebdavPanel />)
    await waitFor(
      () => {
        expect(screen.getByText('同分冲突 2 条')).toBeTruthy()
      },
      { timeout: 5000 },
    )
    // 挂载加载留档同时角标与真实留档数一致
    expect(useUI.getState().conflictCount).toBe(2)

    // 冲突列表是折叠手风琴：先展开第一条，再点「留本地」改判
    const headerText = screen.getByText('面板重开可见冲突')
    fireEvent.click(headerText.closest('button') || headerText)
    const keepLocal = await screen.findByText('留本地')
    fireEvent.click(keepLocal.closest('button') || keepLocal)
    await waitFor(
      () => {
        expect(useUI.getState().conflictCount).toBe(1)
      },
      { timeout: 5000 },
    )
  }, 15_000)

  it('PM-16 残余: 同步结束后 WebdavPanel 立即按落盘留档刷新列表与角标，不回退成当次部分明细或空数组', async () => {
    const mkCf = (id: string, label: string) => ({
      id,
      kind: 'prompt',
      label,
      localText: '本地 ' + label,
      remoteText: '远端 ' + label,
      localEntity: mkPrompt(id, { title: label }),
      remoteEntity: mkPrompt(id, { title: label + '_r' }),
    })
    const c1 = mkCf('pm_post_1', '留档冲突甲')
    const c2 = mkCf('pm_post_2', '留档冲突乙')
    const c3 = mkCf('pm_post_3', '留档冲突丙')
    await setSetting('sync:conflicts', [c1, c2, c3])
    useUI.setState({ conflictCount: 3 } as never)

    render(<WebdavPanel />)
    await waitFor(() => expect(screen.getByText('同分冲突 3 条')).toBeTruthy(), { timeout: 5000 })

    // 场景 1：本次同步返回的明细只含 1 条（merge 单次 conflictItems 上限 20），但落盘留档有 3 条未解决
    ctl.syncNowMock.mockReset()
    ctl.syncNowMock.mockResolvedValueOnce({
      direction: 'bidirectional',
      stats: { pulled: 0, pushed: 0, deleted: 0, conflicts: 1, conflictItems: [c1] },
      message: 'ok',
    })
    fireEvent.click(screen.getByRole('button', { name: /双向同步/ }))
    await waitFor(() => expect(ctl.syncNowMock).toHaveBeenCalledTimes(1), { timeout: 5000 })
    await waitFor(
      () => {
        expect(screen.getByText('同分冲突 3 条')).toBeTruthy()
        expect(useUI.getState().conflictCount).toBe(3)
      },
      { timeout: 5000 },
    )

    // 场景 2：下一轮同步本次无新增冲突（conflictItems 为空），但落盘仍有 3 条未解决冲突，不能被清成空列表
    ctl.syncNowMock.mockResolvedValueOnce({
      direction: 'bidirectional',
      stats: { pulled: 1, pushed: 0, deleted: 0, conflicts: 0, conflictItems: [] },
      message: 'ok2',
    })
    fireEvent.click(screen.getByRole('button', { name: /双向同步/ }))
    await waitFor(() => expect(ctl.syncNowMock).toHaveBeenCalledTimes(2), { timeout: 5000 })
    await waitFor(
      () => {
        expect(screen.getByText('同分冲突 3 条')).toBeTruthy()
        expect(useUI.getState().conflictCount).toBe(3)
      },
      { timeout: 5000 },
    )
  }, 20_000)

  it('DEV-16/LR-17 残余: MCP callTool 按 inputSchema 做运行时类型校验（拒绝非字符串参数与对象值变量）', () => {
    const serverUrl = new URL(`file:///${(process.cwd() + '/tools/promptforge-mcp/server.mjs').replace(/\\/g, '/')}`)
      .href
    const script = `
      import { PromptIndex, callTool } from ${JSON.stringify(serverUrl)}
      const idx = new PromptIndex([
        { id: 'p1', title: '测试标题', content: '你好 {{name}}', type: 'text', tags: [], status: 'active', updatedAt: 2 },
      ])
      const run = (name, args) => {
        const r = callTool(idx, name, args)
        return { isError: r?.isError === true, text: String(r?.content?.[0]?.text ?? '') }
      }
      const out = {
        validSearch: run('search_prompts', { query: '测试', limit: 100 }),
        badQuery: run('search_prompts', { query: 123 }),
        badTag: run('search_prompts', { tag: ['a'] }),
        badLimit: run('search_prompts', { limit: 'abc' }),
        badIncludeTrashed: run('search_prompts', { includeTrashed: 'yes' }),
        validRender: run('render_prompt', { id: 'p1', values: { name: '小明' } }),
        objectValue: run('render_prompt', { id: 'p1', values: { name: { a: 1 } } }),
        arrayValue: run('render_prompt', { id: 'p1', values: { name: ['x'] } }),
        nullValue: run('render_prompt', { id: 'p1', values: { name: null } }),
        badIdNumber: run('get_prompt', { id: 123 }),
      }
      console.log('MCP_VALIDATE=' + JSON.stringify(out))
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      timeout: 30_000,
    })
    const m = out.match(/MCP_VALIDATE=(\{.*\})/)
    expect(m).toBeTruthy()
    const d = JSON.parse(m![1]) as Record<string, { isError: boolean; text: string }>
    expect(d.validSearch.isError).toBe(false)
    expect(d.badQuery.isError).toBe(true)
    expect(d.badTag.isError).toBe(true)
    expect(d.badLimit.isError).toBe(true)
    expect(d.badIncludeTrashed.isError).toBe(true)
    expect(d.validRender.isError).toBe(false)
    expect(d.validRender.text).toContain('你好 小明')
    expect(d.objectValue.isError, '对象值不得渲染为 [object Object]').toBe(true)
    expect(d.arrayValue.isError).toBe(true)
    expect(d.nullValue.isError).toBe(true)
    expect(d.badIdNumber.isError).toBe(true)
  }, 30_000)

  it('DEV-16: MCP search_prompts 默认排除回收站（可显式开启）且摘要带 status，stdio 超长行被截断丢弃不撑爆缓冲', () => {
    const serverUrl = new URL(`file:///${(process.cwd() + '/tools/promptforge-mcp/server.mjs').replace(/\\/g, '/')}`)
      .href
    const script = `
      import { PromptIndex, createMessageProcessor, createRpcHandler } from ${JSON.stringify(serverUrl)}
      const idx = new PromptIndex([
        { id: 'p_act', title: '共同词 有效条目', content: '正文', type: 'text', tags: [], status: 'active', updatedAt: 2 },
        { id: 'p_trash', title: '共同词 回收条目', content: '正文', type: 'text', tags: [], status: 'trashed', updatedAt: 3 },
      ])
      const sDefault = idx.search({ query: '共同词' })
      const sAll = idx.search({ query: '共同词', includeTrashed: true })

      // stdio 超长无换行输入（总量超过上限）+ 紧跟合法 ping 行
      const responses = []
      const rpc = createRpcHandler(idx)
      const proc = createMessageProcessor({
        handleMessage: rpc,
        writeLine: (obj) => responses.push(obj),
      })
      // 每次推 2MB 'x'（不含换行），连推 5 次共 10MB，再推换行和合法 ping
      for (let i = 0; i < 5; i++) proc.push('x'.repeat(2 * 1024 * 1024))
      proc.push('\\n' + JSON.stringify({ jsonrpc: '2.0', id: 'after-big', method: 'ping' }) + '\\n')
      const pingResp = responses.find((r) => r.id === 'after-big')
      const overflowMsg = responses.find((r) => r.error && /上限|buffer|line/i.test(String(r.error.message || '')))
      console.log('MCP_OUT=' + JSON.stringify({
        defaultCount: sDefault.count,
        defaultIds: sDefault.results.map((r) => r.id),
        firstStatus: sDefault.results[0]?.status,
        allCount: sAll.count,
        pingOk: !!pingResp && !!pingResp.result,
        overflowReported: !!overflowMsg,
      }))
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      timeout: 30_000,
    })
    const m = out.match(/MCP_OUT=(\{.*\})/)
    expect(m).toBeTruthy()
    const data = JSON.parse(m![1])
    expect(data.defaultCount).toBe(1)
    expect(data.defaultIds).toEqual(['p_act'])
    expect(data.firstStatus).toBe('active')
    expect(data.allCount).toBe(2)
    expect(data.overflowReported).toBe(true)
    expect(data.pingOk).toBe(true)
  }, 30_000)
})
