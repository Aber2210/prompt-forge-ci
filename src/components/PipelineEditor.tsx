/**
 * 智能体编排编辑器。
 *
 * 视频分镜已迁到 Studio（components/studio/StudioView），这里只保留 agent：
 * 角色、目标、工具、步骤（人工检查点）与护栏。执行交给外部 Agent 运行时。
 */
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import type { AgentPipeline, AgentStep, Pipeline } from '../lib/types.ts'
import { MAX_STEPS } from '../lib/pipeline.ts'
import { uid } from '../lib/utils.ts'
import { useI18n } from '../hooks/useI18n.ts'
import { Button, Checkbox, IconButton, Input, Label, Textarea } from './ui.tsx'

const blankAgent = (): AgentPipeline => ({
  kind: 'agent',
  role: '',
  objective: '',
  tools: [],
  steps: [],
  guardrails: '',
})

export function AgentPipelineEditor({ value, onChange }: { value?: Pipeline; onChange: (p: Pipeline) => void }) {
  const { t } = useI18n()
  const v = value?.kind === 'agent' ? value : blankAgent()
  const set = (patch: Partial<AgentPipeline>) => onChange({ ...v, ...patch })
  const setStep = (i: number, patch: Partial<AgentStep>) =>
    set({ steps: v.steps.map((s, idx) => (idx === i ? { ...s, ...patch } : s)) })
  const move = (i: number, d: number) => {
    const j = i + d
    if (j < 0 || j >= v.steps.length) return
    const next = [...v.steps]
    ;[next[i], next[j]] = [next[j], next[i]]
    set({ steps: next })
  }

  return (
    <div className="space-y-2.5 rounded-xl border border-border p-3">
      <div className="text-[11px] font-medium uppercase tracking-wide text-fg-subtle">{t('editor.pipeline.title')}</div>
      <div>
        <Label>{t('editor.pipeline.role')}</Label>
        <Input
          value={v.role}
          onChange={(e) => set({ role: e.target.value })}
          placeholder={t('editor.pipeline.rolePlaceholder')}
          className="h-8"
        />
      </div>
      <div>
        <Label>{t('editor.pipeline.objective')}</Label>
        <Textarea
          value={v.objective}
          onChange={(e) => set({ objective: e.target.value })}
          placeholder={t('editor.pipeline.objectivePlaceholder')}
          className="min-h-[60px] resize-y text-[12px]"
        />
      </div>
      <div>
        <Label>{t('editor.pipeline.tools')}</Label>
        <Input
          value={v.tools.join(', ')}
          onChange={(e) =>
            set({
              tools: e.target.value
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean)
                .slice(0, 50),
            })
          }
          placeholder="web.search, file.read, image.generate"
          className="h-8 font-mono text-[12px]"
        />
      </div>
      <div className="space-y-2">
        <Label>{t('editor.pipeline.steps')}</Label>
        {v.steps.map((s, i) => (
          <div key={s.id} className="space-y-1.5 rounded-xl border border-border p-2.5">
            <div className="flex items-center gap-1.5">
              <span className="w-6 shrink-0 text-[11px] tabular-nums text-fg-subtle">#{i + 1}</span>
              <Input
                value={s.name}
                onChange={(e) => setStep(i, { name: e.target.value })}
                placeholder={t('editor.pipeline.stepNamePlaceholder')}
                className="h-7 flex-1 text-[12px]"
              />
              <label className="flex shrink-0 items-center gap-1 text-[11px] text-fg-muted">
                <Checkbox checked={!!s.checkpoint} onChange={(x) => setStep(i, { checkpoint: x })} />
                {t('editor.pipeline.checkpoint')}
              </label>
              <IconButton className="h-7 w-7" title={t('sidebar.moveUp')} onClick={() => move(i, -1)}>
                <ArrowUp size={12} />
              </IconButton>
              <IconButton className="h-7 w-7" title={t('sidebar.moveDown')} onClick={() => move(i, 1)}>
                <ArrowDown size={12} />
              </IconButton>
              <IconButton
                className="h-7 w-7 text-danger"
                title={t('editor.pipeline.deleteStep')}
                onClick={() => set({ steps: v.steps.filter((_, idx) => idx !== i) })}
              >
                <Trash2 size={12} />
              </IconButton>
            </div>
            <Textarea
              value={s.instruction}
              onChange={(e) => setStep(i, { instruction: e.target.value })}
              placeholder={t('editor.pipeline.stepInstructionPlaceholder')}
              className="min-h-[52px] resize-y text-[12px]"
            />
          </div>
        ))}
        <Button
          size="sm"
          variant="outline"
          disabled={v.steps.length >= MAX_STEPS}
          onClick={() =>
            set({ steps: [...v.steps, { id: uid('step_'), name: '', instruction: '', checkpoint: false }] })
          }
        >
          <Plus size={13} /> {t('editor.pipeline.addStep')}
        </Button>
      </div>
      <details className="text-[12px]">
        <summary className="cursor-pointer text-[11px] font-medium uppercase tracking-wide text-fg-subtle hover:text-fg">
          {t('editor.pipeline.guardrails')}
        </summary>
        <Textarea
          value={v.guardrails ?? ''}
          onChange={(e) => set({ guardrails: e.target.value })}
          placeholder={t('editor.pipeline.guardrailsPlaceholder')}
          className="mt-1.5 min-h-[52px] resize-y text-[12px]"
        />
      </details>
    </div>
  )
}
