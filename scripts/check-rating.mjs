/**
 * 评分体系回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：归一化、查询表达式解析、筛选谓词、排序比较器。
 *
 * 用法：npm run check:rating
 */
import {
  normalizeRating,
  parseRatingExpr,
  matchRating,
  compareRating,
  RATING_MIN,
  RATING_MAX,
} from '../src/lib/rating.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n评分体系断言\n')

/* ---------------- normalizeRating ---------------- */
{
  check('常量范围正确', RATING_MIN === 0 && RATING_MAX === 5)
  check('undefined → undefined', normalizeRating(undefined) === undefined)
  check('null → undefined', normalizeRating(null) === undefined)
  check('字符串数字归一化', normalizeRating('4') === 4)
  check('浮点四舍五入', normalizeRating(3.6) === 4)
  check('负数钳到 0', normalizeRating(-1) === 0)
  check('超 5 钳到 5', normalizeRating(99) === 5)
  check('非法字符串 → undefined', normalizeRating('abc') === undefined)
  check('NaN → undefined', normalizeRating(NaN) === undefined)
  check('0 合法', normalizeRating(0) === 0)
  check('5 合法', normalizeRating(5) === 5)
  check('对象 → undefined', normalizeRating({}) === undefined)
  check('布尔值 → undefined', normalizeRating(true) === undefined)
  check('空字符串 → undefined', normalizeRating('   ') === undefined)
  check('非整数超界先取整再钳制', normalizeRating(9.8) === 5 && normalizeRating(-0.4) === 0)
}

/* ---------------- parseRatingExpr ---------------- */
{
  const eq = (name, input, expect) => {
    const got = parseRatingExpr(input)
    const ok = JSON.stringify(got) === JSON.stringify(expect)
    check(
      name,
      ok,
      `${JSON.stringify(input)} → ${JSON.stringify(got)}${ok ? '' : `（期望 ${JSON.stringify(expect)}）`}`,
    )
  }

  eq('>=4 解析', '>=4', { min: 4 })
  eq('<=2 解析', '<=2', { max: 2 })
  eq('>3 解析', '>3', { min: 4 })
  eq('<4 解析', '<4', { max: 3 })
  eq('精确 3', '3', { min: 3, max: 3 })
  eq('精确 0（未评）', '0', { min: 0, max: 0 })
  eq('精确 5', '5', { min: 5, max: 5 })
  eq('带空格 >= 4', '>= 4', { min: 4 })

  check('非法值返回 null', parseRatingExpr('abc') === null)
  check('超范围返回 null', parseRatingExpr('>=9') === null)
  check('负数返回 null', parseRatingExpr('-1') === null)
  check('空串返回 null', parseRatingExpr('') === null)
  check('小数返回 null', parseRatingExpr('>=2.5') === null)
  check('纯运算符返回 null', parseRatingExpr('>=') === null)
}

/* ---------------- matchRating ---------------- */
{
  check('>=4 匹配 4', matchRating(4, { min: 4 }) === true)
  check('>=4 匹配 5', matchRating(5, { min: 4 }) === true)
  check('>=4 不匹配 3', matchRating(3, { min: 4 }) === false)
  check('<=2 匹配 0', matchRating(0, { max: 2 }) === true)
  check('<=2 不匹配 3', matchRating(3, { max: 2 }) === false)
  check('精确 3 匹配 3', matchRating(3, { min: 3, max: 3 }) === true)
  check('精确 3 不匹配 4', matchRating(4, { min: 3, max: 3 }) === false)
  check('未评视为 0 分', matchRating(undefined, { min: 0, max: 0 }) === true)
  check('未评不匹配 >=1', matchRating(undefined, { min: 1 }) === false)
  check('未评匹配 <=5', matchRating(undefined, { max: 5 }) === true)
  check('无范围全通过', matchRating(3, {}) === true)
}

/* ---------------- compareRating ---------------- */
{
  check('降序高分在前', compareRating(5, 3, 'desc') < 0)
  check('降序低分在后', compareRating(2, 4, 'desc') > 0)
  check('升序低分在前', compareRating(2, 4, 'asc') < 0)
  check('相等返回 0', compareRating(3, 3, 'desc') === 0)
  check('未评视为 0（降序排后）', compareRating(undefined, 1, 'desc') > 0)
  check('未评视为 0（升序排前）', compareRating(undefined, 1, 'asc') < 0)
  check('双未评相等', compareRating(undefined, undefined, 'desc') === 0)
}

summary()
