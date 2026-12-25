import { HardDrive, RotateCcw } from 'lucide-react'
import { formatBytes, readOpfsSnapshot, type OpfsSnapshot } from '../../lib/persistence.ts'
import { relativeTime } from '../../lib/utils.ts'
import { useUI } from '../../store.ts'
import { Button } from '../ui.tsx'
import { Section } from './Section.tsx'
import type { SafetyBusy, SafetyMessage } from './types.ts'
import { useRestoreSnapshot } from './useRestoreSnapshot.ts'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  snaps: OpfsSnapshot[]
  onBusyChange: (busy: SafetyBusy) => void
  onMsg: (msg: SafetyMessage) => void
  onRefresh: () => void | Promise<void>
}

/** ④ OPFS 轮转历史：浏览器沙箱内快照列表与逐份恢复。 */
export function OpfsHistorySection({ snaps, onBusyChange, onMsg, onRefresh }: Props) {
  const toast = useUI((s) => s.toast)
  const { t } = useI18n()
  const { restore, node } = useRestoreSnapshot({ onBusyChange, onMsg, onRefresh })

  const doRestoreOpfs = async (name: string) => {
    const json = await readOpfsSnapshot(name)
    if (!json) {
      toast(t('safety.opfs.readFailed'), 'error')
      return
    }
    restore(json, name)
  }

  return (
    <>
      <Section title={t('safety.section.opfs')} hint={t('safety.section.opfsHint')}>
        {snaps.length === 0 ? (
          <div className="text-[11.5px] text-fg-subtle">{t('safety.opfs.empty')}</div>
        ) : (
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {snaps.map((s) => (
              <div key={s.name} className="flex items-center gap-2 rounded-lg border border-border px-2 py-1.5">
                <HardDrive size={12} className="shrink-0 text-fg-subtle" />
                <span className="min-w-0 flex-1 truncate text-[12px]" title={s.name}>
                  {s.name}
                </span>
                <span className="shrink-0 text-[11px] text-fg-subtle">{formatBytes(s.bytes)}</span>
                <span className="shrink-0 text-[11px] text-fg-subtle">{relativeTime(s.at)}</span>
                <Button size="sm" variant="ghost" onClick={() => void doRestoreOpfs(s.name)}>
                  <RotateCcw size={12} /> {t('safety.opfs.restore')}
                </Button>
              </div>
            ))}
          </div>
        )}
      </Section>
      {node}
    </>
  )
}
