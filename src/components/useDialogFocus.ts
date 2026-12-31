import { useEffect, useRef, type RefObject } from 'react'
import { nextFocusIndex, tabbableIn, type TabbableInfo } from '../lib/focus.ts'
import { isTopOverlayLayer, pushOverlayLayer, removeOverlayLayer } from '../lib/overlay-stack.ts'

/** 可能可聚焦的候选元素（最终由 focus.tabbableIn 纯函数按元素特征筛选） */
const CANDIDATE_SELECTOR =
  'a[href], button, input, select, textarea, summary, details, iframe, object, embed, [tabindex], [contenteditable="true"]'

type TabbableEl = TabbableInfo & { el: HTMLElement }

/** 读取当前对话框内可 Tab 到的元素（复用 focus.ts 的 isTabbable 规则，含 disabled/inert/hidden 过滤） */
function dialogTabbables(root: HTMLElement): HTMLElement[] {
  const candidates: TabbableEl[] = []
  for (const el of root.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR)) {
    const disabled =
      el.matches(':disabled') ||
      (el as HTMLButtonElement).disabled === true ||
      el.getAttribute('aria-disabled') === 'true'
    candidates.push({
      el,
      tagName: el.tagName,
      tabIndex: el.hasAttribute('tabindex') ? el.tabIndex : undefined,
      disabled,
      hidden: el.hidden || el.closest('[hidden]') !== null || el.getAttribute('aria-hidden') === 'true',
      inert: (el as HTMLElement & { inert?: boolean }).inert === true,
    })
  }
  return tabbableIn(candidates).map((x) => x.el)
}

/**
 * Modal / Drawer 共用焦点陷阱：
 * - 打开记录触发元素，关闭/卸载恢复焦点；
 * - Esc 调用最新 onClose（ref 固定引用，避免父组件重渲染抢焦点）；
 * - Tab 首尾环绕（可聚焦元素筛选与环绕索引复用 lib/focus.ts 纯函数）；
 * - 打开后聚焦 [autofocus] 或首个可聚焦元素。
 */
export function useDialogFocus(open: boolean, dialogRef: RefObject<HTMLElement | null>, onClose: () => void): void {
  const triggerRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    if (!open) return
    triggerRef.current = document.activeElement as HTMLElement | null
    const layerToken = Symbol('overlay-layer')
    pushOverlayLayer(layerToken)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // PM-03：只有最上层弹层响应 Escape，避免叠放 Modal/确认框一次按键连关多层
        if (!isTopOverlayLayer(layerToken)) return
        e.stopImmediatePropagation()
        onCloseRef.current()
        return
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const list = dialogTabbables(dialogRef.current)
        if (!list.length) return
        const current = list.indexOf(document.activeElement as HTMLElement)
        if (current < 0) return
        const atEdge = e.shiftKey ? current === 0 : current === list.length - 1
        if (!atEdge) return
        e.preventDefault()
        const next = nextFocusIndex(list, current, e.shiftKey)
        if (next >= 0) list[next]?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    const t = setTimeout(() => {
      const root = dialogRef.current
      if (!root) return
      const list = dialogTabbables(root)
      const auto = root.querySelector<HTMLElement>('[autofocus]')
      ;(auto ?? list[0])?.focus()
    }, 50)
    return () => {
      removeOverlayLayer(layerToken)
      window.removeEventListener('keydown', onKey)
      clearTimeout(t)
      triggerRef.current?.focus?.()
    }
  }, [open, dialogRef])
}
