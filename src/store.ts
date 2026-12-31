import { create } from 'zustand'
import type { Prompt, PromptType, UndoEvent } from './lib/types.ts'
import type { SortKey } from './lib/search.ts'
import { resolveBindings } from './lib/shortcuts.ts'
import { deserializeViews, serializeViews, type SavedView } from './lib/savedviews.ts'

export type ViewKind =
  | 'all'
  | 'favorites'
  | 'recent'
  | 'archived'
  | 'trash'
  | 'group'
  | 'tag'
  | 'source'
  | 'stats'
  | 'platform'
  | 'ungrouped'
  | 'studio'
export type Layout = 'card' | 'list' | 'compact'

export interface ViewState {
  kind: ViewKind
  groupId?: string | null
  tag?: string | null
  sourceId?: string | null
  /** Studio：当前打开的项目；为空时显示项目列表 */
  projectId?: string | null
}

export interface Toast {
  id: string
  message: string
  kind: 'ok' | 'error' | 'info'
  /** 可选动作按钮（如「撤销」）；点击执行后 toast 关闭。sticky=true 时常驻直到点击或手动关闭（如 PWA 新版本提示） */
  action?: { label: string; onClick: () => void; sticky?: boolean }
}

export type { UndoEvent }

interface UIStore {
  view: ViewState
  setView: (v: ViewState) => void

  query: string
  setQuery: (q: string) => void

  types: PromptType[]
  toggleType: (t: PromptType) => void
  setTypes: (ts: PromptType[]) => void
  clearTypes: () => void

  sort: SortKey
  sortDir: 'asc' | 'desc'
  setSort: (s: SortKey) => void
  toggleSortDir: () => void
  applySort: (s: SortKey, dir: 'asc' | 'desc') => void

  layout: Layout
  setLayout: (l: Layout) => void

  /** 批量选择模式：复选框常驻、点行即选中（紧凑视图批量操作用） */
  selectMode: boolean
  toggleSelectMode: () => void

  /**
   * 提示词列表。写操作走 patchPrompts / dropPrompts 增量维护，
   * 只有初始化和大批量写入（导入、同步拉取）才整表替换。
   */
  prompts: Prompt[]
  setAllPrompts: (ps: Prompt[]) => void
  patchPrompts: (ps: Prompt[]) => void
  dropPrompts: (ids: string[]) => void
  /** 递增即请求一次全量重载 */
  reloadSeq: number
  requestReload: () => void

  selected: Set<string>
  setSelected: (s: Set<string>) => void
  toggleSelected: (id: string) => void
  clearSelected: () => void

  editingId: string | null
  setEditing: (id: string | null) => void

  /** 试跑工作台的目标提示词（null=关闭）；带草稿进来可试跑未保存的改动 */
  runPrompt: Prompt | null
  setRunPrompt: (p: Prompt | null) => void

  dialog: null | 'import' | 'sources' | 'settings' | 'shortcuts' | 'export' | 'timeline' | 'conflicts'
  dialogTab: 'general' | 'shortcuts' | 'webdav' | 'safety'
  setDialog: (d: UIStore['dialog'], tab?: UIStore['dialogTab']) => void

  /** 留档的同步冲突数量（顶栏角标）；只在打开面板/同步完成后刷新 */
  conflictCount: number
  setConflictCount: (n: number) => void

  sidebarOpen: boolean
  toggleSidebar: () => void

  toasts: Toast[]
  toast: (message: string, kind?: Toast['kind'], action?: Toast['action']) => void
  dismissToast: (id: string) => void

  undoStack: UndoEvent[]
  pushUndo: (ev: UndoEvent) => void
  removeUndo: (id: string) => void

  /** 快捷键绑定（启动时从 settings 加载，默认出厂值） */
  shortcutBindings: Record<string, string[]>
  setShortcutBindings: (b: Record<string, string[]>) => void

  sync: { status: 'idle' | 'syncing' | 'ok' | 'error'; message: string; lastSyncAt: number }

  /** 保存的搜索 / 智能集合（localStorage 持久化） */
  savedViews: SavedView[]
  setSavedViews: (vs: SavedView[]) => void
}

const toastTimers = new Map<string, ReturnType<typeof setTimeout>>()

