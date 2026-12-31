import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import pkg from './package.json'
import { APP_CSP, CHUNK_SIZE_WARNING_LIMIT, appManualChunks, createSwVersionPlugin } from './vite.config.shared.ts'

// 生产构建注入 CSP（与 src-tauri/tauri.conf.json 的 csp 对齐，但按规范不含 meta 中无效的 frame-ancestors；
// 桌面 Tauri 由 tauri.conf.json 的 HTTP CSP 头保留 frame-ancestors 'none'，网页部署由服务端响应头补齐）。
// 只在 build 时注入：dev 模式 plugin-react 会注入内联 refresh preamble，`script-src 'self'` 会挡掉 HMR。
const CSP = APP_CSP

const injectCsp = {
  name: 'inject-csp',
  apply: 'build' as const,
  transformIndexHtml(html: string) {
    return html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`)
  },
}

export default defineConfig({
  plugins: [react(), tailwindcss(), injectCsp, createSwVersionPlugin()],
  base: './',
  // 版本号单一来源：构建期从 package.json 注入，避免 APP_VERSION 等处手写漂移
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  server: {
    port: 5173,
    // 测试脚本 / 临时数据目录不要触发 HMR full-reload
    watch: { ignored: ['**/.tmp-*/**', '**/.smoke-*.log', '**/.portcheck.txt', '**/.edgecheck.txt'] },
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: CHUNK_SIZE_WARNING_LIMIT,
    rollupOptions: { output: { manualChunks: appManualChunks } },
  },
  // 导入解析 Worker 内含 papaparse/js-yaml 动态 import（需要分包），必须在 ES module 格式下构建
  worker: { format: 'es' },
})
