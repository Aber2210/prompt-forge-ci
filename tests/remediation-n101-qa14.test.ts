// @vitest-environment node
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error 纯 JS 启动器脚本无独立 .d.mts 声明
import { getFreePort, launchBrowser, openExtraPage } from '../scripts/_launch.mjs'

const cleanups: (() => Promise<unknown> | unknown)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await Promise.resolve(fn()).catch(() => {})
  }
})

describe('QA-14 _launch.mjs 拒绝复用脏端口与校验 CDP 归属', () => {
  it('debugPort 被外部 HTTP 服务占用时立即拒绝启动，且从不向该外部服务发送 /json/list 请求', async () => {
    const hits: string[] = []
    const srv = http.createServer((req, res) => {
      hits.push(req.url || '/')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify([
          { id: 'fake', type: 'page', url: 'http://evil.local/', webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' },
        ]),
      )
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          srv.closeAllConnections?.()
          srv.close(() => r())
        }),
    )
    const port = (srv.address() as { port: number }).port
    await expect(
      launchBrowser({
        debugPort: port,
        profile: 'pfqa14blocked',
        delay: 0,
        tries: 5,
        interval: 50,
      }),
    ).rejects.toThrow(/已被.*占用/)
    expect(hits).toEqual([])
  })

  it('openExtraPage 在同一浏览器开第二个独立页面、关闭只影响该标签且不影响首标签', async () => {
    const debugPort = await getFreePort()
    const b = await launchBrowser({
      debugPort,
      profile: 'pfqa14multi',
      delay: 200,
      tries: 60,
      interval: 400,
    })
    cleanups.push(() => b.close())
    await b.send('Runtime.enable')
    const firstCtx = await b.ev(`window.__pfCtxMarker = 'first'; return window.__pfCtxMarker;`)
    expect(firstCtx).toBe('first')

    const extra = await openExtraPage({ debugPort })
    cleanups.push(() => extra.close())
    const extraVal = await extra.ev(`window.__pfCtxMarker = 'second'; return 40 + 2;`)
    expect(extraVal).toBe(42)
    // 两个页面 JS 上下文隔离（同一标签修改不串到另一页）
    expect(await b.ev(`return window.__pfCtxMarker;`)).toBe('first')

    await extra.close()
    cleanups.length = cleanups.length - 1 // 已关闭不再重复
    await expect(b.ev(`return 2 + 3;`)).resolves.toBe(5)
  }, 60_000)

  it('smoke-webdav.mjs 源码不再含固定端口或盲目 portOpen 复用逻辑', () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../scripts/smoke-webdav.mjs'), 'utf8')
    for (const lit of ['5197', '8899', '8900', '8787', '9333', '9334']) {
      expect(src).not.toContain(lit)
    }
    expect(src).not.toContain('portOpen(')
    expect(src).not.toContain('startOnce(')
    expect(src).toContain('getFreePort')
    expect(src).toContain('isTcpPortFree')
    expect(src).toContain('startManaged')
  })
})
