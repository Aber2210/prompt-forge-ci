import { useState } from 'react'
import { Loader2, RefreshCw, ShieldCheck } from 'lucide-react'
import { db } from '../../lib/db.ts'
import { repairPromptHashes } from '../../lib/actions.ts'
import { planHashRepair, type HashRepair } from '../../lib/integrity.ts'
import { Button } from '../ui.tsx'
import { Section } from './Section.tsx'
import type { SafetyMessage } from './types.ts'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  onMsg: (msg: SafetyMessage) => void
}

/** ⑥ 数据完整性：重算 contentHash 比对，并对失配条目一键修复。 */
export function IntegritySection({ onMsg }: Props) {
  const { t } = useI18n()
  const [hashRepairs, setHashRepairs] = useState<HashRepair[] | null>(null)
  const [repairing, setRepairing] = useState(false)

  const doCheckIntegrity = async () => {
    const all = await db.prompts.toArray()
    const plan = planHashRepair(all)
    setHashRepairs(plan)
    if (plan.length === 0) onMsg({ ok: true, text: t('safety.integrity.okMsg') })
    else onMsg({ ok: false, text: t('safety.integrity.mismatch', { count: plan.length }) })
  }

  const doRepairHashes = async () => {
    if (!hashRepairs?.length) return
    setRepairing(true)
    try {
      const fixed = await repairPromptHashes(hashRepairs)
      setHashRepairs([])
      onMsg({ ok: true, text: t('safety.integrity.repaired', { count: fixed }) })
    } finally {
      setRepairing(false)
    }
  }

  return (
    <Section title={t('safety.section.integrity')} hint={t('safety.section.integrityHint')}>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => void doCheckIntegrity()}>
          <ShieldCheck size={13} /> {t('safety.integrity.check')}
        </Button>
        {hashRepairs && hashRepairs.length > 0 && (
          <Button size="sm" variant="primary" disabled={repairing} onClick={() => void doRepairHashes()}>
            {repairing ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}{' '}
            {t('safety.integrity.repair', { count: hashRepairs.length })}
          </Button>
        )}
        {hashRepairs && hashRepairs.length === 0 && (
          <span className="text-[11.5px] text-ok">{t('safety.integrity.allGood')}</span>
        )}
      </div>
      <div className="mt-1.5 text-[11px] leading-relaxed text-fg-subtle">{t('safety.integrity.hint')}</div>
    </Section>
  )
}
