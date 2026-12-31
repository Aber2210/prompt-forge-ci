/** 自 StudioView.tsx 拆分（原样迁移，行为不变）。 */
import { useEffect, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { ChevronDown, ChevronUp, Download, Film, Image as ImageIcon, Trash2, Upload } from 'lucide-react'
import { db } from '../../lib/db.ts'
import type { ProjectAsset, Shot, VideoShotStatus } from '../../lib/types.ts'
import { updateShot } from '../../lib/studio.ts'
import { assetObjectUrl, deleteProjectAsset, saveProjectAsset } from '../../lib/assets.ts'
import { streamDownloadToDisk } from '../../lib/download-stream.ts'
import { formatBytes } from '../../lib/persistence-snapshot.ts'
import { IS_TAURI } from '../../lib/platform.ts'
import { isCanceled, loadProvider, runShot } from '../../lib/runner.ts'
import { type GenerationKind } from '../../lib/generation.ts'
import { Button, IconButton, Input, Label, Select, Textarea, useConfirm } from '../ui.tsx'
import { useUI } from '../../store.ts'
import { useI18n } from '../../hooks/useI18n.ts'
import { getLang, translate, type I18nKey } from '../../lib/i18n.ts'

/* ---------------- 镜头编辑 ---------------- */

export const SHOT_STATUS: { value: VideoShotStatus; label: string }[] = [
  { value: 'draft', label: '草稿' },
  { value: 'keyframe', label: '关键帧' },
  { value: 'clip', label: '片段' },
  { value: 'approved', label: '已通过' },
]

const SHOT_STATUS_KEY: Record<VideoShotStatus, I18nKey> = {
  draft: 'studio.shot.status.draft',
  keyframe: 'studio.shot.status.keyframe',
  clip: 'studio.shot.status.clip',
  approved: 'studio.shot.status.approved',
}

export function shotStatusLabel(s: VideoShotStatus): string {
  return translate(getLang(), SHOT_STATUS_KEY[s] ?? 'studio.shot.status.draft')
}

export function ShotEditor({
  shot,
  shots,
  projectId,
  assets,
  onClose,
  onMove,
  onDelete,
}: {
  shot: Shot
  shots: Shot[]
  projectId: string
  assets: ProjectAsset[]
  onClose: () => void
  onMove: (dir: -1 | 1) => void
  onDelete: () => void
}) {
  const { t } = useI18n()
  const [draft, setDraft] = useState(shot)
  const toast = useUI((s) => s.toast)
  // 记录本地真正改过的字段：外部同一 shot 更新时只覆盖未编辑字段；保存/生成前只提交脏字段补丁（M-108）
  const dirtyKeysRef = useRef<Set<keyof Shot>>(new Set())
  const editDraft = (patch: Partial<Shot>) => {
    for (const k of Object.keys(patch) as (keyof Shot)[]) dirtyKeysRef.current.add(k)
    setDraft((d) => ({ ...d, ...patch }))
  }
  const shotRef = useRef(shot)
  shotRef.current = shot
  useEffect(() => {
    dirtyKeysRef.current.clear()
    setDraft(shotRef.current)
    // 仅在切换镜头（shot.id 变化）时全量重置本地草稿；外部同 shot 更新由下方合并 effect 处理
  }, [shot.id])
  useEffect(() => {
    setDraft((cur) => {
      const next = { ...shot }
      for (const k of dirtyKeysRef.current) {
        ;(next as Record<string, unknown>)[k] = cur[k]
      }
      return next
    })
  }, [shot])
  const runs = useLiveQuery(() => db.runs.where('shotId').equals(shot.id).reverse().sortBy('startedAt'), [shot.id], [])
  const provider = useLiveQuery(() => loadProvider(), [])
  const [running, setRunning] = useState<GenerationKind | null>(null)
  const runCtrl = useRef<AbortController | null>(null)
  // 切换镜头/关闭抽屉时中止仍在进行的生成，避免卸载后继续请求与 toast
  useEffect(() => {
    return () => {
      runCtrl.current?.abort()
    }
  }, [shot.id])
  const idx = shots.findIndex((s) => s.id === shot.id)
  const buildPatch = (): Partial<Omit<Shot, 'id' | 'projectId'>> => {
    const keys = dirtyKeysRef.current
    const patch: Partial<Omit<Shot, 'id' | 'projectId'>> = {}
    if (keys.has('durationSec')) patch.durationSec = Math.min(120, Math.max(1, Number(draft.durationSec) || 1))
    if (keys.has('camera')) patch.camera = draft.camera
    if (keys.has('action')) patch.action = draft.action
    if (keys.has('dialogue')) patch.dialogue = draft.dialogue
    if (keys.has('prompt')) patch.prompt = draft.prompt
    if (keys.has('negative')) patch.negative = draft.negative
    if (keys.has('status')) patch.status = draft.status
    return patch
  }

  const save = async () => {
    try {
      const patch = buildPatch()
      if (Object.keys(patch).length) await updateShot(shot.id, patch)
      dirtyKeysRef.current.clear()
      onClose()
    } catch (e) {
      toast((e as Error).message || t('common.saveFailed'), 'error')
    }
  }

  const generate = async (kind: GenerationKind) => {
    setRunning(kind)
    const ctrl = new AbortController()
    runCtrl.current = ctrl
    try {
      // 先把本地改过的字段落库（不覆盖外部已更新的其它字段），避免生成用的是旧提示词
      const patch = buildPatch()
      if (Object.keys(patch).length) {
        await updateShot(shot.id, patch)
        dirtyKeysRef.current.clear()
      }
      await runShot(projectId, shot.id, kind, { signal: ctrl.signal })
      setDraft((d) => ({
        ...d,
        status:
          kind === 'keyframe'
            ? d.status === 'draft'
              ? 'keyframe'
              : d.status
            : d.status === 'approved'
              ? 'approved'
              : 'clip',
      }))
      toast(kind === 'keyframe' ? t('studio.shot.generatedKeyframe') : t('studio.shot.generatedClip'))
    } catch (e) {
      if (isCanceled(e)) toast(t('studio.shot.canceled'), 'info')
      else toast((e as Error).message || t('studio.shot.generateFailed'), 'error')
    } finally {
      runCtrl.current = null
      setRunning(null)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <div className="text-[14px] font-semibold">{t('studio.shot.title', { index: idx + 1 })}</div>
        <span className="text-[11px] text-fg-subtle">{t('studio.shot.subtitle')}</span>
        <div className="ml-auto flex gap-1">
          <IconButton title={t('studio.shot.moveUp')} onClick={() => onMove(-1)}>
            <ChevronUp size={14} />
          </IconButton>
          <IconButton title={t('studio.shot.moveDown')} onClick={() => onMove(1)}>
            <ChevronDown size={14} />
          </IconButton>
          <IconButton title={t('studio.shot.deleteShot')} className="text-danger" onClick={onDelete}>
            <Trash2 size={14} />
          </IconButton>
        </div>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label>{t('studio.shot.duration')}</Label>
            <Input
              type="number"
              min={1}
              max={120}
              value={draft.durationSec}
              onChange={(e) => editDraft({ durationSec: Number(e.target.value) || 1 })}
            />
          </div>
          <div>
            <Label>{t('ui.status')}</Label>
            <Select value={draft.status} onChange={(e) => editDraft({ status: e.target.value as VideoShotStatus })}>
              {SHOT_STATUS.map((s) => (
                <option key={s.value} value={s.value}>
                  {t(SHOT_STATUS_KEY[s.value])}
                </option>
              ))}
            </Select>
          </div>
        </div>
        <div>
          <Label>{t('studio.shot.camera')}</Label>
          <Input
            value={draft.camera}
            onChange={(e) => editDraft({ camera: e.target.value })}
            placeholder={t('studio.shot.cameraPlaceholder')}
          />
        </div>
        <div>
          <Label>{t('studio.shot.action')}</Label>
          <Textarea
            value={draft.action}
            onChange={(e) => editDraft({ action: e.target.value })}
            placeholder={t('studio.shot.actionPlaceholder')}
            className="min-h-[80px] resize-y text-[12.5px]"
          />
        </div>
        <div>
          <Label>{t('studio.shot.dialogue')}</Label>
          <Input
            value={draft.dialogue ?? ''}
            onChange={(e) => editDraft({ dialogue: e.target.value })}
            placeholder={t('studio.shot.optional')}
          />
        </div>
        <div>
          <Label>{t('studio.shot.prompt')}</Label>
          <Textarea
            value={draft.prompt}
            onChange={(e) => editDraft({ prompt: e.target.value })}
            placeholder={t('studio.shot.promptPlaceholder')}
            className="min-h-[140px] resize-y font-mono text-[12px]"
          />
        </div>
        <div>
          <Label>{t('ui.negativePrompt')}</Label>
          <Textarea
            value={draft.negative ?? ''}
            onChange={(e) => editDraft({ negative: e.target.value })}
            placeholder={t('studio.shot.optional')}
            className="min-h-[60px] resize-y font-mono text-[12px]"
          />
        </div>
        <div className="rounded-xl border border-border p-3">
          <div className="flex items-center gap-2">
            <div className="text-[11px] font-medium uppercase tracking-wide text-fg-subtle">
              {t('studio.shot.generateSection')}
            </div>
            <span className="text-[10.5px] text-fg-subtle">
              {provider ? provider.name : t('studio.shot.noProvider')}
            </span>
          </div>
          <div className="mt-2 flex gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={!!running || !provider}
              onClick={() => void generate('keyframe')}
            >
              {running === 'keyframe' ? t('studio.shot.generating') : t('studio.shot.generateKeyframe')}
            </Button>
            <Button size="sm" variant="outline" disabled={!!running || !provider} onClick={() => void generate('clip')}>
              {running === 'clip' ? t('studio.shot.generating') : t('studio.shot.generateClip')}
            </Button>
            {running && (
              <Button size="sm" variant="ghost" onClick={() => runCtrl.current?.abort()}>
                {t('common.cancel')}
              </Button>
            )}
          </div>
          {!provider && (
            <div className="mt-1.5 text-[11px] leading-relaxed text-fg-subtle">{t('studio.shot.noProviderHint')}</div>
          )}
          {runs.length > 0 && (
            <div className="mt-2 space-y-1">
              {runs.slice(0, 4).map((r) => (
                <div key={r.id} className="flex items-center gap-2 text-[11px] text-fg-subtle">
                  <span className={r.status === 'ok' ? 'text-ok' : r.status === 'failed' ? 'text-danger' : ''}>
                    {r.status === 'ok'
                      ? t('studio.shot.run.ok')
                      : r.status === 'failed'
                        ? t('studio.shot.run.failed')
                        : t('studio.shot.run.running')}
                  </span>
                  <span>{r.kind === 'clip' ? t('studio.shot.run.clip') : t('studio.shot.run.keyframe')}</span>
                  <span>{new Date(r.startedAt).toLocaleTimeString()}</span>
                  {r.cost !== undefined && <span>${r.cost}</span>}
                  {r.error && (
                    <span className="truncate text-danger" title={r.error}>
                      {r.error}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        <AssetSection
          title={t('studio.shot.assets.keyframe')}
          kind="keyframe"
          projectId={projectId}
          shotId={shot.id}
          assets={assets.filter((a) => a.kind === 'keyframe')}
        />
        <AssetSection
          title={t('studio.shot.assets.clip')}
          kind="clip"
          projectId={projectId}
          shotId={shot.id}
          assets={assets.filter((a) => a.kind === 'clip')}
        />
      </div>
      <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
        <Button variant="ghost" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" onClick={() => void save()}>
          {t('ui.save')}
        </Button>
      </div>
    </div>
  )
}

/* ---------------- 失焦提交的输入 ---------------- */

export function CommitInput({
  value,
  onCommit,
  className,
  ...rest
}: {
  value: string
  onCommit: (v: string) => void
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onBlur'>) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return (
    <Input
      {...rest}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        if (v !== value) onCommit(v)
      }}
      className={className}
    />
  )
}

export function CommitTextarea({
  value,
  onCommit,
  placeholder,
}: {
  value: string
  onCommit: (v: string) => void
  placeholder?: string
}) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return (
    <Textarea
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        if (v !== value) onCommit(v)
      }}
      placeholder={placeholder}
      className="min-h-[62px] resize-y text-[12px]"
    />
  )
}

/* ---------------- 资产 ---------------- */

export function AssetSection({
  title,
  kind,
  projectId,
  shotId,
  assets,
}: {
  title: string
  kind: 'keyframe' | 'clip'
  projectId: string
  shotId: string
  assets: ProjectAsset[]
}) {
  const { t } = useI18n()
  const toast = useUI((s) => s.toast)
  const { confirm, node } = useConfirm()
  const fileRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)

  const upload = async (file: File | undefined) => {
    if (!file) return
    setBusy(true)
    try {
      await saveProjectAsset({ projectId, shotId, kind, file, name: file.name })
      toast(kind === 'keyframe' ? t('studio.shot.asset.keyframeSaved') : t('studio.shot.asset.clipSaved'))
    } catch (e) {
      toast((e as Error).message || t('common.saveFailed'), 'error')
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  return (
    <div>
      <div className="flex items-center justify-between">
        <Label>{title}</Label>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
          <Upload size={12} /> {busy ? t('studio.shot.asset.saving') : t('studio.shot.asset.add')}
        </Button>
        <input
          ref={fileRef}
          type="file"
          className="hidden"
          accept={kind === 'keyframe' ? 'image/*' : 'video/*'}
          onChange={(e) => void upload(e.target.files?.[0])}
        />
      </div>
      {assets.length === 0 ? (
        <div className="mt-1 text-[11px] text-fg-subtle">{t('studio.shot.asset.empty')}</div>
      ) : (
        <div className="mt-1 space-y-1.5">
          {assets.map((a) => (
            <AssetChip
              key={a.id}
              asset={a}
              onDelete={() =>
                confirm(t('studio.shot.asset.deleteConfirm'), () => {
                  void deleteProjectAsset(a.id).then(() => toast(t('studio.shot.asset.deleted')))
                })
              }
            />
          ))}
        </div>
      )}
      {node}
    </div>
  )
}

export function AssetChip({ asset, onDelete }: { asset: ProjectAsset; onDelete: () => void }) {
  const { t } = useI18n()
  const toast = useUI((s) => s.toast)
  const [url, setUrl] = useState<string | null>(null)
  const [downloading, setDownloading] = useState(false)
  const downloadCtrl = useRef<AbortController | null>(null)
  useEffect(() => {
    return () => downloadCtrl.current?.abort()
  }, [])
  useEffect(() => {
    let alive = true
    let obj: string | null = null
    void assetObjectUrl(asset.uri).then((u) => {
      if (!alive) {
        if (u?.startsWith('blob:')) URL.revokeObjectURL(u)
        return
      }
      obj = u
      setUrl(u)
    })
    return () => {
      alive = false
      if (obj) URL.revokeObjectURL(obj)
    }
  }, [asset.uri])

  const name = typeof asset.meta?.name === 'string' ? asset.meta.name : asset.uri.split('/').pop()
  // 仅桌面端对远程 http(s) 资产提供「下载到本地」（OPFS 资产已在本地；浏览器端无本地落盘能力）
  const canDownload = IS_TAURI && /^https?:\/\//i.test(asset.uri)
  const downloadRemote = async () => {
    if (downloading) return
    setDownloading(true)
    const ctrl = new AbortController()
    downloadCtrl.current = ctrl
    try {
      const res = await streamDownloadToDisk({ url: asset.uri, signal: ctrl.signal })
      if (!res.ok) {
        if (res.canceled) toast(t('studio.shot.asset.downloadCanceled'), 'info')
        else toast(res.error || t('studio.shot.asset.downloadFailed'), 'error')
        return
      }
      toast(t('studio.shot.asset.downloaded', { path: res.path, size: formatBytes(res.bytes) }), 'ok')
    } finally {
      downloadCtrl.current = null
      setDownloading(false)
    }
  }
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border p-1.5">
      {asset.mime?.startsWith('image/') && url ? (
        <img src={url} alt={name} className="h-10 w-16 rounded object-cover" />
      ) : (
        <div className="flex h-10 w-16 items-center justify-center rounded bg-surface-2 text-fg-subtle">
          {asset.kind === 'clip' ? <Film size={14} /> : <ImageIcon size={14} />}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[11.5px]">{name}</div>
        <div className="text-[10.5px] text-fg-subtle">{asset.mime ?? t('studio.shot.asset.unknownType')}</div>
      </div>
      {url && (
        <button className="shrink-0 text-[11px] text-accent hover:underline" onClick={() => window.open(url, '_blank')}>
          {t('studio.shot.asset.open')}
        </button>
      )}
      {canDownload &&
        (downloading ? (
          <>
            <span className="shrink-0 text-[10.5px] text-fg-subtle">{t('studio.shot.asset.downloading')}</span>
            <button
              className="shrink-0 text-[11px] text-fg-subtle hover:underline"
              onClick={() => downloadCtrl.current?.abort()}
            >
              {t('studio.shot.asset.downloadCancel')}
            </button>
          </>
        ) : (
          <button
            className="flex shrink-0 items-center gap-1 text-[11px] text-accent hover:underline"
            onClick={() => void downloadRemote()}
          >
            <Download size={11} /> {t('studio.shot.asset.download')}
          </button>
        ))}
      <IconButton className="h-7 w-7 text-danger" title={t('studio.shot.asset.deleteTitle')} onClick={onDelete}>
        <Trash2 size={12} />
      </IconButton>
    </div>
  )
}
