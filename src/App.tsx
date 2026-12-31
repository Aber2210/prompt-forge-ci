import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { db, seedIfEmpty, setPromptsChanged } from './lib/db.ts'
import { engine } from './lib/search.ts'
import { loadShortcutBindings, setProxy } from './lib/actions.ts'
import { getWebdavConfig, isConfigured, loadConflicts, syncNow } from './lib/sync.ts'
import { downloadFile } from './lib/utils.ts'
import { buildDiagnosticsReport, isBenignRejection } from './lib/diagnostics.ts'
import { applyTheme, initTheme, useUI, type Theme } from './store.ts'
import { Sidebar } from './components/Sidebar.tsx'
import { useAppStartup } from './hooks/useAppStartup.ts'
import { useI18n } from './hooks/useI18n.ts'
import { useGlobalShortcuts } from './hooks/useGlobalShortcuts.ts'
import { useFilteredPrompts } from './hooks/useFilteredPrompts.ts'
import { reconcilePromptList, subscribePromptsBroadcast } from './lib/prompts-broadcast.ts'
import { BatchActionBar } from './components/BatchActionBar.tsx'

// Studio 走路由级懒加载：画布与分镜编辑不属于首屏，避免把主包继续撑大
const StudioView = lazy(() => import('./components/studio/StudioView.tsx'))
// 其余重型视图/对话框同样按需加载：未打开时不下载对应 chunk，也不进入首屏主包
const ImportDialog = lazy(() => import('./components/ImportDialog.tsx').then((m) => ({ default: m.ImportDialog })))
const SourcesDialog = lazy(() => import('./components/SourcesDialog.tsx').then((m) => ({ default: m.SourcesDialog })))
const StatsView = lazy(() => import('./components/StatsView.tsx').then((m) => ({ default: m.StatsView })))
const PlatformStudio = lazy(() =>
  import('./components/PlatformStudio.tsx').then((m) => ({ default: m.PlatformStudio })),
)
const TimelineDialog = lazy(() =>
  import('./components/TimelineDialog.tsx').then((m) => ({ default: m.TimelineDialog })),
)
const ExportDialog = lazy(() => import('./components/Dialogs.tsx').then((m) => ({ default: m.ExportDialog })))
const SettingsDialog = lazy(() => import('./components/Dialogs.tsx').then((m) => ({ default: m.SettingsDialog })))
const BatchEditDialog = lazy(() => import('./components/Dialogs.tsx').then((m) => ({ default: m.BatchEditDialog })))
const RunDialog = lazy(() => import('./components/Dialogs.tsx').then((m) => ({ default: m.RunDialog })))
const SyncConflictsDialog = lazy(() =>
  import('./components/Dialogs.tsx').then((m) => ({ default: m.SyncConflictsDialog })),
)
import { TopBar } from './components/TopBar.tsx'
import { PromptList } from './components/PromptList.tsx'
import { PromptEditor } from './components/PromptEditor.tsx'
import { CommandPalette } from './components/CommandPalette.tsx'
import { Onboarding, hasSeenOnboarding } from './components/Onboarding.tsx'
import { Button, EmptyState, Toasts } from './components/ui.tsx'
import type { ProxyMode } from './lib/importers.ts'
import { setUiBridge } from './lib/uibridge.ts'

// 依赖反转（P2-1）：领域层写库后经 notifyPromptsChanged 广播增量变更，这里把变更落到 store.prompts。
// 模块加载即注入（在领域层任何函数被调用之前），保证增量提交始终同步到 UI 列表。
setPromptsChanged((upserts, drops) => {
  useUI.getState().patchPrompts(upserts)
  useUI.getState().dropPrompts(drops)
})

// 依赖反转（P2-1 完成态）：注入 UI 桥接实现，领域层的 toast/撤销/重载/同步状态经此落到 store。
setUiBridge({
  toast: (m, k, a) => useUI.getState().toast(m, k, a),
  requestReload: () => useUI.getState().requestReload(),
  setAllPrompts: (ps) => useUI.getState().setAllPrompts(ps),
  pushUndo: (ev) => useUI.getState().pushUndo(ev),
  removeUndo: (id) => useUI.getState().removeUndo(id),
  setShortcutBindings: (b) => useUI.getState().setShortcutBindings(b),
  patchSync: (p) => useUI.setState((s) => ({ sync: { ...s.sync, ...p } })),
  getSyncStatus: () => useUI.getState().sync.status,
})

