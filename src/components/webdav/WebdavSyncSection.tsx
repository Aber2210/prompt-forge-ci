import { AlertCircle, Check, Download, Loader2, RefreshCw, RotateCcw, Save, Upload } from 'lucide-react'
import type { DavEntry } from '../../lib/types.ts'
import { cn, formatDate } from '../../lib/utils.ts'
import { Button } from '../ui.tsx'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  hasUrl: boolean
  busy: '' | 'bi' | 'push' | 'pull'
  testing: boolean
  testResult: { ok: boolean; msg: string } | null
  backups: DavEntry[]
  loadingBackups: boolean
  onSave: () => void
  onTest: () => void
  onRun: (dir: 'bi' | 'push' | 'pull') => void
  onRefreshBackups: () => void
  onRestoreBackup: (b: DavEntry) => void
}

/** WebDAV 同步 / 测试连接 / 远端历史备份操作与结果展示。 */
export function WebdavSyncSection({
  hasUrl,
  busy,
  testing,
  testResult,
  backups,
  loadingBackups,
  onSave,
  onTest,
  onRun,
  onRefreshBackups,
  onRestoreBackup,
}: Props) {
  const { t } = useI18n()

  return (
    <>
      {/* 操作 */}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" onClick={onSave}>
          <Save size={13} /> {t('webdav.actions.save')}
        </Button>
        <Button variant="outline" size="sm" onClick={onTest} disabled={testing || !hasUrl}>
          {testing ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />} {t('webdav.actions.test')}
        </Button>
        <div className="ml-auto flex gap-2">
          <Button variant="subtle" size="sm" disabled={!!busy} onClick={() => onRun('pull')}>
            {busy === 'pull' ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}{' '}
            {t('webdav.actions.pull')}
          </Button>
          <Button variant="subtle" size="sm" disabled={!!busy} onClick={() => onRun('push')}>
            {busy === 'push' ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}{' '}
            {t('webdav.actions.push')}
          </Button>
          <Button variant="primary" size="sm" disabled={!!busy} onClick={() => onRun('bi')}>
            {busy === 'bi' ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}{' '}
            {t('webdav.actions.bi')}
          </Button>
        </div>
      </div>

      {testResult && (
        <div
          className={cn(
            'flex items-start gap-2 rounded-xl border p-2.5 text-[12px] leading-relaxed',
            testResult.ok ? 'border-ok/40 bg-ok/5 text-fg' : 'border-danger/40 bg-danger/5 text-fg',
          )}
        >
          {testResult.ok ? (
            <Check size={14} className="mt-0.5 shrink-0 text-ok" />
          ) : (
            <AlertCircle size={14} className="mt-0.5 shrink-0 text-danger" />
          )}
          <span className="break-all">{testResult.msg}</span>
        </div>
      )}

      {/* 备份 */}
      <div className="rounded-xl border border-border p-3">
        <div className="mb-2 flex items-center gap-2">
          <span className="text-[13px] font-semibold">{t('webdav.backups.title')}</span>
          <Button size="xs" variant="ghost" onClick={onRefreshBackups} disabled={loadingBackups}>
            <RefreshCw size={12} className={cn(loadingBackups && 'animate-spin')} /> {t('webdav.backups.refresh')}
          </Button>
          <span className="ml-auto text-[11px] text-fg-subtle">
            {t('webdav.backups.count', { count: backups.length })}
          </span>
        </div>
        {backups.length === 0 ? (
          <div className="py-3 text-center text-[12px] text-fg-subtle">{t('webdav.backups.empty')}</div>
        ) : (
          <div className="max-h-[200px] space-y-1 overflow-auto">
            {backups.map((b) => (
              <div
                key={b.href}
                className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-surface-2"
              >
                <span className="flex-1 truncate font-mono">{b.displayName}</span>
                <span className="shrink-0 text-[11px] text-fg-subtle">{Math.round(b.size / 1024)} KB</span>
                <span className="shrink-0 text-[11px] text-fg-subtle">
                  {b.lastModified ? formatDate(b.lastModified) : '—'}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  title={t('webdav.backups.restoreTitle')}
                  onClick={() => onRestoreBackup(b)}
                >
                  <RotateCcw size={12} />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  )
}
