import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Keyboard, Trash2, AlertTriangle, Cloud, ShieldCheck } from 'lucide-react'

import { clearAllData, saveShortcutBindings, resetShortcutBindings } from '../lib/actions.ts'

import { chordOf, validateChord, formatChord, applyBinding, findConflicts, SHORTCUT_DEFS } from '../lib/shortcuts.ts'

import { Button, Label, Modal, Progress, Select, Tabs, useConfirm } from './ui.tsx'
import { useUI } from '../store.ts'
import { useI18n } from '../hooks/useI18n.ts'
import { LANGS } from '../lib/i18n-dict.ts'
import type { I18nKey } from '../lib/i18n.ts'
import type { ProxyMode } from '../lib/importers.ts'
import { HAS_NATIVE_HTTP } from '../lib/http.ts'
import { seedIfEmpty } from '../lib/db.ts'
import { APP_VERSION } from '../lib/diagnostics.ts'
import { IS_TAURI, getDataDirInfo } from '../lib/platform.ts'
import { checkForUpdates } from '../lib/updater.ts'
import type { UpdateInfo, UpdateProgress } from '../lib/updater.ts'

// 设置页的两个重面板只在切到对应标签时加载，避免拖进首屏主包

const WebdavPanel = lazy(() => import('./WebdavPanel.tsx').then((m) => ({ default: m.WebdavPanel })))
const SafetyPanel = lazy(() => import('./SafetyPanel.tsx').then((m) => ({ default: m.SafetyPanel })))
const PanelFallback = () => {
  const { t } = useI18n()
  return <div className="py-8 text-center text-[12px] text-fg-subtle">{t('common.loading')}</div>
}

/** 鼠标手势 / 固定键（不参与重绑） */
const FIXED_SHORTCUTS: readonly [I18nKey, I18nKey][] = [
  ['settings.shortcuts.fixed.multiSelect', 'settings.shortcuts.fixed.multiSelectDesc'],
  ['settings.shortcuts.fixed.rangeSelect', 'settings.shortcuts.fixed.rangeSelectDesc'],
  ['settings.shortcuts.fixed.escape', 'settings.shortcuts.fixed.escapeDesc'],
]

