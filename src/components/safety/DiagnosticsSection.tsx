import { Download } from 'lucide-react'
import { downloadFile } from '../../lib/utils.ts'
import { buildDiagnosticsReport, diagnosticCount } from '../../lib/diagnostics.ts'
import { Button } from '../ui.tsx'
import { Section } from './Section.tsx'
import type { SafetyMessage } from './types.ts'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  onMsg: (msg: SafetyMessage) => void
}

/** ⑦ 诊断日志：导出已脱敏的本地错误堆栈与平台信息。 */
export function DiagnosticsSection({ onMsg }: Props) {
  const { t } = useI18n()

  return (
    <Section title={t('safety.section.diagnostics')} hint={t('safety.section.diagnosticsHint')}>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            const report = buildDiagnosticsReport()
            const name = `prompt-forge-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`
            downloadFile(name, report, 'application/json')
            onMsg({ ok: true, text: t('safety.diagnostics.exported') })
          }}
        >
          <Download size={13} /> {t('safety.diagnostics.export', { count: diagnosticCount() })}
        </Button>
      </div>
      <div className="mt-1.5 text-[11px] leading-relaxed text-fg-subtle">{t('safety.diagnostics.hint')}</div>
    </Section>
  )
}
