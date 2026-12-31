import { useEffect } from 'react'
import { setStatus, undoEvent } from '../lib/actions.ts'
import { matchesAction } from '../lib/shortcuts.ts'
import { useUI } from '../store.ts'
import { openOverlayLayerCount } from '../lib/overlay-stack.ts'

/** 全局快捷键分发：新建、导入、导出、批量移入回收站、撤销 */
export function useGlobalShortcuts() {
  /* 快捷键 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      // PM-03：任一弹窗/抽屉/确认框或 store 弹窗打开时，背景列表快捷键（删除/撤销/切换弹窗/新建）全部不穿透
      if (openOverlayLayerCount() > 0 || useUI.getState().dialog !== null) return
      const inField = ['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement)?.tagName)
      const binds = useUI.getState().shortcutBindings
      if (!inField && matchesAction(e, 'newPrompt', binds)) {
        e.preventDefault()
        // 草稿模式：打开不立即落库；空表单关闭/切走不留垃圾，非空草稿切走时自动落库（不丢稿）
        useUI.getState().setEditing('__new__')
      }
      if (!inField && matchesAction(e, 'import', binds)) {
        e.preventDefault()
        useUI.getState().setDialog('import')
      }
      if (!inField && matchesAction(e, 'export', binds)) {
        e.preventDefault()
        useUI.getState().setDialog('export')
      }
      if (!inField && useUI.getState().selected.size && matchesAction(e, 'trashSelected', binds)) {
        e.preventDefault()
        void setStatus([...useUI.getState().selected], 'trashed')
        useUI.getState().clearSelected()
      }
      // 撤销：取 undoStack 栈顶事件回滚。仅非输入态触发——输入框内 Ctrl+Z 应留给
      // 浏览器原生文本撤销（正文是原生 textarea，编辑器并未自定义 undo）
      if (!inField && matchesAction(e, 'undo', binds)) {
        const stack = useUI.getState().undoStack
        const top = stack[stack.length - 1]
        if (top) {
          e.preventDefault()
          void undoEvent(top)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}
