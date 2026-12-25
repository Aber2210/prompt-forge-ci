import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

/**
 * 组件/交互回归测试（T-03/T-05）：Vitest + jsdom + Testing Library。
 * 与 scripts/check-*.mjs（纯逻辑断言）互补：这里用真实 DOM 渲染验证焦点、键盘、ARIA 与领域动作。
 * 覆盖率阈值先只约束已有专门测试的核心模块，避免对全库一刀切造成虚假门槛。
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      include: [
        'src/components/useDialogFocus.ts',
        'src/lib/focus.ts',
        'src/lib/merge.ts',
        'src/lib/pipeline.ts',
        'src/lib/rating.ts',
        'src/lib/sidebar-model.ts',
      ],
      thresholds: { lines: 85, functions: 85, statements: 85, branches: 75 },
    },
  },
})
