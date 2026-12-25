/** 自 StudioView.tsx 拆分（原样迁移，行为不变）。 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  ArrowLeft,
  ChevronRight,
  Clapperboard,
  Download,
  FileSpreadsheet,
  Film,
  History,
  Image as ImageIcon,
  Layers,
  ListChecks,
  Music,
  Package,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Users,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { db } from '../../lib/db.ts'
import type { ProjectAsset, ProjectStatus, Shot } from '../../lib/types.ts'
import {
  addShot,
  deleteProject,
  deleteShot,
  moveShot,
  projectStatusLabel,
  shotsDuration,
  updateProject,
} from '../../lib/studio.ts'
import { projectAssetBytes } from '../../lib/assets.ts'
import { buildProjectManifest, manifestFileName, manifestToCsv } from '../../lib/manifest.ts'
import { buildProjectPackage } from '../../lib/projectpackage.ts'
import { formatBytes } from '../../lib/persistence.ts'
import { projectSpend } from '../../lib/runner.ts'
import { Button, Drawer, IconButton, Label, Select, useConfirm } from '../ui.tsx'
import { useUI } from '../../store.ts'
import { cn, downloadFile } from '../../lib/utils.ts'
import { CommitInput, CommitTextarea, ShotEditor, shotStatusLabel } from './ShotEditor.tsx'
import { BatchDialog, ProjectVersions } from './StudioDialogs.tsx'
import { PlanPanel } from './PlanPanel.tsx'
import { LlmPlanDialog } from './LlmPlanDialog.tsx'
import { AssemblyDesktopPanel } from './AssemblyDesktopPanel.tsx'
import { useI18n } from '../../hooks/useI18n.ts'

/* ---------------- 项目画布 ---------------- */

