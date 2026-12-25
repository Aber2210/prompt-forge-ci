import { Database, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react'
import { IS_TAURI } from '../../lib/platform.ts'
import { formatBytes, requestPersistence, type SafetyStatus } from '../../lib/persistence.ts'
import { Button } from '../ui.tsx'
import { Row } from './Row.tsx'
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

/** ① 存储层：浏览器持久化配额（Persistent Storage）与用量概览。 */
export function PersistenceSection({ st, busy, onBusyChange, onMsg, onRefresh }: Props) {
  const { t } = useI18n()

  const doPersist = async () => {
    onBusyChange('persist')
    const ok = await requestPersistence()
    onBusyChange('')
    onMsg(ok ? { ok: true, text: t('safety.persist.grantedMsg') } : { ok: false, text: t('safety.persist.deniedMsg') })
    if (ok) void onRefresh()
  }

  const persistRow = (
    <Row
      icon={
        st.persisted ? <ShieldCheck size={15} className="text-ok" /> : <ShieldAlert size={15} className="text-warn" />
      }
      title={t('safety.persist.title')}
      desc={
        st.persisted
          ? t('safety.persist.descGranted')
          : st.persistSupported
            ? t('safety.persist.descNotGranted')
            : t('safety.persist.descUnsupported')
      }
      action={
        !st.persisted && st.persistSupported ? (
          <Button size="sm" variant="primary" disabled={busy === 'persist'} onClick={() => void doPersist()}>
            {busy === 'persist' ? <Loader2 size={13} className="animate-spin" /> : <ShieldCheck size={13} />}{' '}
            {t('safety.persist.request')}
          </Button>
        ) : null
      }
    />
  )

  const usagePct = st.quota ? Math.min(100, (st.usage / st.quota) * 100) : 0

  return (
    <Section
      title={t('safety.section.persistence')}
      hint={IS_TAURI ? t('safety.section.persistenceHintTauri') : t('safety.section.persistenceHint')}
    >
      {persistRow}
      <div className="mt-2 flex items-center gap-2 text-[11.5px] text-fg-muted">
        <Database size={12} />
        <span>{t('safety.persist.usage', { used: formatBytes(st.usage), quota: formatBytes(st.quota) })}</span>
        <div className="h-1.5 w-28 overflow-hidden rounded-full bg-surface-2">
          <div className="h-full rounded-full bg-accent" style={{ width: `${usagePct}%` }} />
        </div>
      </div>
    </Section>
  )
}
