import { countSnapshotLocalPromptDeletions, restoreSnapshot } from '../../lib/persistence.ts'
import { useConfirm } from '../ui.tsx'
import type { SafetyBusy, SafetyMessage } from './types.ts'
import { useI18n } from '../../hooks/useI18n.ts'

interface Options {
  onBusyChange: (busy: SafetyBusy) => void
  onMsg: (msg: SafetyMessage) => void
  onRefresh: () => void | Promise<void>
}

/** 快照恢复：覆盖本地全部数据前先做删除计数 dry-run 预览并确认，执行后回报结果（镜像文件 / OPFS 快照共用）。 */
export function useRestoreSnapshot({ onBusyChange, onMsg, onRefresh }: Options) {
  const { confirm, node } = useConfirm()
  const { t } = useI18n()

  const restore = (json: string, label: string) => {
    void (async () => {
      let count: number
      try {
        count = await countSnapshotLocalPromptDeletions(json)
      } catch (e) {
        onMsg({ ok: false, text: (e as Error)?.message || t('safety.restore.failed') })
        return
      }
      confirm(t('safety.restore.confirm', { label, count }), async () => {
        onBusyChange('restore')
        const r = await restoreSnapshot(json)
        onBusyChange('')
        if (!r.ok) {
          onMsg({ ok: false, text: r.error ?? t('safety.restore.failed') })
          return
        }
        onMsg({
          ok: true,
          text: r.versions
            ? t('safety.restore.doneWithVersions', { imported: r.imported ?? 0, versions: r.versions ?? 0 })
            : t('safety.restore.done', { imported: r.imported ?? 0 }),
        })
        void onRefresh()
      })
    })()
  }

  return { restore, node }
}
