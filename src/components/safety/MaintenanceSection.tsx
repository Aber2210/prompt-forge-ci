import { useState } from 'react'
import { Loader2, Trash2 } from 'lucide-react'
import { formatDate, relativeTime } from '../../lib/utils.ts'
import { runMaintenance, saveRetention, type RetentionSettings } from '../../lib/maintenance.ts'
import { Button, Checkbox } from '../ui.tsx'
import { SampleDataSection } from './SampleDataSection.tsx'
import { Section } from './Section.tsx'
import type { SafetyMessage } from './types.ts'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  ret: RetentionSettings
  onRetChange: (ret: RetentionSettings) => void
  lastClean: number
  onLastCleanChange: (at: number) => void
  onMsg: (msg: SafetyMessage) => void
  onRefresh: () => void | Promise<void>
}

/** ⑤ 存储维护：版本历史/回收站保留策略与立即清理；示例清理交给 SampleDataSection。 */
export function MaintenanceSection({ ret, onRetChange, lastClean, onLastCleanChange, onMsg, onRefresh }: Props) {
  const { t } = useI18n()
  const [cleaning, setCleaning] = useState(false)

  const setRetention = async (patch: Partial<RetentionSettings>) => {
    onRetChange({ ...ret, ...patch })
    await saveRetention(patch)
  }

  const doClean = async () => {
    setCleaning(true)
    const s = await runMaintenance(true)
    setCleaning(false)
    onLastCleanChange(s.at)
    onMsg({
      ok: true,
      text: t('safety.maintenance.done', {
        versions: s.versions,
        trashed: s.trashed,
        orphans: s.orphans,
        presets: s.runPresets,
      }),
    })
    void onRefresh()
  }

  return (
    <Section title={t('safety.section.maintenance')} hint={t('safety.section.maintenanceHint')}>
      <label className="flex items-center gap-1.5 text-[12.5px]">
        <Checkbox checked={ret.enabled} onChange={(v) => void setRetention({ enabled: v })} />
        {t('safety.maintenance.autoClean')}
      </label>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <NumField
          label={t('safety.maintenance.trashDays')}
          value={ret.trashDays}
          unit={t('safety.unit.days')}
          min={1}
          onChange={(n) => void setRetention({ trashDays: n })}
        />
        <div className="flex items-center justify-between gap-2 text-[12.5px] text-fg-muted">
          <span>{t('safety.maintenance.tombstone')}</span>
          <span
            className="rounded-md bg-surface-3 px-2 py-1 text-[11.5px]"
            title={t('safety.maintenance.tombstoneTitle')}
          >
            {t('safety.maintenance.tombstoneForever')}
          </span>
        </div>
        <NumField
          label={t('safety.maintenance.versionKeep')}
          value={ret.versionKeep}
          unit={t('safety.unit.count')}
          min={1}
          onChange={(n) => void setRetention({ versionKeep: n })}
        />
        <NumField
          label={t('safety.maintenance.versionDays')}
          value={ret.versionDays}
          unit={t('safety.unit.days')}
          min={1}
          onChange={(n) => void setRetention({ versionDays: n })}
        />
        <NumField
          label={t('safety.maintenance.versionMergeSec')}
          value={ret.versionMergeSec}
          unit={t('safety.unit.seconds')}
          min={0}
          onChange={(n) => void setRetention({ versionMergeSec: n })}
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={cleaning} onClick={() => void doClean()}>
          {cleaning ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}{' '}
          {t('safety.maintenance.cleanNow')}
        </Button>
        <span className="text-[11.5px] text-fg-subtle">
          {t('safety.maintenance.lastPrefix')}
          {lastClean
            ? t('safety.time.withDate', { rel: relativeTime(lastClean), date: formatDate(lastClean) })
            : t('common.never')}
        </span>
      </div>
      <div className="mt-1.5 text-[11px] leading-relaxed text-fg-subtle">{t('safety.maintenance.hint')}</div>
      <SampleDataSection />
    </Section>
  )
}

function NumField({
  label,
  value,
  unit,
  min,
  onChange,
}: {
  label: string
  value: number
  unit: string
  min: number
  onChange: (n: number) => void
}) {
  return (
    <label className="flex items-center gap-1.5 text-[12px]">
      <span className="shrink-0 text-fg-muted">{label}</span>
      <input
        type="number"
        min={min}
        value={value}
        onChange={(e) => {
          const n = Number(e.target.value)
          if (Number.isFinite(n) && n >= min) onChange(Math.floor(n))
        }}
        className="h-7 w-16 rounded-md border border-border bg-surface px-1.5 text-[12px] outline-none focus:border-accent"
      />
      <span className="shrink-0 text-[11px] text-fg-subtle">{unit}</span>
    </label>
  )
}