/** 快捷键自定义面板：捕获重绑 / 解绑 / 恢复默认 / 冲突提示 */
function ShortcutsPanel() {
  const bindings = useUI((s) => s.shortcutBindings)
  const toast = useUI((s) => s.toast)
  const { t } = useI18n()
  const [capturing, setCapturing] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const conflicts = useMemo(() => findConflicts(bindings), [bindings])

  // 捕获期：截获下一次 keydown（capture 阶段 + stopPropagation 防全局监听先响应）
  useEffect(() => {
    if (!capturing) return
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setCapturing(null)
        setError(null)
        return
      }
      // 单按修饰键继续等
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return
      const chord = chordOf(e)
      const v = validateChord(chord)
      if (!v.ok) {
        setError(v.error ?? t('settings.shortcuts.bindFailed'))
        return
      }
      const next = applyBinding(bindings, capturing, [chord])
      const conflicted = SHORTCUT_DEFS.find(
        (d) => d.id !== capturing && !(next[d.id] ?? []).length && (bindings[d.id] ?? []).length,
      )
      void saveShortcutBindings(next).then(() => {
        setCapturing(null)
        setError(null)
        toast(
          conflicted
            ? t('settings.shortcuts.boundConflict', { label: conflicted.label })
            : t('settings.shortcuts.updated'),
        )
      })
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [capturing, bindings, toast, t])

  const resetAll = () => {
    void resetShortcutBindings().then(() => toast(t('settings.shortcuts.resetAllDone')))
  }

  return (
    <div className="space-y-4">
      <div>
        <div className="mb-1.5 flex items-center gap-2">
          <div className="text-[12.5px] font-semibold">{t('settings.shortcuts.title')}</div>
          <Button size="xs" variant="outline" className="ml-auto" onClick={resetAll}>
            {t('settings.shortcuts.resetAll')}
          </Button>
        </div>
        {capturing && (
          <div className="mb-2 rounded-lg border border-accent bg-accent/10 p-2 text-[12px] text-accent">
            {t('settings.shortcuts.capturing')}
            {error && <span className="ml-2 text-danger">{error}</span>}
          </div>
        )}
        {conflicts.length > 0 && (
          <div className="mb-2 rounded-lg border border-warn/40 bg-warn/10 p-2 text-[11.5px] text-warn">
            {t('settings.shortcuts.conflictPrefix', { count: conflicts.length })}
            {conflicts
              .map((c) =>
                t('settings.shortcuts.conflictItem', { chord: formatChord(c.chord), count: c.actionIds.length }),
              )
              .join(t('common.listSep'))}
            {t('settings.shortcuts.conflictSuffix')}
          </div>
        )}
        <div className="space-y-1">
          {SHORTCUT_DEFS.map((d) => {
            const chords = bindings[d.id] ?? []
            return (
              <div key={d.id} className="flex items-center gap-3 text-[12.5px]">
                <span className="w-[130px] shrink-0 text-fg-muted">{d.label}</span>
                <span className="flex min-w-[130px] flex-wrap gap-1">
                  {chords.length ? (
                    chords.map((c) => (
                      <kbd key={c} className="rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[11px]">
                        {formatChord(c)}
                      </kbd>
                    ))
                  ) : (
                    <span className="text-[11px] text-warn">{t('settings.shortcuts.unbound')}</span>
                  )}
                </span>
                <span className="ml-auto flex shrink-0 gap-1.5">
                  <Button
                    size="xs"
                    variant={capturing === d.id ? 'primary' : 'subtle'}
                    onClick={() => {
                      setCapturing(capturing === d.id ? null : d.id)
                      setError(null)
                    }}
                  >
                    {capturing === d.id ? t('settings.shortcuts.capturingBtn') : t('settings.shortcuts.rebind')}
                  </Button>
                  {chords.length > 0 && (
                    <Button
                      size="xs"
                      variant="subtle"
                      onClick={() =>
                        void saveShortcutBindings(applyBinding(bindings, d.id, [])).then(() =>
                          toast(t('settings.shortcuts.unboundToast')),
                        )
                      }
                    >
                      {t('settings.shortcuts.unbound')}
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      void saveShortcutBindings(applyBinding(bindings, d.id, d.defaultChords)).then(() =>
                        toast(t('settings.shortcuts.restoredDefault')),
                      )
                    }
                  >
                    {t('settings.shortcuts.defaultBtn')}
                  </Button>
                </span>
              </div>
            )
          })}
        </div>
        <div className="mt-1.5 text-[11px] text-fg-subtle">{t('settings.shortcuts.hint')}</div>
      </div>
      <div>
        <div className="mb-1.5 text-[12.5px] font-semibold">{t('settings.shortcuts.mouseTitle')}</div>
        <div className="space-y-1">
          {FIXED_SHORTCUTS.map(([k, v]) => (
            <div key={k} className="flex items-center gap-3 text-[12.5px]">
              <kbd className="min-w-[130px] rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[11px]">
                {t(k)}
              </kbd>
              <span className="text-fg-muted">{t(v)}</span>
            </div>
          ))}
        </div>
      </div>
      <div>
        <div className="mb-1.5 text-[12.5px] font-semibold">{t('settings.shortcuts.syntaxTitle')}</div>
        <div className="space-y-1">
          {SEARCH_SYNTAX.map(([k, v]) => (
            <div key={k} className="flex items-center gap-3 text-[12.5px]">
              <code className="min-w-[130px] rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-accent">{t(k)}</code>
              <span className="text-fg-muted">{t(v)}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="flex items-start gap-2 rounded-lg bg-surface-2 p-2.5 text-[11.5px] text-fg-muted">
        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
        {t('settings.shortcuts.indexNote')}
      </div>
    </div>
  )
}

const SEARCH_SYNTAX: readonly [I18nKey, I18nKey][] = [
  ['settings.syntax.keyword.token', 'settings.syntax.keyword.desc'],
  ['settings.syntax.tag.token', 'settings.syntax.tag.desc'],
  ['settings.syntax.type.token', 'settings.syntax.type.desc'],
  ['settings.syntax.group.token', 'settings.syntax.group.desc'],
  ['settings.syntax.src.token', 'settings.syntax.src.desc'],
  ['settings.syntax.fav.token', 'settings.syntax.fav.desc'],
  ['settings.syntax.var.token', 'settings.syntax.var.desc'],
  ['settings.syntax.pinned.token', 'settings.syntax.pinned.desc'],
  ['settings.syntax.unused.token', 'settings.syntax.unused.desc'],
  ['settings.syntax.archived.token', 'settings.syntax.archived.desc'],
  ['settings.syntax.rating.token', 'settings.syntax.rating.desc'],
  ['settings.syntax.used.token', 'settings.syntax.used.desc'],
  ['settings.syntax.date.token', 'settings.syntax.date.desc'],
  ['settings.syntax.bool.token', 'settings.syntax.bool.desc'],
  ['settings.syntax.exclude.token', 'settings.syntax.exclude.desc'],
  ['settings.syntax.phrase.token', 'settings.syntax.phrase.desc'],
]

type UpdateState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'latest' }
  | { kind: 'available'; update: UpdateInfo }
  | { kind: 'installing'; version: string; progress: UpdateProgress | null }
  | { kind: 'done'; version: string }
  | { kind: 'error'; message: string }

/** 设置 → 常规 底部：「关于与更新」小区块（仅桌面端可检查/安装更新） */
function UpdateSection() {
  const { t } = useI18n()
  const [state, setState] = useState<UpdateState>({ kind: 'idle' })
  const [canAutoUpdate, setCanAutoUpdate] = useState<boolean | null>(null)
  const busy = state.kind === 'checking' || state.kind === 'installing'

  useEffect(() => {
    if (!IS_TAURI) return
    let alive = true
    getDataDirInfo()
      .then((info) => {
        if (alive) setCanAutoUpdate(info ? info.canAutoUpdate !== false : true)
      })
      .catch(() => {
        if (alive) setCanAutoUpdate(true)
      })
    return () => {
      alive = false
    }
  }, [])

  const check = () => {
    if (IS_TAURI && canAutoUpdate === false) return
    setState({ kind: 'checking' })
    void checkForUpdates().then((res) => {
      if (res.status === 'update') setState({ kind: 'available', update: res.update })
      else if (res.status === 'latest') setState({ kind: 'latest' })
      else setState({ kind: 'error', message: res.message })
    })
  }

  const install = (update: UpdateInfo) => {
    setState({ kind: 'installing', version: update.version, progress: null })
    void update
      .install((progress) => {
        setState((prev) => (prev.kind === 'installing' ? { ...prev, progress } : prev))
      })
      .then((result) => {
        if (result.ok) setState({ kind: 'done', version: update.version })
        else setState({ kind: 'error', message: result.message })
      })
  }

  const notesPreview =
    state.kind === 'available' && state.update.notes.length > 400
      ? `${state.update.notes.slice(0, 400)}…`
      : state.kind === 'available'
        ? state.update.notes
        : ''

  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-[13px] font-medium">{t('settings.update.title')}</div>
          <div className="mt-0.5 text-[11.5px] text-fg-muted">PromptForge v{APP_VERSION}</div>
        </div>
        {!(IS_TAURI && canAutoUpdate === false) && (
          <Button
            size="sm"
            variant="outline"
            disabled={!IS_TAURI || busy}
            onClick={check}
            title={IS_TAURI ? undefined : t('settings.update.desktopOnlyTitle')}
          >
            {state.kind === 'checking' ? t('settings.update.checking') : t('settings.update.check')}
          </Button>
        )}
      </div>
      {!IS_TAURI && <div className="mt-1.5 text-[11px] text-fg-subtle">{t('settings.update.desktopOnlyHint')}</div>}
      <div className="mt-1.5 text-[11px] leading-relaxed text-warn">{t('settings.update.channelNotice')}</div>
      {IS_TAURI && canAutoUpdate === false && (
        <div className="mt-1.5 text-[11.5px] leading-relaxed text-warn">{t('settings.update.manualOnlyNotice')}</div>
      )}
      {state.kind === 'latest' && <div className="mt-2 text-[11.5px] text-ok">{t('settings.update.latest')}</div>}
      {state.kind === 'error' && <div className="mt-2 break-words text-[11.5px] text-danger">{state.message}</div>}
      {state.kind === 'available' && (
        <div className="mt-2 rounded-md bg-surface-2 p-2.5">
          <div className="text-[12px] font-medium">
            {t('settings.update.available', {
              version: state.update.version,
              current: state.update.currentVersion,
            })}
          </div>
          {state.update.date && (
            <div className="mt-0.5 text-[11px] text-fg-subtle">
              {t('settings.update.publishedAt', { date: state.update.date.slice(0, 10) })}
            </div>
          )}
          {notesPreview && (
            <div className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-fg-muted">
              {notesPreview}
            </div>
          )}
          {canAutoUpdate !== false && (
            <Button size="sm" variant="primary" className="mt-2" onClick={() => install(state.update)}>
              {t('settings.update.install')}
            </Button>
          )}
        </div>
      )}
      {state.kind === 'installing' && (
        <div className="mt-2">
          <div className="text-[11.5px] text-fg-muted">
            {state.progress === null
              ? t('settings.update.preparing', { version: state.version })
              : state.progress.phase === 'installing'
                ? t('settings.update.installing', { version: state.version })
                : state.progress.phase === 'done'
                  ? t('settings.update.installed')
                  : t('settings.update.downloading', { version: state.version })}
            {state.progress?.percent != null
              ? ` ${state.progress.percent}%`
              : state.progress?.phase === 'downloading' && state.progress.downloadedBytes > 0
                ? ` ${t('settings.update.downloaded', {
                    mb: (state.progress.downloadedBytes / 1024 / 1024).toFixed(1),
                  })}`
                : ''}
          </div>
          <Progress value={state.progress?.percent ?? 0} className="mt-1.5" />
        </div>
      )}
      {state.kind === 'done' && (
        <div className="mt-2 text-[11.5px] leading-relaxed text-ok">
          {t('settings.update.done', { version: state.version })}
        </div>
      )}
    </div>
  )
}

export function SettingsDialog({
  open,
  onClose,
  proxy,
  setProxyMode,
  initialTab,
}: {
  open: boolean
  onClose: () => void
  proxy: ProxyMode
  setProxyMode: (p: ProxyMode) => void
  initialTab?: 'general' | 'shortcuts' | 'webdav' | 'safety'
}) {
  const [tab, setTab] = useState<'general' | 'shortcuts' | 'webdav' | 'safety'>(initialTab ?? 'general')
  const toast = useUI((s) => s.toast)
  const { lang, t, setLang } = useI18n()
  const { confirm, node } = useConfirm()

  useEffect(() => {
    if (open && initialTab) setTab(initialTab)
  }, [open, initialTab])

  return (
    <>
      <Modal open={open} onClose={onClose} title={t('settings.title')} width="max-w-2xl">
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'general', label: t('settings.tab.general') },
            {
              value: 'safety',
              label: (
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck size={12} /> {t('settings.tab.safety')}
                </span>
              ),
            },
            {
              value: 'webdav',
              label: (
                <span className="inline-flex items-center gap-1">
                  <Cloud size={12} /> {t('settings.tab.webdav')}
                </span>
              ),
            },
            {
              value: 'shortcuts',
              label: (
                <span className="inline-flex items-center gap-1">
                  <Keyboard size={12} /> {t('settings.tab.shortcuts')}
                </span>
              ),
            },
          ]}
        />
        <div className="mt-3">
          {tab === 'general' ? (
            <div className="space-y-3">
              <div>
                <Label>{t('settings.language')}</Label>
                <Select
                  value={lang}
                  onChange={(e) => setLang(e.target.value)}
                  className="w-full"
                  aria-label={t('settings.language')}
                >
                  {LANGS.map((l) => (
                    <option key={l.value} value={l.value}>
                      {l.label}
                    </option>
                  ))}
                </Select>
                <div className="mt-1 text-[11px] text-fg-subtle">{t('settings.languageHint')}</div>
              </div>
              <div>
                <Label>{t('settings.proxy.label')}</Label>
                <Select
                  value={proxy}
                  onChange={(e) => setProxyMode(e.target.value as ProxyMode)}
                  className="w-full"
                  disabled={HAS_NATIVE_HTTP}
                >
                  {HAS_NATIVE_HTTP && <option value="direct">{t('import.source.desktopDirect')}</option>}
                  {!HAS_NATIVE_HTTP && (
                    <>
                      <option value="direct">{t('settings.proxy.direct')}</option>
                      <option value="allorigins">{t('settings.proxy.allorigins')}</option>
                      <option value="codetabs">{t('settings.proxy.codetabs')}</option>
                    </>
                  )}
                </Select>
                <div className="mt-1 text-[11px] text-fg-subtle">
                  {HAS_NATIVE_HTTP ? t('settings.proxy.hintDesktop') : t('settings.proxy.hintBrowser')}
                </div>
              </div>
              <div className="rounded-lg border border-border p-3">
                <div className="text-[13px] font-medium">{t('settings.privacy.title')}</div>
                <div className="mt-1 text-[11.5px] leading-relaxed text-fg-muted">{t('settings.privacy.desc')}</div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void seedIfEmpty().then((seeded) => {
                      toast(seeded ? t('settings.seed.loaded') : t('settings.seed.exists'))
                      onClose()
                    })
                  }}
                >
                  {t('settings.seed.load')}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() =>
                    confirm(t('settings.clear.confirm'), () => {
                      void clearAllData()
                        .then(() => toast(t('settings.clear.done')))
                        .catch((e: unknown) =>
                          toast(e instanceof Error && e.message ? e.message : t('common.saveFailed'), 'error'),
                        )
                      onClose()
                    })
                  }
                >
                  <Trash2 size={13} /> {t('settings.clear.button')}
                </Button>
              </div>
              <UpdateSection />
            </div>
          ) : tab === 'safety' ? (
            <Suspense fallback={<PanelFallback />}>
              <SafetyPanel />
            </Suspense>
          ) : tab === 'webdav' ? (
            <Suspense fallback={<PanelFallback />}>
              <WebdavPanel />
            </Suspense>
          ) : (
            <ShortcutsPanel />
          )}
        </div>
      </Modal>
      {node}
    </>
  )
}
