/**
 * 旧版「prompt 内嵌分镜」→「独立视频项目」的映射（纯函数，Node 可断言）。
 *
 * 迁移原则：
 *   - 不删除原 prompt，也不清空 pipeline：它是迁移的来源与回滚依据；
 *   - 项目 id 由 prompt id 确定性生成，重复迁移不会产生副本；
 *   - 镜头 id 加项目前缀，避免不同 prompt 里的 shot_1 撞键。
 */

import type { ProjectBundle, Prompt, Shot, VideoProject, VideoShotStatus } from './types.ts'
import { sanitizeParams } from './utils.ts'

export function projectIdForPrompt(promptId: string): string {
  return `prj_${promptId}`
}

export function buildProjectFromLegacyPrompt(p: Prompt): { project: VideoProject; shots: Shot[] } | null {
  if (p.type !== 'video' || p.pipeline?.kind !== 'video') return null
  const pl = p.pipeline
  const projectId = projectIdForPrompt(p.id)
  const shots: Shot[] = pl.shots.map((s, i) => ({
    id: `${projectId}_${s.id}`,
    projectId,
    order: i,
    durationSec: s.durationSec,
    camera: s.camera,
    action: s.action,
    dialogue: s.dialogue,
    // 镜头没写独立提示词时，用条目正文兜底，避免迁移出一个空镜头
    prompt: s.prompt || p.content,
    negative: s.negative ?? p.negative,
    status: s.status,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }))
  const project: VideoProject = {
    id: projectId,
    title: p.title,
    logline: pl.logline || p.description || '',
    targetDurationSec: pl.targetDurationSec,
    aspect: pl.aspect,
    style: pl.style,
    anchors: pl.anchors,
    assembly: pl.assembly,
    status: shots.length ? 'storyboard' : 'draft',
    legacyPromptId: p.id,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }
  return { project, shots }
}

/* ---------------- 同步包中的项目聚合：不可信输入解析 ---------------- */

const str = (v: unknown, max: number, dft = ''): string => (typeof v === 'string' ? v.slice(0, max) : dft)

const num = (v: unknown, dft: number, min: number, max: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : dft
  return Math.min(max, Math.max(min, n))
}

const PROJECT_STATUS = new Set(['draft', 'storyboard', 'generating', 'review', 'done'])
const SHOT_STATUS = new Set(['draft', 'keyframe', 'clip', 'approved'])

function parseShot(raw: unknown, projectId: string, i: number): Shot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = str(r.id, 200)
  if (!id) return null
  const status = typeof r.status === 'string' && SHOT_STATUS.has(r.status) ? (r.status as VideoShotStatus) : 'draft'
  return {
    id,
    projectId,
    order: Math.floor(num(r.order, i, 0, 100_000)),
    durationSec: num(r.durationSec, 5, 1, 120),
    camera: str(r.camera, 500),
    action: str(r.action, 20_000),
    dialogue: typeof r.dialogue === 'string' ? str(r.dialogue, 5000) : undefined,
    promptId: typeof r.promptId === 'string' ? str(r.promptId, 200) : undefined,
    prompt: str(r.prompt, 20_000),
    negative: typeof r.negative === 'string' ? str(r.negative, 5000) : undefined,
    status,
    // 生成参数是镜头核心数据，同步/拉取必须原样保留（按统一 params 口径校验归一）
    params: sanitizeParams(r.params),
    createdAt: num(r.createdAt, 0, 0, Number.MAX_SAFE_INTEGER),
    updatedAt: num(r.updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
  }
}

/**
 * 解析同步包里的 `projects` 字段。
 * 结构错误（不是数组）返回空；单条坏数据丢弃，不让一条项目拖垮整次同步。
 * 项目与镜头按 id 去重，重复时后出现的覆盖前者。
 */
export function parseProjectBundles(value: unknown): ProjectBundle[] {
  if (!Array.isArray(value)) return []
  const byId = new Map<string, ProjectBundle>()
  for (const raw of value.slice(0, 200)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const r = raw as Record<string, unknown>
    const pr =
      r.project && typeof r.project === 'object' && !Array.isArray(r.project)
        ? (r.project as Record<string, unknown>)
        : null
    if (!pr) continue
    const id = str(pr.id, 200)
    if (!id) continue
    const shotsRaw = Array.isArray(r.shots) ? r.shots.slice(0, 2000) : []
    const shots = shotsRaw
      .map((s, i) => parseShot(s, id, i))
      .filter((s): s is Shot => s !== null)
      .sort((a, b) => a.order - b.order)
    const anchorsRaw =
      pr.anchors && typeof pr.anchors === 'object' && !Array.isArray(pr.anchors)
        ? (pr.anchors as Record<string, unknown>)
        : undefined
    const asmRaw =
      pr.assembly && typeof pr.assembly === 'object' && !Array.isArray(pr.assembly)
        ? (pr.assembly as Record<string, unknown>)
        : undefined
    const project: VideoProject = {
      id,
      title: str(pr.title, 2000, '未命名项目'),
      logline: str(pr.logline, 5000),
      targetDurationSec: num(pr.targetDurationSec, 60, 1, 3600),
      aspect: str(pr.aspect, 20, '16:9'),
      style: str(pr.style, 2000),
      ...(typeof pr.budget === 'number' && pr.budget > 0 ? { budget: Math.min(1_000_000_000, pr.budget) } : {}),
      ...(anchorsRaw
        ? {
            anchors: {
              characters: typeof anchorsRaw.characters === 'string' ? str(anchorsRaw.characters, 10_000) : undefined,
              scenes: typeof anchorsRaw.scenes === 'string' ? str(anchorsRaw.scenes, 10_000) : undefined,
              style: typeof anchorsRaw.style === 'string' ? str(anchorsRaw.style, 10_000) : undefined,
            },
          }
        : {}),
      ...(asmRaw
        ? {
            assembly: {
              transitions: typeof asmRaw.transitions === 'string' ? str(asmRaw.transitions, 2000) : undefined,
              music: typeof asmRaw.music === 'string' ? str(asmRaw.music, 2000) : undefined,
              subtitles: typeof asmRaw.subtitles === 'string' ? str(asmRaw.subtitles, 2000) : undefined,
              order: Array.isArray(asmRaw.order)
                ? asmRaw.order
                    .filter((x): x is string => typeof x === 'string')
                    .slice(0, 200)
                    .map((x) => x.slice(0, 200))
                : undefined,
            },
          }
        : {}),
      status:
        typeof pr.status === 'string' && PROJECT_STATUS.has(pr.status)
          ? (pr.status as VideoProject['status'])
          : 'draft',
      legacyPromptId: typeof pr.legacyPromptId === 'string' ? str(pr.legacyPromptId, 200) : undefined,
      createdAt: num(pr.createdAt, 0, 0, Number.MAX_SAFE_INTEGER),
      updatedAt: num(pr.updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    }
    byId.set(id, { project, shots })
  }
  return [...byId.values()]
}
