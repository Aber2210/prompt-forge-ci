import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import pkg from './package.json'

// 生产构建注入 CSP（与 src-tauri/tauri.conf.json 的 csp 对齐）。
// 只在 build 时注入：dev 模式 plugin-react 会注入内联 refresh preamble，
// `script-src 'self'` 会挡掉 HMR，故 dev 不注入。
// connect-src 放开 http/https 是因为 WebDAV / 云端源地址由用户自配。
// worker-src 'self'：导入解析 Worker 仅同源 module worker，不放开 blob:。
// 注意：`frame-ancestors` 在 <meta> CSP 中按规范无效（浏览器忽略），故不放这里；
// 浏览器静态部署的点击劫持防护需服务端 `X-Frame-Options`/响应头，本纯前端项目无此通道。
const CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' http: https:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"

const injectCsp = {
  name: 'inject-csp',
  apply: 'build' as const,
  transformIndexHtml(html: string) {
    return html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`)
  },
}

export default defineConfig({
  plugins: [react(), tailwindcss(), injectCsp],
  base: './',
  // 版本号单一来源：构建期从 package.json 注入，避免 APP_VERSION 等处手写漂移
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  server: {
    port: 5173,
    // 测试脚本 / 临时数据目录不要触发 HMR full-reload
    watch: { ignored: ['**/.tmp-*/**', '**/.smoke-*.log', '**/.portcheck.txt', '**/.edgecheck.txt'] },
  },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
  // 导入解析 Worker 内含 papaparse/js-yaml 动态 import（需要分包），必须在 ES module 格式下构建
  worker: { format: 'es' },
})
