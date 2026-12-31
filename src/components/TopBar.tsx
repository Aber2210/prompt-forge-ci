import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Search,
  Plus,
  Download,
  Upload,
  LayoutGrid,
  Rows3,
  List,
  ArrowUpDown,
  X,
  PanelLeft,
  Sun,
  Moon,
  Filter,
  Cloud,
  CloudOff,
  Loader2,
  ListChecks,
  History,
  BookmarkPlus,
  AlertTriangle,
} from 'lucide-react'
import { PROMPT_TYPES, promptTypeLabel } from '../lib/prompt-meta.ts'
import { cn } from '../lib/utils.ts'
import { useUI, applyTheme, type Theme } from '../store.ts'
import { matchesAction } from '../lib/shortcuts.ts'
import { Button, IconButton, Select, useConfirm } from './ui.tsx'
import { tokenSuggestions, type SortKey } from '../lib/search.ts'
import { suggestionPrefix } from '../lib/search-suggest.ts'
import { createSavedView, suggestViewName, findMatchingView } from '../lib/savedviews.ts'
import { handleComboboxKey, comboboxOptionId, type ComboboxAction } from '../lib/combobox.ts'
import { useI18n } from '../hooks/useI18n.ts'
import type { I18nKey } from '../lib/i18n.ts'

interface Props {
  total: number
  shown: number
  onNew: () => void
  onImport: () => void
  onExport: () => void
  onTimeline: () => void
  onSync: () => void
  /** 留档的同步冲突数量；>0 时在同步图标旁显示角标 */
  conflictCount: number
  onOpenConflicts: () => void
  theme: Theme
  setTheme: (t: Theme) => void
  /** 全部标签名，供 tag: 自动补全下拉 */
  tagNames: string[]
  /** 全部分组名，供 group: 自动补全 */
  groupNames?: string[]
  /** 全部源名，供 src: 自动补全 */
  sourceNames?: string[]
}

const SORT_LABEL: Record<SortKey, I18nKey> = {
  updated: 'topbar.sort.updated',
  created: 'topbar.sort.created',
  title: 'topbar.sort.title',
  usage: 'topbar.sort.usage',
  rating: 'topbar.sort.rating',
  relevance: 'topbar.sort.relevance',
}

