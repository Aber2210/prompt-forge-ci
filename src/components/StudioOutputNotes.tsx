import { AlertTriangle, Info } from 'lucide-react'
import { useI18n } from '../hooks/useI18n.ts'

/**
 * 平台适配输出提示块：warnings + 使用要点。
 * 图像工作室（PlatformStudio.tsx）与视频工作室（VideoStudio.tsx）共用，
 * 原先两处逐行重复（各 ~30 行 JSX）。
 */
export function StudioOutputNotes({
  platformName,
  warnings,
  tips,
}: {
  platformName: string
  warnings: string[]
  tips: string[]
}) {
  const { t } = useI18n()
  return (
    <>
      {warnings.length > 0 && (
        <div className="rounded-xl border border-warn/40 bg-warn/10 px-3 py-2.5">
          <div className="mb-1 flex items-center gap-1.5 text-[12px] font-medium text-warn">
            <AlertTriangle size={13} /> {t('studioNotes.warningsTitle')}
          </div>
          <ul className="space-y-1">
            {warnings.map((w, i) => (
              <li key={i} className="text-[12.5px] leading-relaxed text-fg-muted">
                · {w}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="rounded-xl border border-border bg-surface px-3 py-2.5">
        <div className="mb-1 flex items-center gap-1.5 text-[12px] font-medium text-fg-muted">
          <Info size={13} /> {t('studioNotes.tipsTitle', { platform: platformName })}
        </div>
        <ul className="space-y-1">
          {tips.map((tip, i) => (
            <li key={i} className="text-[12.5px] leading-relaxed text-fg-muted">
              · {tip}
            </li>
          ))}
        </ul>
      </div>
    </>
  )
}
