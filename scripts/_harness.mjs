/**
 * 检查脚本共享断言脚手架（scripts/check-*.mjs 统一使用）。
 *
 * 用法：
 *   import { createChecker } from './_harness.mjs'
 *   const { check, summary } = createChecker()
 *   check('名称', 条件, '补充信息')
 *   summary()
 *
 * 约定：
 *   - check(name, ok, detail) 打印 `  OK  ` / ` FAIL ` 行，累计总数与失败数，返回 ok；
 *   - summary(opts?) 打印中文汇总并以失败数决定退出码（0/1）；
 *   - opts.render({ total, failed, lines }) 可覆盖汇总输出（少数脚本自定义格式）；
 *   - 返回对象同时暴露 lines / total / failed（getter）供断言过程中读取。
 */
export function createChecker() {
  let failed = 0
  let total = 0
  const lines = []

  const check = (name, ok, detail = '') => {
    total++
    const line = `${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`
    lines.push(line)
    console.log(line)
    if (!ok) failed++
    return ok
  }

  const summary = (opts = {}) => {
    if (opts.render) console.log(opts.render({ total, failed, lines }))
    else console.log(`\n${total} 项，失败 ${failed} 项\n`)
    process.exit(failed ? 1 : 0)
  }

  return {
    check,
    summary,
    lines,
    get total() {
      return total
    },
    get failed() {
      return failed
    },
  }
}
