// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(import.meta.dirname, '..')

describe('QA-15 lint 脚本硬约束零 warning', () => {
  it('package.json scripts.lint 使用 eslint src tests --max-warnings=0', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    expect(pkg.scripts.lint).toContain('eslint src tests')
    expect(pkg.scripts.lint).toContain('--max-warnings=0')
  })
})

describe('DEV-17 / QA-17 check-ui-writes AST 边界检查器（支持别名/跨行/解构与 src/hooks 范围）', () => {
  async function loadFinder() {
    // @ts-expect-error 纯 JS 检查脚本无独立声明文件
    const mod = (await import('../scripts/check-ui-writes.mjs')) as unknown as Record<string, unknown>
    const fn = mod['findUiWrites'] as
      ((sourceText: string, fileName?: string) => { line: number; text: string; kind: string }[]) | undefined
    expect(typeof fn).toBe('function')
    return fn!
  }

  it('识别单行/多行链式调用、表别名、解构别名、db.transaction、setSetting', async () => {
    const fn = await loadFinder()
    expect(fn('await db.prompts.put(p);').length).toBe(1)
    expect(fn('await db\n  .prompts\n  .bulkPut\n  (items);').length).toBe(1)
    expect(fn('const t = db.prompts;\nawait t.put(p);').length).toBe(1)
    expect(fn('const { prompts: tb } = db;\nawait tb.delete("x");').length).toBe(1)
    expect(fn('const d = db;\nawait d.settings.clear();').length).toBe(1)
    expect(fn('await db.transaction("rw", db.prompts, async () => {});').some((v) => v.kind === 'transaction')).toBe(
      true,
    )
    expect(fn('await setSetting("k", 1);').some((v) => v.kind === 'setting')).toBe(true)
  })

  it('不误报读取方法与字符串/注释中的伪代码', async () => {
    const fn = await loadFinder()
    expect(fn('await db.prompts.toArray(); await db.prompts.get("a");')).toEqual([])
    expect(fn('const s = "db.prompts.put(x)";\n// db.prompts.put(y)\nconst k = "setSetting(a)";')).toEqual([])
  })

  it('覆盖 src/hooks 且对仓库现有 UI/hooks 文件实扫 0 违规（脚本直接运行 exit 0）', async () => {
    // @ts-expect-error 纯 JS 检查脚本无独立声明文件
    const mod = (await import('../scripts/check-ui-writes.mjs')) as unknown as Record<string, unknown>
    const files = mod['collectUiTargetFiles'] as ((rootDir: string) => string[]) | undefined
    expect(typeof files).toBe('function')
    const targets = files!(ROOT).map((f) => f.replace(/\\/g, '/'))
    expect(targets.some((f) => f.includes('/src/hooks/'))).toBe(true)
    expect(targets.some((f) => f.endsWith('/src/App.tsx'))).toBe(true)
    expect(targets.some((f) => f.includes('/src/components/'))).toBe(true)

    const { execFileSync } = await import('node:child_process')
    const out = execFileSync(process.execPath, ['scripts/check-ui-writes.mjs'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    expect(out).toContain('0')
  })
})
