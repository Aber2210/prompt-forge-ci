/**
 * 统一网络出口的回归断言（纯逻辑，不开浏览器）
 *
 * 背景：桌面端的请求由 Rust 侧自建 pf_fetch 命令（reqwest）发出，不经过 WebView，
 * 因此没有 CORS，本地转发代理和公共代理都应该自动失效。这里把「什么时候该走代理」
 * 这条判断钉死——它是这次改造唯一真正影响行为的分支。
 *
 * 为什么断言的是 shouldUseProxy / resolveProxyMode 而不是 HAS_NATIVE_HTTP：
 * HAS_NATIVE_HTTP 在浏览器里恒为 false，而 platform 的探测只在模块求值时跑一次，
 * 浏览器测试里没法把它翻成 true，所以把环境作为入参显式传进来才测得到桌面端行为。
 *
 * 用法：npm run check:http
 */
import {
  HAS_NATIVE_HTTP,
  shouldUseProxy,
  resolveProxyMode,
  resolveFetch,
  httpFetch,
  decodePfFetchFrame,
} from '../src/lib/http.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n网络出口断言\n')

/* ---------- 1. 环境判定 ---------- */
console.log('— 环境 —')
check('Node/浏览器下不是原生 HTTP', HAS_NATIVE_HTTP === false, String(HAS_NATIVE_HTTP))

/* ---------- 2. 代理决策（本次改造的核心分支） ---------- */
console.log('\n— 代理决策 —')

// 浏览器：按用户配置走
check('浏览器 + mode=proxy  → 走代理', shouldUseProxy('proxy', false) === true)
check('浏览器 + mode=direct → 不代理', shouldUseProxy('direct', false) === false)

// 桌面端：一律不代理（原生 HTTP 没有 CORS，代理只会多一跳）
check('桌面端 + mode=proxy  → 不代理', shouldUseProxy('proxy', true) === false)
check('桌面端 + mode=direct → 不代理', shouldUseProxy('direct', true) === false)

// 默认参数应跟随当前环境
check('默认参数跟随 HAS_NATIVE_HTTP（浏览器下 proxy 生效）', shouldUseProxy('proxy') === true)
check('默认参数：direct 恒不代理', shouldUseProxy('direct') === false)

// 云端导入的三选一：桌面端降级为 direct
check(
  '桌面端 allorigins → direct',
  resolveProxyMode('allorigins', true) === 'direct',
  resolveProxyMode('allorigins', true),
)
check('桌面端 codetabs   → direct', resolveProxyMode('codetabs', true) === 'direct', resolveProxyMode('codetabs', true))
check(
  '浏览器 codetabs   → 原样',
  resolveProxyMode('codetabs', false) === 'codetabs',
  resolveProxyMode('codetabs', false),
)
check('浏览器 direct     → 原样', resolveProxyMode('direct', false) === 'direct', resolveProxyMode('direct', false))
check('默认参数跟随环境（浏览器下原样）', resolveProxyMode('allorigins') === 'allorigins')

/* ---------- 3. fetch 路由 ---------- */
console.log('\n— fetch 路由 —')

const origFetch = globalThis.fetch
let calls = []
globalThis.fetch = async (input, init) => {
  calls.push({ input, init })
  return new Response('hi', { status: 200 })
}

try {
  const f = await resolveFetch(false)
  check('resolveFetch(false) 返回函数', typeof f === 'function')

  calls = []
  await f('http://127.0.0.1:8787/?target=x', { method: 'PROPFIND', headers: { Depth: '1' } })
  check('浏览器分支确实调用全局 fetch', calls.length === 1, `calls=${calls.length}`)
  check('URL 原样透传', calls[0]?.input === 'http://127.0.0.1:8787/?target=x', String(calls[0]?.input))
  check(
    'method / headers 原样透传（WebDAV 的 PROPFIND 要能过）',
    calls[0]?.init?.method === 'PROPFIND' && calls[0]?.init?.headers?.Depth === '1',
    JSON.stringify(calls[0]?.init),
  )

  calls = []
  await httpFetch('http://example.com/a')
  check('httpFetch 走同一条路径', calls.length === 1 && calls[0].input === 'http://example.com/a')
} finally {
  globalThis.fetch = origFetch
}

