import { useState } from 'react'
import { LARGE_IMPORT } from './constants.ts'

/**
 * 导入预览与勾选：勾选集合、超大文件「仅导入前 N 条」上限与预览分页。
 * 容器根据 raws 数量调用 start() 初始化全选与保护上限。
 */
export function useImportPreview() {
  const [picked, setPicked] = useState<Set<number>>(new Set())
  /** 「仅导入前 N 条」保护：0 / 空 = 不限制 */
  const [cap, setCap] = useState('')
  /** 预览列表分页上限：超大清单先渲染前 N 条，避免一次渲染数千行卡顿 */
  const [previewLimit, setPreviewLimit] = useState(300)

  const start = (count: number) => {
    setPicked(new Set(Array.from({ length: count }, (_, i) => i)))
    // 超大文件默认给个保护上限，用户可清空改为全量
    setCap(count > LARGE_IMPORT ? String(LARGE_IMPORT) : '')
  }

  const resetPreview = () => {
    setPicked(new Set())
    setCap('')
    setPreviewLimit(300)
  }

  // 「仅导入前 N 条」：0/空 = 不限；上限只砍掉 cap 之后的勾选项，不改勾选集合
  const capN = Math.max(0, Number(cap) || 0)
  const effectivePicked = capN ? [...picked].filter((i) => i < capN) : [...picked]
  // 过滤用 Set：旧实现在 raws.filter 内对数组 includes 为 O(条数×勾选数)，5 万条会卡死主线程
  const effectivePickedSet = new Set(effectivePicked)

  const togglePicked = (i: number) => {
    setPicked((prev) => {
      const n = new Set(prev)
      if (n.has(i)) n.delete(i)
      else n.add(i)
      return n
    })
  }

  const setPickedValue = (i: number, v: boolean) => {
    setPicked((prev) => {
      const n = new Set(prev)
      if (v) n.add(i)
      else n.delete(i)
      return n
    })
  }

  const setAllPicked = (count: number, allPicked: boolean) => {
    setPicked(allPicked ? new Set() : new Set(Array.from({ length: count }, (_, i) => i)))
  }

  return {
    picked,
    cap,
    setCap,
    previewLimit,
    setPreviewLimit,
    capN,
    effectivePicked,
    effectivePickedSet,
    start,
    resetPreview,
    togglePicked,
    setPickedValue,
    setAllPicked,
  }
}
