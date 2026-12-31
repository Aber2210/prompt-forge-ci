import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isBlockedSourceHost, sanitizeSourceUrl } from '../src/lib/utils.ts'
import { isPrivateOrLocalHost } from '../src/lib/download-stream.ts'
// @ts-expect-error 纯 JS 本地代理脚本无独立 .d.mts 声明
import { isPrivateIp, isPrivateHostLiteral } from '../scripts/webdav-proxy.mjs'

const vectors = JSON.parse(readFileSync(resolve(process.cwd(), 'tests/fixtures/cidr-vectors.json'), 'utf8')) as {
  ips: { ip: string; blocked: boolean }[]
  sourceHosts: { host: string; blocked: boolean }[]
}

describe('M-095 / M-096 跨语言（TS / JS 代理 / Rust 共享向量文件）CIDR 一致性与 IPv6 上下文', () => {
  it('共享 IP 向量：TS isBlockedSourceHost、代理 isPrivateIp 对全部 IP 判定与期望完全一致', () => {
    for (const { ip, blocked } of vectors.ips) {
      expect(isBlockedSourceHost(ip), `isBlockedSourceHost(${ip})`).toBe(blocked)
      expect(isPrivateIp(ip), `webdav-proxy isPrivateIp(${ip})`).toBe(blocked)
    }
  })

  it('公网域名以 f[cd]/fe8/fe[89ab]/ff 开头不能被 IPv6 前缀正则误判清空源 URL', () => {
    for (const { host, blocked } of vectors.sourceHosts) {
      expect(isBlockedSourceHost(host), `isBlockedSourceHost(${host})`).toBe(blocked)
      expect(isPrivateHostLiteral(host), `isPrivateHostLiteral(${host})`).toBe(blocked)
    }
    // sanitizeSourceUrl 端到端：公网域名不被清空，192.0.1.x 公网源保留，192.0.0.x 清空
    expect(sanitizeSourceUrl('https://ffxiv.example.com/feed.json')).toBe('https://ffxiv.example.com/feed.json')
    expect(sanitizeSourceUrl('https://fd.example.com/a.json')).toBe('https://fd.example.com/a.json')
    expect(sanitizeSourceUrl('https://192.0.1.8/feed.json')).toBe('https://192.0.1.8/feed.json')
    expect(sanitizeSourceUrl('https://192.0.0.8/feed.json')).toBe('')
  })

  it('download-stream isPrivateOrLocalHost 同样限定 IPv6 段与精确位掩码（不误判公网主机或 0fd::）', () => {
    for (const bad of ['fe8::1', '0fe8::1', '2fe8::1']) {
      // fe8:: 实际段值 0x0fe8，不在 fe80/10
      const expectedBlocked = false
      expect(isPrivateOrLocalHost(`http://[${bad}]/file`), bad).toBe(expectedBlocked)
    }
    for (const ok of ['fd00::1', 'fc00::1', 'fe80::1']) {
      expect(isPrivateOrLocalHost(`http://[${ok}]/file`), ok).toBe(true)
    }
    expect(isPrivateOrLocalHost('http://ffgame.example.com/file')).toBe(false)
  })
})