// 桌面分支：能加载到插件就断言它选中的不是浏览器 fetch
try {
  const native = await resolveFetch(true)
  check('resolveFetch(true) 返回函数', typeof native === 'function')
  check('桌面分支选中的不是全局 fetch', native !== globalThis.fetch)
} catch (e) {
  // Node 下加载 tauri 的 IPC 依赖可能失败，真实桌面行为由烟测覆盖
  console.log(`  SKIP  桌面分支（Node 下加载插件失败：${String(e).slice(0, 80)}）`)
}

/* ---------- 4. pf_fetch 二进制响应帧（P-04） ---------- */
console.log('\n— pf_fetch 二进制帧 —')
const enc = new TextEncoder()
const makeFrame = (meta, body) => {
  const m = enc.encode(JSON.stringify(meta))
  const out = new Uint8Array(4 + m.length + body.length)
  new DataView(out.buffer).setUint32(0, m.length, false)
  out.set(m, 4)
  out.set(body, 4 + m.length)
  return out.buffer
}
try {
  const meta = { status: 200, headers: [['content-type', 'text/plain']], url: 'https://example.com/x' }
  const decoded = decodePfFetchFrame(makeFrame(meta, enc.encode('hello')))
  check(
    '二进制帧解出状态/响应头/正文',
    decoded.meta.status === 200 &&
      decoded.meta.headers[0][0] === 'content-type' &&
      decoded.meta.url === 'https://example.com/x' &&
      new TextDecoder().decode(decoded.body) === 'hello',
    JSON.stringify(decoded.meta),
  )
  const empty = decodePfFetchFrame(makeFrame(meta, new Uint8Array(0)))
  check('空响应体返回 null（204/HEAD 场景）', empty.body === null)
  let threw = false
  try {
    decodePfFetchFrame(new ArrayBuffer(2))
  } catch {
    threw = true
  }
  check('截断帧被拒绝', threw === true)
  threw = false
  const bad = new Uint8Array(8)
  new DataView(bad.buffer).setUint32(0, 999, false)
  try {
    decodePfFetchFrame(bad.buffer)
  } catch {
    threw = true
  }
  check('元数据长度越界被拒绝', threw === true)
} catch (e) {
  check('二进制帧断言未抛异常', false, String(e))
}

/* ---------- 5. pf_fetch 原始字节请求体 IPC（P-04 残余，mock invoke） ---------- */
console.log('\n— pf_fetch 原始字节请求体 —')
const origWindow = globalThis.window
const invocations = []
const okFrame = () =>
  makeFrame(
    { status: 200, headers: [['content-type', 'text/plain']], url: 'https://example.com/echo' },
    enc.encode('ok'),
  )
