/**
 * 并发互斥原语（纯逻辑，Node 可断言）。
 *
 * - createKeyedSingleFlight：同 key 复用同一 Promise，不同 key 明确拒绝（syncNow）。
 * - createKeyedExclusive：按 key 同步占位（check-and-acquire 无 await 间隙），
 *   用于 runPlan 这类“需要阻止同 key 并发重入”的场景。
 */

export interface KeyedExclusive<K = string> {
  isHeld(key: K): boolean
  /** 成功返回幂等释放函数；已被占用返回 null */
  tryAcquire(key: K): (() => void) | null
}

export interface KeyedSingleFlight<T> {
  /** 当前进行中任务的方向/键，无则为 null */
  activeKey(): string | null
  /**
   * 同 key 并发复用同一 Promise；不同 key 并发调用 onConflict 构造的错误拒绝。
   * 用于 syncNow：双向同步进行中时「以本地覆盖远端」不能静默降级成普通合并。
   */
  run(key: string, task: () => Promise<T>, onConflict?: (activeKey: string) => Error): Promise<T>
}

export function createKeyedSingleFlight<T>(): KeyedSingleFlight<T> {
  let active: { key: string; promise: Promise<T> } | null = null
  const clear = (p: Promise<T>) => {
    if (active?.promise === p) active = null
  }
  return {
    activeKey: () => active?.key ?? null,
    run(key, task, onConflict) {
      if (active) {
        if (active.key === key) return active.promise
        return Promise.reject(
          onConflict ? onConflict(active.key) : new Error(`已有其他操作进行中（${active.key}），请稍后重试`),
        )
      }
      let p: Promise<T>
      try {
        p = Promise.resolve(task())
      } catch (e) {
        p = Promise.reject(e)
      }
      active = { key, promise: p }
      p.then(
        () => clear(p),
        () => clear(p),
      )
      return p
    },
  }
}

export function createKeyedExclusive<K = string>(): KeyedExclusive<K> {
  const held = new Set<K>()
  return {
    isHeld: (key) => held.has(key),
    tryAcquire(key) {
      if (held.has(key)) return null
      held.add(key)
      let released = false
      return () => {
        if (released) return
        released = true
        held.delete(key)
      }
    },
  }
}
