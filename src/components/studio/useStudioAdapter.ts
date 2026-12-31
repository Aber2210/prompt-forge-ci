import { useMemo, useState } from 'react'
import type { Prompt, PromptType } from '../../lib/types.ts'
import { copyText } from '../../lib/utils.ts'
import { useUI } from '../../store.ts'
import { createPrompt } from '../../lib/actions.ts'
import { useI18n } from '../../hooks/useI18n.ts'

/** 平台适配器的最小公共形状（图像 Platform / 视频 VideoPlatform 均满足） */
export interface StudioPlatformBase {
  id: string
  name: string
  vendor: string
  desc: string
  lang: 'en' | 'zh' | 'both'
}

export interface StudioOutputBase {
  prompt: string
  negative?: string
  params?: string
}

interface StudioAdapterOptions<
  TIr extends { mode: M; subject: string; negative?: string },
  M extends string,
  TPlatform extends StudioPlatformBase,
  TOutput extends StudioOutputBase,
> {
  sample: TIr
  initialPlatformId: string
  platformsFor: (mode: M) => TPlatform[]
  adapt: (id: string, ir: TIr) => TOutput
  adaptAll: (ir: TIr) => { platform: TPlatform; output: TOutput }[]
  prompts: Prompt[]
  /** 可从现有提示词载入的类型 */
  sourceTypes: PromptType[]
  /** 存入提示词库时的标题/描述/标签等差异项 */
  buildSave: (ctx: { ir: TIr; output: TOutput; platform: TPlatform }) => {
    title: string
    type: PromptType
    description: string
    tags: string[]
  }
}

/**
 * 平台适配工作台共享状态：描述表单、平台选择/对比、复制、从现有提示词载入、
 * 存入提示词库。ImageStudio 与 VideoStudio 的同一套交互只在这里维护一份。
 */
export function useStudioAdapter<
  TIr extends { mode: M; subject: string; negative?: string },
  M extends string,
  TPlatform extends StudioPlatformBase,
  TOutput extends StudioOutputBase,
>(opts: StudioAdapterOptions<TIr, M, TPlatform, TOutput>) {
  const { t } = useI18n()
  const toast = useUI((s) => s.toast)
  const setEditing = useUI((s) => s.setEditing)

  const [ir, setIr] = useState<TIr>({ ...opts.sample })
  const [platformId, setPlatformId] = useState(opts.initialPlatformId)
  const [compare, setCompare] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)

  const set = <K extends keyof TIr>(k: K, v: TIr[K]) => setIr((s) => ({ ...s, [k]: v }))

  const { platformsFor, adapt, adaptAll } = opts
  const candidates = useMemo(() => platformsFor(ir.mode), [ir.mode, platformsFor])
  // 切换模式时若当前平台不支持新模式，活动平台回退到第一个支持的
  const activeId = candidates.some((p) => p.id === platformId) ? platformId : candidates[0]?.id
  const output = useMemo(() => (activeId ? adapt(activeId, ir) : null), [activeId, ir, adapt])
  const platform = candidates.find((p) => p.id === activeId)
  const allOutputs = useMemo(() => (compare ? adaptAll(ir) : []), [compare, ir, adaptAll])
  const importablePrompts = useMemo(
    () => opts.prompts.filter((p) => opts.sourceTypes.includes(p.type)).slice(0, 200),
    [opts.prompts, opts.sourceTypes],
  )

  const switchMode = (m: M) => {
    setIr((s) => ({ ...s, mode: m }))
    const next = opts.platformsFor(m)
    if (!next.some((p) => p.id === platformId)) setPlatformId(next[0]?.id ?? '')
  }

  const copy = async (key: string, text: string) => {
    const ok = await copyText(text)
    if (ok) {
      setCopied(key)
      setTimeout(() => setCopied((c) => (c === key ? null : c)), 1600)
    } else {
      toast(t('studio.adapter.copyFailed'), 'error')
    }
  }

  const importFrom = (id: string) => {
    const p = opts.prompts.find((x) => x.id === id)
    if (!p) return
    setIr((s) => ({ ...s, subject: p.content.slice(0, 300), negative: p.negative ?? s.negative }))
    toast(t('studio.adapter.importedToast'))
  }

  const saveToLibrary = async () => {
    if (!output || !platform) return
    const spec = opts.buildSave({ ir, output, platform })
    const p = await createPrompt({
      title: spec.title,
      content: output.prompt,
      type: spec.type,
      negative: output.negative,
      model: platform.name,
      description: spec.description,
      tags: spec.tags,
    })
    toast(t('studio.adapter.savedToast'))
    setEditing(p.id)
  }

  return {
    ir,
    setIr,
    set,
    setPlatformId,
    compare,
    setCompare,
    copied,
    copy,
    candidates,
    activeId,
    output,
    platform,
    allOutputs,
    importablePrompts,
    importFrom,
    saveToLibrary,
    switchMode,
  }
}
