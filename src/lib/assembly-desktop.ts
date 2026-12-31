/**
 * 桌面端 ffmpeg 拼接编排（C2 Phase 3）。
 *
 * 前端只做三件事：
 *   1. 从本地数据库 + OPFS 选出每个镜头“最新的可读片段”（与 projectpackage 的拼接计划同一规则）；
 *   2. 逐片经 raw IPC 上传到 Rust 的 `<data>/exports/jobs/<job>/clips/` 沙箱；
 *   3. 调 `pf_assembly_run` 用固定参数执行 ffmpeg，返回输出路径/大小/耗时。
 *
 * 边界：不写数据库、不修改项目、不调用任何云服务；浏览器端仍只导出脚本。
 * 纯逻辑（上传计划、元数据头、命名/校验）与副作用（invoke / OPFS 读取 / Dexie 查询）分离，便于单测。
 */
import type { InvokeArgs, InvokeOptions } from '@tauri-apps/api/core'
import { db } from './db.ts'
import { isOpfsUri, readProjectAsset } from './assets.ts'
import { buildAssemblyPlan, safeOutputName, type AssemblyMissing } from './assembly.ts'
import { IS_TAURI } from './platform.ts'
import type { ProjectAsset, Shot, VideoProject } from './types.ts'

/** Rust 取消时返回的固定错误文本（保留原文返回给调用方，同时用于识别取消） */
export const ASSEMBLY_CANCELED_ERROR = '已取消'

/** 原始字节上传形态的元数据 IPC 头名（与 Rust `assembly.rs` 一致） */
const ASSEMBLY_META_HEADER = 'x-pf-assembly-meta'

export interface FfmpegInfo {
  available: boolean
  path?: string
  version?: string
  reason?: string
}

export interface AssemblyRunResult {
  path: string
  bytes: number
  elapsedMs: number
}

export interface AssemblyUploadClip {
  /** 镜头在项目中的顺序（1-based），与 buildAssemblyPlan 的 index 一致 */
  index: number
  shotId: string
  assetId: string
  /** 上传到 Rust 沙箱的文件名，如 `shot-001.mp4` */
  name: string
  durationSec: number
}

export interface AssemblyUploadPlan {
  clips: AssemblyUploadClip[]
  missing: AssemblyMissing[]
  total: number
}

export type AssemblyProgressStage = 'preparing' | 'uploading' | 'running' | 'done'

export interface AssemblyProgress {
  stage: AssemblyProgressStage
  current: number
  total: number
}

export interface AssemblyProjectData {
  project?: VideoProject
  shots: Shot[]
  assets: ProjectAsset[]
}

export type AssemblyInvoke = (
  cmd: string,
  args?: unknown,
  options?: { headers?: Record<string, string> },
) => Promise<unknown>

export interface AssemblyDesktopDeps {
  invoke?: AssemblyInvoke
  readAsset?: (uri: string) => Promise<Blob | null>
  loadProject?: (projectId: string) => Promise<AssemblyProjectData>
}

export interface AssembleOnDesktopOptions {
  /** 自定义输出名（会经 safeOutputFileName 清洗）；默认用项目标题 */
  outputName?: string
  onProgress?: (progress: AssemblyProgress) => void
  signal?: AbortSignal
  /** 测试可固定 job id；默认 asm-<时间戳>-<随机>，匹配 [a-z0-9-]{8,40} */
  jobId?: string
  deps?: AssemblyDesktopDeps
}

export type AssembleOnDesktopResult =
  { ok: true; result: AssemblyRunResult; missing: AssemblyMissing[] } | { ok: false; error: string; canceled?: boolean }

/* ---------------- 纯逻辑：校验 / 命名 / 上传计划 ---------------- */

/** 与 Rust `validate_job_id` 一致：`[a-z0-9-]{8,40}` */
export function isValidJobId(job: string): boolean {
  return job.length >= 8 && job.length <= 40 && /^[a-z0-9-]+$/.test(job)
}

/** 与 Rust `validate_clip_name` 一致：`[A-Za-z0-9._-]{1,80}`，不以 `.` 开头、不含 `..` */
export function isValidClipName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= 80 &&
    /^[A-Za-z0-9._-]+$/.test(name) &&
    !name.startsWith('.') &&
    !name.includes('..')
  )
}

/** 与 Rust `normalize_output_name` 一致：严格校验 + 去首尾 `-.` + 最多 100 字符基名 + `.mp4` 后缀 */
export function normalizeOutputName(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024 || !/^[A-Za-z0-9._-]+$/.test(trimmed)) return null
  const base = trimmed.replace(/^[-.]+|[-.]+$/g, '').slice(0, 100)
  if (!base) return null
  return /\.mp4$/i.test(base) ? base : `${base}.mp4`
}

/**
 * 输出名清洗：优先按 Rust 一致的严格白名单归一；含非法字符时退回 assembly.ts 的
 * `safeOutputName`（剥离非法字符/兜底短哈希），保证交给 Rust 的一定是合法单段文件名。
 */
