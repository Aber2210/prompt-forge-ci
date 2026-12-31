import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle } from 'lucide-react'

import { resolveSyncConflict, type ConflictChoice } from '../lib/actions.ts'
import { loadConflicts } from '../lib/sync.ts'
import type { SyncConflict } from '../lib/merge.ts'
import type { I18nKey } from '../lib/i18n.ts'
import { useI18n } from '../hooks/useI18n.ts'

import { Button, Modal } from './ui.tsx'
import { useUI } from '../store.ts'

// 设置页的两个重面板只在切到对应标签时加载，避免拖进首屏主包

/* ---------------- 同步冲突 ---------------- */

const CONFLICT_KIND_KEY: Record<SyncConflict['kind'], I18nKey> = {
  prompt: 'dialogs.conflicts.kind.prompt',
  group: 'dialogs.conflicts.kind.group',
  tag: 'dialogs.conflicts.kind.tag',
  source: 'dialogs.conflicts.kind.source',
  project: 'dialogs.conflicts.kind.project',
}

/**
 * 同步冲突面板。
 *
 * 合并策略是「同分且内容不同 → 本地胜出」，远端版只留在 settings 的 sync:conflicts 里。
 * 在此之前这个留档只写不读：toast 让用户点顶部图标，但点下去只是再同步一次，
 * 关掉面板冲突就再也找不回来。这里把读、改判、清账三件事接上。
 */
export function SyncConflictsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n()
  const [items, setItems] = useState<SyncConflict[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const toast = useUI((s) => s.toast)
  const setConflictCount = useUI((s) => s.setConflictCount)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const list = await loadConflicts()
      setItems(list)
      setConflictCount(list.length)
    } finally {
      setLoading(false)
    }
  }, [setConflictCount])

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  const act = async (cf: SyncConflict, choice: ConflictChoice) => {
    setBusy(cf.id)
    try {
      const result = await resolveSyncConflict(cf, choice)
      await refresh()
      if (choice === 'takeRemote' && result === 'applied') toast(t('dialogs.conflicts.takeRemoteDone'))
      else if (choice === 'keepBoth' && result === 'applied') toast(t('dialogs.conflicts.keepBothDone'))
      else if (choice !== 'keepLocal') toast(t('dialogs.conflicts.notApplied'), 'error')
    } catch (e) {
      toast(t('dialogs.conflicts.processFailed', { msg: (e as Error).message }), 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title={t('dialogs.conflicts.title')} width="w-[min(760px,94vw)]">
      {loading && !items.length ? (
        <div className="py-8 text-center text-[13px] text-fg-subtle">{t('dialogs.conflicts.loading')}</div>
      ) : !items.length ? (
        <div className="py-8 text-center text-[13px] text-fg-subtle">
          {t('dialogs.conflicts.emptyTitle')}
          <div className="mt-1 text-[12px] text-fg-tertiary">{t('dialogs.conflicts.emptyDesc')}</div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="text-[12px] text-fg-subtle">{t('dialogs.conflicts.summary', { count: items.length })}</div>
          {items.map((cf) => (
            <div key={`${cf.kind}:${cf.id}`} className="rounded-xl border border-border p-3">
              <div className="flex items-center gap-2">
                <AlertTriangle size={14} className="shrink-0 text-warn" />
                <span className="truncate text-[13px] font-medium">{cf.label || cf.id}</span>
                <span className="shrink-0 rounded-full bg-surface-3 px-2 py-0.5 text-[10.5px] text-fg-muted">
                  {t(CONFLICT_KIND_KEY[cf.kind])}
                </span>
              </div>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <div>
                  <div className="mb-1 text-[11px] text-fg-subtle">{t('dialogs.conflicts.localLabel')}</div>
                  <pre className="max-h-28 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-2 text-[11.5px] leading-relaxed text-fg-muted">
                    {cf.localText || t('dialogs.conflicts.emptyText')}
                  </pre>
                </div>
                <div>
                  <div className="mb-1 text-[11px] text-fg-subtle">{t('dialogs.conflicts.remoteLabel')}</div>
                  <pre className="max-h-28 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-2 text-[11.5px] leading-relaxed text-fg-muted">
                    {cf.remoteText || t('dialogs.conflicts.emptyText')}
                  </pre>
                </div>
              </div>
              <div className="mt-2 flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busy === cf.id || cf.kind !== 'prompt'}
                  title={
                    cf.kind !== 'prompt'
                      ? t('dialogs.conflicts.keepBothDisabled')
                      : t('dialogs.conflicts.keepBothTitle')
                  }
                  onClick={() => void act(cf, 'keepBoth')}
                >
                  {t('dialogs.conflicts.keepBoth')}
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={busy === cf.id}
                  onClick={() => void act(cf, 'takeRemote')}
                >
                  {t('dialogs.conflicts.takeRemote')}
                </Button>
                <Button variant="primary" size="xs" disabled={busy === cf.id} onClick={() => void act(cf, 'keepLocal')}>
                  {t('dialogs.conflicts.keepLocal')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}
