/**
 * 结构化工作流的解析与归一化（纯函数，Node 可断言）。
 *
 * 为什么需要它：video / agent 的数据来自同步包、备份包、导入器，属于不可信输入。
 * 直接塞进渲染层会让 `shots.map` / `steps.map` 崩掉，或让超大数组拖死主线程。
 * 这里做字段级校验 + 上限 + 归一化，坏数据丢弃而不是让整包失败。
 */

import type { AgentPipeline, AgentStep, Pipeline, PromptType, VideoPipeline, VideoShot } from './types.ts'

export const MAX_SHOTS = 200
export const MAX_STEPS = 100
export const MAX_TOOLS = 50

const str = (v: unknown, max: number, dft = ''): string => (typeof v === 'string' ? v.slice(0, max) : dft)

const num = (v: unknown, dft: number, min: number, max: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : dft
  return Math.min(max, Math.max(min, n))
}

const refId = (v: unknown, prefix: string, i: number): string => {
  const s = typeof v === 'string' ? v.trim() : ''
  return (s || `${prefix}_${i + 1}`).slice(0, 200)
}

function parseShots(value: unknown): VideoShot[] {
  if (!Array.isArray(value)) return []
  const out: VideoShot[] = []
  for (const raw of value.slice(0, MAX_SHOTS)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const r = raw as Record<string, unknown>
    const action = str(r.action, 20_000)
    const prompt = str(r.prompt, 20_000)
    // 两者都空 = 没有信息量的空镜头，不入库
    if (!action && !prompt) continue
    const status = r.status === 'keyframe' || r.status === 'clip' || r.status === 'approved' ? r.status : 'draft'
    out.push({
      id: refId(r.id, 'shot', out.length),
      durationSec: num(r.durationSec, 5, 1, 120),
      camera: str(r.camera, 500),
      action,
      dialogue: typeof r.dialogue === 'string' ? str(r.dialogue, 5000) : undefined,
      prompt,
      negative: typeof r.negative === 'string' ? str(r.negative, 5000) : undefined,
      status,
    })
  }
  return out
}

function parseVideo(r: Record<string, unknown>): VideoPipeline {
  const shots = parseShots(r.shots)
  const anchorsRaw = r.anchors
  const anchors =
    anchorsRaw && typeof anchorsRaw === 'object' && !Array.isArray(anchorsRaw)
      ? (anchorsRaw as Record<string, unknown>)
      : undefined
  const asmRaw = r.assembly
  const asm =
    asmRaw && typeof asmRaw === 'object' && !Array.isArray(asmRaw) ? (asmRaw as Record<string, unknown>) : undefined
  const order = Array.isArray(asm?.order)
    ? asm!.order
        .filter((x): x is string => typeof x === 'string')
        .slice(0, MAX_SHOTS)
        .map((x) => x.slice(0, 200))
    : undefined
  const sum = totalShotSeconds({ shots })
  return {
    kind: 'video',
    logline: str(r.logline, 2000),
    targetDurationSec: num(r.targetDurationSec, sum || 60, 1, 3600),
    aspect: str(r.aspect, 20, '16:9'),
    style: str(r.style, 1000),
    ...(anchors
      ? {
          anchors: {
            characters: typeof anchors.characters === 'string' ? str(anchors.characters, 10_000) : undefined,
            scenes: typeof anchors.scenes === 'string' ? str(anchors.scenes, 10_000) : undefined,
            style: typeof anchors.style === 'string' ? str(anchors.style, 10_000) : undefined,
          },
        }
      : {}),
    shots,
    ...(asm
      ? {
          assembly: {
            order,
            transitions: typeof asm.transitions === 'string' ? str(asm.transitions, 2000) : undefined,
            music: typeof asm.music === 'string' ? str(asm.music, 2000) : undefined,
            subtitles: typeof asm.subtitles === 'string' ? str(asm.subtitles, 2000) : undefined,
          },
        }
      : {}),
  }
}

function parseSteps(value: unknown): AgentStep[] {
  if (!Array.isArray(value)) return []
  const out: AgentStep[] = []
  for (const raw of value.slice(0, MAX_STEPS)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const r = raw as Record<string, unknown>
    const name = str(r.name, 500)
    const instruction = str(r.instruction, 20_000)
    if (!name && !instruction) continue
    out.push({
      id: refId(r.id, 'step', out.length),
      name: name || `步骤 ${out.length + 1}`,
      instruction,
      checkpoint: r.checkpoint === true,
    })
  }
  return out
}

function parseAgent(r: Record<string, unknown>): AgentPipeline {
  const tools = Array.isArray(r.tools)
    ? [
        ...new Set(
          r.tools
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      ].slice(0, MAX_TOOLS)
    : []
  return {
    kind: 'agent',
    role: str(r.role, 2000),
    objective: str(r.objective, 20_000),
    tools: tools.map((t) => t.slice(0, 200)),
    steps: parseSteps(r.steps),
    guardrails: typeof r.guardrails === 'string' ? str(r.guardrails, 20_000) : undefined,
  }
}

/**
 * 按类型解析工作流。类型不匹配（例如 video 条目里放了 agent 结构）返回 undefined，
 * 由调用方决定是丢弃还是报错——同步/导入场景下丢弃更安全，不会因一条坏数据整包失败。
 */
export function parsePipeline(value: unknown, type: PromptType): Pipeline | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const r = value as Record<string, unknown>
  if (type === 'video') {
    if (r.kind !== undefined && r.kind !== 'video') return undefined
    return parseVideo(r)
  }
  if (type === 'agent') {
    if (r.kind !== undefined && r.kind !== 'agent') return undefined
    return parseAgent(r)
  }
  return undefined
}

/** 分镜总时长（秒），用于编辑器提示与运行面板 */
export function totalShotSeconds(p: Pick<VideoPipeline, 'shots'>): number {
  return p.shots.reduce((n, s) => n + s.durationSec, 0)
}

/** 工作流的可检索文本：让分镜动作/台词、Agent 步骤能被全文搜索命中 */
export function pipelineText(p: Pipeline | undefined): string {
  if (!p) return ''
  if (p.kind === 'video') {
    return [
      p.logline,
      p.style,
      p.anchors?.characters ?? '',
      p.anchors?.scenes ?? '',
      ...p.shots.map((s) => [s.camera, s.action, s.dialogue ?? '', s.prompt, s.negative ?? ''].join(' ')),
      p.assembly?.transitions ?? '',
      p.assembly?.music ?? '',
      p.assembly?.subtitles ?? '',
    ].join('\n')
  }
  return [
    p.role,
    p.objective,
    p.tools.join(' '),
    p.guardrails ?? '',
    ...p.steps.map((s) => `${s.name} ${s.instruction}`),
  ].join('\n')
}
