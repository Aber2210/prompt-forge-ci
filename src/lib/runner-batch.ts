/**
 * 批量生成编排：顺序执行关键帧/片段计划、预算刹车与取消传播。
 * 从 runner.ts 拆出；单镜执行（runShot）仍由 runner.ts 提供。
 */
import { db } from './db.ts'
import { planGenerationBatch, type BatchOptions, type BatchStep } from './generationplan.ts'
import { isCanceled, projectSpend, runShot } from './runner.ts'

export interface BatchProgress {
  done: number
  total: number
  step: BatchStep
  status: 'ok' | 'failed'
  error?: string
}

export interface BatchResult {
  ok: number
  failed: number
  /** 未执行：暂停在关键帧后、没有提示词、或预算用尽 */
  skipped: number
  errors: { shotId: string; kind: BatchStep['kind']; error: string }[]
  /** 本次批量结束时的项目累计花费与预算（无预算时 budget 为空） */
  spent: number
  budget?: number
  stoppedByBudget: boolean
  canceled: boolean
}

/**
 * 顺序执行批量计划。单个镜头失败不中断整批——失败原因逐条收集，
 * 由 UI 汇总；否则一个坏镜头会让后面几十镜都跑不了。
 *
 * pauseAfterKeyframes=true 时只跑关键帧阶段，把"检查点"交给人的下一次操作。
 */
export async function runGenerationBatch(
  projectId: string,
  opts: BatchOptions,
  onProgress?: (p: BatchProgress) => void,
  signal?: AbortSignal,
): Promise<BatchResult> {
  const [shots, assets, project] = await Promise.all([
    db.shots.where('projectId').equals(projectId).sortBy('order'),
    db.assets.where('projectId').equals(projectId).toArray(),
    db.projects.get(projectId),
  ])
  const plan = planGenerationBatch(shots, assets, opts)
  const steps = opts.pauseAfterKeyframes ? plan.keyframes : [...plan.keyframes, ...plan.clips]
  let skipped = plan.warnings.length + (opts.pauseAfterKeyframes ? plan.clips.length : 0)

  let ok = 0
  let failed = 0
  let spent = await projectSpend(projectId)
  let stoppedByBudget = false
  let canceled = false
  const errors: BatchResult['errors'] = []

  for (let i = 0; i < steps.length; i++) {
    if (signal?.aborted) {
      canceled = true
      skipped += steps.length - i
      break
    }
    const step = steps[i]
    // 预算刹车：在发起下一步之前判断，避免"跑完才发现超支"
    if (project?.budget && project.budget > 0 && spent >= project.budget) {
      stoppedByBudget = true
      skipped += steps.length - i
      break
    }
    try {
      const run = await runShot(projectId, step.shotId, step.kind, { signal })
      spent += run.cost ?? 0
      ok++
      onProgress?.({ done: i + 1, total: steps.length, step, status: 'ok' })
    } catch (e) {
      if (isCanceled(e)) {
        canceled = true
        skipped += steps.length - i
        break
      }
      const error = e instanceof Error ? e.message : String(e)
      failed++
      errors.push({ shotId: step.shotId, kind: step.kind, error })
      onProgress?.({ done: i + 1, total: steps.length, step, status: 'failed', error })
    }
  }

  return {
    ok,
    failed,
    skipped,
    errors,
    spent,
    budget: project?.budget,
    stoppedByBudget,
    canceled,
  }
}