export const useUI = create<UIStore>((set, get) => ({
  view: { kind: 'all' },
  setView: (v) => set({ view: v, selected: new Set() }),

  // 搜索/筛选状态持久化：刷新后恢复上次查询、类型过滤、排序
  query: (() => {
    try {
      return JSON.parse(localStorage.getItem('pf:query') ?? '""')
    } catch {
      return ''
    }
  })(),
  setQuery: (q) => {
    localStorage.setItem('pf:query', JSON.stringify(q))
    set({ query: q })
  },

  types: (() => {
    try {
      const v = JSON.parse(localStorage.getItem('pf:types') ?? '[]')
      return Array.isArray(v) ? v : []
    } catch {
      return []
    }
  })(),
  toggleType: (t) =>
    set((s) => {
      const next = s.types.includes(t) ? s.types.filter((x) => x !== t) : [...s.types, t]
      localStorage.setItem('pf:types', JSON.stringify(next))
      return { types: next }
    }),
  setTypes: (ts) => {
    localStorage.setItem('pf:types', JSON.stringify(ts))
    set({ types: ts })
  },
  clearTypes: () => {
    localStorage.setItem('pf:types', '[]')
    set({ types: [] })
  },

  sort: (() => {
    try {
      const v = localStorage.getItem('pf:sort')
      return (['updated', 'created', 'title', 'usage', 'relevance', 'rating'] as const).includes(v as SortKey)
        ? (v as SortKey)
        : 'updated'
    } catch {
      return 'updated'
    }
  })(),
  sortDir: (() => {
    try {
      const v = localStorage.getItem('pf:sortDir')
      return v === 'asc' ? 'asc' : 'desc'
    } catch {
      return 'desc'
    }
  })(),
  setSort: (s) => {
    const dir = s === 'title' ? 'asc' : 'desc'
    localStorage.setItem('pf:sort', s)
    localStorage.setItem('pf:sortDir', dir)
    set({ sort: s, sortDir: dir })
  },
  toggleSortDir: () =>
    set((s) => {
      const next = s.sortDir === 'asc' ? 'desc' : 'asc'
      localStorage.setItem('pf:sortDir', next)
      return { sortDir: next }
    }),
  applySort: (s, dir) => {
    localStorage.setItem('pf:sort', s)
    localStorage.setItem('pf:sortDir', dir)
    set({ sort: s, sortDir: dir })
  },

  layout: (localStorage.getItem('pf:layout') as Layout) || 'card',
  setLayout: (l) => {
    localStorage.setItem('pf:layout', l)
    set({ layout: l })
  },

  /**
   * 批量选择模式：复选框常驻（不靠 hover 才出现）、点行改为切换选中。
   * 紧凑视图上万条时 hover 选择效率极低，触屏更是没有 hover。
   */
  selectMode: false,
  toggleSelectMode: () => set((s) => ({ selectMode: !s.selectMode })),

  prompts: [],
  setAllPrompts: (ps) => set({ prompts: ps }),
  patchPrompts: (ps) =>
    set((s) => {
      if (!ps.length) return s
      // 单条热路径（编辑自动保存/收藏/记录使用）：避免每次全量 Map 重建 + 新数组拷贝
      if (ps.length === 1) {
        const p = ps[0]
        const i = s.prompts.findIndex((x) => x.id === p.id)
        if (i === -1) return { prompts: [...s.prompts, p] }
        if (s.prompts[i] === p) return s
        const next = s.prompts.slice()
        next[i] = p
        return { prompts: next }
      }
      const map = new Map(s.prompts.map((p) => [p.id, p]))
      for (const p of ps) map.set(p.id, p)
      return { prompts: [...map.values()] }
    }),
  dropPrompts: (ids) =>
    set((s) => {
      if (!ids.length) return s
      const kill = new Set(ids)
      if (!s.prompts.some((p) => kill.has(p.id))) return s
      return { prompts: s.prompts.filter((p) => !kill.has(p.id)) }
    }),
  reloadSeq: 0,
  requestReload: () => set((s) => ({ reloadSeq: s.reloadSeq + 1 })),

  selected: new Set<string>(),
  setSelected: (s) => set({ selected: new Set(s) }),
  toggleSelected: (id) =>
    set((s) => {
      const next = new Set(s.selected)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return { selected: next }
    }),
  clearSelected: () => set({ selected: new Set() }),

  editingId: null,
  setEditing: (id) => set({ editingId: id }),

  runPrompt: null,
  setRunPrompt: (p) => set({ runPrompt: p }),

  dialog: null,
  dialogTab: 'general',
  setDialog: (d, tab) => set((s) => ({ dialog: d, dialogTab: tab ?? s.dialogTab })),

  conflictCount: 0,
  setConflictCount: (n) => set({ conflictCount: n }),

  sidebarOpen: true,
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),

  sync: { status: 'idle', message: '', lastSyncAt: 0 },

  toasts: [],
  toast: (message, kind = 'ok', action) => {
    const id = Math.random().toString(36).slice(2)
    set((s) => ({ toasts: [...s.toasts, { id, message, kind, action }] }))
    // sticky 提示（如新版本更新）常驻直到用户点击动作或手动关闭，不自动消失
    if (action?.sticky) return
    // 带动作的 toast（如撤销）多留一会儿，给用户反应时间
    const timer = setTimeout(
      () => {
        toastTimers.delete(id)
        get().dismissToast(id)
      },
      action ? 6500 : 3200,
    )
    toastTimers.set(id, timer)
  },
  dismissToast: (id) => {
    const timer = toastTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      toastTimers.delete(id)
    }
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
  },

  undoStack: [],

  shortcutBindings: resolveBindings({}),
  setShortcutBindings: (b) => set({ shortcutBindings: b }),
  pushUndo: (ev) => set((s) => ({ undoStack: [...s.undoStack, ev].slice(-20) })),
  removeUndo: (id) => set((s) => ({ undoStack: s.undoStack.filter((e) => e.id !== id) })),

  savedViews: (() => {
    try {
      return deserializeViews(localStorage.getItem('pf:savedviews') ?? '[]')
    } catch {
      return []
    }
  })(),
  setSavedViews: (vs) => {
    try {
      localStorage.setItem('pf:savedviews', serializeViews(vs))
    } catch {
      /* quota */
    }
    set({ savedViews: vs })
  },
}))

/* 主题 */
export type Theme = 'dark' | 'light'
export function applyTheme(t: Theme) {
  document.documentElement.classList.toggle('dark', t === 'dark')
  localStorage.setItem('pf:theme', t)
}
export function initTheme(): Theme {
  const saved = (localStorage.getItem('pf:theme') as Theme) || 'dark'
  applyTheme(saved)
  return saved
}
