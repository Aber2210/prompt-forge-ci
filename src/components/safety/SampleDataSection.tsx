import { Trash2 } from 'lucide-react'
import { countSamplePrompts, removeSamplePrompts } from '../../lib/actions.ts'
import { useUI } from '../../store.ts'
import { Button, useConfirm } from '../ui.tsx'
import { useI18n } from '../../hooks/useI18n.ts'

/** ⑤ 区块内子项：移除内置示例（按「示例」标签识别，写墓碑并同步其他设备）。 */
export function SampleDataSection() {
  const toast = useUI((s) => s.toast)
  const { confirm, node } = useConfirm()
  const { t } = useI18n()

  /** 移除内置示例：先报数量再确认，避免误删用户自己打了「示例」标签的条目 */
  const handleRemoveSamples = async () => {
    const n = await countSamplePrompts()
    if (!n) {
      toast(t('safety.samples.none'), 'info')
      return
    }
    confirm(t('safety.samples.confirm', { count: n }), async () => {
      const removed = await removeSamplePrompts()
      toast(t('safety.samples.removed', { removed }))
    })
  }

  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-2.5">
        <Button size="sm" variant="outline" onClick={() => void handleRemoveSamples()}>
          <Trash2 size={13} /> {t('safety.samples.remove')}
        </Button>
        <span className="text-[11.5px] text-fg-subtle">{t('safety.samples.hint')}</span>
      </div>
      {node}
    </>
  )
}