export function safeOutputFileName(raw: string): string {
  return normalizeOutputName(raw) ?? safeOutputName(raw)
}

/** 上传元数据头：base64(JSON({ job, name }))；job/name 先按 Rust 白名单校验 */
export function toUploadMetaHeader(meta: { job: string; name: string }): string {
  if (!isValidJobId(meta.job)) throw new Error('任务标识非法')
  if (!isValidClipName(meta.name)) throw new Error('片段文件名非法')
  return btoa(JSON.stringify({ job: meta.job, name: meta.name }))
}

function randomToken(len: number): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(len)
      crypto.getRandomValues(bytes)
      return Array.from(bytes, (b) => (b % 36).toString(36)).join('')
    }
  } catch {
    /* 回退 Math.random */
  }
  let out = ''
  while (out.length < len) out += Math.random().toString(36).slice(2)
  return out.slice(0, len).padEnd(len, '0')
}

/** 生成匹配 `[a-z0-9-]{8,40}` 的 job id（`asm-` + 时间戳 base36 + 随机段） */
export function newAssemblyJobId(now: number = Date.now()): string {
  const ts = now
    .toString(36)
    .replace(/[^a-z0-9]/g, '')
    .slice(-10)
    .padStart(4, '0')
  return `asm-${ts}-${randomToken(8)}`.slice(0, 40)
}

/**
 * 生成上传计划：与 `buildAssemblyPlan` 共用“按镜头顺序、每镜取最新可用片段”的规则。
 * `readableIds` 是调用方已验证可读的资产 id 集合；不在其中的片段（外部 URI/缺失/不可读）跳过并计入 missing。
 * 片段名固定为 `shot-001.mp4` 等零填充序号（宽度至少 3 位，按镜头位置编号，缺镜不重排），
 * Rust 侧按文件名排序即镜头顺序。
 */
export function buildUploadPlan(
  shots: Shot[],
  assets: ProjectAsset[],
  readableIds: Iterable<string>,
): AssemblyUploadPlan {
  const ordered = [...shots].sort((a, b) => a.order - b.order)
  const readable = new Set(readableIds)
  const pathById = new Map<string, string>()
  for (const asset of assets) {
    if (readable.has(asset.id)) pathById.set(asset.id, asset.id)
  }
  const base = buildAssemblyPlan(ordered, assets, pathById)
  const width = Math.max(3, String(ordered.length).length)
  const clips: AssemblyUploadClip[] = base.clips.map((clip) => ({
    index: clip.index,
    shotId: clip.shotId,
    assetId: clip.path,
    name: `shot-${String(clip.index).padStart(width, '0')}.mp4`,
    durationSec: clip.durationSec,
  }))
  return { clips, missing: base.missing, total: clips.length }
}

/* ---------------- 副作用默认实现 ---------------- */

async function defaultInvoke<T>(cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(cmd, args as InvokeArgs | undefined, options as InvokeOptions | undefined)
}

async function loadAssemblyProject(projectId: string): Promise<AssemblyProjectData> {
  const [project, shots, assets] = await Promise.all([
    db.projects.get(projectId),
    db.shots.where('projectId').equals(projectId).sortBy('order'),
    db.assets.where('projectId').equals(projectId).toArray(),
  ])
  return { project, shots: [...shots].sort((a, b) => a.order - b.order), assets }
}

function errorMessage(e: unknown): string {
  if (typeof e === 'string') return e
  if (e instanceof Error) return e.message
  if (e && typeof e === 'object' && 'message' in e) {
    const msg = (e as { message?: unknown }).message
    if (typeof msg === 'string') return msg
  }
  return e == null ? '' : String(e)
}

/* ---------------- 桌面端编排 ---------------- */

/** 当前是否处于可执行本机 ffmpeg 的桌面壳 */
export function isAssemblyDesktopAvailable(): boolean {
  return IS_TAURI
}

/** 检查本机 ffmpeg；调用失败也返回结构化不可用结果（不抛异常） */
export async function probeFfmpeg(deps: Pick<AssemblyDesktopDeps, 'invoke'> = {}): Promise<FfmpegInfo> {
  const invoke = (deps.invoke ?? defaultInvoke) as AssemblyInvoke
  try {
    return await invoke('pf_ffmpeg_probe').then((r) => r as FfmpegInfo)
  } catch (e) {
    return { available: false, reason: errorMessage(e) || '检查 ffmpeg 失败' }
  }
}

/** 取消桌面端拼接任务（终止正在运行的 ffmpeg 子进程；无运行进程时 Rust 会清理任务临时目录） */
export async function cancelAssembly(job: string, deps: Pick<AssemblyDesktopDeps, 'invoke'> = {}): Promise<boolean> {
  const invoke = (deps.invoke ?? defaultInvoke) as AssemblyInvoke
  return Boolean(await invoke('pf_assembly_cancel', { job }))
}

