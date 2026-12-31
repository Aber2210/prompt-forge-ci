import type { DavEntry, WebdavConfig } from './types.ts'
import {
  allowPrivateForHost,
  getAllowPrivate,
  HAS_NATIVE_HTTP,
  httpFetch,
  readBodyLimited,
  shouldUseProxy,
} from './http.ts'
import { boolOr, isPlainHttpUrl, numOr } from './utils.ts'
import { parseCustomHeaders } from './headers.ts'
import { MAX_SYNC_BODY_BYTES } from './limits.ts'
import { HAS_SECRET_VAULT, WEBDAV_HEADERS_REF, WEBDAV_PASSWORD_REF } from './secret-vault.ts'

/* ------------------------------------------------------------------ *
 * WebDAV 客户端（支持 Basic Auth / 自定义头 / CORS 代理）
 * 支持：PROPFIND / GET / PUT / DELETE / MKCOL / MOVE
 *
 * 桌面端下请求由 Rust 侧发出（src/lib/http.ts），不受 CORS 限制，
 * 本地转发代理会自动跳过。
 * ------------------------------------------------------------------ */

export class WebdavError extends Error {
  status: number
  /** 机器可读错误码：UI 按 code 分支，避免依赖中文文案正则匹配（如 UNSIGNED_BUNDLE） */
  code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
    this.name = 'WebdavError'
  }
}

const DEFAULT_CONFIG: WebdavConfig = {
  url: '',
  remoteDir: 'PromptForge',
  username: '',
  password: '',
  mode: 'direct',
  proxyUrl: 'http://127.0.0.1:8787',
  auto: false,
  intervalMin: 30,
  rotateBackups: true,
  keepBackups: 10,
}

export function normalizeConfig(c?: Partial<WebdavConfig> | null): WebdavConfig {
  const raw = c ?? {}
  // 字段级清洗而非 spread：坏值（字符串 intervalMin、越界 mode）不能盖掉默认值
  return {
    url: typeof raw.url === 'string' ? raw.url : DEFAULT_CONFIG.url,
    remoteDir: typeof raw.remoteDir === 'string' ? raw.remoteDir : DEFAULT_CONFIG.remoteDir,
    username: typeof raw.username === 'string' ? raw.username : DEFAULT_CONFIG.username,
    password: typeof raw.password === 'string' ? raw.password : DEFAULT_CONFIG.password,
    mode: raw.mode === 'proxy' ? 'proxy' : 'direct',
    proxyUrl: typeof raw.proxyUrl === 'string' && raw.proxyUrl ? raw.proxyUrl : DEFAULT_CONFIG.proxyUrl,
    headers: typeof raw.headers === 'string' ? raw.headers : undefined,
    hasPassword: raw.hasPassword === true,
    hasHeaders: raw.hasHeaders === true,
    hasPassphrase: raw.hasPassphrase === true,
    auto: boolOr(raw.auto, DEFAULT_CONFIG.auto),
    intervalMin: numOr(raw.intervalMin, DEFAULT_CONFIG.intervalMin, 1),
    rotateBackups: boolOr(raw.rotateBackups, DEFAULT_CONFIG.rotateBackups),
    keepBackups: numOr(raw.keepBackups, DEFAULT_CONFIG.keepBackups, 0),
    passphrase: typeof raw.passphrase === 'string' ? raw.passphrase : undefined,
    allowBulkDelete: boolOr(raw.allowBulkDelete, false),
  }
}

/**
 * 拼接远端地址：base + remoteDir + name
 * 约定：所有对外接口的 path 参数都是「相对于 remoteDir」的相对路径，
 * 由这里统一补上 remoteDir，调用方不要重复拼接。
 */
export function hasPlainHttpWebdavTransport(cfg: { url: string; mode?: string; proxyUrl?: string }): boolean {
  if (isPlainHttpUrl(cfg.url)) return true
  return cfg.mode === 'proxy' && isPlainHttpUrl((cfg.proxyUrl ?? '').trim())
}

