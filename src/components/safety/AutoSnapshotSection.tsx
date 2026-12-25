import { Loader2, RefreshCw } from 'lucide-react'
import { formatDate, relativeTime } from '../../lib/utils.ts'
import {
  formatBytes,
  restartAutoSnapshot,
  saveSafetySettings,
  takeSnapshot,
  type SafetyStatus,
} from '../../lib/persistence.ts'
import { Button, Checkbox, Select } from '../ui.tsx'
import { Section } from './Section.tsx'
import type { SafetyBusy, SafetyMessage } from './types.ts'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  st: SafetyStatus
  busy: SafetyBusy
  onBusyChange: (busy: SafetyBusy) => void
  onMsg: (msg: SafetyMessage) => void
  onRefresh: () => void | Promise<void>
}

/** ③ 定时快照：开关 / 间隔设置与立即快照。 */
export function AutoSnapshotSection({ st, busy, onBusyChange, onMsg, onRefresh }: Props) {
  const { t } = useI18n()

  const doSnapshot = async () => {
    onBusyChange('snap')
    const r = await takeSnapshot(true)
    onBusyChange('')
    if (!r.ok) {
      onMsg({ ok: false, text: r.error ?? t('safety.snapshot.failed') })
      return
    }
    onMsg({
      ok: true,
      text:
        r.target === 'file'
          ? t('safety.snapshot.writtenFile', { bytes: formatBytes(r.bytes) })
          : t('safety.snapshot.writtenOpfs', { bytes: formatBytes(r.bytes) }),
    })
    void onRefresh()
  }

  return (
    <Section title={t('safety.section.autoSnapshot')} hint={t('safety.section.autoSnapshotHint')}>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 text-[12.5px]">
          <Checkbox
            checked={st.auto}
            onChange={(v) => {
              void saveSafetySettings({ auto: v }).then(() => {
                restartAutoSnapshot()
                void onRefresh()
              })
            }}
          />
          {t('safety.auto.enable')}
        </label>
        {st.auto && (
          <div className="flex items-center gap-1.5">
            <span className="text-[12px] text-fg-muted">{t('safety.auto.every')}</span>
            <Select
              className="h-7 text-[12px]"
              value={String(st.intervalMin)}
              onChange={(e) => {
                const n = Number(e.target.value)
                void saveSafetySettings({ intervalMin: n }).then(() => {
                  restartAutoSnapshot()
                  void onRefresh()
                })
              }}
            >
              {[5, 10, 15, 30, 60, 120].map((m) => (
                <option key={m} value={m}>
                  {t('common.minutes', { count: m })}
                </option>
              ))}
            </Select>
          </div>
        )}
        <div className="flex-1" />
        <Button size="sm" variant="outline" disabled={busy === 'snap'} onClick={() => void doSnapshot()}>
          {busy === 'snap' ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}{' '}
          {t('safety.auto.snapshotNow')}
        </Button>
      </div>
      <div className="mt-2 text-[11.5px] text-fg-subtle">
        {t('safety.snapshot.lastPrefix')}
        {st.lastSnapshotAt
          ? t('safety.time.withDate', { rel: relativeTime(st.lastSnapshotAt), date: formatDate(st.lastSnapshotAt) })
          : t('common.never')}
        {st.lastSnapshotBytes ? ` · ${formatBytes(st.lastSnapshotBytes)}` : ''}
        {' · '}
        {t('safety.snapshot.currentTarget')}
        {st.target === 'file'
          ? t('safety.snapshot.targetFile')
          : st.target === 'opfs'
            ? t('safety.snapshot.targetOpfs')
            : t('safety.snapshot.targetNone')}
      </div>
    </Section>
  )
}
