/**
 * C2 Phase 1：AI 生成分镜计划（OpenAI 兼容 Chat）抽屉。
 *
 * 流程：配置 Base URL / 模型 / API Key（桌面 Tauri+Windows 存入 Rust vault，其他环境仅会话内存）
 *      → 生成中可取消 → 预览分镜/步骤草稿 → 用户确认后由 llm-plan-actions 写入项目。
 * 密钥只以密码框输入并在保存后清空输入框；组件不直接写库，不落盘明文。
 */
import { useEffect, useRef, useState } from 'react'
import { Loader2, Sparkles, Trash2 } from 'lucide-react'
import type { LlmPlanDraft } from '../../lib/llm-plan.ts'
import { DEFAULT_LLM_BASE_URL, DEFAULT_LLM_MODEL, DEFAULT_LLM_TIMEOUT_MS, LlmPlanError } from '../../lib/llm-plan.ts'
import {
  applyLlmPlanDraft,
  generateLlmPlanDraft,
  loadLlmSettings,
  saveLlmSettings,
  type LlmSettingsState,
} from '../../lib/llm-plan-actions.ts'
import { Button, Checkbox, Drawer, Input, Label, Textarea } from '../ui.tsx'
import { useUI } from '../../store.ts'
import { cn } from '../../lib/utils.ts'
import { useI18n } from '../../hooks/useI18n.ts'

