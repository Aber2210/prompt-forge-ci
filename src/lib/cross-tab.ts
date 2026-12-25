/**
 * 跨标签页互斥（Web Locks API）。
 *
 * 自动同步 / 自动快照这类后台定时任务在多个标签页里都会各自起定时器；
 * 用命名锁保证同一时刻只有一个标签页真正执行，避免并发写同一份 WebDAV 文件或快照。
 * - 拿到锁：执行任务，返回 { ran: true, value }；
 * - 锁已被其他标签页持有（ifAvailable 返回 null）：不执行，返回 { ran: false }；
 * - 环境不支持 LockManager 或 request 本身异常：回退为直接执行（保持旧行为）。
 * 任务函数自身抛出的异常不会被吞掉，也不会触发回退重跑。
 */
export interface ExclusiveResult<T> {
  ran: boolean
  value?: T
}

export async function runExclusive<T>(name: string, fn: () => Promise<T>): Promise<ExclusiveResult<T>> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (locks && typeof locks.request === 'function') {
    let entered = false
    try {
      return await locks.request(name, { ifAvailable: true }, async (lock) => {
        entered = true
        if (!lock) return { ran: false }
        return { ran: true, value: await fn() }
      })
    } catch (e) {
      // 回调已进入说明是任务自身失败（或锁内执行失败），按原样抛出；仅锁不可用时回退
      if (entered) throw e
    }
  }
  return { ran: true, value: await fn() }
}
