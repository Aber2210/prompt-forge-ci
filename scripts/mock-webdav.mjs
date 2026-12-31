/**
 * 最小 WebDAV 测试服务器（仅用于端到端验证，不是产品代码）
 *
 * 实现 PROPFIND / GET / PUT / MKCOL / DELETE / MOVE，数据落在本地磁盘目录。
 * 环境变量：
 *   PORT     默认 8899
 *   NO_CORS  设为 1 时不返回 CORS 头（模拟坚果云这类不开放 CORS 的服务）
 *   PF_DAV_USER/PF_DAV_PASS  Basic 认证凭据，默认 test / test（避免与系统 USER 环境变量冲突）
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const PORT = Number(process.env.PORT || 8899)
const ROOT = process.env.ROOT || path.join(process.cwd(), '.tmp-webdav')
const NO_CORS = process.env.NO_CORS === '1'
// 不用通用 USER/PASS：CI runner 上 USER 常被系统设为 runner，会与测试凭据冲突
const USER = process.env.PF_DAV_USER || 'test'
const PASS = process.env.PF_DAV_PASS || 'test'
const PREFIX = '/dav'

fs.mkdirSync(ROOT, { recursive: true })

// ETag 稳定性（QA-13）：不能用 size-mtimeMs，因为 Windows NTFS 写后 mtimeMs 会延迟刷新，
// 导致 PUT 刚返回的 ETag 在下一次 statSync 时已变化，正确的 If-Match 反被误判 412。
// 这里为每个文件路径缓存强 ETag（首次读取按内容 md5 计算，后续只有服务端 PUT/MOVE/DELETE 才变更/失效），
// 不依赖 mtimeMs 与 size 的时间刷新，同一文件未发生写入时 ETag 恒定。
const etagCache = new Map()
const cacheKeyOf = (fsPath) => path.resolve(fsPath)
const contentMd5 = (fsPath) => crypto.createHash('md5').update(fs.readFileSync(fsPath)).digest('hex')

function etagForFile(fsPath) {
  const key = cacheKeyOf(fsPath)
  const cached = etagCache.get(key)
  if (cached) return cached
  if (etagCache.size >= 50000) etagCache.clear()
  const etag = contentMd5(fsPath)
  etagCache.set(key, etag)
  return etag
}

function setFileEtag(fsPath, body) {
  const key = cacheKeyOf(fsPath)
  if (etagCache.size >= 50000) etagCache.clear()
  // 内容 md5 为基础强 ETag；同内容重写时也允许变化由 writeSeq 保证单调，避免「覆盖成功但 ETag 未变」误判
  const etag = crypto.createHash('md5').update(body).update(`#${++etagWriteSeq}`).digest('hex')
  etagCache.set(key, etag)
  return etag
}

let etagWriteSeq = 0

function invalidateEtagTree(fsPath) {
  const prefix = cacheKeyOf(fsPath) + path.sep
  for (const k of etagCache.keys()) {
    if (k === cacheKeyOf(fsPath) || k.startsWith(prefix)) etagCache.delete(k)
  }
}

function moveEtagTree(srcPath, destPath) {
  const srcKey = cacheKeyOf(srcPath)
  const destKey = cacheKeyOf(destPath)
  const entries = []
  for (const [k, v] of etagCache.entries()) {
    if (k === srcKey || k.startsWith(srcKey + path.sep)) {
      entries.push([k, v])
      etagCache.delete(k)
    }
  }
  invalidateEtagTree(destPath)
  for (const [k, v] of entries) {
    etagCache.set(destKey + k.slice(srcKey.length), v)
  }
}

const toFs = (urlPath) => {
  let p = decodeURIComponent(urlPath)
  if (p.startsWith(PREFIX)) p = p.slice(PREFIX.length)
  p = p.replace(/^\/+/, '')
  const full = path.resolve(ROOT, p)
  // resolve + relative 判定：单用 startsWith(ROOT) 会被 '../xx' 兄弟目录绕过
  const rel = path.relative(ROOT, full)
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('越界路径')
  return full
}
const toHref = (urlPath) =>
  `${PREFIX}${urlPath.startsWith('/') ? urlPath : `/${urlPath}`}`.replace(/\/$/, (m, i, s) =>
    s.length > PREFIX.length + 1 ? '' : m,
  )

const xmlEscape = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

function entryXml(fsPath, href) {
  const st = fs.existsSync(fsPath) ? fs.statSync(fsPath) : null
  const isDir = st ? st.isDirectory() : true
  const name = path.basename(fsPath) || '/'
  const etag = st && !isDir ? etagForFile(fsPath) : ''
  return `<D:response>
  <D:href>${xmlEscape(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:displayname>${xmlEscape(name)}</D:displayname>
      <D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype>
      ${isDir ? '' : `<D:getcontentlength>${st.size}</D:getcontentlength>`}
      <D:getlastmodified>${st ? st.mtime.toUTCString() : new Date().toUTCString()}</D:getlastmodified>
      ${etag ? `<D:getetag>"${etag}"</D:getetag>` : ''}
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`
}

const cors = (req, res) => {
  if (NO_CORS) return
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, DELETE, HEAD, OPTIONS, PROPFIND, MKCOL, MOVE')
  res.setHeader(
    'Access-Control-Allow-Headers',
    req.headers['access-control-request-headers'] ||
      'Authorization, Content-Type, Depth, Destination, Overwrite, If-Match',
  )
  res.setHeader('Access-Control-Expose-Headers', '*')
}

function send(res, code, body = '', headers = {}) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', ...headers })
  res.end(body)
}

const server = http.createServer((req, res) => {
  cors(req, res)
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  // Basic 认证
  const auth = req.headers.authorization
  if (auth) {
    const [scheme, b64] = auth.split(' ')
    if (scheme === 'Basic') {
      const [u, p] = Buffer.from(b64, 'base64').toString('utf-8').split(':')
      if (u !== USER || p !== PASS) return send(res, 401, 'Unauthorized')
    }
  } else if (req.method !== 'OPTIONS') {
    return send(res, 401, 'Unauthorized', { 'WWW-Authenticate': 'Basic realm="webdav"' })
  }

  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const fsPath = toFs(url.pathname)

  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    try {
      switch (req.method) {
        case 'PROPFIND': {
          const depth = req.headers.depth === '0' ? 0 : 1
          if (!fs.existsSync(fsPath)) return send(res, 404, 'Not Found')
          let xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n`
          xml += entryXml(fsPath, url.pathname.replace(/\/$/, '') || '/')
          if (depth === 1 && fs.statSync(fsPath).isDirectory()) {
            for (const name of fs.readdirSync(fsPath)) {
              const child = path.join(fsPath, name)
              xml += entryXml(child, `${url.pathname.replace(/\/$/, '')}/${name}`)
            }
          }
          xml += `</D:multistatus>`
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' })
          res.end(xml)
          return
        }
        case 'GET': {
          if (!fs.existsSync(fsPath) || fs.statSync(fsPath).isDirectory()) return send(res, 404, 'Not Found')
          const st = fs.statSync(fsPath)
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': st.size,
            ETag: `"${etagForFile(fsPath)}"`,
          })
          fs.createReadStream(fsPath).pipe(res)
          return
        }
        case 'PUT': {
          fs.mkdirSync(path.dirname(fsPath), { recursive: true })
          const existed = fs.existsSync(fsPath) && fs.statSync(fsPath).isFile()
          const currentEtag = () => etagForFile(fsPath)
          // If-Match：资源不存在或 ETag 不匹配 → 412（符合 RFC 7232 条件请求语义）
          if (req.headers['if-match']) {
            if (!existed) return send(res, 412, 'Precondition Failed')
            const want = String(req.headers['if-match']).replace(/"/g, '').trim()
            if (want !== '*' && want !== currentEtag()) return send(res, 412, 'Precondition Failed')
          }
          // If-None-Match：已存在且命中（或 *）→ 412，用于「仅不存在时创建」
          if (req.headers['if-none-match'] && existed) {
            const tag = String(req.headers['if-none-match']).replace(/"/g, '').trim()
            if (tag === '*' || tag === currentEtag()) return send(res, 412, 'Precondition Failed')
          }
          fs.writeFileSync(fsPath, body)
          const newEtag = setFileEtag(fsPath, body)
          res.writeHead(201, { ETag: `"${newEtag}"` })
          res.end()
          return
        }
        case 'MKCOL': {
          if (fs.existsSync(fsPath)) return send(res, 405, 'Already exists')
          fs.mkdirSync(fsPath, { recursive: true })
          return send(res, 201)
        }
        case 'DELETE': {
          if (!fs.existsSync(fsPath)) return send(res, 404, 'Not Found')
          fs.rmSync(fsPath, { recursive: true, force: true })
          invalidateEtagTree(fsPath)
          return send(res, 204)
        }
        case 'MOVE': {
          const dest = req.headers.destination
          if (!dest) return send(res, 400, 'Missing Destination')
          const destPath = toFs(new URL(dest, `http://127.0.0.1:${PORT}`).pathname)
          if (!fs.existsSync(fsPath)) return send(res, 404, 'Not Found')
          fs.mkdirSync(path.dirname(destPath), { recursive: true })
          fs.renameSync(fsPath, destPath)
          moveEtagTree(fsPath, destPath)
          return send(res, 201)
        }
        default:
          return send(res, 405, `Method ${req.method} not allowed`)
      }
    } catch (e) {
      send(res, 500, String(e.message))
    }
  })
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock webdav: http://127.0.0.1:${PORT}${PREFIX}/  root=${ROOT}  cors=${!NO_CORS}`)
})