export function LlmPlanDialog({ open, onClose, projectId }: { open: boolean; onClose: () => void; projectId: string }) {
  const { t } = useI18n()
  const toast = useUI((s) => s.toast)
  const [baseUrl, setBaseUrl] = useState(DEFAULT_LLM_BASE_URL)
  const [model, setModel] = useState(DEFAULT_LLM_MODEL)
  const [timeoutSec, setTimeoutSec] = useState(String(Math.round(DEFAULT_LLM_TIMEOUT_MS / 1000)))
  const [apiKey, setApiKey] = useState('')
  const [vault, setVault] = useState(false)
  const [keySaved, setKeySaved] = useState(false)
  const [keyBroken, setKeyBroken] = useState(false)
  const [hasSessionKey, setHasSessionKey] = useState(false)
  const [brief, setBrief] = useState('')
  const [context, setContext] = useState('')
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState<LlmPlanDraft | null>(null)
  const [applySteps, setApplySteps] = useState(true)
  const [applying, setApplying] = useState(false)
  const ctrlRef = useRef<AbortController | null>(null)

  const applyState = (s: LlmSettingsState) => {
    setVault(s.vault)
    setKeySaved(s.keySaved)
    setKeyBroken(s.keyBroken)
    setHasSessionKey(s.hasSessionKey)
  }

  useEffect(() => {
    if (!open) {
      ctrlRef.current?.abort()
      setDraft(null)
      return
    }
    let alive = true
    setDraft(null)
    setApiKey('')
    setApplySteps(true)
    void loadLlmSettings()
      .then((s) => {
        if (!alive) return
        setBaseUrl(s.config.baseUrl)
        setModel(s.config.model)
        setTimeoutSec(String(Math.round(s.config.timeoutMs / 1000)))
        setVault(s.vault)
        setKeySaved(s.keySaved)
        setKeyBroken(s.keyBroken)
        setHasSessionKey(s.hasSessionKey)
      })
      .catch((e: unknown) => {
        if (alive) toast(e instanceof Error ? e.message : t('studio.llm.loadFailed'), 'error')
      })
    return () => {
      alive = false
      ctrlRef.current?.abort()
    }
  }, [open, toast, t])

  const timeoutMs = () => Math.max(5, Math.min(180, Number(timeoutSec) || 60)) * 1000

  const saveConfig = async () => {
    if (saving || generating) return
    setSaving(true)
    try {
      const s = await saveLlmSettings({ baseUrl, model, timeoutMs: timeoutMs(), apiKey })
      applyState(s)
      if (s.vault || s.hasSessionKey) setApiKey('')
      toast(
        s.vault ? (s.keySaved ? t('studio.llm.savedWithKey') : t('studio.llm.saved')) : t('studio.llm.savedSessionKey'),
        'ok',
      )
    } catch (e) {
      toast(e instanceof Error ? e.message : t('common.saveFailed'), 'error')
    } finally {
      setSaving(false)
    }
  }

  const clearKey = async () => {
    if (saving || generating) return
    setSaving(true)
    try {
      const s = await saveLlmSettings({ baseUrl, model, timeoutMs: timeoutMs(), clearKey: true })
      applyState(s)
      setApiKey('')
      toast(t('studio.llm.keyClearedToast'), 'ok')
    } catch (e) {
      toast(e instanceof Error ? e.message : t('studio.llm.clearFailed'), 'error')
    } finally {
      setSaving(false)
    }
  }

  const generate = async () => {
    if (generating) return
    setGenerating(true)
    setDraft(null)
    const ctrl = new AbortController()
    ctrlRef.current = ctrl
    const typed = apiKey.trim()
    try {
      const saved = await saveLlmSettings({ baseUrl, model, timeoutMs: timeoutMs(), apiKey })
      applyState(saved)
      if (saved.vault || saved.hasSessionKey) setApiKey('')
      const res = await generateLlmPlanDraft(
        projectId,
        {
          brief: brief.trim() || undefined,
          context: context.trim() || undefined,
          signal: ctrl.signal,
          // vault 路径只用 authRefs（saveLlmSettings 已把新 Key 写入 Rust 凭据库）
          apiKey: saved.vault ? undefined : typed || undefined,
        },
        // 默认生产依赖
      )
      if (ctrl.signal.aborted) return
      setDraft(res.draft)
      toast(
        t('studio.llm.generatedToast', {
          shots: res.draft.shots.length,
          warnings: res.draft.warnings.length
            ? t('studio.llm.generatedWarnings', { count: res.draft.warnings.length })
            : '',
        }),
        'ok',
      )
    } catch (e) {
      if (e instanceof LlmPlanError && e.code === 'canceled') toast(t('studio.llm.canceledToast'), 'info')
      else toast(e instanceof Error ? e.message : t('studio.llm.generateFailed'), 'error')
    } finally {
      if (ctrlRef.current === ctrl) {
        ctrlRef.current = null
        setGenerating(false)
      }
    }
  }

  const apply = async () => {
    if (!draft || applying) return
    setApplying(true)
    try {
      const res = await applyLlmPlanDraft(projectId, draft, {
        applySteps: applySteps && draft.steps.length > 0,
      })
      toast(
        t('studio.llm.appliedToast', {
          shots: res.shotsAdded,
          steps: res.stepsUpdated ? t('studio.llm.appliedSteps') : '',
        }),
        'ok',
      )
      setDraft(null)
      onClose()
    } catch (e) {
      toast(e instanceof Error ? e.message : t('studio.llm.applyFailed'), 'error')
    } finally {
      setApplying(false)
    }
  }

  const keyPlaceholder = vault
    ? keyBroken
      ? t('studio.llm.key.broken')
      : keySaved
        ? t('common.secretStoredPlaceholder')
        : t('studio.llm.key.vaultNew')
    : hasSessionKey
      ? t('studio.llm.key.sessionSaved')
      : t('studio.llm.key.sessionNew')

  const configBusy = saving || generating
  const canGenerate = !!baseUrl.trim() && !!model.trim() && !saving && !generating

  return (
    <Drawer open={open} onClose={onClose} width="w-[min(660px,94vw)]" label={t('studio.llm.drawerLabel')}>
      <div className="flex h-full flex-col">
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
          <Sparkles size={15} />
          <div className="text-[14px] font-semibold">{t('studio.llm.title')}</div>
          <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-fg-muted">
            {t('studio.llm.badge')}
          </span>
          <span className="ml-auto text-[10.5px] text-fg-subtle">{t('studio.llm.sendNote')}</span>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          <div className="space-y-2 rounded-xl border border-border p-3">
            <div className="text-[12px] font-medium text-fg-muted">{t('studio.llm.modelService')}</div>
            <div className="grid grid-cols-2 gap-2">
              <div className="col-span-2">
                <Label>{t('studio.llm.baseUrl')}</Label>
                <Input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.openai.com/v1"
                  className="h-8 font-mono text-[12px]"
                  disabled={generating}
                />
              </div>
              <div>
                <Label>{t('ui.model')}</Label>
                <Input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="gpt-4o-mini"
                  className="h-8 font-mono text-[12px]"
                  disabled={generating}
                />
              </div>
              <div>
                <Label>{t('studio.llm.timeout')}</Label>
                <Input
                  type="number"
                  min={5}
                  max={180}
                  value={timeoutSec}
                  onChange={(e) => setTimeoutSec(e.target.value)}
                  className="h-8 text-[12px]"
                  disabled={generating}
                />
              </div>
              <div className="col-span-2">
                <Label>{t('studio.llm.apiKey')}</Label>
                <div className="flex items-center gap-2">
                  <Input
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={keyPlaceholder}
                    className="h-8 flex-1 font-mono text-[12px]"
                    disabled={generating}
                  />
                  {apiKey && (
                    <Button size="sm" variant="outline" onClick={() => setApiKey('')} disabled={configBusy}>
                      {t('studio.llm.clearInput')}
                    </Button>
                  )}
                  {(keySaved || hasSessionKey) && (
                    <Button size="sm" variant="outline" onClick={() => void clearKey()} disabled={configBusy}>
                      <Trash2 size={12} /> {t('studio.llm.clearStored')}
                    </Button>
                  )}
                </div>
                <div className={cn('mt-1 text-[10.5px] leading-relaxed', keyBroken ? 'text-danger' : 'text-fg-subtle')}>
                  {keyBroken
                    ? t('studio.llm.note.broken')
                    : vault
                      ? keySaved
                        ? t('studio.llm.note.vaultSaved')
                        : t('studio.llm.note.vaultNew')
                      : t('studio.llm.note.session')}
                </div>
                {hasSessionKey && !vault && (
                  <div className="mt-1 text-[10.5px] text-ok">{t('studio.llm.note.sessionSaved')}</div>
                )}
              </div>
            </div>
          </div>

          <div className="space-y-2 rounded-xl border border-border p-3">
            <div>
              <Label>{t('studio.llm.brief')}</Label>
              <Textarea
                value={brief}
                onChange={(e) => setBrief(e.target.value)}
                rows={2}
                placeholder={t('studio.llm.briefPlaceholder')}
                disabled={generating}
              />
            </div>
            <div>
              <Label>{t('studio.llm.context')}</Label>
              <Textarea
                value={context}
                onChange={(e) => setContext(e.target.value)}
                rows={2}
                placeholder={t('studio.llm.contextPlaceholder')}
                disabled={generating}
              />
            </div>
          </div>

          {draft && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <span className="font-semibold">{t('studio.llm.previewTitle', { count: draft.shots.length })}</span>
                {draft.truncated && (
                  <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10.5px] text-warn">
                    {t('studio.llm.truncated')}
                  </span>
                )}
                <span className="ml-auto text-[10.5px] text-fg-subtle">{t('studio.llm.notWrittenNote')}</span>
              </div>
              {draft.warnings.length > 0 && (
                <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[11px] leading-relaxed text-warn">
                  {draft.warnings.map((w, i) => (
                    <div key={i}>{w}</div>
                  ))}
                </div>
              )}
              {draft.shots.map((s, i) => (
                <div key={i} className="rounded-xl border border-border p-3 text-[11.5px] leading-relaxed">
                  <div className="flex items-center gap-2">
                    <span className="tabular-nums text-fg-subtle">#{i + 1}</span>
                    <span className="font-medium">{s.title}</span>
                    <span className="ml-auto rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-fg-subtle">
                      {s.durationSec}s
                    </span>
                  </div>
                  {s.camera && (
                    <div className="mt-1 text-fg-muted">{t('studio.llm.shot.camera', { value: s.camera })}</div>
                  )}
                  <div className="mt-1 text-fg">{t('studio.llm.shot.action', { value: s.action })}</div>
                  {s.dialogue && (
                    <div className="mt-1 text-fg-muted">{t('studio.llm.shot.dialogue', { value: s.dialogue })}</div>
                  )}
                  <div className="mt-1 whitespace-pre-wrap break-words rounded bg-surface-2 px-2 py-1.5 font-mono text-[11px] text-fg-muted">
                    {t('studio.llm.shot.prompt', { value: s.prompt })}
                  </div>
                  {s.negative && (
                    <div className="mt-1 text-fg-muted">{t('studio.llm.shot.negative', { value: s.negative })}</div>
                  )}
                </div>
              ))}
              {draft.steps.length > 0 && (
                <div className="rounded-xl border border-border p-3">
                  <div className="text-[12px] font-medium">
                    {t('studio.llm.planStepsTitle', { count: draft.steps.length })}
                  </div>
                  <ul className="mt-1 list-inside list-disc text-[11px] text-fg-muted">
                    {draft.steps.map((s) => (
                      <li key={s.id}>
                        {s.title}
                        {s.kind === 'skill' ? ` · ${s.skill}` : t('studio.llm.stepCheckpoint')}
                      </li>
                    ))}
                  </ul>
                  <label className="mt-2 flex items-center gap-2 text-[11.5px] text-fg-muted">
                    <Checkbox checked={applySteps} onChange={setApplySteps} />
                    {t('studio.llm.applySteps')}
                  </label>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3">
          <Button variant="ghost" onClick={onClose} disabled={applying}>
            {t('ui.close')}
          </Button>
          {generating ? (
            <Button variant="outline" onClick={() => ctrlRef.current?.abort()}>
              {t('studio.llm.cancelGenerate')}
            </Button>
          ) : (
            <Button
              variant="outline"
              disabled={saving || applying || !baseUrl.trim() || !model.trim()}
              onClick={() => void saveConfig()}
            >
              {saving ? t('studio.llm.saving') : t('studio.llm.saveConfig')}
            </Button>
          )}
          {draft ? (
            <>
              <Button variant="ghost" disabled={applying || generating} onClick={() => setDraft(null)}>
                {t('studio.llm.discardDraft')}
              </Button>
              <Button variant="outline" disabled={applying || generating || saving} onClick={() => void generate()}>
                <Sparkles size={13} /> {t('studio.llm.regenerate')}
              </Button>
              <Button variant="primary" disabled={applying || generating} onClick={() => void apply()}>
                {applying ? t('studio.llm.applying') : t('studio.llm.confirmApply', { count: draft.shots.length })}
              </Button>
            </>
          ) : generating ? (
            <Button variant="primary" disabled>
              <Loader2 size={13} className="animate-spin" /> {t('studio.llm.generating')}
            </Button>
          ) : (
            <Button variant="primary" disabled={!canGenerate} onClick={() => void generate()}>
              <Sparkles size={13} /> {t('studio.llm.generate')}
            </Button>
          )}
        </div>
      </div>
    </Drawer>
  )
}