export function Workspace({ id }: { id: string }) {
  const { t } = useI18n()
  const project = useLiveQuery(() => db.projects.get(id), [id])
  const shots = useLiveQuery(() => db.shots.where('projectId').equals(id).sortBy('order'), [id], [])
  const assets = useLiveQuery(() => db.assets.where('projectId').equals(id).toArray(), [id], [])
  const spend = useLiveQuery(() => projectSpend(id), [id], 0)
  const assetBytes = useLiveQuery(() => projectAssetBytes(id), [id], 0)
  const setView = useUI((s) => s.setView)
  const toast = useUI((s) => s.toast)
  const { confirm, node } = useConfirm()
  const [editing, setEditing] = useState<Shot | null>(null)
  const [versionsOpen, setVersionsOpen] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const [planOpen, setPlanOpen] = useState(false)
  const [llmOpen, setLlmOpen] = useState(false)
  const [packaging, setPackaging] = useState(false)
  const [zoom, setZoom] = useState(1)
  const scrollRef = useRef<HTMLDivElement>(null)
  const pan = useRef<{ x: number; y: number; left: number; top: number } | null>(null)

  useEffect(() => {
    setEditing(null)
  }, [id])

  // 必须放在 early return 之前：否则首次渲染（project 未加载）少调一个 hook，
  // 数据到达后会触发 "Rendered more hooks than during the previous render"
  const assetsByShot = useMemo(() => {
    const m = new Map<string, ProjectAsset[]>()
    for (const a of assets) {
      if (!a.shotId) continue
      const list = m.get(a.shotId) ?? []
      list.push(a)
      m.set(a.shotId, list)
    }
    return m
  }, [assets])

  if (!project) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-[13px] text-fg-muted">
        <div>{t('studio.workspace.notFound')}</div>
        <Button onClick={() => setView({ kind: 'studio' })}>{t('studio.workspace.backToStudio')}</Button>
      </div>
    )
  }

  const total = shotsDuration(shots)

  const exportManifest = async (fmt: 'json' | 'csv') => {
    const ids = [...new Set(shots.map((s) => s.promptId).filter((x): x is string => !!x))]
    const rows = ids.length ? await db.prompts.bulkGet(ids) : []
    const titles = new Map(rows.flatMap((p) => (p ? [[p.id, p.title] as [string, string]] : [])))
    const m = buildProjectManifest(project, shots, assets, titles)
    if (fmt === 'json') downloadFile(manifestFileName(project, 'json'), JSON.stringify(m, null, 2))
    else downloadFile(manifestFileName(project, 'csv'), manifestToCsv(m), 'text/csv')
    toast(
      m.warnings.length
        ? t('studio.workspace.exportedWarnings', { count: m.warnings.length })
        : t('studio.workspace.exportedManifest'),
      m.warnings.length ? 'info' : 'ok',
    )
  }
  const exportPackage = async () => {
    setPackaging(true)
    try {
      const res = await buildProjectPackage(id)
      const url = URL.createObjectURL(res.blob)
      const a = document.createElement('a')
      a.href = url
      a.download = res.fileName
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1500)
      toast(
        res.missing.length
          ? t('studio.workspace.packageMissingToast', { count: res.missing.length })
          : t('studio.workspace.packageDoneToast', { count: res.entries }),
        res.missing.length ? 'info' : 'ok',
      )
    } catch (e) {
      toast((e as Error).message || t('studio.workspace.exportFailed'), 'error')
    } finally {
      setPackaging(false)
    }
  }

  const onDelete = () => {
    confirm(t('studio.workspace.deleteConfirm', { title: project.title, count: shots.length }), async () => {
      await deleteProject(id)
      setView({ kind: 'studio' })
      toast(t('studio.project.deletedToast'))
    })
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 顶部 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
        <IconButton title={t('studio.workspace.backToList')} onClick={() => setView({ kind: 'studio' })}>
          <ArrowLeft size={16} />
        </IconButton>
        <CommitInput
          value={project.title}
          onCommit={(v) => void updateProject(id, { title: v.trim() || t('studio.project.unnamed') })}
          className="h-8 w-[220px] text-[14px] font-semibold"
        />
        <Select
          value={project.status}
          onChange={(e) => void updateProject(id, { status: e.target.value as ProjectStatus })}
          className="h-8 w-[104px] text-[12px]"
        >
          {(['draft', 'storyboard', 'generating', 'review', 'done'] as const).map((s) => (
            <option key={s} value={s}>
              {projectStatusLabel(s)}
            </option>
          ))}
        </Select>
        <span className={cn('text-[11.5px]', total > project.targetDurationSec ? 'text-warn' : 'text-fg-subtle')}>
          {t('studio.workspace.summary', {
            shots: shots.length,
            total,
            target: project.targetDurationSec,
          })}
        </span>
        {(spend > 0 || project.budget) && (
          <span className="text-[11.5px] text-fg-subtle">
            ${spend.toFixed(2)}
            {project.budget ? ` / $${project.budget.toFixed(2)}` : ''}
          </span>
        )}
        {assetBytes > 0 && (
          <span className="text-[11.5px] text-fg-subtle" title={t('studio.workspace.assetBytesTitle')}>
            {formatBytes(assetBytes)}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <IconButton title={t('studio.llm.drawerLabel')} onClick={() => setLlmOpen(true)}>
            <Sparkles size={15} />
          </IconButton>
          <IconButton title={t('studio.plan.title')} onClick={() => setPlanOpen(true)}>
            <ListChecks size={15} />
          </IconButton>
          <Button size="sm" variant="outline" disabled={shots.length === 0} onClick={() => setBatchOpen(true)}>
            <Play size={12} /> {t('studio.workspace.batch')}
          </Button>
          <span className="mx-1 h-5 w-px bg-border" />
          <IconButton
            title={t('studio.workspace.exportPackageTitle')}
            onClick={() => void exportPackage()}
            disabled={packaging}
          >
            <Package size={14} />
          </IconButton>
          <IconButton title={t('studio.workspace.exportManifestJsonTitle')} onClick={() => void exportManifest('json')}>
            <Download size={14} />
          </IconButton>
          <IconButton title={t('studio.workspace.exportManifestCsvTitle')} onClick={() => void exportManifest('csv')}>
            <FileSpreadsheet size={14} />
          </IconButton>
          <IconButton title={t('studio.versions.title')} onClick={() => setVersionsOpen(true)}>
            <History size={15} />
          </IconButton>
          <span className="mx-1 h-5 w-px bg-border" />
          <IconButton
            title={t('studio.workspace.zoomOut')}
            onClick={() => setZoom((z) => Math.max(0.7, +(z - 0.1).toFixed(2)))}
          >
            <ZoomOut size={14} />
          </IconButton>
          <span className="w-10 text-center text-[11px] tabular-nums text-fg-subtle">{Math.round(zoom * 100)}%</span>
          <IconButton
            title={t('studio.workspace.zoomIn')}
            onClick={() => setZoom((z) => Math.min(1.4, +(z + 0.1).toFixed(2)))}
          >
            <ZoomIn size={14} />
          </IconButton>
          <IconButton title={t('studio.project.deleteTitle')} className="text-danger" onClick={onDelete}>
            <Trash2 size={15} />
          </IconButton>
        </div>
      </div>

      {/* 画布：拖拽空白处平移，滚轮横向滚动 */}
      <div
        ref={scrollRef}
        className="relative min-h-0 flex-1 cursor-grab overflow-auto bg-surface-2/40 active:cursor-grabbing"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest('button,input,textarea,select,label')) return
          const el = e.currentTarget
          pan.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop }
          el.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (!pan.current) return
          const el = e.currentTarget
          el.scrollLeft = pan.current.left - (e.clientX - pan.current.x)
          el.scrollTop = pan.current.top - (e.clientY - pan.current.y)
        }}
        onPointerUp={() => {
          pan.current = null
        }}
        onPointerCancel={() => {
          pan.current = null
        }}
      >
        <div
          className="flex min-w-max items-stretch gap-1 p-4"
          style={{ transform: `scale(${zoom})`, transformOrigin: 'top left' }}
        >
          <Stage icon={<Clapperboard size={13} />} title="Brief" hint={t('studio.workspace.stage.briefHint')}>
            <Label>{t('studio.workspace.logline')}</Label>
            <CommitTextarea
              value={project.logline}
              onCommit={(v) => void updateProject(id, { logline: v })}
              placeholder={t('studio.workspace.loglinePlaceholder')}
            />
            <div className="grid grid-cols-2 gap-2">
              <div>
                <Label>{t('studio.workspace.targetDuration')}</Label>
                <CommitInput
                  type="number"
                  value={String(project.targetDurationSec)}
                  onCommit={(v) => void updateProject(id, { targetDurationSec: Math.max(1, Number(v) || 1) })}
                />
              </div>
              <div>
                <Label>{t('studio.workspace.aspect')}</Label>
                <Select value={project.aspect} onChange={(e) => void updateProject(id, { aspect: e.target.value })}>
                  {['16:9', '9:16', '1:1', '21:9', '4:3'].map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
            <Label>{t('studio.workspace.style')}</Label>
            <CommitInput
              value={project.style}
              onCommit={(v) => void updateProject(id, { style: v })}
              placeholder={t('studio.workspace.stylePlaceholder')}
            />
            <Label>{t('studio.workspace.budget')}</Label>
            <CommitInput
              type="number"
              value={project.budget ? String(project.budget) : ''}
              onCommit={(v) => {
                const n = Number(v)
                void updateProject(id, { budget: v.trim() && n > 0 ? n : undefined })
              }}
              placeholder={t('studio.workspace.budgetPlaceholder')}
            />
          </Stage>

          <Arrow />

          <Stage
            icon={<Users size={13} />}
            title={t('studio.workspace.stage.anchorsTitle')}
            hint={t('studio.workspace.stage.anchorsHint')}
          >
            <Label>{t('studio.workspace.anchors.characters')}</Label>
            <CommitTextarea
              value={project.anchors?.characters ?? ''}
              onCommit={(v) => void updateProject(id, { anchors: { ...project.anchors, characters: v } })}
              placeholder={t('studio.workspace.charactersPlaceholder')}
            />
            <Label>{t('studio.workspace.anchors.scenes')}</Label>
            <CommitTextarea
              value={project.anchors?.scenes ?? ''}
              onCommit={(v) => void updateProject(id, { anchors: { ...project.anchors, scenes: v } })}
              placeholder={t('studio.workspace.scenesPlaceholder')}
            />
            <Label>{t('studio.workspace.anchors.style')}</Label>
            <CommitTextarea
              value={project.anchors?.style ?? ''}
              onCommit={(v) => void updateProject(id, { anchors: { ...project.anchors, style: v } })}
              placeholder={t('studio.workspace.anchorsStylePlaceholder')}
            />
          </Stage>

          <Arrow />

          <Stage
            icon={<Film size={13} />}
            title={t('studio.workspace.stage.shotsTitle')}
            hint={t('studio.workspace.stage.shotsHint', { count: shots.length, total })}
            wide
          >
            {shots.length === 0 && (
              <div className="rounded-lg border border-dashed border-border p-3 text-[11.5px] leading-relaxed text-fg-muted">
                {t('studio.workspace.shotsEmpty')}
              </div>
            )}
            {shots.map((s, i) => (
              <button
                key={s.id}
                onClick={() => setEditing(s)}
                className="w-full rounded-xl border border-border bg-surface p-2.5 text-left transition-colors hover:border-accent"
              >
                <div className="flex items-center gap-2 text-[11px] text-fg-subtle">
                  <span className="tabular-nums">#{i + 1}</span>
                  <span>{s.durationSec}s</span>
                  <span className="ml-auto rounded bg-surface-3 px-1.5 py-0.5">{shotStatusLabel(s.status)}</span>
                </div>
                <div className="mt-1 line-clamp-2 text-[12.5px] leading-relaxed">
                  {s.action || s.prompt || t('studio.workspace.unfilledVisual')}
                </div>
                {s.camera && <div className="mt-0.5 truncate text-[11px] text-fg-subtle">{s.camera}</div>}
              </button>
            ))}
            <Button size="sm" variant="outline" onClick={() => void addShot(id)}>
              <Plus size={13} /> {t('studio.workspace.addShot')}
            </Button>
          </Stage>

          <Arrow />

          <Stage
            icon={<ImageIcon size={13} />}
            title={t('studio.workspace.stage.keyframesTitle')}
            hint={t('studio.workspace.stage.keyframesHint')}
          >
            {shots.length === 0 && <EmptyStage text={t('studio.workspace.emptyNoShots')} />}
            {shots.map((s, i) => (
              <Slot
                key={s.id}
                index={i}
                count={(assetsByShot.get(s.id) ?? []).filter((a) => a.kind === 'keyframe').length}
                label={t('studio.workspace.slot.keyframe')}
              />
            ))}
            <div className="pt-1 text-[10.5px] leading-relaxed text-fg-subtle">
              {t('studio.workspace.keyframesNote')}
            </div>
          </Stage>

          <Arrow />

          <Stage
            icon={<Layers size={13} />}
            title={t('studio.workspace.stage.clipsTitle')}
            hint={t('studio.workspace.stage.clipsHint')}
          >
            {shots.length === 0 && <EmptyStage text={t('studio.workspace.emptyNoShots')} />}
            {shots.map((s, i) => (
              <Slot
                key={s.id}
                index={i}
                count={(assetsByShot.get(s.id) ?? []).filter((a) => a.kind === 'clip').length}
                label={t('studio.workspace.slot.clip')}
              />
            ))}
            <div className="pt-1 text-[10.5px] leading-relaxed text-fg-subtle">{t('studio.workspace.clipsNote')}</div>
          </Stage>

          <Arrow />

          <Stage
            icon={<Music size={13} />}
            title={t('studio.workspace.stage.assemblyTitle')}
            hint={t('studio.workspace.stage.assemblyHint')}
          >
            <Label>{t('studio.workspace.assembly.transitions')}</Label>
            <CommitInput
              value={project.assembly?.transitions ?? ''}
              onCommit={(v) => void updateProject(id, { assembly: { ...project.assembly, transitions: v } })}
              placeholder={t('studio.workspace.transitionsPlaceholder')}
            />
            <Label>{t('studio.workspace.assembly.music')}</Label>
            <CommitInput
              value={project.assembly?.music ?? ''}
              onCommit={(v) => void updateProject(id, { assembly: { ...project.assembly, music: v } })}
              placeholder={t('studio.workspace.musicPlaceholder')}
            />
            <Label>{t('studio.workspace.assembly.subtitles')}</Label>
            <CommitInput
              value={project.assembly?.subtitles ?? ''}
              onCommit={(v) => void updateProject(id, { assembly: { ...project.assembly, subtitles: v } })}
              placeholder={t('studio.workspace.subtitlesPlaceholder')}
            />
            <AssemblyDesktopPanel projectId={id} projectTitle={project.title} />
          </Stage>
        </div>
      </div>

      <Drawer open={!!editing} onClose={() => setEditing(null)} label={t('studio.workspace.drawer.editShot')}>
        {editing && (
          <ShotEditor
            shot={editing}
            shots={shots}
            projectId={id}
            assets={assets.filter((a) => a.shotId === editing.id)}
            onClose={() => setEditing(null)}
            onMove={(dir) => void moveShot(id, editing.id, dir).then(() => setEditing(null))}
            onDelete={() => {
              confirm(t('studio.workspace.deleteShotConfirm'), async () => {
                await deleteShot(editing.id)
                setEditing(null)
                toast(t('studio.workspace.shotDeleted'))
              })
            }}
          />
        )}
      </Drawer>

      <Drawer
        open={versionsOpen}
        onClose={() => setVersionsOpen(false)}
        width="w-[min(520px,92vw)]"
        label={t('studio.versions.title')}
      >
        <ProjectVersions projectId={id} onClose={() => setVersionsOpen(false)} />
      </Drawer>

      <BatchDialog
        open={batchOpen}
        onClose={() => setBatchOpen(false)}
        projectId={id}
        shots={shots}
        assets={assets}
        budget={project.budget}
      />

      <Drawer
        open={planOpen}
        onClose={() => setPlanOpen(false)}
        width="w-[min(560px,92vw)]"
        label={t('studio.workspace.drawer.plan')}
      >
        <PlanPanel projectId={id} budget={project.budget} onClose={() => setPlanOpen(false)} />
      </Drawer>

      <LlmPlanDialog open={llmOpen} onClose={() => setLlmOpen(false)} projectId={id} />
      {node}
    </div>
  )
}

