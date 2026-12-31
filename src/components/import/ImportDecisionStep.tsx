import { useMemo } from 'react'
import { Database } from 'lucide-react'
import type { Group, PromptType } from '../../lib/types.ts'
import { PROMPT_TYPES, promptTypeLabel } from '../../lib/prompt-meta.ts'
import { buildGroupPathMap } from '../../lib/utils.ts'
import { Checkbox, Input, Label, Progress, Select } from '../ui.tsx'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  groups: Group[]
  mode: 'url' | 'file' | 'text'
  pickedCount: number
  effectivePickedCount: number
  capN: number
  groupId: string
  onGroupIdChange: (v: string) => void
  groupMode: 'fixed' | 'auto' | 'none'
  onGroupModeChange: (v: 'fixed' | 'auto' | 'none') => void
  extraTags: string
  onExtraTagsChange: (v: string) => void
  typeOverride: PromptType | ''
  onTypeOverrideChange: (v: PromptType | '') => void
  dedupe: boolean
  onDedupeChange: (v: boolean) => void
  saveAsSource: boolean
  onSaveAsSourceChange: (v: boolean) => void
  sourceName: string
  onSourceNameChange: (v: string) => void
  importing: boolean
  progress: { done: number; total: number } | null
}

/** 第 3 步：归组导入选项（目标分组 / 分组策略 / 类型 / 去重 / 保存为源）与导入进度。 */
export function ImportDecisionStep({
  groups,
  mode,
  pickedCount,
  effectivePickedCount,
  capN,
  groupId,
  onGroupIdChange,
  groupMode,
  onGroupModeChange,
  extraTags,
  onExtraTagsChange,
  typeOverride,
  onTypeOverrideChange,
  dedupe,
  onDedupeChange,
  saveAsSource,
  onSaveAsSourceChange,
  sourceName,
  onSourceNameChange,
  importing,
  progress,
}: Props) {
  const { t } = useI18n()
  const groupPaths = useMemo(() => buildGroupPathMap(groups), [groups])

  return (
    <div className="space-y-3">
      <div className="rounded-lg bg-surface-2 px-2.5 py-2 text-[12px] text-fg-muted">
        {t('import.decision.willImport')} <b className="text-fg">{effectivePickedCount}</b> {t('import.decision.unit')}
        {capN > 0 &&
          pickedCount > effectivePickedCount &&
          t('import.decision.capNote', { picked: pickedCount, cap: capN })}
        {dedupe ? t('import.decision.dedupeOn') : t('import.decision.dedupeOff')}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="import-target-group">{t('import.decision.groupLabel')}</Label>
          <Select
            id="import-target-group"
            value={groupId}
            onChange={(e) => onGroupIdChange(e.target.value)}
            className="w-full"
          >
            <option value="">{t('sidebar.nav.ungrouped')}</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {groupPaths.get(g.id) || g.name}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="import-group-mode">{t('import.decision.groupMode')}</Label>
          <Select
            id="import-group-mode"
            value={groupMode}
            onChange={(e) => onGroupModeChange(e.target.value as 'fixed' | 'auto' | 'none')}
            className="w-full"
          >
            <option value="none">{t('import.decision.groupMode.none')}</option>
            <option value="fixed">{t('import.decision.groupMode.fixed')}</option>
            <option value="auto">{t('import.decision.groupMode.auto')}</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="import-extra-tags">{t('import.decision.extraTags')}</Label>
          <Input
            id="import-extra-tags"
            value={extraTags}
            onChange={(e) => onExtraTagsChange(e.target.value)}
            placeholder={t('import.decision.extraTagsPlaceholder')}
          />
        </div>
        <div>
          <Label htmlFor="import-type-override">{t('import.decision.typeOverride')}</Label>
          <Select
            id="import-type-override"
            value={typeOverride}
            onChange={(e) => onTypeOverrideChange(e.target.value as PromptType | '')}
            className="w-full"
          >
            <option value="">{t('import.decision.typeAuto')}</option>
            {PROMPT_TYPES.map((pt) => (
              <option key={pt.value} value={pt.value}>
                {promptTypeLabel(pt.value)}
              </option>
            ))}
          </Select>
        </div>
        <label className="flex items-center gap-2 text-[12.5px] text-fg-muted">
          <Checkbox checked={dedupe} onChange={onDedupeChange} />
          {t('import.decision.dedupeCheckbox')}
        </label>
        {mode === 'url' && (
          <label className="flex items-center gap-2 text-[12.5px] text-fg-muted">
            <Checkbox checked={saveAsSource} onChange={onSaveAsSourceChange} />
            <Database size={13} /> {t('import.decision.saveAsSource')}
          </label>
        )}
        {saveAsSource && mode === 'url' && (
          <div className="col-span-2">
            <Label htmlFor="import-source-name">{t('import.decision.sourceName')}</Label>
            <Input id="import-source-name" value={sourceName} onChange={(e) => onSourceNameChange(e.target.value)} />
          </div>
        )}
      </div>

      {importing && progress && (
        <div className="space-y-1">
          <Progress value={Math.round((progress.done / Math.max(1, progress.total)) * 100)} />
          <div className="text-[11px] text-fg-subtle">
            {t('import.decision.progress', { done: progress.done, total: progress.total })}
          </div>
        </div>
      )}
    </div>
  )
}
