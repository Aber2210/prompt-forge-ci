/** 项目版本与批量生成弹窗（从原 StudioView 拆出；ProviderDialog 已独立为 ProviderDialog.tsx）。 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { History } from 'lucide-react'
import type { ProjectAsset, Shot } from '../../lib/types.ts'
import { listProjectVersions, restoreProjectVersion, saveProjectVersion } from '../../lib/projectversions.ts'
import { loadProvider, projectSpend } from '../../lib/runner.ts'
import { runGenerationBatch } from '../../lib/runner-batch.ts'
import { batchStepLabel, planGenerationBatch, type BatchOptions, type BatchScope } from '../../lib/generationplan.ts'
import { Button, Checkbox, Label, Modal, Select, useConfirm } from '../ui.tsx'
import { useUI } from '../../store.ts'
import { useI18n } from '../../hooks/useI18n.ts'

/* ---------------- 项目版本 ---------------- */

export function ProjectVersions({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const { t } = useI18n()
  const versions = useLiveQuery(() => listProjectVersions(projectId), [projectId], [])
  const toast = useUI((s) => s.toast)
  const { confirm, node } = useConfirm()
  const [busy, setBusy] = useState(false)

  const saveNow = async () => {
    setBusy(true)
    try {
      await saveProjectVersion(projectId, t('studio.versions.manualNote'), true)
      toast(t('studio.versions.savedToast'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <History size={15} />
        <div className="text-[14px] font-semibold">{t('studio.versions.title')}</div>
        <span className="text-[11px] text-fg-subtle">{t('studio.versions.keepLimit', { count: 20 })}</span>
        <Button className="ml-auto" size="sm" variant="outline" disabled={busy} onClick={() => void saveNow()}>
          {busy ? t('studio.versions.saving') : t('studio.versions.saveCurrent')}
        </Button>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
        {versions.length === 0 && (
          <div className="rounded-xl border border-dashed border-border p-4 text-[12px] leading-relaxed text-fg-muted">
            {t('studio.versions.empty')}
          </div>
        )}
        {versions.map((v) => (
          <div key={v.id} className="rounded-xl border border-border p-3">
            <div className="flex items-center gap-2 text-[12px]">
              <span className="font-medium">{new Date(v.createdAt).toLocaleString()}</span>
              <span className="text-fg-subtle">{t('studio.project.shotCount', { count: v.shots.length })}</span>
              {v.note && (
                <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-fg-muted">{v.note}</span>
              )}
              <Button
                className="ml-auto"
                size="sm"
                variant="outline"
                onClick={() =>
                  confirm(t('studio.versions.restoreConfirm'), async () => {
                    const ok = await restoreProjectVersion(v.id)
                    toast(ok ? t('studio.versions.restored') : t('studio.versions.notFound'), ok ? 'ok' : 'error')
                    if (ok) onClose()
                  })
                }
              >
                {t('ui.restore')}
              </Button>
            </div>
            <div className="mt-1 truncate text-[11px] text-fg-subtle">
              {v.project.title} · {v.project.logline || t('studio.versions.noLogline')}
            </div>
          </div>
        ))}
      </div>
      {node}
    </div>
  )
}

/* ---------------- 批量生成 ---------------- */

export function BatchDialog({
  open,
  onClose,
  projectId,
  shots,
  assets,
  budget,
}: {
  open: boolean
  onClose: () => void
  projectId: string
  shots: Shot[]
  assets: ProjectAsset[]
  budget?: number
}) {
  const { t, lang } = useI18n()
  const toast = useUI((s) => s.toast)
  const provider = useLiveQuery(() => loadProvider(), [])
  const spend = useLiveQuery(() => projectSpend(projectId), [projectId], 0)
  const [keyframes, setKeyframes] = useState<BatchScope>('missing')
  const [clips, setClips] = useState<BatchScope>('missing')
  const [pause, setPause] = useState(true)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number; label: string } | null>(null)
  const [result, setResult] = useState<{
    ok: number
    failed: number
    skipped: number
    errors: { error: string }[]
    spent: number
    stoppedByBudget: boolean
    canceled: boolean
  } | null>(null)
  const batchCtrl = useRef<AbortController | null>(null)
  // 关闭弹窗或卸载时中止批量生成，避免后台继续消耗预算/写资产
  useEffect(() => {
    if (!open) batchCtrl.current?.abort()
    return () => {
      batchCtrl.current?.abort()
    }
  }, [open])

  const opts = useMemo<BatchOptions>(
    () => ({ keyframes, clips, pauseAfterKeyframes: pause }),
    [keyframes, clips, pause],
  )
  const plan = useMemo(() => planGenerationBatch(shots, assets, opts, lang), [shots, assets, opts, lang])
  const willRun = pause ? plan.keyframes.length : plan.keyframes.length + plan.clips.length
  const skipped = plan.warnings.length + (pause ? plan.clips.length : 0)

  const start = async () => {
    setRunning(true)
    setResult(null)
    setProgress(null)
    const ctrl = new AbortController()
    batchCtrl.current = ctrl
    try {
      const res = await runGenerationBatch(
        projectId,
        opts,
        (p) => setProgress({ done: p.done, total: p.total, label: batchStepLabel(p.step) }),
        ctrl.signal,
      )
      setResult(res)
      if (res.canceled) {
        toast(t('studio.batch.stoppedToast', { ok: res.ok, skipped: res.skipped }), 'info')
      } else if (pause && plan.clips.length && keyframes !== 'off') {
        toast(t('studio.batch.pauseDoneToast', { ok: res.ok }), res.failed ? 'info' : 'ok')
      } else {
        toast(
          t('studio.batch.doneToast', {
            ok: res.ok,
            failed: res.failed ? t('studio.batch.failedPart', { count: res.failed }) : '',
            skipped: res.skipped ? t('studio.batch.skippedPart', { count: res.skipped }) : '',
          }),
          res.failed ? 'info' : 'ok',
        )
      }
    } catch (e) {
      toast((e as Error).message || t('studio.batch.failedToast'), 'error')
    } finally {
      batchCtrl.current = null
      setRunning(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('studio.batch.title')}
      width="max-w-xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={running}>
            {t('ui.close')}
          </Button>
          {running && (
            <Button variant="outline" onClick={() => batchCtrl.current?.abort()}>
              {t('studio.batch.stop')}
            </Button>
          )}
          <Button variant="primary" disabled={running || willRun === 0 || !provider} onClick={() => void start()}>
            {running ? t('studio.batch.running') : t('studio.batch.start', { count: willRun })}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {!provider && (
          <div className="rounded-lg border border-warn/40 bg-warn/10 p-3 text-[11.5px] text-fg-muted">
            {t('studio.batch.noProvider')}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label>{t('studio.batch.field.keyframes')}</Label>
            <Select value={keyframes} onChange={(e) => setKeyframes(e.target.value as BatchScope)} disabled={running}>
              <option value="missing">{t('studio.batch.scope.missing')}</option>
              <option value="all">{t('studio.batch.scope.all')}</option>
              <option value="off">{t('studio.batch.scope.off')}</option>
            </Select>
          </div>
          <div>
            <Label>{t('studio.batch.field.clips')}</Label>
            <Select value={clips} onChange={(e) => setClips(e.target.value as BatchScope)} disabled={running}>
              <option value="missing">{t('studio.batch.scope.missing')}</option>
              <option value="all">{t('studio.batch.scope.all')}</option>
              <option value="off">{t('studio.batch.scope.off')}</option>
            </Select>
          </div>
        </div>

        <label className="flex items-center gap-2 text-[12px] text-fg-muted">
          <Checkbox checked={pause} onChange={setPause} />
          {t('studio.batch.pauseLabel')}
        </label>

        <div className="rounded-lg bg-surface-2 p-3 text-[11.5px] leading-relaxed text-fg-muted">
          {t('studio.batch.planPrefix')}
          <b>{plan.keyframes.length}</b>
          {t('studio.batch.planMid')}
          <b>{plan.clips.length}</b>
          {t('studio.batch.planSuffix')}
          {pause && plan.clips.length > 0 && <>{t('studio.batch.planPause')}</>}
          {skipped > 0 && <>{t('studio.batch.planSkip', { count: skipped })}</>}
          <div className="mt-1 text-[11px] text-fg-subtle">{t('studio.batch.orderNote')}</div>
          <div className="mt-1 text-[11px] text-fg-subtle">
            {t('studio.batch.spent', { amount: `$${spend.toFixed(2)}` })}
            {budget
              ? t('studio.batch.budgetSuffix', { amount: `$${budget.toFixed(2)}` })
              : t('studio.batch.noBudgetSuffix')}
          </div>
        </div>

        {plan.warnings.length > 0 && (
          <div className="rounded-lg border border-border p-2.5 text-[11px] text-fg-subtle">
            {plan.warnings.slice(0, 3).map((w) => (
              <div key={w}>{w}</div>
            ))}
          </div>
        )}

        {running && progress && (
          <div>
            <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
              <div
                className="h-full bg-accent transition-all"
                style={{ width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%` }}
              />
            </div>
            <div className="mt-1 text-[11px] text-fg-subtle">
              {progress.done}/{progress.total} · {progress.label}
            </div>
          </div>
        )}

        {result && (
          <div className="rounded-lg border border-border p-3 text-[11.5px]">
            {t('studio.batch.resultSummary', {
              ok: result.ok,
              failed: result.failed,
              skipped: result.skipped,
            })}
            <div className="mt-1 text-[11px] text-fg-subtle">
              {t('studio.batch.spent', { amount: `$${result.spent.toFixed(2)}` })}
              {budget ? t('studio.batch.budgetSuffix', { amount: `$${budget.toFixed(2)}` }) : ''}
            </div>
            {result.stoppedByBudget && (
              <div className="mt-1 text-[11px] text-warn">{t('studio.batch.budgetExhausted')}</div>
            )}
            {result.canceled && <div className="mt-1 text-[11px] text-warn">{t('studio.batch.stoppedRemaining')}</div>}
            {result.errors.slice(0, 3).map((e, i) => (
              <div key={i} className="mt-1 truncate text-[11px] text-danger" title={e.error}>
                {e.error}
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  )
}
