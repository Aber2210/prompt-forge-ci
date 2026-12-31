import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Check, Loader2, ShieldCheck } from 'lucide-react'
import { cn } from '../lib/utils.ts'
import {
  getSafetyStatus,
  listOpfsSnapshots,
  requestPersistence,
  saveSafetySettings,
  type OpfsSnapshot,
  type SafetyStatus,
} from '../lib/persistence.ts'
import { getLastMaintenanceAt, getRetention, type RetentionSettings } from '../lib/maintenance.ts'
import { getDataDirInfo, IS_TAURI, type DataDirInfo } from '../lib/platform.ts'
import { Button } from './ui.tsx'
import { AutoSnapshotSection } from './safety/AutoSnapshotSection.tsx'
import { DiagnosticsSection } from './safety/DiagnosticsSection.tsx'
import { IntegritySection } from './safety/IntegritySection.tsx'
import { MaintenanceSection } from './safety/MaintenanceSection.tsx'
import { MirrorSection } from './safety/MirrorSection.tsx'
import { OpfsHistorySection } from './safety/OpfsHistorySection.tsx'
import { PersistenceSection } from './safety/PersistenceSection.tsx'
import type { SafetyBusy, SafetyMessage } from './safety/types.ts'
import { useI18n } from '../hooks/useI18n.ts'

export function SafetyPanel() {
  const { t } = useI18n()
  const [st, setSt] = useState<SafetyStatus | null>(null)
  const [busy, setBusy] = useState<SafetyBusy>('')
  const [snaps, setSnaps] = useState<OpfsSnapshot[]>([])
  const [msg, setMsg] = useState<SafetyMessage | null>(null)
  const [ret, setRet] = useState<RetentionSettings | null>(null)
  const [lastClean, setLastClean] = useState(0)
  const [dataDirInfo, setDataDirInfo] = useState<DataDirInfo | null>(null)

  const refresh = useCallback(async () => {
    const [s, list, r, at, dd] = await Promise.all([
      getSafetyStatus(),
      listOpfsSnapshots(),
      getRetention(),
      getLastMaintenanceAt(),
      getDataDirInfo(),
    ])
    setSt(s)
    setDataDirInfo(dd)
    setSnaps(list)
    setRet(r)
    setLastClean(at)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (!st || !ret) return <div className="py-6 text-center text-[13px] text-fg-subtle">{t('common.loading')}</div>

  const enableRecommended = async () => {
    setBusy('persist')
    if (st.persistSupported) await requestPersistence()
    await saveSafetySettings({ auto: true })
    setBusy('')
    setMsg({ ok: true, text: t('safety.recommended.enabledMsg') })
    void refresh()
  }

  return (
    <div className="space-y-3">
      {/* 桌面端当前数据目录可见（PM-30）：回退/便携位置一目了然，避免误判数据丢失 */}
      {dataDirInfo && (
        <div className="rounded-lg border border-border bg-surface-2 p-3 text-[12px] leading-relaxed">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-fg">{t('safety.dataDir.title')}</span>
            <span className="text-[11px] text-fg-subtle">
              {dataDirInfo.isPortable ? t('safety.dataDir.modePortable') : t('safety.dataDir.modeStandard')}
            </span>
          </div>
          <div className="mt-1 break-all rounded bg-surface px-2 py-1 font-mono text-[11px] text-fg-muted select-all">
            {dataDirInfo.path}
          </div>
          {dataDirInfo.isFallback && (
            <div className="mt-1 text-[11px] text-warn">{t('safety.dataDir.fallbackHint')}</div>
          )}
        </div>
      )}

      {/* 一键开启推荐保护 */}
      <div className="flex items-center gap-2.5 rounded-lg border border-accent/40 bg-accent/10 p-3">
        <ShieldCheck size={16} className="shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium">{t('safety.recommended.title')}</div>
          <div className="text-[11.5px] leading-relaxed text-fg-muted">
            {t('safety.recommended.desc')}
            {st.persisted && st.auto
              ? t('safety.recommended.allOn')
              : t('safety.recommended.currentOn', {
                  states:
                    [st.persisted && t('safety.recommended.persisted'), st.auto && t('safety.recommended.autoSnapshot')]
                      .filter(Boolean)
                      .join(' + ') || t('safety.recommended.none'),
                })}
          </div>
        </div>
        <Button size="sm" variant="primary" disabled={busy !== ''} onClick={() => void enableRecommended()}>
          {busy ? <Loader2 size={13} className="animate-spin" /> : <ShieldCheck size={13} />}{' '}
          {t('safety.recommended.enable')}
        </Button>
      </div>

      {IS_TAURI && (
        <div className="flex items-start gap-2 rounded-lg border border-ok/30 bg-ok/10 p-2.5 text-[11.5px] leading-relaxed">
          <ShieldCheck size={13} className="mt-0.5 shrink-0 text-ok" />
          <span>
            <b>{t('safety.desktop.bold')}</b>
            {t('safety.desktop.desc')}
          </span>
        </div>
      )}

      <PersistenceSection st={st} busy={busy} onBusyChange={setBusy} onMsg={setMsg} onRefresh={refresh} />
      <MirrorSection st={st} onBusyChange={setBusy} onMsg={setMsg} onRefresh={refresh} />
      <AutoSnapshotSection st={st} busy={busy} onBusyChange={setBusy} onMsg={setMsg} onRefresh={refresh} />
      <OpfsHistorySection snaps={snaps} onBusyChange={setBusy} onMsg={setMsg} onRefresh={refresh} />
      <MaintenanceSection
        ret={ret}
        onRetChange={setRet}
        lastClean={lastClean}
        onLastCleanChange={setLastClean}
        onMsg={setMsg}
        onRefresh={refresh}
      />
      <IntegritySection onMsg={setMsg} />
      <DiagnosticsSection onMsg={setMsg} />

      {msg && (
        <div
          className={cn(
            'flex items-start gap-2 rounded-lg border p-2.5 text-[11.5px] leading-relaxed',
            msg.ok ? 'border-ok/30 bg-ok/10 text-fg' : 'border-warn/40 bg-warn/10 text-fg',
          )}
        >
          {msg.ok ? (
            <Check size={13} className="mt-0.5 shrink-0 text-ok" />
          ) : (
            <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" />
          )}
          <span>{msg.text}</span>
        </div>
      )}

      <div className="rounded-lg bg-surface-2 p-2.5 text-[11.5px] leading-relaxed text-fg-muted">
        <b>{t('safety.about.title')}</b>
        {t('safety.about.colon')}
        {IS_TAURI ? (
          <> {t('safety.about.tauri')}</>
        ) : (
          <>
            {' '}
            {t('safety.about.browserBefore')}
            <code className="rounded bg-surface px-1">npm run tauri:dev</code>
            {t('safety.about.cmdSep')}
            <code className="rounded bg-surface px-1">npm run tauri:build</code>
            {t('safety.about.browserAfter')}
          </>
        )}
      </div>
    </div>
  )
}
