/**
 * 生成任务的 in-flight 守卫（纯逻辑，Node 可直接断言）。
 *
 * 旧实现先 `has()` 检查、等三个 DB await 之后才 `add()`，两次并发调用都能
 * 通过检查，导致同一镜头双跑、双计费。这里把「检查 + 占位」合成一个同步的
 * acquire，任何 await 都不可能插进两者之间；释放用幂等的 release。
 */
export interface InFlightRegistry {
  /** 占位；已存在则抛错。返回幂等的释放函数 */
  acquire(key: string): () => void
  has(key: string): boolean
  size(): number
}

export function createInFlightRegistry(): InFlightRegistry {
  const keys = new Set<string>()
  return {
    acquire(key: string): () => void {
      if (keys.has(key)) throw new Error('该镜头正在生成中')
      keys.add(key)
      let released = false
      return () => {
        if (released) return
        released = true
        keys.delete(key)
      }
    },
    has: (key) => keys.has(key),
    size: () => keys.size,
  }
}
