/**
 * PromptForge · WebDAV 本地 CORS 代理
 *
 * 浏览器出于同源策略会拦截跨域的 WebDAV 请求（PROPFIND / PUT / MKCOL / MOVE …），
 * 而绝大多数公共网盘（坚果云、Yandex 等）不返回 CORS 响应头，导致前端无法直连。
 * 这个脚本在本机起一个最小转发代理：补上 CORS 头，把请求原样转发给你的网盘。
 *
 * 安全设计：
 *   - 只监听 127.0.0.1，外部机器访问不到（HOST 改成 0.0.0.0 时强制要求鉴权或白名单）
 *   - 不记录、不缓存任何请求体；凭据由浏览器提供并原样转发
 *   - 默认拒绝转发到环回 / 私网 / 链路本地地址（防本机开放代理被任意网页利用来
 *     读写本机与内网服务）；NAS 等内网 WebDAV 场景用 ALLOW_PRIVATE=1 显式放开
 *   - 可用 ALLOW_HOSTS 限制只允许转发到指定域名
 *   - 可用 PF_TOKEN=随机串 开启令牌鉴权（前端把代理地址填成
 *     http://127.0.0.1:8787?token=随机串 即可，WebDAV 配置的「代理地址」栏原样携带）
 *
 * 用法：
 *   node scripts/webdav-proxy.mjs
 *   PORT=9000 ALLOW_HOSTS=dav.jianguoyun.com node scripts/webdav-proxy.mjs
 *   PF_TOKEN=$(openssl rand -hex 16) node scripts/webdav-proxy.mjs   # 开启鉴权
 *   ALLOW_PRIVATE=1 node scripts/webdav-proxy.mjs                    # 允许内网 NAS
 *
 * 然后在应用「设置 → WebDAV 同步 → 连接模式」选「本地代理」，地址填 http://127.0.0.1:8787
 */
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import dns from 'node:dns'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = Number(process.env.PORT || 8787)
const HOST = process.env.HOST || '127.0.0.1'
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1'
const PF_TOKEN = (process.env.PF_TOKEN || '').trim()
const UPSTREAM_TIMEOUT_MS = Math.max(200, Number(process.env.WEBDAV_PROXY_TIMEOUT_MS) || 120_000)
const ALLOW_HOSTS = (process.env.ALLOW_HOSTS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean)

// 绑到非环回地址等于把代理暴露给整个局域网：没有鉴权/白名单时拒绝启动
if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
  if (!PF_TOKEN && !ALLOW_HOSTS.length) {
    console.error('')
    console.error(`  拒绝启动：HOST=${HOST} 会把代理暴露到网络，必须同时配置 PF_TOKEN 或 ALLOW_HOSTS。`)
    console.error('  （或改回默认的 HOST=127.0.0.1）')
    console.error('')
    process.exit(1)
  }
  console.warn(`  ⚠ HOST=${HOST}：代理可被局域网访问，请确认已配置鉴权/白名单。`)
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
])

