/**
 * 跨标签页 prompts 变更广播与列表引用调和（DEV-13）。
 *
 * 背景：groups/tags/sources 走 Dexie `useLiveQuery` 自带跨上下文刷新，而 store.prompts 靠手工
 * `patchPrompts`/`dropPrompts` 与 `reloadSeq` 全量重载维护，别的标签页写 IndexedDB 时本标签 store 完全不知情。
 *
 * 设计取舍：
 * - 这里只广播「轻量失效通知」（不传整行 Prompt 数组，避免每次自动保存跨上下文克隆万级对象）；
 * - 发送侧在 `db.ts` prompts 事务 `complete`（真实落盘）后广播，`clearAllData` 显式补广播；
 * - 接收侧按 `source !== TAB_ID` 过滤本标签（本标签自身已走增量 patch 或自身 `reloadSeq`，
 *   绝不能因广播给自己再触发一次全量重载而改变本标签 `reloadSeq`），并按 `debounceMs` 合并连续写事务；
 * - BroadcastChannel 不可用时回退 `localStorage` + `storage` 事件（storage 事件天然只在其它标签触发）。
 */
import type { Prompt } from './types.ts'

const CHANNEL_NAME = 'pf-prompts-changed-v1'
const STORAGE_KEY = 'pf:prompts-changed-rev'
const MSG_TYPE = 'pf-prompts-changed'

interface PromptsSyncMsg {
  type: string
  source: string
  rev: number
}

const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
let revCounter = 0

let channel: BroadcastChannel | null = null
let usingStorageFallback = false
let attached = false

const subscribers = new Set<() => void>()
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let activeDebounceMs = 120

function scheduleNotify(): void {
  if (debounceTimer !== null) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    for (const fn of [...subscribers]) {
      try {
        fn()
      } catch {
        /* 单个订阅者异常不影响其它订阅者 */
      }
    }
  }, activeDebounceMs)
}

function onChannelMessage(e: MessageEvent): void {
  const d = e.data as PromptsSyncMsg | null | undefined
  if (!d || typeof d !== 'object' || d.type !== MSG_TYPE) return
  if (d.source === TAB_ID) return // 本标签写入已由本地增量/重载通道处理
  scheduleNotify()
}

function onStorageEvent(e: StorageEvent): void {
  if (e.key !== STORAGE_KEY || !e.newValue) return
  const sep = e.newValue.indexOf(':')
  const source = sep > 0 ? e.newValue.slice(0, sep) : e.newValue
  if (source === TAB_ID) return
  scheduleNotify()
}

function ensureTransportAttached(): void {
  if (attached) return
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      if (!channel) {
        channel = new BroadcastChannel(CHANNEL_NAME)
        const bc = channel as BroadcastChannel & { unref?: () => void }
        bc.unref?.()
      }
      channel.addEventListener('message', onChannelMessage)
      attached = true
      usingStorageFallback = false
      return
    } catch {
      /* BroadcastChannel 构造失败时走 storage 回退 */
    }
  }
  usingStorageFallback = true
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorageEvent)
  }
  attached = true
}

function ensureDetachable(): void {
  if (subscribers.size > 0) return
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (!attached) return
  if (!usingStorageFallback && channel) {
    channel.removeEventListener('message', onChannelMessage)
    try {
      channel.close()
    } catch {
      /* noop */
    }
    channel = null
  } else if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('storage', onStorageEvent)
  }
  attached = false
}

/** 本标签 prompts 已真实落盘：向其它标签发送轻量失效通知（永不抛出） */
export function publishPromptsChanged(): void {
  try {
    if (attached) ensureTransportAttached()
    revCounter++
    if (!usingStorageFallback && typeof BroadcastChannel !== 'undefined') {
      if (!channel) {
        channel = new BroadcastChannel(CHANNEL_NAME)
        const bc = channel as BroadcastChannel & { unref?: () => void }
        bc.unref?.()
      }
      const msg: PromptsSyncMsg = { type: MSG_TYPE, source: TAB_ID, rev: revCounter }
      channel.postMessage(msg)
      return
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, `${TAB_ID}:${Date.now()}:${revCounter}`)
    }
  } catch {
    /* 跨标签通知失败不影响本地写库结果 */
  }
}

/** 订阅其它标签的 prompts 变更（自带防抖合并），返回取消订阅函数 */
export function subscribePromptsBroadcast(listener: () => void, debounceMs = 120): () => void {
  if (subscribers.size === 0) activeDebounceMs = Math.max(0, debounceMs)
  subscribers.add(listener)
  ensureTransportAttached()
  return () => {
    subscribers.delete(listener)
    ensureDetachable()
  }
}

function sameStringList(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * 调和整表重查结果与当前 store 列表：字段未变的条目复用旧对象引用，完全未变时返回旧数组本身。
 * 避免 `db.prompts.toArray()` 每次返回新引用导致 `engine.syncFrom` 引用短路失效与列表全量重渲染。
 */
export function reconcilePromptList(prev: Prompt[], next: Prompt[]): Prompt[] {
  if (!prev.length) return next
  const prevById = new Map(prev.map((p) => [p.id, p]))
  let out: Prompt[] | null = null
  let sameOrder = prev.length === next.length
  for (let i = 0; i < next.length; i++) {
    const n = next[i]
    const o = prevById.get(n.id)
    const same =
      o &&
      o.title === n.title &&
      o.content === n.content &&
      o.updatedAt === n.updatedAt &&
      o.contentHash === n.contentHash &&
      o.status === n.status &&
      o.favorite === n.favorite &&
      o.pinned === n.pinned &&
      o.usageCount === n.usageCount &&
      o.groupId === n.groupId &&
      o.sourceId === n.sourceId &&
      o.negative === n.negative &&
      sameStringList(o.tags, n.tags)
    const chosen = same ? o : n
    if (sameOrder && prev[i] !== chosen) sameOrder = false
    if (chosen !== n && !out) out = next.slice()
    if (out) out[i] = chosen
  }
  if (sameOrder) return prev
  return out ?? next
}
