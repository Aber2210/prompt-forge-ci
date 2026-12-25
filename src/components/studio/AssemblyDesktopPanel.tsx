/** 桌面端 ffmpeg 拼接入口（C2 Phase 3）：检查 ffmpeg、执行拼接、进度与取消、结果展示。 */
import { useEffect, useRef, useState } from 'react'
import { Scissors, Square, Wrench } from 'lucide-react'
import { Button } from '../ui.tsx'
import { formatBytes } from '../../lib/persistence.ts'
import { useUI } from '../../store.ts'
import { useI18n } from '../../hooks/useI18n.ts'
import {
  assembleProjectOnDesktop,
  isAssemblyDesktopAvailable,
  probeFfmpeg,
  safeOutputFileName,
  type AssemblyProgress,
  type AssemblyRunResult,
  type FfmpegInfo,
} from '../../lib/assembly-desktop.ts'

/**
 * 装配阶段的「桌面端拼接（ffmpeg）」区域。
 * 仅桌面壳显示（`desktopAvailable` 默认取 `isAssemblyDesktopAvailable()`；测试可显式传入）。
 * 成功后只展示/记录输出路径与大小，不写数据库、不改项目。
 */
export function AssemblyDesktopPanel({
  projectId,
  projectTitle,
  desktopAvailable = isAssemblyDesktopAvailable(),
}: {
  projectId: string
  projectTitle: string
  desktopAvailable?: boolean
}) {
  const { t } = useI18n()
  const toast = useUI((s) => s.toast)
  const [ffmpeg, setFfmpeg] = useState<FfmpegInfo | null>(null)
  const [checking, setChecking] = useState(false)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<AssemblyProgress | null>(null)
  const [result, setResult] = useState<AssemblyRunResult | null>(null)
  const [missing, setMissing] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  // 卸载时取消仍在进行的拼接（经 AbortSignal 触发 Rust 侧 kill）
  useEffect(
    () => () => {
      abortRef.current?.abort()
    },
    [],
  )

  if (!desktopAvailable) return null

  const check = async () => {
    if (checking || running) return
    setChecking(true)
    try {
      const info = await probeFfmpeg()
      setFfmpeg(info)
      if (!info.available) {
        toast(
          t('assembly.desktop.unavailableToast', {
            reason: info.reason || t('assembly.desktop.unavailableHint'),
          }),
          'error',
        )
      }
    } finally {
      setChecking(false)
    }
  }

  const execute = async () => {
    if (checking || running) return
    setChecking(true)
    let info: FfmpegInfo
    try {
      info = await probeFfmpeg()
    } finally {
      setChecking(false)
    }
    setFfmpeg(info)
    if (!info.available) {
      const reason = info.reason || t('assembly.desktop.unavailableHint')
      setError(reason)
      toast(t('assembly.desktop.unavailableToast', { reason }), 'error')
      return
    }

    setError(null)
    setResult(null)
    setMissing(0)
    setProgress(null)
    setRunning(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const res = await assembleProjectOnDesktop(projectId, {
        outputName: safeOutputFileName(projectTitle),
        signal: controller.signal,
        onProgress: (p) => setProgress(p),
      })
      if (res.ok) {
        setResult(res.result)
        setMissing(res.missing.length)
        toast(t('assembly.desktop.successToast', { size: formatBytes(res.result.bytes) }), 'ok')
      } else if (res.canceled) {
        toast(t('assembly.desktop.canceledToast'), 'info')
      } else {
        setError(res.error)
        toast(res.error || t('assembly.desktop.failedToast'), 'error')
      }
    } finally {
      abortRef.current = null
      setProgress(null)
      setRunning(false)
    }
  }

  const progressText = (p: AssemblyProgress): string => {
    switch (p.stage) {
      case 'preparing':
        return t('assembly.desktop.progress.preparing')
      case 'uploading':
        return t('assembly.desktop.progress.uploading', { current: p.current, total: p.total })
      case 'running':
        return t('assembly.desktop.progress.running')
      case 'done':
        return t('assembly.desktop.progress.done')
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-border bg-surface-2/40 p-2.5">
      <div className="flex items-center gap-1.5">
        <span className="text-[11.5px] font-medium">{t('assembly.desktop.title')}</span>
        {ffmpeg && (
          <span className={`ml-auto text-[10px] ${ffmpeg.available ? 'text-ok' : 'text-danger'}`} title={ffmpeg.path}>
            {ffmpeg.available ? t('assembly.desktop.available') : t('assembly.desktop.unavailable')}
          </span>
        )}
      </div>
      <div className="text-[10.5px] leading-relaxed text-fg-subtle">{t('assembly.desktop.hint')}</div>
      {ffmpeg?.available && ffmpeg.version && (
        <div className="truncate text-[10px] text-fg-subtle" title={ffmpeg.path}>
          {ffmpeg.version}
        </div>
      )}
      {ffmpeg && !ffmpeg.available && (
        <div className="rounded border border-danger/40 bg-danger/10 p-1.5 text-[10.5px] leading-relaxed text-danger">
          {ffmpeg.reason || t('assembly.desktop.unavailableHint')}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="outline" disabled={checking || running} onClick={() => void check()}>
          <Wrench size={12} /> {checking && !running ? t('assembly.desktop.checking') : t('assembly.desktop.check')}
        </Button>
        <Button size="sm" variant="outline" disabled={checking || running} onClick={() => void execute()}>
          <Scissors size={12} /> {running ? t('assembly.desktop.running') : t('assembly.desktop.execute')}
        </Button>
        {running && (
          <Button size="sm" variant="danger" onClick={() => abortRef.current?.abort()}>
            <Square size={12} /> {t('assembly.desktop.cancel')}
          </Button>
        )}
      </div>
      {running && progress && (
        <div className="text-[10.5px] text-fg-subtle" role="status">
          {progressText(progress)}
        </div>
      )}
      {!running && error && (
        <div
          role="alert"
          className="break-words rounded border border-danger/40 bg-danger/10 p-1.5 text-[10.5px] leading-relaxed text-danger"
        >
          {error}
        </div>
      )}
      {!running && result && (
        <div className="space-y-0.5 rounded border border-border bg-surface p-1.5 text-[10.5px] leading-relaxed text-fg-muted">
          <div className="break-all">{t('assembly.desktop.outputPath', { path: result.path })}</div>
          <div>
            {t('assembly.desktop.outputSize', { size: formatBytes(result.bytes) })} ·{' '}
            {t('assembly.desktop.elapsed', { seconds: (result.elapsedMs / 1000).toFixed(1) })}
          </div>
          {missing > 0 && <div>{t('assembly.desktop.missingNote', { count: missing })}</div>}
        </div>
      )}
    </div>
  )
}
