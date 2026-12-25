/**
 * UI 状态桥接：领域层（lib）与状态层（store）的**唯一**通信出口。
 *
 * 依赖反转（P2-1 完成态）：
 *  - 本文件不 import store，只暴露「注入点」。组装层（App）启动时 setUiBridge 注入真实实现，
 *    领域层经 toast / requestReload / pushUndo 等函数调用，最终落到注入的实现（store）。
 *  - 「数据列表的增量更新」更早一步已反转为 db.notifyPromptsChanged（见 db.ts）——
 *    本文件只保留「UI 反馈 / 状态」类出口。
 *  - 领域层（actions / sync / maintenance / 本文件）**不再依赖 store**，彻底解耦；
 *    唯一例外是 store 自身 import shortcuts / savedviews 两个纯函数叶子模块（无环）。
 *
 * 默认 no-op：App 注入前领域层不会被调用，注入后由 App 把反馈落到 store。
 */
import type { Prompt, UndoEvent } from './types.ts'

export type { UndoEvent }

export type SyncPatch = Partial<{ status: 'idle' | 'syncing' | 'ok' | 'error'; message: string; lastSyncAt: number }>
export type SyncStatus = 'idle' | 'syncing' | 'ok' | 'error'
export type ToastKind = 'ok' | 'error' | 'info'
export type ToastAction = { label: string; onClick: () => void }

interface UiBridgeImpl {
  toast: (message: string, kind?: ToastKind, action?: ToastAction) => void
  requestReload: () => void
  setAllPrompts: (ps: Prompt[]) => void
  pushUndo: (ev: UndoEvent) => void
  removeUndo: (id: string) => void
  setShortcutBindings: (b: Record<string, string[]>) => void
  patchSync: (p: SyncPatch) => void
  getSyncStatus: () => SyncStatus
}

const noop: UiBridgeImpl = {
  toast: () => {},
  requestReload: () => {},
  setAllPrompts: () => {},
  pushUndo: () => {},
  removeUndo: () => {},
  setShortcutBindings: () => {},
  patchSync: () => {},
  getSyncStatus: () => 'idle',
}

let impl: UiBridgeImpl = noop

/** 注入 UI 桥接实现（App 启动时调用一次） */
export function setUiBridge(fn: UiBridgeImpl): void {
  impl = fn
}

export function toast(message: string, kind: ToastKind = 'ok', action?: ToastAction): void {
  impl.toast(message, kind, action)
}
export function requestReload(): void {
  impl.requestReload()
}
export function setAllPrompts(ps: Prompt[]): void {
  impl.setAllPrompts(ps)
}
export function pushUndo(ev: UndoEvent): void {
  impl.pushUndo(ev)
}
export function removeUndo(id: string): void {
  impl.removeUndo(id)
}
export function setShortcutBindings(b: Record<string, string[]>): void {
  impl.setShortcutBindings(b)
}
export function patchSync(p: SyncPatch): void {
  impl.patchSync(p)
}
export function getSyncStatus(): SyncStatus {
  return impl.getSyncStatus()
}
