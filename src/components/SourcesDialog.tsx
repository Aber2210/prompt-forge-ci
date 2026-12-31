import { useEffect, useState } from 'react'
import { Plus, RefreshCw, Trash2, Pencil, Database, Loader2, AlertCircle } from 'lucide-react'
import type { Group, Source, SourceFormat } from '../lib/types.ts'
import { cn, formatCount, relativeTime } from '../lib/utils.ts'
import {
  addSource,
  deleteSource,
  getSourcePolicySettings,
  renderSourceSyncMessage,
  saveSourcePolicySettings,
  syncSource,
  updateSource,
  type SourcePolicySettings,
} from '../lib/actions.ts'
import { openFromStorage } from '../lib/secrets.ts'
import { HAS_SECRET_VAULT } from '../lib/secret-vault.ts'
import { resolveSourceHeaders } from '../lib/organize-actions.ts'
import { Button, Checkbox, Input, Label, Modal, Select, Textarea, useConfirm } from './ui.tsx'
import { useUI } from '../store.ts'
import { PRESET_SOURCES } from '../lib/db.ts'
import { useI18n } from '../hooks/useI18n.ts'

interface Props {
  open: boolean
  onClose: () => void
  sources: Source[]
  groups: Group[]
}

const FORMATS: SourceFormat[] = ['auto', 'json', 'jsonl', 'csv', 'markdown', 'yaml']

