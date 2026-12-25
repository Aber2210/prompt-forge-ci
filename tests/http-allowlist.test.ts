import { describe, expect, it } from 'vitest'
import { createHostAllowlist } from '../src/lib/http.ts'

describe('createHostAllowlist 实例隔离（T-03）', () => {
  it('开关关闭时不放行私网主机；关闭开关清除已登记；信任端点独立推送', async () => {
    const calls: string[][] = []
    const list = createHostAllowlist(async (hosts) => {
      calls.push(hosts)
    }, true)

    // 开关未开时登记的主机不会推给 Rust（推送名单里私网部分为空）
    await list.allowPrivateForHost('NAS.LAN.')
    expect(calls.at(-1)).toEqual([])

    list.setAllowPrivate(true)
    expect(calls.at(-1)).toEqual(['nas.lan.'])

    await list.allowPrivateForHost(' 192.168.1.10 ')
    expect(calls.at(-1)).toEqual(['nas.lan.', '192.168.1.10'])

    await list.allowHostForTrustedEndpoint('http://127.0.0.1:8188')
    expect(calls.at(-1)).toEqual(['nas.lan.', '192.168.1.10', '127.0.0.1'])

    list.setAllowPrivate(false)
    expect(calls.at(-1)).toEqual(['127.0.0.1'])
    expect(list.getAllowPrivate()).toBe(false)
  })

  it('非桌面环境不推送；非法/空地址不登记；实例互不共享状态', async () => {
    const webCalls: string[][] = []
    const web = createHostAllowlist(async (hosts) => {
      webCalls.push(hosts)
    }, false)
    web.setAllowPrivate(true)
    await web.allowPrivateForHost('nas.lan')
    await web.allowHostForTrustedEndpoint('http://127.0.0.1:8188')
    expect(webCalls.length).toBe(0)

    const tauriCalls: string[][] = []
    const t1 = createHostAllowlist(async (hosts) => {
      tauriCalls.push(hosts)
    }, true)
    const t2 = createHostAllowlist(async () => {}, true)
    t1.setAllowPrivate(true)
    await t1.allowPrivateForHost('nas.lan')
    await t1.allowHostForTrustedEndpoint('not a url ::')
    await t1.allowHostForTrustedEndpoint('   ')
    expect(tauriCalls.at(-1)).toEqual(['nas.lan'])
    expect(t2.getAllowPrivate()).toBe(false)
  })
})
