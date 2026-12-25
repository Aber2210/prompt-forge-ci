/**
 * Agent 计划执行器：把"关键帧 → 检查点 → 片段 → 检查点 → 快照"跑成可恢复的流程。
 *
 * 关键约束：
 *   - 每完成一步就落库；刷新后 cursor 还在，能从断点继续；
 *   - 检查点只暂停，不自动通过——必须人点"继续"；
 *   - 单镜失败立即暂停在当前步骤；已成功的资产保留，继续时 missing 只补缺；
 *   - 预算由 runShot 统一拦截，计划层不重复实现。
 */

import { db } from './db.ts'
import type { PlanStep, PlanStepResult, ProjectPlan } from './types.ts'
import { defaultPlan, nextPlanAction, planIdFor, resultAt, validatePlanSteps } from './planmodel.ts'
import { loadProvider, runShot, isCanceled, GenerationCanceledError } from './runner.ts'
import { planGenerationBatch } from './generationplan.ts'
import { saveProjectVersion } from './projectversions.ts'
import { createKeyedExclusive } from './concurrency.ts'

/** 进程内活跃计划锁：用于区分"真的在跑"与"上次刷新中断"，并按项目同步占位 */
const planLock = createKeyedExclusive<string>()
/** 每个项目一个取消控制器 */
const controllers = new Map<string, AbortController>()
/** 控制器注册前收到的取消（同步占位/await 窗口内点击停止）先登记，注册后立即生效 */
const pendingCancel = new Set<string>()

/** 用户主动停止：当前请求会被 abort，计划落到 paused */
export function cancelPlan(projectId: string): void {
  const ctrl = controllers.get(projectId)
  if (ctrl) ctrl.abort()
  else pendingCancel.add(projectId)
}

function upsert(results: PlanStepResult[], next: PlanStepResult): PlanStepResult[] {
  const i = results.findIndex((r) => r.index === next.index)
  if (i < 0) return [...results, next]
  return results.map((r, idx) => (idx === i ? { ...r, ...next } : r))
}

async function save(plan: ProjectPlan, patch: Partial<ProjectPlan> = {}): Promise<ProjectPlan> {
  const next = { ...plan, ...patch, updatedAt: Date.now() }
  await db.plans.put(next)
  return next
}

export async function ensurePlan(projectId: string): Promise<ProjectPlan> {
  const existing = await db.plans.get(planIdFor(projectId))
  if (existing) return existing
  const plan = defaultPlan(projectId)
  await db.plans.put(plan)
  return plan
}

export async function resetPlan(projectId: string): Promise<ProjectPlan> {
  const plan = defaultPlan(projectId)
  await db.plans.put(plan)
  return plan
}

/**
 * 修改计划结构。结构一变，旧的 cursor/results 就失去意义，统一重置为 idle。
 * 已生成的资产保留——它们属于项目，不属于计划。
 * 运行中的计划禁止改结构，避免执行器读到半套步骤。
 */
export async function updatePlanSteps(projectId: string, steps: ProjectPlan['steps']): Promise<ProjectPlan> {
  const plan = await ensurePlan(projectId)
  if (plan.status === 'running' && planLock.isHeld(projectId)) throw new Error('计划执行中，不能修改步骤')
  const error = validatePlanSteps(steps)
  if (error) throw new Error(error)
  const next: ProjectPlan = {
    ...plan,
    steps: steps.map((s) => ({ ...s })),
    cursor: 0,
    results: [],
    status: 'idle',
    note: '计划已更新，进度已重置',
    updatedAt: Date.now(),
  }
  await db.plans.put(next)
  return next
}

/** 上次运行未正常结束（刷新/关页）→ 标为暂停，避免 UI 永远显示"执行中" */
export async function recoverPlan(projectId: string): Promise<ProjectPlan> {
  const plan = await ensurePlan(projectId)
  if (plan.status === 'running' && !planLock.isHeld(projectId)) {
    return save(plan, { status: 'paused', note: '上次执行中断，可继续或重置' })
  }
  return plan
}