/* ---------------- 子组件 ---------------- */

export function Stage({
  icon,
  title,
  hint,
  children,
  wide,
}: {
  icon: ReactNode
  title: string
  hint: string
  children: ReactNode
  wide?: boolean
}) {
  return (
    <section
      className={cn(
        'flex shrink-0 flex-col rounded-2xl border border-border bg-surface',
        wide ? 'w-[320px]' : 'w-[260px]',
      )}
    >
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="text-fg-muted">{icon}</span>
        <span className="text-[12.5px] font-semibold">{title}</span>
        <span className="ml-auto text-[10.5px] text-fg-subtle">{hint}</span>
      </header>
      <div className="flex-1 space-y-2 p-3">{children}</div>
    </section>
  )
}

export function Arrow() {
  return (
    <div className="flex w-6 shrink-0 items-center justify-center text-fg-subtle">
      <ChevronRight size={14} />
    </div>
  )
}

export function EmptyStage({ text }: { text: string }) {
  return <div className="rounded-lg border border-dashed border-border p-3 text-[11.5px] text-fg-subtle">{text}</div>
}

export function Slot({ index, count, label }: { index: number; count: number; label: string }) {
  const { t } = useI18n()
  const ready = count > 0
  return (
    <div
      className={cn(
        'flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px]',
        ready ? 'border-ok/40 bg-ok/10 text-fg' : 'border-dashed border-border text-fg-subtle',
      )}
    >
      <span className="tabular-nums">#{index + 1}</span>
      <span>{label}</span>
      <span className="ml-auto">
        {ready ? t('studio.workspace.slotReady', { count }) : t('studio.workspace.slotPending')}
      </span>
    </div>
  )
}
