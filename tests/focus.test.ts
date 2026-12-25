import { describe, expect, it } from 'vitest'
import { isTabbable, nextFocusIndex, tabbableIn } from '../src/lib/focus'

describe('focus 纯逻辑（Vitest 侧回归）', () => {
  it('isTabbable 覆盖可聚焦/禁用/隐藏/inert/显式 tabIndex 分支', () => {
    expect(isTabbable({ tagName: 'BUTTON' })).toBe(true)
    expect(isTabbable({ tagName: 'a' })).toBe(true)
    expect(isTabbable({ tagName: 'div' })).toBe(false)
    expect(isTabbable({ tagName: 'div', tabIndex: 0 })).toBe(true)
    expect(isTabbable({ tagName: 'div', tabIndex: -1 })).toBe(false)
    expect(isTabbable({ tagName: 'button', disabled: true })).toBe(false)
    expect(isTabbable({ tagName: 'button', hidden: true })).toBe(false)
    expect(isTabbable({ tagName: 'button', inert: true })).toBe(false)
  })

  it('tabbableIn 过滤并保留原对象引用与顺序', () => {
    const items = [
      { tagName: 'div', id: 1 },
      { tagName: 'button', id: 2 },
      { tagName: 'input', disabled: true, id: 3 },
      { tagName: 'a', id: 4 },
    ]
    const kept = tabbableIn(items)
    expect(kept.map((x) => x.id)).toEqual([2, 4])
    expect(kept[0]).toBe(items[1])
    expect(tabbableIn([])).toEqual([])
  })

  it('nextFocusIndex 覆盖空列表/无焦点/越界/环绕', () => {
    expect(nextFocusIndex([], 0, false)).toBe(-1)
    expect(nextFocusIndex(['a', 'b'], -1, false)).toBe(0)
    expect(nextFocusIndex(['a', 'b'], -1, true)).toBe(1)
    expect(nextFocusIndex(['a', 'b'], 1, false)).toBe(0)
    expect(nextFocusIndex(['a', 'b'], 0, true)).toBe(1)
    expect(nextFocusIndex(['a', 'b'], 5, false)).toBe(0)
    expect(nextFocusIndex(['a', 'b'], 5, true)).toBe(1)
    expect(nextFocusIndex(['x'], 0, false)).toBe(0)
  })
})
