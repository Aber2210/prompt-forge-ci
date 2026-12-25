import type { FieldMapping } from '../../lib/importers.ts'
import type { I18nKey } from '../../lib/i18n.ts'
import { useI18n } from '../../hooks/useI18n.ts'

/** 字段映射摘要里的目标字段 key（与 importers FIELD_PATTERNS 的键一一对应） */
const TARGET_LABEL_KEYS: Record<string, I18nKey> = {
  title: 'import.field.title',
  content: 'import.field.content',
  description: 'import.field.description',
  tags: 'import.field.tags',
  type: 'import.field.type',
  negative: 'import.field.negative',
  author: 'import.field.author',
  model: 'import.field.model',
  group: 'import.field.group',
  remoteId: 'import.field.remoteId',
  messages: 'import.field.messages',
}

/** 预览步骤顶部的字段映射摘要（来源列 → 目标字段）。 */
export function FieldMappingSummary({ mapping }: { mapping: FieldMapping }) {
  const { t } = useI18n()
  if (mapping.length === 0) return null

  return (
    <div className="rounded-lg bg-surface-2 px-2.5 py-2 text-[11px] text-fg-muted">
      <span className="text-fg-subtle">{t('import.field.mapping')}</span>
      {mapping.map((m) => {
        const key = TARGET_LABEL_KEYS[m.target]
        return (
          <span key={m.target} className="mr-2.5 inline-flex items-center gap-1">
            <code className="rounded bg-surface-3 px-1 py-px text-[10.5px] text-fg-muted">{m.source}</code>
            <span className="text-fg-subtle">→</span>
            <span>{key ? t(key) : m.target}</span>
          </span>
        )
      })}
    </div>
  )
}
