/** Vite 纯构建配置与 Service Worker 版本注入插件（无 Vite/tailwind/esbuild 运行时依赖，便于单测直接导入） */
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'

// 注意：`frame-ancestors` 在 <meta> CSP 中按规范无效（浏览器忽略），故不放这里；
// Tauri 壳由 tauri.conf.json 的 HTTP CSP 头保留 frame-ancestors 'none'，
// 浏览器静态部署的点击劫持防护需部署方配置 `X-Frame-Options` / 响应头 `Content-Security-Policy: frame-ancestors ...`。
export const APP_CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' http: https:; object-src 'none'; base-uri 'self'"

/** 分包后收紧的体积告警阈值（KB）：不再用 1500 掩盖默认 500KB 告警 */
export const CHUNK_SIZE_WARNING_LIMIT = 550

/** 拆分稳定 node_modules vendor 提升长期缓存命中并压低主入口 chunk；只返回 vendor 名或 undefined（不改懒加载依赖图） */
export function appManualChunks(id: string): string | undefined {
  const p = id.replace(/\\/g, '/')
  if (!p.includes('/node_modules/')) return undefined
  if (/\/node_modules\/(react|react-dom|scheduler)(\/|$)/.test(p)) return 'vendor-react'
  if (/\/node_modules\/dexie(\/|$)/.test(p)) return 'vendor-dexie'
  if (/\/node_modules\/minisearch(\/|$)/.test(p)) return 'vendor-search'
  return undefined
}

function gitShortSha(): string {
  try {
    return (
      execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString('utf8')
        .trim() || 'nogit'
    )
  } catch {
    return 'nogit'
  }
}

/**
 * 构建期把 dist/sw.js 中的 `__PF_SW_VERSION__` 占位替换为本次构建唯一版本号（git short sha + 构建时间戳），
 * 只改构建输出 `dist/sw.js`，不改源文件 `public/sw.js`。
 * 每次构建 VERSION 变化 → 浏览器 SW 字节比对必变 → 新 SW 安装进入 waiting → 触发 onUpdate 提示；
 * 新 CACHE_NAME（`pf-shell-${VERSION}`）同步变化，activate 自动清理旧前缀缓存。
 */
export function createSwVersionPlugin() {
  let outDir = path.resolve(process.cwd(), 'dist')
  let resolvedVersion: string | null = null

  const computeVersion = (): string => {
    const override = process.env.PF_SW_BUILD_VERSION?.trim()
    const raw = override || `${gitShortSha()}-${Date.now().toString(36)}`
    // 收敛到安全字符集，杜绝把不可信环境变量原样拼进 JS 字符串字面量
    return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || `build-${Date.now().toString(36)}`
  }

  return {
    name: 'inject-sw-version',
    apply: 'build' as const,
    configResolved(cfg: { root?: string; build?: { outDir?: string } }) {
      const root = cfg.root || process.cwd()
      outDir = path.resolve(root, cfg.build?.outDir || 'dist')
      resolvedVersion = computeVersion()
    },
    closeBundle() {
      const swFile = path.join(outDir, 'sw.js')
      if (!fs.existsSync(swFile)) return
      const content = fs.readFileSync(swFile, 'utf8')
      const marker = "const VERSION = '__PF_SW_VERSION__'"
      if (!content.includes(marker)) return
      const version = resolvedVersion ?? (resolvedVersion = computeVersion())
      fs.writeFileSync(swFile, content.replace(marker, `const VERSION = '${version}'`), 'utf8')
    },
  }
}
