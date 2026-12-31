/**
 * 主线程 Web Worker 客户端单例（P-02 / DEV-14）。
 *
 * - 导入文本解析、大备份包解析、大 JSON 备份序列化共用一个 Worker 实例与 pending 表；
 * - 错误分两类严格区分：
 *   1. `WorkerUnavailableError`（Worker 不存在 / 构造失败 / 运行时崩溃 / 消息反序列化失败）→ 调用方回退主线程同一实现；
 *   2. 普通 `Error`（Worker 已正常执行但业务解析/校验失败）→ 原样抛出，绝不在主线程重复解析一遍掩盖错误。
 * - 模块顶层不实例化 Worker、不触碰 `window`/`self`，Node 脚本直接 import 也安全。
 */
import { parseBackupText, type ParsedBundleData, type WorkerTaskRequest } from './worker-tasks.ts'
import { buildJsonBundlePayload, type JsonBundleInput } from './json-bundle.ts'

/** 备份 JSON 文本超过 256 KiB 时把 JSON.parse + 字段校验/归一移入 Worker */
export const BUNDLE_WORKER_MIN_CHARS = 256 * 1024

export class WorkerUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'WorkerUnavailableError'
  }
}

type WorkerReply = { id: number; ok: boolean; result?: unknown; error?: string }

let sharedWorker: Worker | null = null
let workerSeq = 0
const pending = new Map<number, { resolve: (r: unknown) => void; reject: (e: Error) => void }>()

function failSharedWorker(err: WorkerUnavailableError): void {
  const w = sharedWorker
  sharedWorker = null
  if (w) {
    try {
      w.terminate()
    } catch {
      /* noop */
    }
  }
  const list = [...pending.values()]
  pending.clear()
  for (const p of list) p.reject(err)
}

function getSharedWorker(): Worker {
  if (sharedWorker) return sharedWorker
  if (typeof Worker === 'undefined') throw new WorkerUnavailableError('当前环境不支持 Web Worker')
  let w: Worker
  try {
    w = new Worker(new URL('./import-worker.ts', import.meta.url), { type: 'module', name: 'pf-import-parse' })
  } catch (e) {
    throw new WorkerUnavailableError('Worker 初始化失败', { cause: e })
  }
  w.onmessage = (e: MessageEvent<WorkerReply>) => {
    const msg = e.data
    if (!msg || typeof msg.id !== 'number') return
    const p = pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    if (msg.ok) p.resolve(msg.result)
    else p.reject(new Error(msg.error || 'Worker 任务失败'))
  }
  w.onerror = (e) => {
    e.preventDefault()
    failSharedWorker(new WorkerUnavailableError(e.message || 'Worker 异常退出'))
  }
  w.onmessageerror = () => failSharedWorker(new WorkerUnavailableError('Worker 消息无法反序列化'))
  sharedWorker = w
  return w
}

/** 在共享 Worker 中执行任务；基础设施不可用抛 `WorkerUnavailableError`，业务错误抛普通 Error */
export function runWorkerTask<T>(req: Omit<WorkerTaskRequest, 'id'>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let w: Worker
    try {
      w = getSharedWorker()
    } catch (e) {
      reject(e instanceof WorkerUnavailableError ? e : new WorkerUnavailableError('Worker 初始化失败', { cause: e }))
      return
    }
    const id = ++workerSeq
    pending.set(id, { resolve: (r) => resolve(r as T), reject })
    try {
      w.postMessage({ ...req, id } satisfies WorkerTaskRequest)
    } catch (e) {
      pending.delete(id)
      reject(new WorkerUnavailableError((e as Error)?.message || 'Worker 消息发送失败', { cause: e }))
    }
  })
}

/** 大备份文本走 Worker 解析；小文本或无 Worker 环境直接主线程 `parseBackupText`（同一份实现） */
export async function parseBackupSmart(json: string): Promise<ParsedBundleData> {
  if (json.length >= BUNDLE_WORKER_MIN_CHARS && typeof Worker !== 'undefined') {
    try {
      return await runWorkerTask<ParsedBundleData>({ kind: 'parseBundle', text: json })
    } catch (e) {
      if (!(e instanceof WorkerUnavailableError)) throw e
    }
  }
  return parseBackupText(json)
}

/** 粗略估算导出 JSON 文本规模（遇到阈值即提前退出，小数据零额外大字符串分配） */
function estimateJsonBundleChars(input: JsonBundleInput): number {
  let total = 0
  for (const p of input.prompts) {
    total += (p.content?.length ?? 0) + (p.title?.length ?? 0) + 160
    if (total >= BUNDLE_WORKER_MIN_CHARS) return total
  }
  if (input.versions) {
    for (const v of input.versions) {
      total += (v.content?.length ?? 0) + 120
      if (total >= BUNDLE_WORKER_MIN_CHARS) return total
    }
  }
  return total
}

function stringifyBundleMain(input: JsonBundleInput): string {
  return JSON.stringify(buildJsonBundlePayload(input), null, 2)
}

/** 大 JSON 备份在 Worker 中构建并序列化，输出字符串与同步 `toJsonBundle` 完全一致 */
export async function buildJsonBundleSmart(input: JsonBundleInput): Promise<string> {
  if (estimateJsonBundleChars(input) >= BUNDLE_WORKER_MIN_CHARS && typeof Worker !== 'undefined') {
    try {
      return await runWorkerTask<string>({ kind: 'jsonBundle', bundleInput: input })
    } catch (e) {
      if (!(e instanceof WorkerUnavailableError)) throw e
    }
  }
  return stringifyBundleMain(input)
}
