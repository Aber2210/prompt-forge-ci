import { useEffect, useState } from 'react'
import { GitCompare, RotateCcw } from 'lucide-react'
import type { Prompt, PromptVersion } from '../../lib/types.ts'
import { db } from '../../lib/db.ts'
import { restoreVersion } from '../../lib/actions.ts'
import { formatDate, pickOrdered, previewText, togglePairPick } from '../../lib/utils.ts'
import { compareEvents, versionText } from '../../lib/timeline.ts'
import { useI18n } from '../../hooks/useI18n.ts'
import { useUI } from '../../store.ts'
import { Button, DiffCompare, DiffView } from '../ui.tsx'

interface VersionHistoryProps {
  promptId: string
  current: Prompt
  onRestored?: (p: Prompt) => void
}

/** 版本历史：列表、与当前对比、任选两版对比、回滚 */
export function VersionHistory({ promptId, current, onRestored }: VersionHistoryProps) {
  const { t } = useI18n()
  const [versions, setVersions] = useState<PromptVersion[]>([])
  const [diffWith, setDiffWith] = useState<string | null>(null)
  // 任选两版对比（含跨版本对，不限于「与当前对比」）
  const [picked, setPicked] = useState<string[]>([])
  const [loaded, setLoaded] = useState(false)
  const toast = useUI((s) => s.toast)

  useEffect(() => {
    if (!promptId) return
    let cancelled = false
    setLoaded(false)
    void db.versions
      .where('promptId')
      .equals(promptId)
      .toArray()
      .then((vs) => {
        if (cancelled) return
        vs.sort((a, b) => b.version - a.version)
        setVersions(vs)
        setLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [promptId, current.updatedAt])

  if (!promptId) return <div className="text-[12.5px] text-fg-muted">{t('editor.version.saveFirst')}</div>
  if (!loaded) return <div className="text-[12.5px] text-fg-subtle">{t('common.loading')}</div>
  if (!versions.length) {
    return (
      <div className="rounded-lg border border-dashed border-border p-4 text-[12.5px] text-fg-muted">
        {t('editor.version.empty')}
      </div>
    )
  }

  const target = versions.find((v) => v.id === diffWith)
  // 对比对按时间升序：旧 → 新
  const pickedVersions = pickOrdered(picked, versions, compareEvents)

  const togglePick = (id: string) => {
    setPicked((p) => togglePairPick(p, id))
  }

  return (
    <div className="space-y-2">
      {pickedVersions.length === 2 && (
        <DiffCompare
          aLabel={`v${pickedVersions[0].version}`}
          aText={versionText(pickedVersions[0])}
          bLabel={`v${pickedVersions[1].version}`}
          bText={versionText(pickedVersions[1])}
        />
      )}
      {versions.map((v) => (
        <div key={v.id} className="rounded-xl border border-border p-2.5">
          <div className="flex items-center gap-2 text-[12px]">
            <span className="rounded bg-surface-3 px-1.5 py-0.5 font-mono">v{v.version}</span>
            <span className="truncate text-fg-muted">{v.title}</span>
            <span className="ml-auto shrink-0 text-[11px] text-fg-subtle">{formatDate(v.createdAt)}</span>
          </div>
          <div className="mt-1 line-clamp-2 text-[11.5px] text-fg-subtle">
            {previewText({ ...current, content: v.content }, 140)}
          </div>
          <div className="mt-1.5 flex gap-1.5">
            <Button size="xs" variant={picked.includes(v.id) ? 'primary' : 'subtle'} onClick={() => togglePick(v.id)}>
              <GitCompare size={11} /> {picked.includes(v.id) ? t('editor.version.picked') : t('editor.version.pick')}
            </Button>
            <Button size="xs" variant="subtle" onClick={() => setDiffWith(diffWith === v.id ? null : v.id)}>
              {diffWith === v.id ? t('editor.version.collapse') : t('editor.version.compareCurrent')}
            </Button>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void restoreVersion(promptId, v.id)
                  .then((np) => {
                    if (np) onRestored?.(np)
                  })
                  .catch((e: unknown) =>
                    toast(
                      t('editor.version.restoreFailed', { msg: e instanceof Error ? e.message : String(e) }),
                      'error',
                    ),
                  )
              }}
            >
              <RotateCcw size={11} /> {t('editor.version.restore')}
            </Button>
          </div>
          {diffWith === v.id && target && <DiffView a={versionText(target)} b={versionText(current)} />}
        </div>
      ))}
    </div>
  )
}