/** IPv4-mapped / IPv4-translated IPv6 → IPv4（只匹配映射前缀，避免把「某组恰为 ffff」的全局 IPv6 误判） */
function ipv4FromMapped(ip) {
  const h = ip.toLowerCase()
  let tail
  if (h.startsWith('::ffff:')) tail = h.slice('::ffff:'.length)
  else if (h.startsWith('0:0:0:0:0:ffff:')) tail = h.slice('0:0:0:0:0:ffff:'.length)
  else return null
  // dotted（含 translated 的 0: 前缀）
  const dotted = /^(?:0:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(tail)
  if (dotted) return dotted[1]
  // hex（含 translated 的 0: 前缀）
  const hex = /^(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
  if (hex) {
    const n1 = parseInt(hex[1], 16)
    const n2 = parseInt(hex[2], 16)
    return `${n1 >> 8}.${n1 & 0xff}.${n2 >> 8}.${n2 & 0xff}`
  }
  return null
}

/** 环回 / 私网 / 链路本地 IP 判定：默认不转发，防止任意网页借道读写本机与内网 */
function isPrivateIp(ip) {
  // IPv4-mapped / IPv4-translated IPv6 先归一到 IPv4 再判
  const mapped = ipv4FromMapped(ip)
  if (mapped) return isPrivateIp(mapped)
  if (ip.includes(':')) {
    const h = ip.toLowerCase()
    if (h === '::1' || h === '::') return true
    const first = h.split(':')[0]
    const seg0 = first ? parseInt(first, 16) : 0
    if (Number.isFinite(seg0) && seg0 >= 0 && seg0 <= 0xffff) {
      if ((seg0 & 0xfe00) === 0xfc00) return true // fc00::/7 唯一本地
      if ((seg0 & 0xffc0) === 0xfe80) return true // fe80::/10 链路本地
      if ((seg0 & 0xff00) === 0xff00) return true // ff00::/8 组播
    }
    return false
  }
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  const c = Number(m[3])
  if (a === 0 || a === 10 || a === 127) return true // 未指定 / 私网 / 环回
  if (a === 172 && b >= 16 && b <= 31) return true // 私网
  if (a === 192 && b === 168) return true // 私网
  if (a === 169 && b === 254) return true // 链路本地（云元数据）
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64/10（含 100.100.100.200）
  if (a === 198 && (b === 18 || b === 19)) return true // 基准测试 198.18/15
  if (a === 192 && b === 0 && c === 0) return true // IETF 协议分配 192.0.0.0/24（M-095 精确 /24）
  if (a >= 224) return true // 组播 224/4 + 保留 + 广播
  return false
}

/** hostname 直判（IP 字面量 / localhost 等），不含 DNS 解析 */
function isPrivateHostLiteral(hostname) {
  const h = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true
  if (h === '::1' || h === '0.0.0.0' || h === '::') return true
  return isPrivateIp(h)
}

/** DNS 解析 hostname 并校验每个解析到的地址；解析失败直接拒绝（fail-closed） */
function resolveTarget(hostname) {
  // IP 字面量直接返回，不做 DNS
  if (isPrivateIp(hostname) || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname))
    return Promise.resolve([{ address: hostname, family: 4 }])
  return new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true }, (err, addrs) => {
      // 解析失败不能回退成主机名：isPrivateIp 对主机名恒为 false，
      // 等于把「无法解析」当成「公网」，DNS 故障/污染时直接放行任意目标。
      if (err || !addrs || !addrs.length) {
        reject(new Error(`DNS 解析失败：${hostname}（${err ? err.code || err.message : '无结果'}）`))
        return
      }
      resolve(addrs.map((a) => ({ address: a.address, family: a.family })))
    })
  })
}

