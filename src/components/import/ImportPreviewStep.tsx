import { CheckSquare, Square } from 'lucide-react'
import type { RawPrompt, SourceFormat } from '../../lib/types.ts'
import type { FieldMapping } from '../../lib/importers.ts'
import { cn } from '../../lib/utils.ts'
import { Button, Checkbox, Input, Label } from '../ui.tsx'
import { FieldMappingSummary } from './FieldMappingSummary.tsx'
import { LARGE_IMPORT } from './constants.ts'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  raws: RawPrompt[]
  mapping: FieldMapping
  detectedFmt: SourceFormat
  picked: Set<number>
  allPicked: boolean
  onTogglePicked: (i: number) => void
  onSetPicked: (i: number, v: boolean) => void
  onToggleAll: () => void
  cap: string
  capN: number
  onCapChange: (v: string) => void
  effectivePickedCount: number
  previewLimit: number
  onExpandPreview: (total: number) => void
}

/** 第 2 步：预览勾选（全选/取消、字段映射、超大文件上限、分页预览列表）。 */
export function ImportPreviewStep({
  raws,
  mapping,
  detectedFmt,
  picked,
  allPicked,
  onTogglePicked,
  onSetPicked,
  onToggleAll,
  cap,
  capN,
  onCapChange,
  effectivePickedCount,
  previewLimit,
  onExpandPreview,
}: Props) {
  const { t } = useI18n()

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <button onClick={onToggleAll} className="flex items-center gap-1.5 text-[12.5px] text-fg-muted hover:text-fg">
          {allPicked ? <CheckSquare size={14} /> : <Square size={14} />}
          {t('import.preview.toggleAll', { total: raws.length, picked: picked.size })}
        </button>
        <span className="ml-auto text-[11px] text-fg-subtle">{t('import.preview.detected', { fmt: detectedFmt })}</span>
      </div>

      <FieldMappingSummary mapping={mapping} />

      {raws.length > LARGE_IMPORT && (
        <div className="space-y-1.5 rounded-lg border border-warn/40 bg-warn/5 p-2.5 text-[11.5px]">
          <div className="font-medium text-warn">{t('import.preview.largeWarning', { count: raws.length })}</div>
          <div className="flex items-center gap-2 text-fg-muted">
            <Label className="!text-[11.5px]">{t('import.preview.capBefore')}</Label>
            <Input
              type="number"
              min={0}
              value={cap}
              onChange={(e) => onCapChange(e.target.value)}
              placeholder={t('import.preview.capPlaceholder')}
              className="h-7 w-24"
            />
            <Label className="!text-[11.5px]">{t('import.preview.capAfter')}</Label>
            {capN > 0 && (
              <span className="text-fg-subtle">
                {t('import.preview.capActive', { cap: capN, picked: effectivePickedCount })}
              </span>
            )}
          </div>
        </div>
      )}

      <div className="max-h-[300px] overflow-auto rounded-xl border border-border">
        {raws.slice(0, previewLimit).map((r, i) => {
          const capped = capN > 0 && i >= capN
          return (
            <div
              key={i}
              onClick={() => onTogglePicked(i)}
              className={cn(
                'flex cursor-pointer items-start gap-2 border-b border-border px-2.5 py-1.5 last:border-0 hover:bg-surface-2',
                capped && 'opacity-40',
              )}
            >
              <Checkbox checked={picked.has(i)} onChange={(v) => onSetPicked(i, v)} className="mt-1" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px] font-medium">
                  {r.title || t('import.preview.untitled')}
                  {capped && <span className="ml-1.5 text-[10px] text-warn">{t('import.preview.capped')}</span>}
                </div>
                <div className="line-clamp-1 text-[11px] text-fg-subtle">
                  {(r.content || '').replace(/\s+/g, ' ').slice(0, 140)}
                </div>
              </div>
              {r.tags?.length ? (
                <span className="shrink-0 text-[10.5px] text-fg-subtle">{r.tags.slice(0, 2).join(' / ')}</span>
              ) : null}
            </div>
          )
        })}
        {raws.length > previewLimit && (
          <div className="flex items-center justify-between gap-2 border-t border-border bg-surface-2 px-2.5 py-2">
            <span className="text-[11.5px] text-fg-muted">
              {t('import.preview.footerPrefix')} <b className="text-fg">{raws.length}</b>
              {t('import.preview.footerSuffix', { limit: previewLimit })}
            </span>
            <Button variant="ghost" size="sm" onClick={() => onExpandPreview(raws.length)}>
              {t('import.preview.showAll', { count: raws.length })}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
