/** 自 StudioView.tsx 拆分（原样迁移，行为不变）。 */
import { useEffect, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { ChevronDown, ChevronUp, Flag, ListChecks, Pencil, Play, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { db } from '../../lib/db.ts'
import type { PlanSkill, PlanStep } from '../../lib/types.ts'
import { projectSpend, projectSpendByProvider } from '../../lib/runner.ts'
import { loadProviderStore, providerSupports } from '../../lib/providers.ts'
import { cancelPlan, recoverPlan, resetPlan, resumePlan, runPlan, updatePlanSteps } from '../../lib/agentplan.ts'
import {
  movePlanStep,
  newPlanStep,
  nextPlanAction,
  planIdFor,
  planProgress,
  planStatusLabel,
  resultAt,
} from '../../lib/planmodel.ts'
import { Button, IconButton, Input, Select, useConfirm } from '../ui.tsx'
import { useUI } from '../../store.ts'
import { cn } from '../../lib/utils.ts'
import { useI18n } from '../../hooks/useI18n.ts'

/* ---------------- Agent 计划 ---------------- */

export const PLAN_STEP_STYLE: Record<string, string> = {
  pending: 'text-fg-subtle',
  running: 'text-accent',
  waiting: 'text-warn',
  done: 'text-ok',
  failed: 'text-danger',
  canceled: 'text-fg-muted',
}

export function PlanPanel({ projectId, budget, onClose }: { projectId: string; budget?: number; onClose: () => void }) {
  const { t } = useI18n()
  const plan = useLiveQuery(() => db.plans.get(planIdFor(projectId)), [projectId])
  // 面板卸载/切换项目时取消仍在运行的计划，避免后台继续生成且无入口停止
  useEffect(() => {
    return () => {
      cancelPlan(projectId)
    }
  }, [projectId])
  const spend = useLiveQuery(() => projectSpend(projectId), [projectId], 0)
  const providerStore = useLiveQuery(() => loadProviderStore(), [])
  const byProvider = useLiveQuery(() => projectSpendByProvider(projectId), [projectId], {})
  const toast = useUI((s) => s.toast)
  const { confirm, node } = useConfirm()
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draftSteps, setDraftSteps] = useState<PlanStep[]>([])

  // liveQuery 内不能写库（Dexie 会抛 "Readwrite transaction in liveQuery context"），
  // 恢复/创建计划必须放在 effect 里
  useEffect(() => {
    void recoverPlan(projectId).catch(() => {
      /* 面板打开失败由 UI 空态兜底 */
    })
  }, [projectId])

  if (!plan) {
    return <div className="p-4 text-[12px] text-fg-subtle">{t('studio.plan.loading')}</div>
  }

  const action = nextPlanAction(plan)
  const waiting = action.type === 'checkpoint' && resultAt(plan, action.index)?.status === 'waiting'
  const progress = planProgress(plan)

  const go = async () => {
    setBusy(true)
    try {
      const next = waiting ? await resumePlan(projectId) : await runPlan(projectId)
      if (next.status === 'done') toast(t('studio.plan.doneToast'))
      else if (next.status === 'paused') toast(next.note ?? t('studio.plan.paused'), 'info')
    } catch (e) {
      toast((e as Error).message || t('studio.plan.runFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const startEdit = () => {
    setDraftSteps(plan.steps.map((s) => ({ ...s })))
    setEditing(true)
  }

  const saveEdit = async () => {
    setBusy(true)
    try {
      await updatePlanSteps(projectId, draftSteps)
      toast(t('studio.plan.updatedToast'))
      setEditing(false)
    } catch (e) {
      toast((e as Error).message || t('common.saveFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const setStepType = (id: string, type: string) => {
    setDraftSteps((ds) =>
      ds.map((s) => {
        if (s.id !== id) return s
        if (type === 'checkpoint') {
          return { id, kind: 'checkpoint', title: s.title || t('studio.plan.step.checkpoint') }
        }
        const skill = type as PlanSkill
        const title =
          skill === 'keyframes.generate'
            ? t('studio.plan.step.keyframes')
            : skill === 'clips.generate'
              ? t('studio.plan.step.clips')
              : t('studio.plan.step.snapshot')
        return {
          id,
          kind: 'skill',
          skill,
          title: s.title || title,
          ...(skill === 'project.snapshot' ? {} : { scope: s.scope ?? 'missing' }),
        }
      }),
    )
  }

  const updateStep = (id: string, patch: Partial<PlanStep>) => {
    setDraftSteps((ds) => ds.map((s) => (s.id === id ? { ...s, ...patch } : s)))
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <ListChecks size={15} />
        <div className="text-[14px] font-semibold">{t('studio.plan.title')}</div>
        <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-fg-muted">
          {planStatusLabel(plan.status)}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <IconButton
            title={t('studio.plan.editTitle')}
            disabled={busy || plan.status === 'running' || editing}
            onClick={startEdit}
          >
            <Pencil size={14} />
          </IconButton>
          <IconButton
            title={t('studio.plan.resetTitle')}
            onClick={() =>
              confirm(t('studio.plan.resetConfirm'), () => {
                void resetPlan(projectId).then(() => toast(t('studio.plan.resetToast')))
              })
            }
          >
            <RotateCcw size={14} />
          </IconButton>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        <div>
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
            <div
              className="h-full bg-accent transition-all"
              style={{ width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%` }}
            />
          </div>
          <div className="mt-1 flex items-center justify-between text-[11px] text-fg-subtle">
            <span>{t('studio.plan.stepsProgress', { done: progress.done, total: progress.total })}</span>
            <span>
              {t('studio.plan.spent', { amount: `$${spend.toFixed(2)}` })}
              {budget ? ` / $${budget.toFixed(2)}` : ''}
            </span>
          </div>
          {Object.keys(byProvider).length > 1 && (
            <div className="mt-1 text-[10.5px] text-fg-subtle">
              {t('studio.plan.byProvider')}
              {Object.entries(byProvider)
                .map(([name, cost]) => `${name} $${cost.toFixed(2)}`)
                .join(' · ')}
            </div>
          )}
        </div>

        {plan.note && (
          <div className="rounded-lg bg-surface-2 px-3 py-2 text-[11.5px] leading-relaxed text-fg-muted">
            {plan.note}
          </div>
        )}

        {editing ? (
          <>
            {draftSteps.map((s, i) => (
              <div key={s.id} className="space-y-2 rounded-xl border border-border p-3">
                <div className="flex items-center gap-1.5">
                  <Input
                    value={s.title}
                    onChange={(e) => updateStep(s.id, { title: e.target.value })}
                    className="h-8 text-[12px]"
                  />
                  <IconButton
                    title={t('studio.plan.moveUp')}
                    disabled={i === 0}
                    onClick={() => setDraftSteps((ds) => movePlanStep(ds, i, -1))}
                  >
                    <ChevronUp size={13} />
                  </IconButton>
                  <IconButton
                    title={t('studio.plan.moveDown')}
                    disabled={i === draftSteps.length - 1}
                    onClick={() => setDraftSteps((ds) => movePlanStep(ds, i, 1))}
                  >
                    <ChevronDown size={13} />
                  </IconButton>
                  <IconButton
                    title={t('ui.delete')}
                    className="text-danger"
                    onClick={() => setDraftSteps((ds) => ds.filter((x) => x.id !== s.id))}
                  >
                    <Trash2 size={13} />
                  </IconButton>
                </div>
                <div className="flex gap-2">
                  <Select
                    value={s.kind === 'checkpoint' ? 'checkpoint' : s.skill}
                    onChange={(e) => setStepType(s.id, e.target.value)}
                    className="h-8 text-[12px]"
                  >
                    <option value="keyframes.generate">{t('studio.plan.step.keyframes')}</option>
                    <option value="clips.generate">{t('studio.plan.step.clips')}</option>
                    <option value="project.snapshot">{t('studio.plan.step.snapshot')}</option>
                    <option value="checkpoint">{t('studio.plan.step.checkpoint')}</option>
                  </Select>
                  {s.kind === 'skill' && s.skill !== 'project.snapshot' && (
                    <Select
                      value={s.scope ?? 'missing'}
                      onChange={(e) => updateStep(s.id, { scope: e.target.value as 'missing' | 'all' })}
                      className="h-8 text-[12px]"
                    >
                      <option value="missing">{t('studio.plan.scope.missing')}</option>
                      <option value="all">{t('studio.plan.scope.all')}</option>
                    </Select>
                  )}
                  {s.kind === 'skill' && s.skill !== 'project.snapshot' && (
                    <Select
                      value={s.providerId ?? ''}
                      onChange={(e) => updateStep(s.id, { providerId: e.target.value || undefined })}
                      className="h-8 text-[12px]"
                    >
                      <option value="">{t('studio.plan.autoProvider')}</option>
                      {(providerStore?.providers ?? [])
                        .filter((p) => providerSupports(p, s.skill === 'keyframes.generate' ? 'keyframe' : 'clip'))
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                    </Select>
                  )}
                </div>
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setDraftSteps((ds) => [...ds, newPlanStep('keyframes')])}
              >
                <Plus size={12} /> {t('studio.plan.add.keyframes')}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setDraftSteps((ds) => [...ds, newPlanStep('clips')])}>
                <Plus size={12} /> {t('studio.plan.add.clips')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setDraftSteps((ds) => [...ds, newPlanStep('checkpoint')])}
              >
                <Plus size={12} /> {t('studio.plan.step.checkpoint')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setDraftSteps((ds) => [...ds, newPlanStep('snapshot')])}
              >
                <Plus size={12} /> {t('studio.plan.add.snapshot')}
              </Button>
            </div>
            <p className="text-[10.5px] leading-relaxed text-warn">{t('studio.plan.editWarn')}</p>
          </>
        ) : (
          <>
            {plan.steps.map((s, i) => {
              const r = resultAt(plan, i)
              const current = plan.cursor === i && plan.status !== 'done'
              return (
                <div
                  key={s.id}
                  className={cn('rounded-xl border p-3', current ? 'border-accent/50 bg-accent/5' : 'border-border')}
                >
                  <div className="flex items-center gap-2 text-[12.5px]">
                    <span className="text-fg-muted">
                      {s.kind === 'checkpoint' ? <Flag size={13} /> : <Play size={13} />}
                    </span>
                    <span className="font-medium">{s.title}</span>
                    <span className={cn('ml-auto text-[10.5px]', PLAN_STEP_STYLE[r?.status ?? 'pending'])}>
                      {
                        {
                          pending: t('studio.plan.status.pending'),
                          running: t('studio.plan.status.running'),
                          waiting: t('studio.plan.status.waiting'),
                          done: t('studio.plan.status.done'),
                          failed: t('studio.plan.status.failed'),
                          canceled: t('studio.plan.status.canceled'),
                        }[r?.status ?? 'pending']
                      }
                    </span>
                  </div>
                  {r && (r.ok !== undefined || r.failed !== undefined || r.skipped !== undefined) && (
                    <div className="mt-1 text-[11px] text-fg-subtle">
                      {t('studio.plan.resultSummary', {
                        ok: r.ok ?? 0,
                        failed: r.failed ?? 0,
                        skipped: r.skipped ?? 0,
                      })}
                    </div>
                  )}
                  {r?.error && <div className="mt-1 text-[11px] leading-relaxed text-danger">{r.error}</div>}
                </div>
              )
            })}

            <p className="text-[10.5px] leading-relaxed text-fg-subtle">{t('studio.plan.note')}</p>
          </>
        )}
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
        {editing ? (
          <>
            <Button variant="ghost" onClick={() => setEditing(false)} disabled={busy}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" onClick={() => void saveEdit()} disabled={busy}>
              {busy ? t('studio.plan.saving') : t('studio.plan.saveEdit')}
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t('ui.close')}
            </Button>
            {busy && (
              <Button variant="outline" onClick={() => cancelPlan(projectId)}>
                {t('studio.plan.stop')}
              </Button>
            )}
            <Button variant="primary" disabled={busy || plan.status === 'done'} onClick={() => void go()}>
              {busy
                ? t('studio.plan.running')
                : plan.status === 'done'
                  ? t('studio.plan.finished')
                  : plan.status === 'idle'
                    ? t('studio.plan.start')
                    : waiting
                      ? t('studio.plan.resumeConfirmed')
                      : t('studio.plan.resume')}
            </Button>
          </>
        )}
      </div>
      {node}
    </div>
  )
}
