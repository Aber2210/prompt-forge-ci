/**
 * 批量生成计划：决定"跑哪些镜头、按什么顺序、哪些跳过"。
 *
 * 纯函数，不碰 DB/网络：
 *   - 关键帧阶段在前，片段阶段在后；
 *   - missing 模式只补缺（已有资产不重复花钱）；
 *   - 没提示词的镜头跳过并给出警告，而不是发一个空请求。
 *
 * 检查点由调用方实现：pauseAfterKeyframes=true 时只执行关键帧阶段，
 * 人工检查后再发起片段阶段，避免"一键跑完才发现关键帧全错"。
 */

import type { ProjectAsset, Shot } from './types.ts'
import type { GenerationKind } from './generation.ts'
import { getLang, translate, type Lang } from './i18n.ts'

export type BatchScope = 'off' | 'missing' | 'all'

export interface BatchOptions {
  keyframes: BatchScope
  clips: BatchScope
  pauseAfterKeyframes: boolean
}

export interface BatchStep {
  shotId: string
  /** 1-based 镜号，用于进度展示 */
  index: number
  kind: GenerationKind
}

export interface BatchPlan {
  keyframes: BatchStep[]
  clips: BatchStep[]
  /** 跳过的镜头与原因，例如没有提示词 */
  warnings: string[]
}

function has(assets: ProjectAsset[], shotId: string, kind: ProjectAsset['kind']): boolean {
  return assets.some((a) => a.shotId === shotId && a.kind === kind)
}

function want(scope: BatchScope, hasAsset: boolean): boolean {
  if (scope === 'off') return false
  return scope === 'all' || !hasAsset
}

export function planGenerationBatch(
  shots: Shot[],
  assets: ProjectAsset[],
  opts: BatchOptions,
  lang: Lang = getLang(),
): BatchPlan {
  const ordered = [...shots].sort((a, b) => a.order - b.order)
  const keyframes: BatchStep[] = []
  const clips: BatchStep[] = []
  const warnings: string[] = []
  ordered.forEach((s, i) => {
    if (!s.prompt.trim() && !s.action.trim()) {
      warnings.push(translate(lang, 'labels.batch.warningNoPrompt', { index: i + 1 }))
      return
    }
    if (want(opts.keyframes, has(assets, s.id, 'keyframe'))) {
      keyframes.push({ shotId: s.id, index: i + 1, kind: 'keyframe' })
    }
    if (want(opts.clips, has(assets, s.id, 'clip'))) {
      clips.push({ shotId: s.id, index: i + 1, kind: 'clip' })
    }
  })

  return { keyframes, clips, warnings }
}

export function batchStepLabel(step: BatchStep): string {
  const lang = getLang()
  return translate(lang, 'labels.batch.step', {
    index: step.index,
    kind: translate(lang, step.kind === 'keyframe' ? 'labels.batch.kind.keyframe' : 'labels.batch.kind.clip'),
  })
}