export function SourcesDialog({ open, onClose, sources, groups }: Props) {
  const toast = useUI((s) => s.toast)
  const { choose, node: dialogNode } = useConfirm()
  const { t, lang } = useI18n()
  const [busy, setBusy] = useState<string | null>(null)
  const [policy, setPolicy] = useState<SourcePolicySettings | null>(null)

  useEffect(() => {
    if (!open) return
    let alive = true
    void getSourcePolicySettings()
      .then((p) => {
        if (alive) setPolicy(p)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [open])

  const updatePolicy = async (patch: Parameters<typeof saveSourcePolicySettings>[0]) => {
    const next = await saveSourcePolicySettings(patch)
    setPolicy(next)
    toast(t('common.saved'))
  }
  const [syncAllBusy, setSyncAllBusy] = useState(false)
  const [editing, setEditing] = useState<Source | null>(null)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState<Partial<Source> & { clearHeaders?: boolean }>({
    name: '',
    url: '',
    format: 'auto',
  })
  // Tauri + Windows：凭据库已有该源请求头时只显示占位/清除，不回显旧值
  const [draftHasHeaders, setDraftHasHeaders] = useState(false)

  const startAdd = (init?: Partial<Source>) => {
    setDraft({ name: '', url: '', format: 'auto', groupId: null, ...init })
    setDraftHasHeaders(false)
    setAdding(true)
    setEditing(null)
  }

  const saveDraft = async () => {
    if (!draft.name?.trim() || !draft.url?.trim()) {
      toast(t('sources.toast.needNameUrl'), 'error')
      return
    }
    try {
      if (editing) {
        await updateSource(editing.id, draft)
        toast(t('common.saved'))
        setEditing(null)
      } else {
        const s = await addSource({
          name: draft.name,
          url: draft.url,
          format: draft.format,
          headers: draft.headers || undefined,
          groupId: draft.groupId,
        })
        toast(t('sources.toast.added'))
        setAdding(false)
        void doSync(s.id)
      }
      setDraft({ name: '', url: '', format: 'auto' })
      setDraftHasHeaders(false)
    } catch (e) {
      toast((e as Error).message || t('common.saveFailed'), 'error')
    }
  }

  const doSync = async (id: string) => {
    setBusy(id)
    try {
      await syncSource(id)
    } catch (e) {
      toast(t('common.syncFailed', { msg: (e as Error).message }), 'error')
    } finally {
      setBusy(null)
    }
  }

  const syncAll = async () => {
    if (syncAllBusy) return
    const targets = sources.filter((x) => x.enabled)
    setSyncAllBusy(true)
    const failed: string[] = []
    // 相互独立的源有界并发（3 路）下载，替代逐个串行 await；单源 toast 传 silent 抑制，末尾只弹一次汇总（M-041）
    let cursor = 0
    const worker = async () => {
      while (cursor < targets.length) {
        const s = targets[cursor++]
        try {
          await syncSource(s.id, { silent: true })
        } catch {
          failed.push(s.name)
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(3, targets.length) }, () => worker()))
    } finally {
      setSyncAllBusy(false)
    }
    // 逐源收集结果：以前无论成败都提示「全部同步完成」，失败会被这条 toast 掩盖
    if (failed.length) {
      toast(
        t('sources.toast.syncPartial', {
          ok: targets.length - failed.length,
          total: targets.length,
          names: failed.join(t('common.listSep')),
        }),
        'error',
      )
    } else {
      toast(targets.length ? t('sources.toast.syncAllDone', { count: targets.length }) : t('sources.toast.noEnabled'))
    }
  }

  const Form = (
    <div className="grid grid-cols-2 gap-3 rounded-xl border border-border p-3">
      <div>
        <Label htmlFor="source-form-name">{t('sources.form.name')}</Label>
        <Input
          id="source-form-name"
          value={draft.name ?? ''}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          placeholder={t('sources.form.namePlaceholder')}
        />
      </div>
      <div>
        <Label htmlFor="source-form-url">{t('sources.form.url')}</Label>
        <Input
          id="source-form-url"
          value={draft.url ?? ''}
          onChange={(e) => setDraft({ ...draft, url: e.target.value })}
          placeholder="https://…"
        />
      </div>
      <div>
        <Label htmlFor="source-form-format">{t('common.format')}</Label>
        <Select
          id="source-form-format"
          value={draft.format ?? 'auto'}
          onChange={(e) => setDraft({ ...draft, format: e.target.value as SourceFormat })}
          className="w-full"
        >
          {FORMATS.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </Select>
      </div>
      <div>
        <Label htmlFor="source-form-group">{t('sources.form.group')}</Label>
        <Select
          id="source-form-group"
          value={draft.groupId ?? ''}
          onChange={(e) => setDraft({ ...draft, groupId: e.target.value || null })}
          className="w-full"
        >
          <option value="">{t('sources.form.noGroup')}</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </Select>
      </div>
      <div className="col-span-2">
        <Label>
          {t('common.customHeadersOptional')}
          {draftHasHeaders && <span className="ml-1.5 text-[10.5px] font-normal text-ok">{t('common.saved')}</span>}
        </Label>
        <Textarea
          value={draft.headers ?? ''}
          onChange={(e) => setDraft({ ...draft, headers: e.target.value, clearHeaders: false })}
          placeholder={draftHasHeaders ? t('common.secretStoredPlaceholder') : '{"Authorization": "Bearer ghp_xxx"}'}
          className="min-h-[56px] font-mono text-[12px]"
        />
        {draftHasHeaders && (
          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-fg-subtle">
            <span>{draft.headers ? t('common.headersOverwrite') : t('common.savedHint')}</span>
            <button
              type="button"
              onClick={() => {
                setDraft({ ...draft, headers: '', clearHeaders: true })
                setDraftHasHeaders(false)
              }}
              className="shrink-0 text-fg-muted hover:text-danger"
            >
              {t('topbar.clear')}
            </button>
          </div>
        )}
      </div>
      <div className="col-span-2 flex gap-2">
        <Button variant="primary" size="sm" onClick={() => void saveDraft()}>
          {editing ? t('sources.form.save') : t('sources.form.addAndSync')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setAdding(false)
            setEditing(null)
            setDraftHasHeaders(false)
          }}
        >
          {t('common.cancel')}
        </Button>
      </div>
    </div>
  )

  return (
    <Modal open={open} onClose={onClose} title={t('sources.title')} width="max-w-3xl">
      <div className="mb-3 flex items-center gap-2">
        <Button variant="primary" size="sm" onClick={() => startAdd()}>
          <Plus size={14} /> {t('sources.add')}
        </Button>
        <Button variant="subtle" size="sm" onClick={() => void syncAll()} disabled={!!busy || syncAllBusy}>
          <RefreshCw size={14} className={cn((busy || syncAllBusy) && 'animate-spin')} /> {t('sources.syncAll')}
        </Button>
        <span className="ml-auto text-[12px] text-fg-subtle">{t('sources.subtitle')}</span>
      </div>

      {adding && Form}
      {editing && Form}

      {policy && !adding && !editing && (
        <div className="mb-3 space-y-2 rounded-xl border border-border bg-surface-2/60 p-3 text-[12px] text-fg-muted">
          <div className="flex flex-wrap items-center gap-3">
            <Checkbox
              checked={policy.autoSyncEnabled}
              onChange={(v) => void updatePolicy({ autoSyncEnabled: v })}
              aria-label={t('sources.policy.autoSyncLabel')}
            />
            <span>{t('sources.policy.autoSyncLabel')}</span>
            <Label htmlFor="source-auto-sync-interval" className="mb-0 ml-2 normal-case">
              {t('sources.policy.intervalLabel')}
            </Label>
            <Select
              id="source-auto-sync-interval"
              className="w-auto"
              value={policy.autoSyncIntervalMin}
              disabled={!policy.autoSyncEnabled}
              onChange={(e) => void updatePolicy({ autoSyncIntervalMin: Number(e.target.value) })}
            >
              {[5, 15, 30, 60, 180].map((m) => (
                <option key={m} value={m}>
                  {t('sources.policy.intervalMinutes', { min: m })}
                </option>
              ))}
            </Select>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              checked={policy.pruneMissingToTrash}
              onChange={(v) => void updatePolicy({ pruneMissingToTrash: v })}
              aria-label={t('sources.policy.pruneLabel')}
            />
            <span>{t('sources.policy.pruneLabel')}</span>
          </div>
          <div className="text-[11px] text-fg-subtle">{t('sources.policy.hint')}</div>
        </div>
      )}

      <div className="space-y-2">
        {sources.map((s) => (
          <div
            key={s.id}
            className={cn('rounded-xl border p-3', editing?.id === s.id ? 'border-accent' : 'border-border')}
          >
            <div className="flex items-start gap-2">
              <span
                className={cn(
                  'mt-1.5 h-2 w-2 shrink-0 rounded-full',
                  s.lastSyncStatus === 'error' ? 'bg-danger' : s.enabled ? 'bg-ok' : 'bg-fg-subtle',
                )}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-[13.5px] font-semibold">{s.name}</span>
                  <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-fg-muted">{s.format}</span>
                  {!s.enabled && <span className="text-[10.5px] text-fg-subtle">{t('sources.disabled')}</span>}
                </div>
                <div className="truncate text-[11.5px] text-fg-subtle" title={s.url}>
                  {s.url}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-fg-muted">
                  <span>{t('sources.itemCount', { count: formatCount(s.itemCount) })}</span>
                  <span>
                    {t('sources.lastSync', { time: s.lastSyncAt ? relativeTime(s.lastSyncAt) : t('common.never') })}
                  </span>
                  {s.lastSyncMessage && (
                    <span
                      className={cn('inline-flex items-center gap-1', s.lastSyncStatus === 'error' && 'text-danger')}
                    >
                      {s.lastSyncStatus === 'error' && <AlertCircle size={11} />}
                      {renderSourceSyncMessage(s, t, lang)}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button size="xs" variant="subtle" onClick={() => void doSync(s.id)} disabled={busy === s.id}>
                  {busy === s.id ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}{' '}
                  {t('sources.sync')}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    void (async () => {
                      setAdding(false)
                      setEditing(s)
                      if (HAS_SECRET_VAULT) {
                        // 凭据库：不回显旧请求头，只在已有匹配条目时显示占位与清除入口
                        const st = await resolveSourceHeaders(s)
                        setDraft({ ...s, headers: '', clearHeaders: false })
                        setDraftHasHeaders(st.hasHeaders)
                        if (st.failed) toast(t('sources.toast.headersMigrationFailed'), 'error')
                      } else {
                        // 浏览器 / 非 Windows：保持原有明文回显与保存行为
                        setDraft({
                          ...s,
                          headers: s.headers ? await openFromStorage(s.headers) : '',
                          clearHeaders: false,
                        })
                        setDraftHasHeaders(false)
                      }
                    })()
                  }}
                >
                  <Pencil size={12} />
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  className="hover:text-danger"
                  onClick={() => {
                    // 三态选择：原 window.confirm 把 OK/Cancel 当选项用，语义扭曲（P2-12）
                    choose(
                      t('sources.delete.confirm', { name: s.name }),
                      [
                        { label: t('sources.delete.keep'), value: 'keep', variant: 'subtle' },
                        { label: t('sources.delete.all'), value: 'all', variant: 'danger' },
                      ],
                      (v) => {
                        if (v === 'keep') void deleteSource(s.id, false)
                        else if (v === 'all') void deleteSource(s.id, true)
                      },
                    )
                  }}
                >
                  <Trash2 size={12} />
                </Button>
              </div>
            </div>
            <div className="mt-2 flex items-center gap-3 border-t border-border pt-2 text-[11.5px]">
              <label className="flex items-center gap-1.5 text-fg-muted">
                <Checkbox checked={!!s.enabled} onChange={(v) => void updateSource(s.id, { enabled: v ? 1 : 0 })} />
                {t('sources.enable')}
              </label>
              <span className="text-fg-subtle">{t('sources.deleteHint')}</span>
            </div>
          </div>
        ))}

        {!sources.length && !adding && (
          <div className="rounded-xl border border-dashed border-border p-5 text-center text-[12.5px] text-fg-muted">
            {t('sources.empty')}
          </div>
        )}
      </div>

      <div className="mt-4 border-t border-border pt-3">
        <Label>{t('sources.presets')}</Label>
        <div className="grid gap-1.5 sm:grid-cols-3">
          {PRESET_SOURCES.map((p) => (
            <button
              key={p.url}
              onClick={() => startAdd({ name: p.name, url: p.url, format: p.format })}
              className="rounded-xl border border-border p-2.5 text-left hover:border-accent"
            >
              <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                <Database size={13} /> {p.name}
              </div>
              <div className="mt-0.5 line-clamp-2 text-[11px] text-fg-subtle">{p.description}</div>
            </button>
          ))}
        </div>
      </div>
      {dialogNode}
    </Modal>
  )
}
