import { ChevronDown, ChevronRight, GitMerge } from 'lucide-react'
import type { SyncConflict } from '../../lib/sync.ts'
import type { ConflictChoice } from '../../lib/actions.ts'
import { Button, DiffView } from '../ui.tsx'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  conflicts: SyncConflict[]
  openConflict: string | null
  onToggle: (id: string) => void
  onResolve: (cf: SyncConflict, choice: ConflictChoice) => void | Promise<void>
}

/** 同分冲突明细：时间戳并列但内容不同，默认保留本地版，可逐条改判（改用远端版 / 两者都留）。 */
export function WebdavConflictList({ conflicts, openConflict, onToggle, onResolve }: Props) {
  const { t } = useI18n()
  if (!conflicts.length) return null

  return (
    <div className="rounded-xl border border-warn/40 bg-warn/5 p-3">
      <div className="flex items-center gap-1.5 text-[13px] font-semibold">
        <GitMerge size={14} className="text-warn" />
        {t('webdav.conflicts.title', { count: conflicts.length })}
        <span className="ml-1 text-[11px] font-normal text-fg-muted">{t('webdav.conflicts.hint')}</span>
      </div>
      <div className="mt-2 space-y-1">
        {conflicts.map((cf) => (
          <div key={cf.id} className="rounded-lg border border-border">
            <button
              className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] hover:bg-surface-2"
              onClick={() => onToggle(cf.id)}
            >
              {openConflict === cf.id ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="truncate font-medium">{cf.label}</span>
              <span className="shrink-0 rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-fg-subtle">
                {cf.kind}
              </span>
            </button>
            {openConflict === cf.id && (
              <div className="border-t border-border px-2.5 pb-2.5 pt-1.5">
                <div className="text-[11px] text-fg-muted">{t('webdav.conflicts.legend')}</div>
                <DiffView a={cf.remoteText} b={cf.localText} maxHeight="max-h-[280px]" />
                <div className="mt-2 flex items-center gap-1.5">
                  <Button variant="ghost" onClick={() => void onResolve(cf, 'keepLocal')}>
                    {t('webdav.conflicts.keepLocal')}
                  </Button>
                  <Button onClick={() => void onResolve(cf, 'takeRemote')}>{t('webdav.conflicts.takeRemote')}</Button>
                  {cf.kind === 'prompt' && (
                    <Button onClick={() => void onResolve(cf, 'keepBoth')}>{t('webdav.conflicts.keepBoth')}</Button>
                  )}
                  <span className="ml-1 text-[10.5px] text-fg-subtle">{t('webdav.conflicts.actionsHint')}</span>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