/**
 * 在桌面端把项目里可读的片段拼成一个 MP4（输出到 `<data>/exports/<outputName>`）。
 * 任何失败/取消都返回结构化 `{ ok: false, error }`，不抛未捕获异常；错误文本保留 Rust 原文。
 */
export async function assembleProjectOnDesktop(
  projectId: string,
  opts: AssembleOnDesktopOptions = {},
): Promise<AssembleOnDesktopResult> {
  const { signal, onProgress, deps = {} } = opts
  const invoke = (deps.invoke ?? defaultInvoke) as AssemblyInvoke
  const readAsset = deps.readAsset ?? readProjectAsset
  const loadProject = deps.loadProject ?? loadAssemblyProject
  const aborted = () => signal?.aborted === true
  const canceled = (): AssembleOnDesktopResult => ({
    ok: false,
    error: ASSEMBLY_CANCELED_ERROR,
    canceled: true,
  })

  if (aborted()) return canceled()
  try {
    onProgress?.({ stage: 'preparing', current: 0, total: 0 })
    const data = await loadProject(projectId)
    if (!data.project) return { ok: false, error: '项目不存在' }
    if (aborted()) return canceled()

    const ordered = [...data.shots].sort((a, b) => a.order - b.order)
    const readableIds = new Set<string>()
    const uriByAssetId = new Map(data.assets.map((a) => [a.id, a.uri] as const))

    // 预检仅确认每镜最新的可读 OPFS 片段（只记 id/uri，不把 Blob 预存进内存 Map，避免大项目句柄/内存驻留）；
    // 真正的字节读取与 arrayBuffer 物化放到上传循环内逐段完成、用完即释放引用（QA-11）。
    for (const shot of ordered) {
      if (aborted()) return canceled()
      const candidates = data.assets
        .filter((a) => a.shotId === shot.id && a.kind === 'clip' && isOpfsUri(a.uri))
        .sort((a, b) => b.createdAt - a.createdAt)
      for (const asset of candidates) {
        if (aborted()) return canceled()
        const probe = await readAsset(asset.uri).catch(() => null)
        if (probe) {
          readableIds.add(asset.id)
          break
        }
      }
    }

    const plan = buildUploadPlan(ordered, data.assets, readableIds)
    if (!plan.total) {
      return { ok: false, error: '没有可拼接的片段：请先为镜头生成或添加可读取的片段' }
    }
    const job = opts.jobId ?? newAssemblyJobId()
    if (!isValidJobId(job)) return { ok: false, error: '任务标识非法' }
    const outputName = safeOutputFileName(opts.outputName ?? data.project.title ?? '')

    const sendCancel = async (): Promise<void> => {
      try {
        await cancelAssembly(job, { invoke })
      } catch {
        /* 取消失败不覆盖原始结果 */
      }
    }
    const onAbort = () => {
      void sendCancel()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      onProgress?.({ stage: 'uploading', current: 0, total: plan.total })
      let uploaded = 0
      for (const clip of plan.clips) {
        if (aborted()) {
          await sendCancel()
          return canceled()
        }
        const uri = uriByAssetId.get(clip.assetId)
        const blob = uri ? await readAsset(uri).catch(() => null) : null
        if (!blob) return { ok: false, error: `片段文件不可读：${clip.name}` }
        const bytes = new Uint8Array(await blob.arrayBuffer())
        if (aborted()) {
          await sendCancel()
          return canceled()
        }
        try {
          await invoke('pf_assembly_upload', bytes, {
            headers: { [ASSEMBLY_META_HEADER]: toUploadMetaHeader({ job, name: clip.name }) },
          })
        } catch (e) {
          if (aborted()) {
            await sendCancel()
            return canceled()
          }
          // 未进入 ffmpeg 运行阶段：让 Rust 清理已写入的片段目录，再返回原始错误文本。
          await sendCancel()
          return { ok: false, error: errorMessage(e) || '上传片段失败' }
        }
        uploaded++
        onProgress?.({ stage: 'uploading', current: uploaded, total: plan.total })
      }
      if (aborted()) {
        await sendCancel()
        return canceled()
      }
      onProgress?.({ stage: 'running', current: uploaded, total: plan.total })
      try {
        const result = (await invoke('pf_assembly_run', { job, outputName })) as AssemblyRunResult
        if (aborted()) return canceled()
        onProgress?.({ stage: 'done', current: uploaded, total: plan.total })
        return { ok: true, result, missing: plan.missing }
      } catch (e) {
        const message = errorMessage(e)
        if (aborted() || message === ASSEMBLY_CANCELED_ERROR) {
          await sendCancel()
          return canceled()
        }
        return { ok: false, error: message || 'ffmpeg 拼接失败' }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  } catch (e) {
    return { ok: false, error: errorMessage(e) || '桌面端拼接失败' }
  }
}
