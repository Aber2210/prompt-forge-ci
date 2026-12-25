/**
 * Agent 计划的纯模型：默认步骤、下一步动作、进度统计。
 *
 * 不碰 DB / 网络，方便在 Node 里断言状态机；执行器在 agentplan.ts。
 */

import type { PlanStep, ProjectPlan } from './types.ts'
import { getLang, translate, type I18nKey } from './i18n.ts'

export const planIdFor = (projectId: string): string => `plan_${projectId}`

export function defaultPlan(projectId: string): ProjectPlan {
  const now = Date.now()
  const lang = getLang()
  const steps: PlanStep[] = [
    {
      id: 'keyframes',
      kind: 'skill',
      skill: 'keyframes.generate',
      title: translate(lang, 'labels.planStep.keyframes'),
      scope: 'missing',
    },
    {
      id: 'review-keyframes',
      kind: 'checkpoint',
      title: translate(lang, 'labels.planStep.reviewKeyframes'),
    },
    {
      id: 'clips',
      kind: 'skill',
      skill: 'clips.generate',
      title: translate(lang, 'labels.planStep.clips'),
      scope: 'missing',
    },
    {
      id: 'review-clips',
      kind: 'checkpoint',
      title: translate(lang, 'labels.planStep.reviewClips'),
    },
    {
      id: 'snapshot',
      kind: 'skill',
      skill: 'project.snapshot',
      title: translate(lang, 'labels.planStep.snapshot'),
    },
  ]
  return {
    id: planIdFor(projectId),
    projectId,
    status: 'idle',
    cursor: 0,
    steps,
    results: [],
    createdAt: now,
    updatedAt: now,
  }
}

export type PlanAction =
  | { type: 'done' }
  | { type: 'checkpoint'; index: number; step: PlanStep }
  | { type: 'skill'; index: number; step: PlanStep }

export function nextPlanAction(plan: ProjectPlan): PlanAction {
  if (plan.cursor >= plan.steps.length) return { type: 'done' }
  const step = plan.steps[plan.cursor]
  return step.kind === 'checkpoint'
    ? { type: 'checkpoint', index: plan.cursor, step }
    : { type: 'skill', index: plan.cursor, step }
}

export function resultAt(plan: ProjectPlan, index: number) {
  return plan.results.find((r) => r.index === index)
}

export function planProgress(plan: ProjectPlan): { done: number; total: number } {
  return {
    done: plan.results.filter((r) => r.status === 'done').length,
    total: plan.steps.length,
  }
}

export function planStatusLabel(status: ProjectPlan['status']): string {
  const key = (
    {
      idle: 'labels.planStatus.idle',
      running: 'labels.planStatus.running',
      paused: 'labels.planStatus.paused',
      done: 'labels.planStatus.done',
    } as const
  )[status]
  return translate(getLang(), key)
}

/* ---------------- 编辑 ---------------- */

export type NewStepKind = 'keyframes' | 'clips' | 'snapshot' | 'checkpoint'

type StepTemplate = Omit<PlanStep, 'id' | 'title'> & { titleKey: I18nKey }

const STEP_TEMPLATES: Record<NewStepKind, StepTemplate> = {
  keyframes: { kind: 'skill', skill: 'keyframes.generate', titleKey: 'labels.planStep.keyframes', scope: 'missing' },
  clips: { kind: 'skill', skill: 'clips.generate', titleKey: 'labels.planStep.clips', scope: 'missing' },
  snapshot: { kind: 'skill', skill: 'project.snapshot', titleKey: 'labels.planStep.snapshot' },
  checkpoint: { kind: 'checkpoint', titleKey: 'labels.planStep.checkpoint' },
}

export function newPlanStep(kind: NewStepKind): PlanStep {
  const { titleKey, ...rest } = STEP_TEMPLATES[kind]
  return {
    id: `step_${crypto.randomUUID().slice(0, 6)}`,
    title: translate(getLang(), titleKey),
    ...rest,
  }
}

/** 上移/下移一步；越界原样返回（调用方不必自己判边界） */
export function movePlanStep(steps: PlanStep[], index: number, dir: -1 | 1): PlanStep[] {
  const target = index + dir
  if (index < 0 || index >= steps.length || target < 0 || target >= steps.length) return steps
  const next = [...steps]
  ;[next[index], next[target]] = [next[target], next[index]]
  return next
}

/** 返回错误文案；空字符串表示合法 */
export function validatePlanSteps(steps: PlanStep[]): string {
  if (!steps.length) return '计划至少需要一步'
  const ids = new Set<string>()
  for (const s of steps) {
    if (!s.id) return '存在缺少 id 的步骤'
    if (ids.has(s.id)) return '步骤 id 重复'
    ids.add(s.id)
    if (!s.title.trim()) return '步骤标题不能为空'
    if (s.kind === 'skill') {
      if (!s.skill) return `步骤「${s.title}」缺少技能`
      if (s.skill !== 'project.snapshot' && s.scope !== 'missing' && s.scope !== 'all') {
        return `步骤「${s.title}」缺少生成范围`
      }
    }
  }
  return ''
}