try {
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd, args, options) => {
        invocations.push({ cmd, args, options })
        return cmd === 'pf_abort' ? undefined : okFrame()
      },
    },
  }
  const native = await resolveFetch(true)
  const parseMeta = (options) => {
    const b64 = options?.headers?.['x-pf-fetch-meta']
    if (typeof b64 !== 'string' || typeof Buffer === 'undefined') return null
    try {
      return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))
    } catch {
      return null
    }
  }

  // a) Uint8Array 请求体 → raw payload，元数据在请求头
  invocations.length = 0
  const bytes = new Uint8Array([1, 2, 3, 250])
  const res = await native('https://example.com/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-trace': 't1' },
    body: bytes,
  })
  const rawCall = invocations[0]
  const rawMeta = parseMeta(rawCall?.options)
  check(
    'Uint8Array 请求体走 raw invoke（args 为原始字节，不再 base64 字符串）',
    rawCall?.cmd === 'pf_fetch' &&
      rawCall?.args instanceof Uint8Array &&
      rawCall.args.length === bytes.length &&
      rawCall.args.every((b, i) => b === bytes[i]),
    `cmd=${rawCall?.cmd} type=${Object.prototype.toString.call(rawCall?.args)}`,
  )
  check(
    '元数据经 x-pf-fetch-meta 请求头携带（方法/URL/请求头/requestId，不含 body）',
    rawMeta?.method === 'POST' &&
      rawMeta?.url === 'https://example.com/upload' &&
      JSON.stringify(rawMeta?.headers) ===
        JSON.stringify([
          ['content-type', 'application/octet-stream'],
          ['x-trace', 't1'],
        ]) &&
      typeof rawMeta?.requestId === 'string' &&
      rawMeta.requestId.startsWith('pf_') &&
      !('body' in (rawMeta ?? {})),
    JSON.stringify(rawMeta),
  )
  check(
    'raw invoke 响应帧正常解出（new Response 拿到状态与正文）',
    res?.status === 200 && (await res.text()) === 'ok',
    `status=${res?.status}`,
  )

  // b) string / ArrayBuffer 请求体同样走 raw 路径，且中文 UTF-8 编码正确
  invocations.length = 0
  await native('https://example.com/s', { method: 'PUT', body: 'héllo' })
  const strCall = invocations[0]
  const strMeta = parseMeta(strCall?.options)
  check(
    'string 请求体 → UTF-8 原始字节 raw invoke',
    strCall?.args instanceof Uint8Array &&
      new TextDecoder().decode(strCall.args) === 'héllo' &&
      strMeta?.method === 'PUT' &&
      strMeta?.url === 'https://example.com/s',
    JSON.stringify(strMeta),
  )

  invocations.length = 0
  const buf = new Uint8Array([9, 8, 7]).buffer
  await native('https://example.com/b', { method: 'POST', body: buf })
  const bufCall = invocations[0]
  check(
    'ArrayBuffer 请求体 → raw invoke 字节一致',
    bufCall?.args instanceof Uint8Array && bufCall.args.length === 3 && bufCall.args[0] === 9 && bufCall.args[2] === 7,
    `type=${Object.prototype.toString.call(bufCall?.args)}`,
  )

  // c) authRefs / authUsername 随元数据头一起传给 Rust（前端不接触明文，仅引用）
  invocations.length = 0
  await native('https://example.com/auth', {
    method: 'POST',
    body: 'x',
    authRefs: ['ref-1'],
    authUsername: 'alice',
  })
  const authMeta = parseMeta(invocations[0]?.options)
  check(
    'authRefs/authUsername 随元数据头传给 Rust（不进入请求体）',
    JSON.stringify(authMeta?.authRefs) === JSON.stringify(['ref-1']) &&
      authMeta?.authUsername === 'alice' &&
      invocations[0]?.args instanceof Uint8Array,
    JSON.stringify(authMeta),
  )

  // d) 无请求体：保持旧 JSON 参数形态（body: null）
  invocations.length = 0
  await native('https://example.com/list', { method: 'GET', headers: { Depth: '1' } })
  const noBodyCall = invocations[0]
  check(
    '无请求体保持旧 JSON 形态（args 对象 + body:null，无 options）',
    noBodyCall?.cmd === 'pf_fetch' &&
      noBodyCall?.args &&
      !(noBodyCall.args instanceof Uint8Array) &&
      noBodyCall.args.method === 'GET' &&
      noBodyCall.args.url === 'https://example.com/list' &&
      noBodyCall.args.body === null &&
      typeof noBodyCall.args.requestId === 'string' &&
      noBodyCall.options === undefined,
    JSON.stringify(noBodyCall?.args),
  )

  // e) 元数据超限（16KB）回退旧 JSON 形态：base64 请求体 + args 对象
  invocations.length = 0
  await native('https://example.com/huge-meta', {
    method: 'POST',
    headers: { 'x-pad': 'a'.repeat(17 * 1024) },
    body: 'hi',
  })
  const fallbackCall = invocations[0]
  check(
    '元数据超限回退旧 JSON 形态（body 为 base64 字符串，无 raw options）',
    fallbackCall?.args &&
      !(fallbackCall.args instanceof Uint8Array) &&
      fallbackCall.args.body === Buffer.from('hi', 'utf8').toString('base64') &&
      fallbackCall.args.method === 'POST' &&
      fallbackCall.options === undefined,
    `body=${String(fallbackCall?.args?.body).slice(0, 24)}`,
  )
} catch (e) {
  check('原始字节请求体断言未抛异常', false, String(e))
} finally {
  if (origWindow === undefined) delete globalThis.window
  else globalThis.window = origWindow
}

summary()