function applyCors(req, res) {
  const origin = req.headers.origin
  // 只有本机页面或非浏览器调用（无 Origin）放行；Origin: null（沙箱 iframe/file/data:）不视为可信本机
  const isLocalOrigin = !origin || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)
  let allowed = false
  // 反射任意 Origin 等于让任何网页都能读走转发响应。
  // 没开 PF_TOKEN 时只放行本机/空来源（file://）；开了鉴权则放行任意来源——
  // 持有 token 的调用方已经证明了身份
  if (PF_TOKEN) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*')
    allowed = true
  } else if (isLocalOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*')
    allowed = true
  } else {
    // 不给 CORS 头 = 浏览器自己会拦下跨域读；但转发仍会发生在服务端，
    // 所以调用方还必须显式拒绝（见下方 403），否则恶意页面可以盲写 WebDAV。
    res.setHeader('Access-Control-Allow-Origin', 'null')
  }
  res.setHeader(
    'Access-Control-Allow-Methods',
    'GET, PUT, POST, DELETE, HEAD, OPTIONS, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK',
  )
  // 固定允许的请求头清单，不再回显调用方的 Access-Control-Request-Headers
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Depth, Destination, Overwrite, If-Match, If-None-Match, X-PF-Target, X-PF-Token',
  )
  res.setHeader('Access-Control-Expose-Headers', 'ETag, DAV, Content-Length, Last-Modified')
  res.setHeader('Access-Control-Max-Age', '86400')
  return allowed
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url ?? '/', `http://${HOST}:${PORT}`)

  if (PF_TOKEN) {
    const got = String(u.searchParams.get('token') ?? req.headers['x-pf-token'] ?? '')
    const ok = got.length === PF_TOKEN.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(PF_TOKEN))
    if (!ok) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('代理已开启令牌鉴权：请在代理地址后加 ?token=…（启动日志里的 PF_TOKEN）')
      return
    }
    // token 从转发参数里剥掉，不送给目标服务器
    u.searchParams.delete('token')
  }

  const originAllowed = applyCors(req, res)

  // 预检
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  // 非本机来源且未开令牌：直接拒绝转发。
  // 只靠「不回 CORS 头」不够——浏览器照样会把 PUT/DELETE 发出去，只是读不到响应，
  // 对 WebDAV 这种有副作用的接口等于允许盲写。
  if (!originAllowed) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('来源未被允许：跨站调用代理需以 PF_TOKEN 启动并在请求中携带令牌')
    return
  }

  const raw = u.searchParams.get('target') || req.headers['x-pf-target']

  if (!raw) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('缺少目标地址：请用 ?target=<完整 URL> 或 X-PF-Target 请求头指定')
    return
  }

  let target
  try {
    target = new URL(raw)
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(`目标地址不合法：${raw}`)
    return
  }

  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('只允许转发到 http / https')
    return
  }

  if (ALLOW_HOSTS.length && !ALLOW_HOSTS.includes(target.hostname.toLowerCase())) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(`该域名不在白名单内：${target.hostname}（启动时代 ALLOW_HOSTS=域名 可放开）`)
    return
  }

  // 私网/环回拦截：先字面量直判（IP / localhost），再做 DNS 解析逐 IP 校验，
  // 并把「校验过的 IP」用于连接（携带原始 Host/SNI），削弱 DNS 重绑定
  let connectAddr = target.hostname
  if (!ALLOW_PRIVATE) {
    if (isPrivateHostLiteral(target.hostname)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`默认拒绝转发到环回/私网地址：${target.hostname}（内网 NAS 场景请用 ALLOW_PRIVATE=1 启动）`)
      return
    }
    let addrs
    try {
      addrs = await resolveTarget(target.hostname)
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(e instanceof Error ? e.message : String(e))
      return
    }
    if (addrs.some((a) => isPrivateIp(a.address))) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(
        `默认拒绝转发到环回/私网地址：${target.hostname} 解析到 ${addrs.map((a) => a.address).join(', ')}（内网 NAS 场景请用 ALLOW_PRIVATE=1 启动）`,
      )
      return
    }
    connectAddr = addrs[0].address
  }

  // 复制请求头（去掉逐跳头与内部头）
  const headers = {}
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase()
    if (HOP_BY_HOP.has(lk) || lk === 'x-pf-target' || lk === 'x-pf-token') continue
    headers[k] = v
  }
  // 用解析出的 IP 连接，但 Host 头仍用原始 host（虚拟主机 / 反代依赖）
  if (!headers['host']) headers['host'] = target.host

  const mod = target.protocol === 'https:' ? https : http
  let clientGone = false
  let upStreamRes = null

  const abortUpstream = (reason) => {
    if (clientGone) return
    clientGone = true
    try {
      req.unpipe(upstream)
    } catch {
      /* ignore */
    }
    if (upStreamRes) {
      try {
        upStreamRes.destroy()
      } catch {
        /* ignore */
      }
    }
    upstream.destroy(reason instanceof Error ? reason : new Error(String(reason || 'client closed')))
  }

  const upstream = mod.request(
    {
      hostname: connectAddr,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers,
      servername: target.hostname,
    },
    (up) => {
      upStreamRes = up
      // 响应到达前客户端已断开：立即销毁上游响应流，不向已关闭 socket 写头
      if (clientGone || res.destroyed || res.writableEnded) {
        try {
          up.destroy()
        } catch {
          /* ignore */
        }
        return
      }
      const out = {}
      for (const [k, v] of Object.entries(up.headers ?? {})) {
        if (HOP_BY_HOP.has(k.toLowerCase())) continue
        out[k] = v
      }
      res.writeHead(up.statusCode ?? 502, out)
      up.pipe(res)
      up.on('error', () => {
        if (!res.writableEnded && !res.destroyed) res.destroy()
      })
      // 只打印 origin + pathname，剥离 userinfo 与查询串，避免令牌进入终端回滚缓冲
      const safeTarget = `${target.origin}${target.pathname}`
      console.log(`  ${String(up.statusCode).padEnd(4)} ${req.method.padEnd(8)} ${safeTarget}`)
    },
  )

  // 上游空闲/半开悬挂超时：销毁 upstream 连接触发 error 回 502（M-022）
  upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    upstream.destroy(new Error(`上游 WebDAV 响应超时（>${UPSTREAM_TIMEOUT_MS}ms）`))
  })

  upstream.on('error', (err) => {
    if (res.writableEnded || res.destroyed) return
    if (res.headersSent) {
      res.end()
      return
    }
    if (clientGone) return
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
    // 与成功日志同口径：剥离 userinfo 与查询串（?token= / DAV 凭据），避免进入终端/错误响应
    const safeTarget = `${target.origin}${target.pathname}`
    res.end(`转发失败：${err.message}\n目标：${safeTarget}`)
    console.error(`  ERR  ${req.method.padEnd(8)} ${safeTarget} → ${err.message}`)
  })

  // 客户端提前断开（请求中止、上传未完成断开或响应未完成关闭）→ 主动中止上游连接，不残留句柄（M-022）
  res.on('close', () => {
    if (!res.writableEnded) abortUpstream(new Error('客户端提前关闭连接'))
  })
  req.on('aborted', () => abortUpstream(new Error('客户端中止请求')))
  req.on('close', () => {
    if (!req.complete) abortUpstream(new Error('客户端请求体未完整即断开'))
  })
  if (req.aborted || res.destroyed) {
    abortUpstream(new Error('客户端已断开'))
    return
  }

  req.pipe(upstream)
})

