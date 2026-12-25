import { describe, expect, it } from 'vitest'
import {
  RATING_MAX,
  RATING_MIN,
  compareRating,
  matchRating,
  normalizeRating,
  parseRatingExpr,
} from '../src/lib/rating.ts'

describe('rating 评分纯逻辑', () => {
  it('常量范围', () => {
    expect(RATING_MIN).toBe(0)
    expect(RATING_MAX).toBe(5)
  })

  describe('normalizeRating', () => {
    it('空值、布尔、对象与非法字符串返回 undefined', () => {
      expect(normalizeRating(undefined)).toBeUndefined()
      expect(normalizeRating(null)).toBeUndefined()
      expect(normalizeRating(true)).toBeUndefined()
      expect(normalizeRating(false)).toBeUndefined()
      expect(normalizeRating('')).toBeUndefined()
      expect(normalizeRating('   ')).toBeUndefined()
      expect(normalizeRating('abc')).toBeUndefined()
      expect(normalizeRating(NaN)).toBeUndefined()
      expect(normalizeRating(Infinity)).toBeUndefined()
      expect(normalizeRating(-Infinity)).toBeUndefined()
      expect(normalizeRating('Infinity')).toBeUndefined()
      expect(normalizeRating({})).toBeUndefined()
      expect(normalizeRating([])).toBeUndefined()
    })

    it('数字/数字字符串四舍五入并钳制到 0-5', () => {
      expect(normalizeRating(0)).toBe(0)
      expect(normalizeRating(5)).toBe(5)
      expect(normalizeRating('4')).toBe(4)
      expect(normalizeRating(' 3.6 ')).toBe(4)
      expect(normalizeRating(3.6)).toBe(4)
      expect(normalizeRating(3.4)).toBe(3)
      expect(normalizeRating('2.5')).toBe(3)
      expect(normalizeRating(-1)).toBe(0)
      expect(normalizeRating(-0.4) === 0).toBe(true)
      expect(normalizeRating(-99)).toBe(0)
      expect(normalizeRating(99)).toBe(5)
      expect(normalizeRating(9.8)).toBe(5)
      expect(normalizeRating('99')).toBe(5)
      expect(normalizeRating('-2')).toBe(0)
    })
  })

  describe('parseRatingExpr', () => {
    it('解析比较运算符与精确值', () => {
      expect(parseRatingExpr('>=4')).toEqual({ min: 4 })
      expect(parseRatingExpr('<=2')).toEqual({ max: 2 })
      expect(parseRatingExpr('>3')).toEqual({ min: 4 })
      expect(parseRatingExpr('<4')).toEqual({ max: 3 })
      expect(parseRatingExpr('>= 4')).toEqual({ min: 4 })
      expect(parseRatingExpr('  <= 2  ')).toEqual({ max: 2 })
      expect(parseRatingExpr('3')).toEqual({ min: 3, max: 3 })
      expect(parseRatingExpr('0')).toEqual({ min: 0, max: 0 })
      expect(parseRatingExpr('5')).toEqual({ min: 5, max: 5 })
      expect(parseRatingExpr('04')).toEqual({ min: 4, max: 4 })
    })

    it('非法或越界表达式返回 null', () => {
      expect(parseRatingExpr('')).toBeNull()
      expect(parseRatingExpr('   ')).toBeNull()
      expect(parseRatingExpr('abc')).toBeNull()
      expect(parseRatingExpr('>=6')).toBeNull()
      expect(parseRatingExpr('<=-1')).toBeNull()
      expect(parseRatingExpr('-1')).toBeNull()
      expect(parseRatingExpr('6')).toBeNull()
      expect(parseRatingExpr('>=2.5')).toBeNull()
      expect(parseRatingExpr('>=')).toBeNull()
      expect(parseRatingExpr('==4')).toBeNull()
      expect(parseRatingExpr('!3')).toBeNull()
    })
  })

  describe('matchRating', () => {
    it('未评按 0 分参与范围判断', () => {
      expect(matchRating(undefined, { min: 0, max: 0 })).toBe(true)
      expect(matchRating(undefined, { min: 1 })).toBe(false)
      expect(matchRating(undefined, { max: 0 })).toBe(true)
      expect(matchRating(undefined, { max: 5 })).toBe(true)
      expect(matchRating(undefined, {})).toBe(true)
    })

    it('范围含端点', () => {
      expect(matchRating(4, { min: 4 })).toBe(true)
      expect(matchRating(3, { min: 4 })).toBe(false)
      expect(matchRating(2, { max: 2 })).toBe(true)
      expect(matchRating(3, { max: 2 })).toBe(false)
      expect(matchRating(3, { min: 3, max: 3 })).toBe(true)
      expect(matchRating(4, { min: 3, max: 3 })).toBe(false)
      expect(matchRating(2, { min: 3, max: 3 })).toBe(false)
      expect(matchRating(5, { min: 1, max: 4 })).toBe(false)
      expect(matchRating(5, {})).toBe(true)
    })
  })

  describe('compareRating', () => {
    it('降序高分在前，升序相反', () => {
      expect(compareRating(5, 3, 'desc')).toBeLessThan(0)
      expect(compareRating(2, 4, 'desc')).toBeGreaterThan(0)
      expect(compareRating(3, 3, 'desc') === 0).toBe(true)
      expect(compareRating(2, 4, 'asc')).toBeLessThan(0)
      expect(compareRating(5, 3, 'asc')).toBeGreaterThan(0)
    })

    it('未评按 0 分比较', () => {
      expect(compareRating(undefined, 1, 'desc')).toBeGreaterThan(0)
      expect(compareRating(1, undefined, 'desc')).toBeLessThan(0)
      expect(compareRating(undefined, 1, 'asc')).toBeLessThan(0)
      expect(compareRating(undefined, undefined, 'desc') === 0).toBe(true)
      expect(compareRating(undefined, 0, 'desc') === 0).toBe(true)
    })
  })
})
