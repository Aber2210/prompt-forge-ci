/**
 * 导入文本 / 大备份包 / JSON 导出 Worker 入口（P-02 / DEV-14）。
 * 纯处理逻辑集中在 worker-tasks.ts，Worker 侧只负责消息收发与错误包装，
 * 主线程回退与 Worker 内执行共用 `handleWorkerTask` 同一实现。
 */
import { handleWorkerTask, type WorkerTaskRequest } from './worker-tasks.ts'

interface WorkerReply {
  id: number
  ok: boolean
  result?: unknown
  error?: string
}

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<WorkerTaskRequest>) => void) | null
  postMessage: (msg: WorkerReply) => void
}

ctx.onmessage = async (e: MessageEvent<WorkerTaskRequest>) => {
  const { id } = e.data
  try {
    const result = await handleWorkerTask(e.data)
    ctx.postMessage({ id, ok: true, result })
  } catch (err) {
    ctx.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}