// 仅在作为脚本直接执行时监听端口；被测试 import 时只导出纯判定函数、不占用监听端口
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  server.listen(PORT, HOST, () => {
    console.log('')
    console.log('  PromptForge WebDAV 本地代理已启动')
    console.log(`  监听    http://${HOST}:${PORT}`)
    console.log(
      `  白名单  ${ALLOW_HOSTS.length ? ALLOW_HOSTS.join(', ') : '（未设置；可用 ALLOW_HOSTS 环境变量限制）'}`,
    )
    console.log(`  私网    ${ALLOW_PRIVATE ? '允许（ALLOW_PRIVATE=1）' : '默认拒绝（内网 NAS 请 ALLOW_PRIVATE=1）'}`)
    if (PF_TOKEN) {
      console.log(`  鉴权    已开启。前端「代理地址」请填：http://${HOST}:${PORT}?token=${PF_TOKEN}`)
    } else {
      console.log('  鉴权    未开启（建议用 PF_TOKEN=随机串 启动）')
    }
    console.log('')
    console.log('  在应用里：设置 → WebDAV 同步 → 连接模式选「本地代理」')
    console.log('  Ctrl+C 退出')
    console.log('')
  })

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      server.close(() => process.exit(0))
    })
  }
}

export { isPrivateIp, isPrivateHostLiteral }
