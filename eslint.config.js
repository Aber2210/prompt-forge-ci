import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'

/**
 * 源码静态规则（N-02）：TypeScript 推荐规则 + React Hooks 规则。
 * - react-hooks/rules-of-hooks：error（hooks 调用顺序/位置错误直接阻断）
 * - react-hooks/exhaustive-deps：warn（基线现状，新增遗漏会在输出中提示；逐项清理后再收紧为 error）
 * 覆盖 src 与 tests（scripts/*.mjs 为 Node 断言脚本，由 node --experimental-strip-types 直接运行）。
 */
export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'target/**', '.audit/**', 'src-tauri/**'] },
  {
    files: ['src/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
)