export function TopBar({
  total,
  shown,
  onNew,
  onImport,
  onExport,
  onTimeline,
  onSync,
  conflictCount,
  onOpenConflicts,
  theme,
  setTheme,
  tagNames,
  groupNames,
  sourceNames,
}: Props) {
  const query = useUI((s) => s.query)
  const setQuery = useUI((s) => s.setQuery)
  const types = useUI((s) => s.types)
  const toggleType = useUI((s) => s.toggleType)
  const clearTypes = useUI((s) => s.clearTypes)
  const sort = useUI((s) => s.sort)
  const setSort = useUI((s) => s.setSort)
  const sortDir = useUI((s) => s.sortDir)
  const toggleSortDir = useUI((s) => s.toggleSortDir)
  const layout = useUI((s) => s.layout)
  const setLayout = useUI((s) => s.setLayout)
  const selectMode = useUI((s) => s.selectMode)
  const toggleSelectMode = useUI((s) => s.toggleSelectMode)
  const toggleSidebar = useUI((s) => s.toggleSidebar)
  const sidebarOpen = useUI((s) => s.sidebarOpen)
  const selected = useUI((s) => s.selected)
  const clearSelected = useUI((s) => s.clearSelected)
  const sync = useUI((s) => s.sync)
  const savedViews = useUI((s) => s.savedViews)
  const setSavedViews = useUI((s) => s.setSavedViews)
  const toast = useUI((s) => s.toast)
  const { prompt: promptDlg, node: confirmNode } = useConfirm()
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)

  /* 搜索防抖：输入框本地回显保证打字不卡，真正触发过滤延后 SEARCH_DEBOUNCE 毫秒。
     大条目下每敲一键都要跑全量 filter + sort + 检索，不防抖会明显掉帧。 */
  const SEARCH_DEBOUNCE = 220
  const [text, setText] = useState(query)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current)
    }
  }, [])
  const cancelPending = useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }, [])

  // 外部改 query（点标签、清空、命令面板）时同步回输入框，并取消在途的防抖
  useEffect(() => {
    cancelPending()
    setText(query)
  }, [query, cancelPending])

  useEffect(() => cancelPending, [cancelPending])

  const onType = (v: string) => {
    setText(v)
    cancelPending()
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null
      setQuery(v)
    }, SEARCH_DEBOUNCE)
  }

  const clearQuery = useCallback(() => {
    cancelPending()
    setText('')
    setQuery('')
    setSugIdx(0)
  }, [cancelPending, setQuery])

  /* 保存当前搜索为智能集合 */
  const canSaveView = Boolean(text.trim()) || types.length > 0
  const existingMatch = canSaveView ? findMatchingView(savedViews, text, types) : null
  const doSaveView = () => {
    const base = text.trim().slice(0, 20) || t('topbar.saveView.defaultName')
    const name = suggestViewName(savedViews, base)
    promptDlg(t('topbar.saveView.title'), name, (finalName) => {
      if (!finalName) return
      const v = createSavedView(finalName, text.trim(), { types: [...types], sort, sortDir })
      if (!v) return
      setSavedViews([...savedViews, v])
      toast(t('topbar.saveView.savedToast', { name: v.name }), 'ok')
    })
  }

  /* tag: / type: / is: 输入自动补全：数据都在 store / db 里，输入即提示、
     敲完空格自动收起。Enter / 点击补全当前 token，Esc 关掉下拉（不清查询）。 */
  const [sugIdx, setSugIdx] = useState(0)
  const [sugOpen, setSugOpen] = useState(false)
  const sug = useMemo(
    () => (sugOpen ? tokenSuggestions(text, tagNames, { groups: groupNames, sources: sourceNames }) : null),
    [sugOpen, text, tagNames, groupNames, sourceNames],
  )
  const sugItems = sug?.items ?? []
  // 依赖数组含 text，防 stale closure：切视图后 Enter 补全要用最新输入
  void text

  const acceptSug = (item: string) => {
    if (!sug) return
    const filled = text.replace(/([^\s]*)$/, `${suggestionPrefix(sug.key)}:${item}`)
    setSugOpen(false)
    setSugIdx(0)
    onType(filled)
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (matchesAction(e, 'focusSearch', useUI.getState().shortcutBindings)) {
        // 焦点已在搜索框内时不再拦截，放行给浏览器原生「页内查找」
        //（用户此时想找的是页面文本，而非再次聚焦 app 搜索框）
        if (document.activeElement === inputRef.current) return
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
      }
      if (e.key === 'Escape' && document.activeElement === inputRef.current) {
        clearQuery()
        inputRef.current?.blur()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setQuery, clearQuery])

  return (
    <div className="flex flex-col gap-2 border-b border-border bg-surface/60 px-4 py-2.5 backdrop-blur">
      <div className="flex flex-wrap items-center gap-2">
        <IconButton title={t('topbar.toggleSidebar')} onClick={toggleSidebar}>
          <PanelLeft size={16} className={cn(!sidebarOpen && 'opacity-50')} />
        </IconButton>

        <div className="relative min-w-[140px] flex-1 max-w-2xl">
          <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-subtle" />
          <input
            ref={inputRef}
            value={text}
            role="combobox"
            aria-expanded={sugOpen && sugItems.length > 0}
            aria-controls="pf-sug-listbox"
            aria-activedescendant={
              sugOpen && sugItems.length > 0 && sugIdx >= 0
                ? comboboxOptionId('pf-sug', Math.min(sugIdx, sugItems.length - 1))
                : undefined
            }
            aria-autocomplete="list"
            onChange={(e) => {
              onType(e.target.value)
              setSugOpen(true)
              setSugIdx(0)
            }}
            onKeyDown={(e) => {
              if (!sugItems.length || !sugOpen) return
              const action: ComboboxAction | null =
                e.key === 'ArrowDown'
                  ? { type: 'arrowDown' }
                  : e.key === 'ArrowUp'
                    ? { type: 'arrowUp' }
                    : e.key === 'Enter'
                      ? { type: 'enter' }
                      : e.key === 'Tab'
                        ? { type: 'tab' }
                        : e.key === 'Escape'
                          ? { type: 'escape' }
                          : null
              if (!action) return
              const activeIndex = Math.min(sugIdx, sugItems.length - 1)
              const res = handleComboboxKey({ expanded: sugOpen, activeIndex, itemCount: sugItems.length }, action)
              if (action.type === 'arrowDown' || action.type === 'arrowUp') {
                e.preventDefault()
                setSugIdx(res.state.activeIndex)
                return
              }
              if (action.type === 'enter' || action.type === 'tab') {
                e.preventDefault()
                if (res.accept) acceptSug(sugItems[res.acceptIndex])
                else setSugOpen(false)
                return
              }
              if (action.type === 'escape') {
                // 下拉开着时 Esc 只收下拉；全局 Esc 清空查询的逻辑在 window 监听里，会先被这里消费
                e.preventDefault()
                e.stopPropagation()
                setSugOpen(false)
              }
            }}
            onBlur={() => {
              // 延迟收起：点击下拉项的 mousedown 先于 blur 触发，立即收会导致点不到；
              // 保存 timer 并在卸载/再次 blur 时清理，避免卸载后 setState
              if (blurTimerRef.current) clearTimeout(blurTimerRef.current)
              blurTimerRef.current = setTimeout(() => {
                blurTimerRef.current = null
                setSugOpen(false)
              }, 150)
            }}
            placeholder={t('topbar.searchPlaceholder')}
            className="h-9 w-full rounded-xl border border-border bg-surface-2 pl-8 pr-24 text-[13px] outline-none placeholder:text-fg-subtle focus:border-accent"
          />
          {sugItems.length > 0 && sugOpen && (
            <div
              id="pf-sug-listbox"
              role="listbox"
              aria-label={t('topbar.suggestLabel')}
              className="absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden rounded-xl border border-border bg-surface shadow-lg"
            >
              <div className="border-b border-border px-2.5 py-1 text-[10.5px] text-fg-subtle">
                {sug?.key === 'tag:' || sug?.key === '标签:'
                  ? t('topbar.sug.tagHeader')
                  : sug?.key === 'type:' || sug?.key === '类型:'
                    ? t('topbar.sug.typeHeader')
                    : t('topbar.sug.markHeader')}
              </div>
              {sugItems.map((item, i) => (
                <button
                  key={item}
                  id={comboboxOptionId('pf-sug', i)}
                  role="option"
                  aria-selected={i === sugIdx}
                  // mousedown 而非 click：input blur 会先触发并收起下拉，click 就丢了
                  onMouseDown={(e) => {
                    e.preventDefault()
                    acceptSug(item)
                  }}
                  onMouseEnter={() => setSugIdx(i)}
                  className={cn(
                    'flex w-full items-center px-2.5 py-1.5 text-left text-[12.5px]',
                    i === sugIdx ? 'bg-accent/15 text-accent' : 'text-fg-muted hover:bg-surface-2',
                  )}
                >
                  <span className="font-medium">{sug?.key ?? ''}</span>
                  <span className="ml-0.5 truncate">{item}</span>
                </button>
              ))}
            </div>
          )}
          {text ? (
            <>
              {canSaveView && (
                <button
                  onClick={doSaveView}
                  title={
                    existingMatch
                      ? t('topbar.saveView.exists', { name: existingMatch.name })
                      : t('topbar.saveView.title')
                  }
                  className={cn(
                    'absolute right-8 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-fg-subtle hover:bg-surface-3 hover:text-fg',
                    existingMatch && 'text-accent',
                  )}
                >
                  <BookmarkPlus size={14} />
                </button>
              )}
              <button
                onClick={clearQuery}
                className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-fg-subtle hover:bg-surface-3 hover:text-fg"
              >
                <X size={14} />
              </button>
            </>
          ) : (
            <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded border border-border px-1.5 py-0.5 text-[10px] text-fg-subtle">
              Ctrl F
            </span>
          )}
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          {selected.size > 0 ? (
            <div className="flex items-center gap-1.5 rounded-lg bg-accent/15 px-2 py-1 text-[12px]">
              <span className="font-medium">{t('topbar.selectedCount', { count: selected.size })}</span>
              <button onClick={clearSelected} className="text-fg-muted hover:text-fg">
                <X size={13} />
              </button>
            </div>
          ) : (
            <span className="mr-1 text-[12px] tabular-nums text-fg-subtle">
              {shown === total ? t('topbar.count.total', { total }) : t('topbar.count.shown', { shown, total })}
            </span>
          )}

          <IconButton
            title={
              sync.status === 'idle'
                ? t('topbar.sync.idle')
                : t('topbar.sync.title', {
                    status:
                      sync.status === 'ok'
                        ? t('topbar.sync.ok')
                        : sync.status === 'error'
                          ? t('topbar.sync.error')
                          : t('topbar.sync.syncing'),
                    message: sync.message,
                  })
            }
            onClick={onSync}
            className={cn(
              sync.status === 'ok' && 'text-ok',
              sync.status === 'error' && 'text-danger',
              sync.status === 'syncing' && 'text-warn',
            )}
          >
            {sync.status === 'syncing' ? (
              <Loader2 size={16} className="animate-spin" />
            ) : sync.status === 'error' ? (
              <CloudOff size={16} />
            ) : (
              <Cloud size={16} />
            )}
          </IconButton>
          {conflictCount > 0 && (
            <button
              type="button"
              onClick={onOpenConflicts}
              title={t('topbar.conflictTitle', { count: conflictCount })}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-warn/40 bg-warn/10 px-2 text-[12px] tabular-nums text-warn transition-colors hover:bg-warn/20"
            >
              <AlertTriangle size={14} />
              {conflictCount}
            </button>
          )}
          <IconButton title={t('topbar.export')} onClick={onExport}>
            <Download size={16} />
          </IconButton>
          <IconButton title={t('topbar.import')} onClick={onImport}>
            <Upload size={16} />
          </IconButton>
          <IconButton title={t('topbar.timeline')} onClick={onTimeline}>
            <History size={16} />
          </IconButton>
          <IconButton
            title={theme === 'dark' ? t('topbar.theme.toLight') : t('topbar.theme.toDark')}
            onClick={() => {
              const t: Theme = theme === 'dark' ? 'light' : 'dark'
              applyTheme(t)
              setTheme(t)
            }}
          >
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          </IconButton>
          <Button variant="primary" size="sm" onClick={onNew}>
            <Plus size={15} /> {t('topbar.new')}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="flex items-center gap-1 text-[11px] text-fg-subtle">
          <Filter size={12} /> {t('topbar.filterTypes')}
        </span>
        {PROMPT_TYPES.map((tp) => {
          const on = types.includes(tp.value)
          return (
            <button
              key={tp.value}
              onClick={() => toggleType(tp.value)}
              className={cn(
                'rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors',
                on ? 'border-transparent text-white' : 'border-border text-fg-muted hover:bg-surface-2',
              )}
              style={on ? { background: tp.color } : undefined}
            >
              {promptTypeLabel(tp.value)}
            </button>
          )
        })}
        {types.length > 0 && (
          <button onClick={clearTypes} className="text-[11px] text-fg-subtle hover:text-fg">
            {t('topbar.clear')}
          </button>
        )}

        <div className="ml-auto flex items-center gap-1.5">
          <Select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="h-7 text-[12px]">
            {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => (
              <option key={k} value={k}>
                {t(SORT_LABEL[k])}
              </option>
            ))}
          </Select>
          <IconButton
            className="h-7 w-7"
            title={sortDir === 'asc' ? t('topbar.sortDir.asc') : t('topbar.sortDir.desc')}
            onClick={toggleSortDir}
          >
            <ArrowUpDown size={14} />
          </IconButton>
          <IconButton
            className={cn('h-7 w-7', selectMode && 'bg-accent/15 text-accent')}
            title={selectMode ? t('topbar.selectMode.exit') : t('topbar.selectMode.enter')}
            onClick={toggleSelectMode}
          >
            <ListChecks size={14} />
          </IconButton>
          <div className="flex overflow-hidden rounded-lg border border-border">
            {(
              [
                ['card', LayoutGrid, 'topbar.layout.card'],
                ['list', Rows3, 'topbar.layout.list'],
                ['compact', List, 'topbar.layout.compact'],
              ] as const
            ).map(([v, Icon, labelKey]) => (
              <button
                key={v}
                title={t(labelKey)}
                onClick={() => setLayout(v)}
                className={cn(
                  'flex h-7 w-7 items-center justify-center transition-colors',
                  layout === v ? 'bg-accent text-accent-fg' : 'text-fg-muted hover:bg-surface-2',
                )}
              >
                <Icon size={14} />
              </button>
            ))}
          </div>
        </div>
      </div>
      {confirmNode}
    </div>
  )
}
