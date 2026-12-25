/** 自 StudioView.tsx 拆分（原样迁移，行为不变）。 */
import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Clapperboard, Plus, Settings2, Trash2 } from 'lucide-react'
import { db } from '../../lib/db.ts'
import type { Shot } from '../../lib/types.ts'
import { createProject, deleteProject, projectStatusLabel, shotsDuration } from '../../lib/studio.ts'
import { Button, IconButton, useConfirm } from '../ui.tsx'
import { useUI } from '../../store.ts'
import { relativeTime } from '../../lib/utils.ts'
import { ProviderDialog } from './ProviderDialog.tsx'
import { useI18n } from '../../hooks/useI18n.ts'

/* ---------------- 项目列表 ---------------- */

export function ProjectList() {
  const { t } = useI18n()
  const projects = useLiveQuery(() => db.projects.orderBy('updatedAt').reverse().toArray(), [], [])
  const shots = useLiveQuery(() => db.shots.toArray(), [], [])
  const setView = useUI((s) => s.setView)
  const toast = useUI((s) => s.toast)
  const { confirm, node } = useConfirm()
  const [creating, setCreating] = useState(false)
  const [providerOpen, setProviderOpen] = useState(false)

  const byProject = useMemo(() => {
    const m = new Map<string, Shot[]>()
    for (const s of shots) {
      const list = m.get(s.projectId) ?? []
      list.push(s)
      m.set(s.projectId, list)
    }
    return m
  }, [shots])

  const onCreate = async () => {
    setCreating(true)
    try {
      const p = await createProject({ title: t('studio.project.unnamed') })
      setView({ kind: 'studio', projectId: p.id })
      toast(t('studio.project.createdToast'))
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="h-full overflow-y-auto px-5 py-5">
      <div className="mx-auto max-w-5xl">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-[17px] font-semibold">
              <Clapperboard size={18} /> {t('studio.project.title')}
            </div>
            <p className="mt-1 text-[12.5px] leading-relaxed text-fg-muted">{t('studio.project.desc')}</p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => setProviderOpen(true)}>
              <Settings2 size={14} /> {t('studio.provider.title')}
            </Button>
            <Button variant="primary" onClick={() => void onCreate()} disabled={creating}>
              <Plus size={14} /> {t('studio.project.new')}
            </Button>
          </div>
        </div>

        {projects.length === 0 ? (
          <div className="mt-10 rounded-2xl border border-dashed border-border p-10 text-center">
            <Clapperboard className="mx-auto mb-3 text-fg-subtle" size={26} />
            <div className="text-[14px] font-medium">{t('studio.project.emptyTitle')}</div>
            <p className="mx-auto mt-1 max-w-md text-[12.5px] leading-relaxed text-fg-muted">
              {t('studio.project.emptyDesc')}
            </p>
            <Button className="mt-4" variant="primary" onClick={() => void onCreate()}>
              {t('studio.project.createFirst')}
            </Button>
          </div>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {projects.map((p) => {
              const list = byProject.get(p.id) ?? []
              const dur = shotsDuration(list)
              return (
                <div
                  key={p.id}
                  className="group cursor-pointer rounded-2xl border border-border bg-surface p-4 transition-colors hover:border-fg-subtle"
                  onClick={() => setView({ kind: 'studio', projectId: p.id })}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-semibold">{p.title}</div>
                      <div className="mt-0.5 line-clamp-2 min-h-[32px] text-[12px] leading-relaxed text-fg-muted">
                        {p.logline || t('studio.project.noLogline')}
                      </div>
                    </div>
                    <span className="shrink-0 rounded-md bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                      {projectStatusLabel(p.status)}
                    </span>
                  </div>
                  <div className="mt-3 flex items-center gap-3 text-[11px] text-fg-subtle">
                    <span>{t('studio.project.shotCount', { count: list.length })}</span>
                    <span>
                      {dur}s / {p.targetDurationSec}s
                    </span>
                    <span className="ml-auto">{relativeTime(p.updatedAt)}</span>
                  </div>
                  <div className="mt-2 flex justify-end opacity-0 transition-opacity group-hover:opacity-100">
                    <IconButton
                      title={t('studio.project.deleteTitle')}
                      className="h-7 w-7 text-danger"
                      onClick={(e) => {
                        e.stopPropagation()
                        confirm(t('studio.project.deleteConfirm', { title: p.title }), () => {
                          void deleteProject(p.id).then(() => toast(t('studio.project.deletedToast')))
                        })
                      }}
                    >
                      <Trash2 size={12} />
                    </IconButton>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
      {node}
      <ProviderDialog open={providerOpen} onClose={() => setProviderOpen(false)} />
    </div>
  )
}