function encodePathSegments(raw: string, label: string): string {
  return raw
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => {
      if (seg === '..') throw new WebdavError(0, `${label} 不能包含 .. 路径段`)
      return encodeURIComponent(seg)
    })
    .join('/')
}

export function buildUrl(cfg: WebdavConfig, name = ''): string {
  let base = cfg.url.trim()
  if (!base) throw new WebdavError(0, '还没有配置 WebDAV 服务器地址')
  if (!/^https?:\/\//i.test(base)) base = `https://${base}`
  if (!base.endsWith('/')) base += '/'

  const dir = encodePathSegments(cfg.remoteDir ?? '', 'remoteDir')
  const rel = name ? encodePathSegments(String(name), '路径') : ''
  let full = dir ? `${base}${dir}/` : base
  if (rel) full += rel
  return full
}

/** 如果走本地 CORS 代理，把目标地址包进代理请求。桌面端不需要，直接放行。 */
function proxyWrap(target: string, cfg: WebdavConfig): string {
  if (!shouldUseProxy(cfg.mode)) return target
  const p = (cfg.proxyUrl || '').replace(/\/+$/, '')
  if (!p) return target
  // 用 URL API 拼：proxyUrl 里自带的查询参数（如代理鉴权 token）必须保留
  try {
    const u = new URL(p)
    u.searchParams.set('target', target)
    return u.toString()
  } catch {
    return `${p}/?target=${encodeURIComponent(target)}`
  }
}

function setHeader(h: Record<string, string>, name: string, value: string) {
  const lower = name.toLowerCase()
  for (const k of Object.keys(h)) if (k.toLowerCase() === lower) delete h[k]
  h[name] = value
}

function authHeader(cfg: WebdavConfig): Record<string, string> {
  const h: Record<string, string> = {}
  if (cfg.username || cfg.password) {
    const raw = `${cfg.username}:${cfg.password}`
    // 支持中文用户名/密码：UTF-8 字节转二进制串再 btoa（unescape 是废弃 API）
    const bytes = new TextEncoder().encode(raw)
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    const b64 = btoa(bin)
    setHeader(h, 'Authorization', `Basic ${b64}`)
  }
  if (cfg.headers?.trim()) {
    let extra: Record<string, string>
    try {
      extra = parseCustomHeaders(cfg.headers)
    } catch (e) {
      throw new WebdavError(0, (e as Error)?.message || '自定义请求头不是合法 JSON')
    }
    // 同名头按大小写不敏感覆盖，避免出现重复 Authorization 头
    for (const [k, v] of Object.entries(extra)) setHeader(h, k, v)
  }
  return h
}

export interface WebdavAuthPlan {
  /** 浏览器路径：前端自行构造的认证/自定义请求头 */
  headers: Record<string, string>
  /** 桌面安全凭据库路径：交给 pf_fetch 在 Rust 内按主机注入的引用 */
  authRefs: string[]
  /** Basic Auth 用户名（密码由 Rust 侧从凭据库解封） */
  authUsername?: string
}

/**
 * 认证头决策（可测纯函数）：
 * - 浏览器 / 非 Windows：保持原有行为，前端构造 Basic Auth 与自定义头；
 * - Tauri + Windows 安全凭据库：不向请求添加 Authorization/自定义头，只传凭据引用，
 *   由 Rust `pf_fetch` 按绑定来源注入（前端拿不到、也不发送已存明文）。
 * 显式传入的 opts.headers（非 WebDAV 直接调用）仍由 request 合并，不受影响。
 */
export function planWebdavAuth(cfg: WebdavConfig, useVault: boolean = HAS_SECRET_VAULT): WebdavAuthPlan {
  if (Array.isArray(cfg.transientAuthRefs)) {
    // 仅测试连接草稿注入的临时凭据引用：由 Rust 按各引用自身绑定来源校验注入，前端不带明文头
    return { headers: {}, authRefs: [...new Set(cfg.transientAuthRefs)], authUsername: cfg.username || undefined }
  }
  if (!useVault) return { headers: authHeader(cfg), authRefs: [], authUsername: undefined }
  const authRefs: string[] = []
  if (cfg.hasPassword) authRefs.push(WEBDAV_PASSWORD_REF)
  if (cfg.hasHeaders) authRefs.push(WEBDAV_HEADERS_REF)
  return { headers: {}, authRefs, authUsername: cfg.username || undefined }
}

interface ReqOpts {
  body?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

async function request(method: string, url: string, cfg: WebdavConfig, opts: ReqOpts = {}): Promise<Response> {
  // 桌面端按主机放行私网（M-2 进阶）：用户允许私网 WebDAV 时，把本次目标主机登记进
  // 白名单，Rust 侧 pf_fetch 只对「该 WebDAV 主机」放行私网，云端源导入不受影响。
  if (getAllowPrivate()) {
    // await：白名单在 Rust 侧，必须等登记落地再发请求，否则会被按未登记拦截
    try {
      await allowPrivateForHost(new URL(url).href)
    } catch {
      /* 忽略非法地址 */
    }
  }
  // 请求头在 try 外构造：自定义头 JSON 非法/认证头归一错误必须按配置错误抛出，
  // 不能被下面的网络错误兜底吞成「网络请求失败」
  const auth = planWebdavAuth(cfg)
  const headers = auth.headers
  for (const [k, v] of Object.entries(opts.headers ?? {})) setHeader(headers, k, v)
  const timeout = AbortSignal.timeout(120_000)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
  let res: Response
  try {
    res = await httpFetch(proxyWrap(url, cfg), {
      method,
      headers,
      body: opts.body,
      signal,
      credentials: 'omit',
      ...(auth.authRefs.length ? { authRefs: auth.authRefs } : {}),
      ...(auth.authUsername ? { authUsername: auth.authUsername } : {}),
    })
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e
    if ((e as Error).name === 'TimeoutError') throw new WebdavError(0, '请求超时（120s）：请检查网络或服务器响应')
    // 凭据库错误（未找到/无法解密/绑定来源不匹配）保留原文，避免被泛化成网络错误
    const msg = typeof e === 'string' ? e : ((e as Error)?.message ?? '')
    if (HAS_NATIVE_HTTP && msg.includes('凭据')) throw new WebdavError(0, msg)
    // 桌面端没有 CORS，失败原因只可能是地址/网络/凭据，别再误导用户去找代理
    const why = HAS_NATIVE_HTTP
      ? '网络请求失败：请检查服务器地址与网络连通性（桌面端请求由应用直接发出，不受 CORS 限制，无需本地代理）。'
      : cfg.mode === 'direct'
        ? '网络请求失败：浏览器直连被拦截（多半是 CORS）。请在 WebDAV 设置里改为「本地代理」模式，或给服务端加上 CORS 响应头。'
        : '网络请求失败：本地代理没有响应。请确认已启动 npm run webdav-proxy。'
    throw new WebdavError(0, why)
  }

  if (res.ok) return res

  let detail = ''
  try {
    const t = await res.text()
    const m = t.match(/<[^:]*:?message[^>]*>([\s\S]*?)<\//i) ?? t.match(/<message>([\s\S]*?)<\/message>/i)
    detail = (m ? m[1] : t)
      .replace(/<[^>]+>/g, ' ')
      .trim()
      .slice(0, 160)
  } catch {
    /* 忽略 */
  }

  const hint: Record<number, string> = {
    401: '认证失败：用户名或密码（应用专用密码）不对',
    403: '没有权限：请检查该目录的读写权限',
    404: '远端路径不存在',
    405: '服务端不允许该请求方法（WebDAV 未开启或被反代拦截）',
    409: '父目录不存在，需要先创建目录',
    412: '远端文件已被其他设备修改（ETag 不匹配）',
    423: '资源被锁定，稍后再试',
    507: '存储空间不足',
  }
  throw new WebdavError(
    res.status,
    `${method} ${res.status} ${res.statusText}${hint[res.status] ? ` · ${hint[res.status]}` : ''}${detail ? ` · ${detail}` : ''}`,
  )
}

/* ---------------- XML 解析 ---------------- */

function localEls(root: Element | Document, name: string): Element[] {
  const all = root.getElementsByTagName('*')
  const out: Element[] = []
  for (let i = 0; i < all.length; i++) {
    const el = all[i]
    if ((el.localName || el.nodeName || '').replace(/^.+:/, '') === name) out.push(el)
  }
  return out
}

function childText(el: Element, name: string): string | undefined {
  for (const c of localEls(el, name)) return (c.textContent ?? '').trim()
  return undefined
}

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:getetag/>
    <d:resourcetype/>
  </d:prop>
</d:propfind>`

export function parseMultiStatus(xml: string, baseHref: string): DavEntry[] {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length) return []
  const out: DavEntry[] = []
  for (const resp of localEls(doc, 'response')) {
    const hrefRaw = childText(resp, 'href') ?? ''
    // 先经 URL 解析归一为合法绝对 URL（相对 href 按 base 拼），保持 %23/%3F 等路径百分号编码原样：
    // 绝不在 URL 解析前对整条 href decodeURIComponent（会把 %23 变成 # fragment 截断 pathname，导致自项漏剔除 F-47）。
    let href = hrefRaw
    try {
      href = new URL(hrefRaw, baseHref).toString()
    } catch {
      /* 非标准非法 href 回退原样，不让单条坏项拖垮整批 PROPFIND */
    }
    let isCollection = false
    const rt = localEls(resp, 'resourcetype')[0]
    if (rt) isCollection = localEls(rt, 'collection').length > 0
    const lm = childText(resp, 'getlastmodified')
    out.push({
      href,
      displayName: (() => {
        const dn = childText(resp, 'displayname')
        if (dn !== undefined && dn !== '') return dn
        const seg = href.split('/').filter(Boolean).pop() ?? ''
        try {
          return decodeURIComponent(seg) || href
        } catch {
          return seg || href
        }
      })(),
      isCollection,
      size: Number(childText(resp, 'getcontentlength') ?? 0) || 0,
      lastModified: lm ? new Date(lm).getTime() : undefined,
      etag: childText(resp, 'getetag')?.replace(/^W\//, '').replace(/"/g, ''),
    })
  }
  return out
}

/* ---------------- 操作 ---------------- */

export async function propfind(cfg: WebdavConfig, path = '', depth: 0 | 1 = 1): Promise<DavEntry[]> {
  const url = buildUrl(cfg, path)
  const res = await request('PROPFIND', url, cfg, {
    headers: { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8' },
    body: PROPFIND_BODY,
  })
  const xml = await readBodyLimited(
    res,
    10 * 1024 * 1024,
    () => new WebdavError(0, 'PROPFIND 响应超过 10MB，已拒绝解析'),
  )
  return parseMultiStatus(xml, url)
}

export async function exists(cfg: WebdavConfig, path: string): Promise<DavEntry | null> {
  try {
    const list = await propfind(cfg, path, 0)
    return list[0] ?? null
  } catch (e) {
    if ((e as WebdavError).status === 404) return null
    throw e
  }
}

/** 确保 remoteDir（relPath 为空时）或 remoteDir 下的子目录存在 */
export async function ensureDir(cfg: WebdavConfig, relPath: string) {
  const clean = relPath.replace(/^\/+|\/+$/g, '')

  // 先确保 remoteDir 本身存在
  if (!(await exists(cfg, ''))) {
    try {
      await request('MKCOL', buildUrl(cfg, '').replace(/\/$/, ''), cfg)
    } catch (e) {
      if ((e as WebdavError).status !== 405) throw e // 405 = 已存在
    }
  }
  if (!clean) return

  // 逐级创建（部分服务不支持一次性建多级）
  const parts = clean.split('/')
  let cur = ''
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part
    if (!(await exists(cfg, cur))) {
      try {
        await request('MKCOL', buildUrl(cfg, cur), cfg)
      } catch (e) {
        if ((e as WebdavError).status !== 405) throw e
      }
    }
  }
}

export async function download(cfg: WebdavConfig, path: string): Promise<string> {
  const res = await request('GET', buildUrl(cfg, path), cfg, {
    headers: { 'Cache-Control': 'no-cache' },
  })
  // 浏览器直连/本地代理路径没有桌面端 Rust 侧的 64MB 兜底，这里同样设上限：
  // content-length 预判 + 流式读取累计计数（在超限点前中断，不整块读进内存）
  const len = res.headers.get('content-length')
  if (len && Number(len) > MAX_SYNC_BODY_BYTES) throw new WebdavError(0, '同步文件超过 64MB，已拒绝下载')
  return await readBodyLimited(res, MAX_SYNC_BODY_BYTES, () => new WebdavError(0, '同步文件超过 64MB，已拒绝下载'))
}

export interface PutResult {
  etag?: string
}

export async function upload(
  cfg: WebdavConfig,
  path: string,
  content: string,
  ifMatch?: string,
  opts?: { ifNoneMatch?: string },
): Promise<PutResult> {
  await ensureDir(cfg, path.split('/').slice(0, -1).join('/'))
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
  }
  if (ifMatch) headers['If-Match'] = `"${ifMatch.replace(/"/g, '')}"`
  if (opts?.ifNoneMatch) headers['If-None-Match'] = opts.ifNoneMatch
  const res = await request('PUT', buildUrl(cfg, path), cfg, { body: content, headers })
  return { etag: res.headers.get('ETag')?.replace(/^W\//, '').replace(/"/g, '') ?? undefined }
}

export async function remove(cfg: WebdavConfig, path: string) {
  try {
    await request('DELETE', buildUrl(cfg, path), cfg)
  } catch (e) {
    if ((e as WebdavError).status !== 404) throw e
  }
}

/** 测试连接：能列出目录，且远程目录可写（不存在则创建） */
export async function testConnection(cfg: WebdavConfig): Promise<{ ok: true; dir: string; entries: number }> {
  // 先确保远程目录存在再列目录：首次连接时 remoteDir 通常还不存在，
  // 旧顺序先 PROPFIND 会直接 404，与「不存在则创建」的约定相悖。
  await ensureDir(cfg, '')
  await propfind(cfg, '', 1)
  const probe = `__pf_probe_${Date.now()}.txt`
  try {
    await upload(cfg, probe, 'ok')
  } catch (e) {
    throw new WebdavError((e as WebdavError).status, `目录可访问但写入失败：${(e as Error).message}`)
  }
  // PM-17：探针清理失败与「目录写入失败」分开——写入已成功说明目录可写，删除探针失败不谎报写入失败，
  // 并做一次补偿重试；仍失败则明确告知用户远端残留的探针文件名供手动清理。
  try {
    await remove(cfg, probe)
  } catch (e1) {
    try {
      await remove(cfg, probe)
    } catch (e2) {
      throw new WebdavError(
        (e2 as WebdavError).status || (e1 as WebdavError).status,
        `目录写入成功，但测试探针清理失败（远端残留文件 ${probe}，请手动删除）：${(e2 as Error).message || (e1 as Error).message}`,
      )
    }
  }
  const list = await propfind(cfg, '', 1)
  // PROPFIND Depth:1 返回中包含目录自身响应：按归一路径剔除自项再计数，空目录应为 0 项
  const normPath = (u: string): string => {
    const rawPath = (() => {
      try {
        return new URL(u, buildUrl(cfg, '')).pathname
      } catch {
        return u
      }
    })()
    try {
      return decodeURIComponent(rawPath).replace(/\/+$/, '')
    } catch {
      return rawPath.replace(/\/+$/, '')
    }
  }
  const targetPath = normPath(buildUrl(cfg, ''))
  const entries = list.filter((e) => normPath(e.href) !== targetPath).length
  return { ok: true, dir: buildUrl(cfg), entries }
}

export const DATA_FILE = 'prompt-forge.json'
export const BACKUP_DIR = 'backups'
