import { describe, expect, it } from 'vitest'
import { createHostAllowlist } from '../src/lib/http.ts'

describe('createHostAllowlist 实例隔离（T-03）与 host:port 粒度（DEV-05）', () => {
  it('开关关闭时不放行私网端点；关闭开关清除已登记；信任端点独立按端口推送', async () => {
    const calls: string[][] = []
    const list = createHostAllowlist(async (hosts) => {
      calls.push(hosts)
    }, true)

    await list.allowPrivateForHost('NAS.LAN:5005')
    expect(calls.at(-1)).toEqual([])

    await list.setAllowPrivate(true)
    expect(calls.at(-1)).toEqual(['nas.lan:5005'])

    await list.allowPrivateForHost('http://192.168.1.10:8080/dav/')
    expect(calls.at(-1)).toEqual(['nas.lan:5005', '192.168.1.10:8080'])

    await list.allowHostForTrustedEndpoint('http://127.0.0.1:8188')
    expect(calls.at(-1)).toEqual(['nas.lan:5005', '192.168.1.10:8080', '127.0.0.1:8188'])
    // DEV-05：前端 knownAllowed 也按端口精确匹配，不把同主机其它端口当已放行
    expect(list.isKnownAllowedHost('http://127.0.0.1:8188/health')).toBe(true)
    expect(list.isKnownAllowedHost('http://127.0.0.1:9199/health')).toBe(false)

    await list.setAllowPrivate(false)
    expect(calls.at(-1)).toEqual(['127.0.0.1:8188'])
    expect(list.getAllowPrivate()).toBe(false)
  })

  it('非桌面环境不推送；非法/空地址不登记；实例互不共享状态', async () => {
    const webCalls: string[][] = []
    const web = createHostAllowlist(async (hosts) => {
      webCalls.push(hosts)
    }, false)
    await web.setAllowPrivate(true)
    await web.allowPrivateForHost('nas.lan:8080')
    await web.allowHostForTrustedEndpoint('http://127.0.0.1:8188')
    expect(webCalls.length).toBe(0)

    const tauriCalls: string[][] = []
    const t1 = createHostAllowlist(async (hosts) => {
      tauriCalls.push(hosts)
    }, true)
    const t2 = createHostAllowlist(async () => {}, true)
    await t1.setAllowPrivate(true)
    await t1.allowPrivateForHost('nas.lan:8080')
    await t1.allowHostForTrustedEndpoint('not a url ::')
    await t1.allowHostForTrustedEndpoint('   ')
    expect(tauriCalls.at(-1)).toEqual(['nas.lan:8080'])
    expect(t2.getAllowPrivate()).toBe(false)
  })
})