async function executeSkill(
  skill: NonNullable<PlanStep['skill']>,
  projectId: string,
  scope: 'missing' | 'all',
  onProgress: (note: string) => Promise<void>,
  signal?: AbortSignal,
  providerId?: string,
): Promise<{ ok: number; failed: number; skipped: number }> {
  if (skill === 'project.snapshot') {
    const v = await saveProjectVersion(projectId, 'Agent 计划', true)
    if (!v) throw new Error('项目不存在，无法保存快照')
    return { ok: 1, failed: 0, skipped: 0 }
  }

  const kind = skill === 'keyframes.generate' ? 'keyframe' : 'clip'
  const [shots, assets] = await Promise.all([
    db.shots.where('projectId').equals(projectId).sortBy('order'),
    db.assets.where('projectId').equals(projectId).toArray(),
  ])
  const plan = planGenerationBatch(shots, assets, {
    keyframes: kind === 'keyframe' ? scope : 'off',
    clips: kind === 'clip' ? scope : 'off',
    pauseAfterKeyframes: false,
  })
  const steps = kind === 'keyframe' ? plan.keyframes : plan.clips
  let ok = 0
  for (let i = 0; i < steps.length; i++) {
    if (signal?.aborted) throw new GenerationCanceledError()
    await onProgress(`${kind === 'keyframe' ? '关键帧' : '片段'} ${i + 1}/${steps.length}`)
    try {
      await runShot(projectId, steps[i].shotId, kind, { signal, providerId })
      ok++
    } catch (e) {
      if (isCanceled(e)) throw e
      const msg = e instanceof Error ? e.message : String(e)
      throw new Error(`镜头 #${steps[i].index} 失败：${msg}`, { cause: e })
    }
  }
  return { ok, failed: 0, skipped: plan.warnings.length }
}

async function execute(initial: ProjectPlan, signal?: AbortSignal): Promise<ProjectPlan> {
  let plan = initial
  while (true) {
    if (signal?.aborted) {
      return save(plan, { status: 'paused', note: '已取消' })
    }
    const action = nextPlanAction(plan)
    if (action.type === 'done') {
      return save(plan, { status: 'done', cursor: plan.steps.length, note: '计划已完成' })
    }

    if (action.type === 'checkpoint') {
      const results = upsert(plan.results, {
        index: action.index,
        status: 'waiting',
        at: Date.now(),
      })
      return save(plan, { status: 'paused', results, note: `等待确认：${action.step.title}` })
    }

    const step = action.step
    try {
      const stat = await executeSkill(
        step.skill!,
        plan.projectId,
        step.scope ?? 'missing',
        async (note) => {
          plan = await save(plan, { note })
        },
        signal,
        step.providerId,
      )
      const results = upsert(plan.results, {
        index: action.index,
        status: 'done',
        ok: stat.ok,
        failed: stat.failed,
        skipped: stat.skipped,
        at: Date.now(),
      })
      plan = await save(plan, {
        cursor: action.index + 1,
        results,
        note: `${step.title}完成`,
      })
    } catch (e) {
      const canceled = isCanceled(e) || signal?.aborted === true
      const message = canceled ? '已取消' : e instanceof Error ? e.message : String(e)
      const results = upsert(plan.results, {
        index: action.index,
        status: canceled ? 'canceled' : 'failed',
        error: canceled ? undefined : message,
        at: Date.now(),
      })
      return save(plan, {
        status: 'paused',
        results,
        note: canceled ? '已取消' : `失败：${message}`,
      })
    }
  }
}

/** 从 cursor 开始执行；遇到检查点或失败即暂停 */
export async function runPlan(projectId: string): Promise<ProjectPlan> {
  // 同步占位必须在任何 await 之前完成：避免两个并发调用都通过检查后各跑一遍计划（重复生成/重复计费）
  const release = planLock.tryAcquire(projectId)
  if (!release) throw new Error('计划正在执行中')
  try {
    let plan = await ensurePlan(projectId)
    if (plan.status === 'done') return plan
    const provider = await loadProvider()
    if (!provider) throw new Error('未配置生成服务，请先在工作室设置里填写 HTTP 端点')

    const ctrl = new AbortController()
    controllers.set(projectId, ctrl)
    if (pendingCancel.delete(projectId)) ctrl.abort()
    plan = await save(plan, { status: 'running', note: '开始执行' })
    return await execute(plan, ctrl.signal)
  } finally {
    controllers.delete(projectId)
    pendingCancel.delete(projectId)
    release()
  }
}

/**
 * 从检查点继续：先把 waiting 的检查点标为 done 并前移 cursor，再执行。
 * 若暂停原因是失败（cursor 停在 skill），则直接重跑该 skill。
 */
export async function resumePlan(projectId: string): Promise<ProjectPlan> {
  const release = planLock.tryAcquire(projectId)
  if (!release) throw new Error('计划正在执行中')
  try {
    let plan = await ensurePlan(projectId)
    if (plan.status === 'done') return plan

    const action = nextPlanAction(plan)
    if (action.type === 'checkpoint' && resultAt(plan, action.index)?.status === 'waiting') {
      const results = upsert(plan.results, { index: action.index, status: 'done', at: Date.now() })
      plan = await save(plan, { cursor: action.index + 1, results })
    }
    const provider = await loadProvider()
    if (!provider) throw new Error('未配置生成服务，请先在工作室设置里填写 HTTP 端点')

    const ctrl = new AbortController()
    controllers.set(projectId, ctrl)
    if (pendingCancel.delete(projectId)) ctrl.abort()
    plan = await save(plan, { status: 'running', note: '继续执行' })
    return await execute(plan, ctrl.signal)
  } finally {
    controllers.delete(projectId)
    pendingCancel.delete(projectId)
    release()
  }
}
