import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

/**
 * 组件/交互回归测试（T-03/T-05）：Vitest + jsdom + Testing Library。
 * 与 scripts/check-*.mjs（纯逻辑断言）互补：这里用真实 DOM 渲染验证焦点、键盘、ARIA 与领域动作。
 * 覆盖率门槛：锁定既有高覆盖工具模块 + 同步/持久化/导入备份核心写路径的分阶段基线（QA-10）；\n * 文档如实披露本集合范围，不再把局部高覆盖误读为「全库 100%」。
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    // 默认 5000ms 在 Windows 高并发 jsdom/杀软负载下会把纯 fs 测试因线程调度停顿误判超时；
    // 给测试与钩子统一 20s 有界预算（慢集成测试可在单用例上显式声明更长），保持防挂起能力。
    testTimeout: 20_000,
    hookTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: [
        'src/components/useDialogFocus.ts',
        'src/lib/focus.ts',
        'src/lib/merge.ts',
        'src/lib/pipeline.ts',
        'src/lib/rating.ts',
        'src/lib/sidebar-model.ts',
        'src/lib/cross-tab.ts',
        'src/lib/sync-run.ts',
        'src/lib/persistence-core.ts',
        'src/lib/sync-apply.ts',
        'src/lib/import-actions.ts',
        'src/lib/backup-actions.ts',
        'src/lib/exporters.ts',
        'src/lib/webdav.ts',
      ],
      thresholds: { lines: 90, functions: 84, statements: 87, branches: 78 },
    },
  },
})
