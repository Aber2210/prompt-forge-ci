/**
 * PromptForge Service Worker（纯静态脚本，无构建依赖、无第三方库）。
 *
 * 目标：浏览器静态部署（`base: './'`）时提供可安装 + 离线应用壳。
 *
 * 边界（与 src/lib/pwa.ts、docs/PWA.md 的约定保持一致）：
 * - 仅处理同源 http(s) GET；跨域、非 GET、`/api/` 路径、带 Range 的请求一律放行、不缓存。
 * - 服务范围限定在 SW 作用域（即部署目录）内，作用域外的同源请求不拦截缓存。
 * - 不缓存 IndexedDB / OPFS 等用户数据：它们是浏览器独立的持久化层，与 Cache Storage 无关。
 * - 不自动 skipWaiting：只有页面发来 'SKIP_WAITING' 才激活新版本，避免旧页面与新资源错配。
 * - Tauri 桌面端不注册本 SW（tauri:// / WebView2 协议不适用），由 src/lib/pwa.ts 判定。
 *
 * VERSION 由构建插件在 dist/sw.js 中注入每次构建唯一值：activate 自动清理旧前缀缓存（源文件保留占位符）。
 */

const VERSION = '__PF_SW_VERSION__'
/** 与 src/lib/pwa.ts 的 SW_CACHE_PREFIX 保持一致（tests/pwa.test.ts 会校验） */
const CACHE_PREFIX = 'pf-shell-'
/** 壳资源与运行时按需缓存的同源静态资源共用这一个版本化缓存 */
const CACHE_NAME = `${CACHE_PREFIX}${VERSION}`
const SKIP_WAITING = 'SKIP_WAITING'

/** 当前 SW 作用域（部署目录）；部署在子路径时自动跟随 */
const SCOPE = new URL('./', self.location.href)
const scoped = (path) => new URL(path, SCOPE).href
const SW_URL = scoped('./sw.js')
const INDEX_URL = scoped('./index.html')

/** install 阶段 precache 的应用壳（不含带 hash 的构建产物，hash 在运行时发现/按需缓存） */
const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
].map(scoped)

/**
 * 尝试从 index.html 里发现 ./assets/ 下带 hash 的入口资源（JS/CSS/modulepreload），
 * 让「只在线访问过一次」的用户也能离线打开壳；失败不影响安装，运行时仍会按需缓存。
 */
async function warmEntryAssets(cache) {
  try {
    const res = await cache.match(INDEX_URL)
    if (!res) return
    const html = await res.text()
    const found = new Set()
    const re = /(?:src|href)="(\.\/assets\/[^"#?]+)"/g
    let m
    while ((m = re.exec(html))) found.add(scoped(m[1]))
    await Promise.all(
      [...found].map((url) =>
        cache.add(new Request(url, { cache: 'reload' })).catch(() => {
          /* 单个资源失败忽略 */
        }),
      ),
    )
  } catch {
    /* 预取失败不阻断安装 */
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      // 逐个 add：单个资源缺失不应让整个 SW 安装失败
      await Promise.all(
        SHELL_ASSETS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => {
            /* 单个资源失败忽略 */
          }),
        ),
      )
      await warmEntryAssets(cache)
    })(),
  )
  // 不调用 skipWaiting()：等待页面在用户确认后发来 SKIP_WAITING
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(
        keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key)),
      )
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('message', (event) => {
  const data = event.data
  const wantsSkip = data === SKIP_WAITING || (data && typeof data === 'object' && data.type === SKIP_WAITING)
  if (!wantsSkip) return
  // 页面可附带它期望的缓存前缀；与本 SW 不一致时拒绝切换，避免错配的页面驱动 SW 接管
  if (data && typeof data === 'object' && data.cachePrefix && data.cachePrefix !== CACHE_PREFIX) return
  void self.skipWaiting()
})

function isApiPath(pathname) {
  return /(^|\/)api(\/|$)/.test(pathname)
}

/** 只有同源 http(s) GET、作用域内、非 /api/、非 SW 自身、无 Range 的请求才允许进入缓存逻辑 */
function canHandle(request, url) {
  if (request.method !== 'GET') return false
  if (url.origin !== self.location.origin) return false
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (!url.href.startsWith(SCOPE.href)) return false
  if (url.href === SW_URL) return false
  if (isApiPath(url.pathname)) return false
  if (request.headers.get('range')) return false
  return true
}

async function matchShellIndex() {
  try {
    const cache = await caches.open(CACHE_NAME)
    return (await cache.match(INDEX_URL)) || (await cache.match(scoped('./')))
  } catch {
    return undefined
  }
}

/** 导航请求：network-first，成功时顺带刷新缓存的 index.html；失败回退缓存的壳入口 */
async function handleNavigate(request) {
  try {
    const res = await fetch(request)
    if (res && res.ok && res.type === 'basic') {
      try {
        const cache = await caches.open(CACHE_NAME)
        await cache.put(INDEX_URL, res.clone())
      } catch {
        /* 缓存写入失败不影响返回 */
      }
    }
    return res
  } catch {
    return (await matchShellIndex()) || Response.error()
  }
}

/** 同源静态资源：cache-first + 后台更新（stale-while-revalidate） */
async function handleStatic(event, request) {
  let cache = null
  try {
    cache = await caches.open(CACHE_NAME)
  } catch {
    /* 缓存不可用时退化为纯网络 */
  }
  if (!cache) return fetch(request)

  let cached
  try {
    cached = await cache.match(request)
  } catch {
    cached = undefined
  }

  const refresh = fetch(request)
    .then(async (res) => {
      if (res && res.status === 200 && res.type === 'basic') {
        try {
          await cache.put(request, res.clone())
        } catch {
          /* 写入失败忽略 */
        }
      }
      return res
    })
    .catch(() => null)

  if (cached) {
    event.waitUntil(refresh)
    return cached
  }
  const fresh = await refresh
  return fresh || Response.error()
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  let url
  try {
    url = new URL(request.url)
  } catch {
    return
  }
  if (!canHandle(request, url)) return

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigate(request))
    return
  }
  event.respondWith(handleStatic(event, request))
})
