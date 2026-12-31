import { FileJson, FolderOpen, RotateCcw } from 'lucide-react'
import {
  clearSnapshotFile,
  pickSnapshotFile,
  readMirrorFile,
  requestSnapshotPermission,
  takeSnapshot,
  type SafetyStatus,
} from '../../lib/persistence.ts'
import { useUI } from '../../store.ts'
import { Button } from '../ui.tsx'
import { Row } from './Row.tsx'
import { Section } from './Section.tsx'
import type { SafetyBusy, SafetyMessage } from './types.ts'
import { useRestoreSnapshot } from './useRestoreSnapshot.ts'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  st: SafetyStatus
  onBusyChange: (busy: SafetyBusy) => void
  onMsg: (msg: SafetyMessage) => void
  onRefresh: () => void | Promise<void>
}

/** ② 本地镜像文件：绑定本机真实 JSON 文件，授权、解绑与从镜像恢复。 */
export function MirrorSection({ st, onBusyChange, onMsg, onRefresh }: Props) {
  const toast = useUI((s) => s.toast)
  const { t } = useI18n()
  const { restore, node } = useRestoreSnapshot({ onBusyChange, onMsg, onRefresh })

  const doPick = async () => {
    const r = await pickSnapshotFile()
    if (!r.ok) {
      if (r.error !== '已取消') toast(r.error ?? t('safety.mirror.pickFailed'), 'error')
      return
    }
    toast(t('safety.mirror.bound', { name: r.name ?? '' }))
    // PM-09：绑定新文件后立即强制写一次当前快照，避免新文件在下个周期前一直为空
    const snap = await takeSnapshot(true)
    if (!snap.ok) toast(snap.error ?? t('safety.snapshot.failed'), 'error')
    void onRefresh()
  }

  const doGrant = async () => {
    const p = await requestSnapshotPermission()
    if (p !== 'granted') {
      toast(t('safety.mirror.permissionDenied'), 'error')
      return
    }
    toast(t('safety.mirror.permissionGranted'))
    // PM-09：重新授权后立即补写一次镜像
    const snap = await takeSnapshot(true)
    if (!snap.ok) toast(snap.error ?? t('safety.snapshot.failed'), 'error')
    void onRefresh()
  }

  const doRestoreMirror = async () => {
    const json = await readMirrorFile()
    if (!json) {
      toast(t('safety.mirror.readFailed'), 'error')
      return
    }
    restore(json, t('safety.snapshot.targetFile'))
  }

  return (
    <>
      <Section title={t('safety.section.mirror')} hint={t('safety.section.mirrorHint')}>
        {!st.fsAccess ? (
          <div className="rounded-lg border border-border bg-surface-2 p-2.5 text-[11.5px] leading-relaxed text-fg-muted">
            {t('safety.mirror.unsupported')}
          </div>
        ) : (
          <>
            <Row
              icon={<FileJson size={15} className={st.fileName ? 'text-ok' : 'text-fg-subtle'} />}
              title={
                st.fileName ? t('safety.mirror.boundTitle', { name: st.fileName }) : t('safety.mirror.unboundTitle')
              }
              desc={
                st.fileName
                  ? st.permission === 'granted'
                    ? t('safety.mirror.descGranted')
                    : t('safety.mirror.descNeedGrant')
                  : t('safety.mirror.descUnbound')
              }
              action={
                <div className="flex shrink-0 gap-1.5">
                  {st.fileName && st.permission !== 'granted' && (
                    <Button size="sm" variant="primary" onClick={() => void doGrant()}>
                      {t('safety.mirror.regrant')}
                    </Button>
                  )}
                  {st.fileName && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void clearSnapshotFile()
                        void onRefresh()
                        toast(t('safety.mirror.unboundToast'))
                      }}
                    >
                      {t('safety.mirror.unbind')}
                    </Button>
                  )}
                  <Button size="sm" variant="outline" onClick={() => void doPick()}>
                    <FolderOpen size={13} /> {st.fileName ? t('safety.mirror.rebind') : t('safety.mirror.pick')}
                  </Button>
                </div>
              }
            />
            {st.fileName && st.permission === 'granted' && (
              <div className="mt-2">
                <Button size="sm" variant="ghost" onClick={() => void doRestoreMirror()}>
                  <RotateCcw size={13} /> {t('safety.mirror.restoreFrom')}
                </Button>
              </div>
            )}
          </>
        )}
      </Section>
      {node}
    </>
  )
}