export default function App() {
  // i18n：首次渲染经 getLang() 读取持久化语言并同步 <html lang>；t 随语言切换即时更新
  const { t } = useI18n()
  const [theme, setTheme] = useState<Theme>(() => initTheme())
  const [proxy, setProxyModeState] = useState<ProxyMode>('direct')
  const [loading, setLoading] = useState(true)
  /** 打开数据库失败的原因：以前这里没有 catch，失败会永远停在「载入中」 */
  const [loadError, setLoadError] = useState<string | null>(null)
  const [idxVersion, setIdxVersion] = useState(0)
  const [onboarding, setOnboarding] = useState(() => !hasSeenOnboarding())

  const setQuery = useUI((s) => s.setQuery)
  const clearSelected = useUI((s) => s.clearSelected)
  const setEditing = useUI((s) => s.setEditing)
  const dialog = useUI((s) => s.dialog)
  const dialogTab = useUI((s) => s.dialogTab)
  const setDialog = useUI((s) => s.setDialog)
  const runPrompt = useUI((s) => s.runPrompt)
  const sidebarOpen = useUI((s) => s.sidebarOpen)
  const toggleSidebar = useUI((s) => s.toggleSidebar)
  const toast = useUI((s) => s.toast)

  const groups = useLiveQuery(() => db.groups.toArray(), [], [])
  const tags = useLiveQuery(() => db.tags.toArray(), [], [])
  const sources = useLiveQuery(() => db.sources.toArray(), [], [])

  // 提示词列表放在 store 里：单条编辑走 patchPrompts 增量更新，
  // 只有首次载入和大批量写入（reloadSeq 递增）才整表重查
  const prompts = useUI((s) => s.prompts)
  const reloadSeq = useUI((s) => s.reloadSeq)

  // 列表筛选/派生（视图、筛选结果、搜索词、建议、选中条目与空态所需数据）
  const {
    view,
    query,
    selected,
    editingId,
    promptById,
    editingPrompt,
    totalInStatus,
    selectedPrompts,
    filtered,
    terms,
    searchSuggests,
    scopeLabel,
  } = useFilteredPrompts({ prompts, groups, tags, sources, idxVersion })

  // 同步冲突角标：启动时读一次留档，之后每次同步完成（lastSyncAt 变化）再刷新。
  // 之前 loadConflicts 没有任何调用点——冲突只写不读，关掉面板就永久失联。
  const conflictCount = useUI((s) => s.conflictCount)
  const setConflictCount = useUI((s) => s.setConflictCount)
  const syncLastAt = useUI((s) => s.sync.lastSyncAt)
  useEffect(() => {
    let alive = true
    void loadConflicts()
      .then((list) => {
        if (alive) setConflictCount(list.length)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [setConflictCount, syncLastAt])

  // 窄屏适配：<768px 侧栏默认收起，展开时以浮层形式覆盖（不挤内容），点遮罩/切视图自动收起。
  // 阈值取 768 而非 1024：桌面窗口最小宽 960，1024 会让 960~1023 的窗口被误判为窄屏而收起侧栏。
  const [isNarrow, setIsNarrow] = useState(() => window.innerWidth < 768)
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)')
    const onChange = () => {
      setIsNarrow(mq.matches)
      if (mq.matches) useUI.setState({ sidebarOpen: false })
    }
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  // 窄屏下选完导航项自动收起侧栏，避免浮层挡住内容。
  // 经 useUI.getState() 读实时值：依赖数组里只放 view.kind，
  // 不用把 isNarrow/sidebarOpen 放进去（否则打开侧栏这一动作本身就会触发收起）。
  useEffect(() => {
    const s = useUI.getState()
    if (window.innerWidth < 768 && s.sidebarOpen) s.toggleSidebar()
  }, [view.kind])

  // 全局 Promise 兜底：未被 .catch 的异步异常统一 toast，避免静默失败。
  // （开发期也方便在控制台看到 —— handler 里 console.warn 留痕）
  useEffect(() => {
    const onUnhandled = (e: PromiseRejectionEvent) => {
      // 诊断记录由 main.tsx 的 installGlobalHandlers 统一落盘（此处不再重复 recordDiag，避免 MAX_ENTRIES 有效容量减半）；
      // 用户主动取消等良性拒绝不弹全局错误 toast。
      if (isBenignRejection(e.reason)) return
      const msg = e.reason instanceof Error ? e.reason.message : String(e.reason ?? t('app.unknownError'))
      console.warn('[unhandledrejection]', msg, e.reason)
      useUI.getState().toast(t('app.actionFailed', { msg }), 'error')
    }
    window.addEventListener('unhandledrejection', onUnhandled)
    return () => window.removeEventListener('unhandledrejection', onUnhandled)
  }, [t])

  // 全局拖文件守卫（P1-4 残余）：拖文件落到页面任意位置时，
  // 浏览器默认会当导航把当前页替换成文件内容——未保存编辑直接丢。
  // 这里统一 preventDefault 挡掉；导入请走「导入」对话框的拖放区。
  useEffect(() => {
    const stop = (e: DragEvent) => {
      e.preventDefault()
    }
    window.addEventListener('dragover', stop)
    window.addEventListener('drop', stop)
    return () => {
      window.removeEventListener('dragover', stop)
      window.removeEventListener('drop', stop)
    }
  }, [])

  // 初始化：启动副作用（代理/私网设置读取、自动同步、持久化快照、存储维护及清理）
  useAppStartup(setProxyModeState)

  // 全量载入：首次 + 导入/同步拉取之后。
  // 首次走 setAll 全量建索引；之后走 syncFrom 按签名增量重建，
  // 万级条目下不必每次重载都把整个索引推倒重来
  const firstLoadRef = useRef(true)
  useEffect(() => {
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        await seedIfEmpty()
        if (cancelled) return
        // 快捷键用户覆盖（存在 settings，启动即生效；坏值由 resolveBindings 回退默认）
        loadShortcutBindings().then((b) => {
          if (!cancelled) useUI.getState().setShortcutBindings(b)
        })
        const rawList = await db.prompts.toArray()
        if (cancelled) return
        // 未变化条目复用旧引用：search.syncFrom 引用短路有效，列表不会全量重渲染（DEV-13）
        const list = reconcilePromptList(useUI.getState().prompts, rawList)
        useUI.getState().setAllPrompts(list)
        if (firstLoadRef.current) {
          firstLoadRef.current = false
          engine.setAll(list)
        } else {
          engine.syncFrom(list)
        }
        setLoadError(null)
        setLoading(false)
      } catch (e) {
        // 数据库打不开（升级失败 / 磁盘满 / 隐私模式禁用 IndexedDB）时给出可操作界面，
        // 而不是永远停在「载入本地数据库…」
        if (cancelled) return
        setLoadError((e as Error)?.message || String(e))
        setLoading(false)
      }
    }, 50)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [reloadSeq])

  // 跨标签页 prompts 同步（DEV-13）：其它标签写库提交后收到失效广播，防抖回读本地 IndexedDB。
  // 不递增本标签 reloadSeq（不重复触发 seedIfEmpty / 快捷键重载），只同步 store.prompts 与搜索索引。
  useEffect(() => {
    return subscribePromptsBroadcast(() => {
      void db.prompts
        .toArray()
        .then((rawList) => {
          const list = reconcilePromptList(useUI.getState().prompts, rawList)
          useUI.getState().setAllPrompts(list)
          engine.syncFrom(list)
        })
        .catch(() => {})
    }, 120)
  }, [])

  useEffect(() => {
    const unsub = engine.subscribe(() => setIdxVersion(engine.getVersion()))
    return () => {
      unsub()
    }
  }, [])

  // 全局快捷键分发
  useGlobalShortcuts()

  const setProxyMode = (p: ProxyMode) => {
    setProxyModeState(p)
    void setProxy(p)
  }

  /** 顶栏云图标：已配置就立即同步，未配置则打开 WebDAV 设置 */
  const onSyncClick = async () => {
    const cfg = await getWebdavConfig()
    if (!isConfigured(cfg)) {
      setDialog('settings', 'webdav')
      return
    }
    try {
      const report = await syncNow('bidirectional')
      toast(report.message)
    } catch (e) {
      toast(t('palette.cmd.syncFailed', { message: (e as Error).message }), 'error')
    }
  }

  /**
   * 列表主点击：优先打开「使用」面板，而不是编辑器。
   * 这个产品的高频动作是「填变量 → 复制正文」，编辑是低频动作；
   * 编辑仍可从卡片悬浮的铅笔按钮、快捷键或使用面板底部进入。
   */
  const openRun = (id: string) => {
    const p = promptById.get(id)
    if (p) useUI.getState().setRunPrompt(p)
    else setEditing(id)
  }

  /* 批量操作 */
  const [batchEditOpen, setBatchEditOpen] = useState(false)

  // 命令面板 actions：稳定引用，避免命令面板 commands useMemo 因 inline 对象每次渲染重建而重算
  const paletteActions = useMemo(
    () => ({
      onImport: () => setDialog('import'),
      onExport: () => setDialog('export'),
      onSources: () => setDialog('sources'),
      onStats: () => useUI.setState({ view: { kind: 'stats' } }),
      onPlatform: () => useUI.setState({ view: { kind: 'platform' } }),
      onSettings: () => setDialog('settings', 'general'),
      onWebdav: () => setDialog('settings', 'webdav'),
      onOnboarding: () => setOnboarding(true),
      onToggleTheme: () => {
        const t: Theme = theme === 'dark' ? 'light' : 'dark'
        setTheme(t)
        applyTheme(t)
      },
    }),
    [theme, setTheme, setDialog],
  )

  return (
    <div className="flex h-screen w-full overflow-hidden bg-bg text-fg">
      {sidebarOpen && (
        <>
          {/* 窄屏：侧栏以浮层覆盖 + 半透明遮罩（点遮罩收起）；宽屏：正常占据布局 */}
          {isNarrow && <div className="fixed inset-0 z-30 bg-black/40" onClick={toggleSidebar} />}
          <div className={isNarrow ? 'fixed inset-y-0 left-0 z-40' : ''}>
            <Sidebar
              prompts={prompts}
              groups={groups ?? []}
              tags={tags ?? []}
              sources={sources ?? []}
              onOpenSources={() => setDialog('sources')}
              onOpenStats={() => useUI.setState({ view: { kind: 'stats' } })}
              onOpenPlatform={() => useUI.setState({ view: { kind: 'platform' } })}
              onOpenStudio={() => {
                useUI.setState({ view: { kind: 'studio' } })
                if (isNarrow) toggleSidebar()
              }}
              onOpenSettings={() => setDialog('settings')}
            />
          </div>
        </>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        {view.kind !== 'stats' && view.kind !== 'platform' && (
          <TopBar
            total={totalInStatus}
            shown={filtered.length}
            onNew={() => setEditing('__new__')}
            onImport={() => setDialog('import')}
            onExport={() => setDialog('export')}
            onTimeline={() => setDialog('timeline')}
            onSync={() => void onSyncClick()}
            conflictCount={conflictCount}
            onOpenConflicts={() => setDialog('conflicts')}
            theme={theme}
            setTheme={setTheme}
            tagNames={(tags ?? []).map((t) => t.name)}
            groupNames={(groups ?? []).map((g) => g.name)}
            sourceNames={(sources ?? []).map((s) => s.name)}
          />
        )}

        <div className="relative min-h-0 flex-1">
          {view.kind === 'stats' ? (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center gap-2 text-[13px] text-fg-subtle">
                  <Loader2 size={16} className="animate-spin" /> {t('app.loading.stats')}
                </div>
              }
            >
              <StatsView prompts={prompts} groups={groups ?? []} sources={sources ?? []} />
            </Suspense>
          ) : view.kind === 'platform' ? (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center gap-2 text-[13px] text-fg-subtle">
                  <Loader2 size={16} className="animate-spin" /> {t('app.loading.platform')}
                </div>
              }
            >
              <PlatformStudio prompts={prompts} />
            </Suspense>
          ) : loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-[13px] text-fg-subtle">
              <Loader2 size={16} className="animate-spin" /> {t('app.loading.db')}
            </div>
          ) : loadError ? (
            <div className="flex h-full items-center justify-center p-6">
              <div className="w-full max-w-md rounded-2xl border border-danger/30 bg-surface p-6 text-center shadow-sm">
                <AlertTriangle className="mx-auto mb-3 text-danger" size={24} />
                <div className="text-[15px] font-semibold">{t('app.loadError.title')}</div>
                <div className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-surface-2 p-2 text-left text-[11.5px] leading-relaxed text-fg-muted">
                  {loadError}
                </div>
                <div className="mt-4 flex justify-center gap-2">
                  <Button
                    variant="primary"
                    onClick={() => {
                      setLoadError(null)
                      setLoading(true)
                      useUI.getState().requestReload()
                    }}
                  >
                    {t('app.loadError.retry')}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => downloadFile(`prompt-forge-diag-${Date.now()}.json`, buildDiagnosticsReport())}
                  >
                    {t('app.loadError.exportDiag')}
                  </Button>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-fg-subtle">{t('app.loadError.hint')}</p>
              </div>
            </div>
          ) : view.kind === 'studio' ? (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center gap-2 text-[13px] text-fg-subtle">
                  <Loader2 size={16} className="animate-spin" /> {t('app.loading.studio')}
                </div>
              }
            >
              <StudioView />
            </Suspense>
          ) : filtered.length === 0 ? (
            <EmptyState
              icon={<div className="text-4xl">🗂️</div>}
              title={query ? t('app.empty.noMatch') : t('app.empty.empty')}
              desc={query ? t('app.empty.noMatchDesc') : t('app.empty.emptyDesc')}
              action={
                <div className="mt-1 flex flex-col items-center gap-2">
                  {searchSuggests.length > 0 && (
                    <div className="flex flex-wrap items-center justify-center gap-1.5 text-[12.5px] text-fg-muted">
                      <span>{t('app.suggest.prefix')}</span>
                      {searchSuggests.map((s, i) => (
                        <React.Fragment key={s}>
                          {i > 0 && <span>{t('app.suggest.or')}</span>}
                          <button
                            onClick={() => setQuery(s)}
                            className="rounded-lg border border-border px-2 py-0.5 font-medium text-accent hover:border-accent hover:bg-accent/10"
                          >
                            {s}
                          </button>
                        </React.Fragment>
                      ))}
                      <span>{t('app.suggest.suffix')}</span>
                    </div>
                  )}
                  <div className="flex gap-2">
                    <Button variant="primary" onClick={() => setDialog('import')}>
                      {t('app.empty.import')}
                    </Button>
                    <Button variant="outline" onClick={() => setEditing('__new__')}>
                      {t('topbar.new')}
                    </Button>
                  </div>
                </div>
              }
            />
          ) : (
            <PromptList
              items={filtered}
              groups={groups ?? []}
              sources={sources ?? []}
              terms={terms}
              onOpen={openRun}
              onEdit={setEditing}
            />
          )}
        </div>
      </div>

      {/* 批量操作条 + 回收站彻底删除 */}
      <BatchActionBar
        selected={selected}
        groups={groups ?? []}
        filtered={filtered}
        viewKind={view.kind}
        onBatchEdit={() => setBatchEditOpen(true)}
      />

      {/* 编辑器（'__new__' 是草稿模式：不落库，首次保存才创建） */}
      {editingId && (
        <PromptEditor
          prompt={editingId === '__new__' ? null : editingPrompt}
          creating={editingId === '__new__'}
          allPrompts={prompts ?? []}
          groups={groups ?? []}
          tags={tags ?? []}
          sources={sources ?? []}
          onClose={() => setEditing(null)}
        />
      )}

      {/* 弹窗：仅在打开时挂载并加载对应 chunk（关闭即卸载，下次打开重新取最新状态） */}
      {dialog === 'import' && (
        <Suspense fallback={null}>
          <ImportDialog open onClose={() => setDialog(null)} groups={groups ?? []} />
        </Suspense>
      )}
      {dialog === 'sources' && (
        <Suspense fallback={null}>
          <SourcesDialog open onClose={() => setDialog(null)} sources={sources ?? []} groups={groups ?? []} />
        </Suspense>
      )}
      {dialog === 'conflicts' && (
        <Suspense fallback={null}>
          <SyncConflictsDialog open onClose={() => setDialog(null)} />
        </Suspense>
      )}
      {dialog === 'export' && (
        <Suspense fallback={null}>
          <ExportDialog
            open
            onClose={() => setDialog(null)}
            scoped={filtered}
            all={prompts}
            groups={groups ?? []}
            sources={sources ?? []}
            scopeLabel={scopeLabel}
            selected={selectedPrompts}
          />
        </Suspense>
      )}
      {dialog === 'timeline' && (
        <Suspense fallback={null}>
          <TimelineDialog open onClose={() => setDialog(null)} />
        </Suspense>
      )}
      {runPrompt && (
        <Suspense fallback={null}>
          <RunDialog allPrompts={prompts ?? []} />
        </Suspense>
      )}
      {batchEditOpen && (
        <Suspense fallback={null}>
          <BatchEditDialog
            open
            onClose={() => setBatchEditOpen(false)}
            ids={[...selected]}
            groups={groups ?? []}
            onDone={() => clearSelected()}
          />
        </Suspense>
      )}
      {dialog === 'settings' && (
        <Suspense fallback={null}>
          <SettingsDialog
            open
            onClose={() => setDialog(null)}
            proxy={proxy}
            setProxyMode={setProxyMode}
            initialTab={dialogTab}
          />
        </Suspense>
      )}

      <CommandPalette prompts={prompts} filtered={filtered} onOpen={setEditing} actions={paletteActions} />

      <Toasts />
      {onboarding && <Onboarding onDone={() => setOnboarding(false)} />}
    </div>
  )
}
