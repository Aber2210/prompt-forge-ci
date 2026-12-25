import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Search,
  CornerDownLeft,
  Plus,
  Upload,
  Download,
  Database,
  BarChart3,
  Sun,
  Settings,
  Trash2,
  Cloud,
} from 'lucide-react'
import type { Prompt } from '../lib/types.ts'
import { TYPE_MAP } from '../lib/prompt-meta.ts'
import { cn, previewText, copyText } from '../lib/utils.ts'
import { useUI } from '../store.ts'
import { matchesAction } from '../lib/shortcuts.ts'
import { undoEvent } from '../lib/actions.ts'
import { engine } from '../lib/search.ts'
import { getWebdavConfig, isConfigured, syncNow } from '../lib/sync.ts'
import { useI18n } from '../hooks/useI18n.ts'

interface Props {
  prompts: Prompt[]
  /** 当前主列表的筛选结果——「复制标题列表」用它，不是全量 */
  filtered: Prompt[]
  onOpen: (id: string) => void
  actions: {
    onImport: () => void
    onExport: () => void
    onSources: () => void
    onStats: () => void
    onSettings: () => void
    onToggleTheme: () => void
    onWebdav: () => void
    onPlatform: () => void
    onOnboarding: () => void
  }
}

interface Item {
  id: string
  kind: 'prompt' | 'command'
  title: string
  sub?: string
  color?: string
  run: () => void
}

export function CommandPalette({ prompts, filtered, onOpen, actions }: Props) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [idx, setIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const setEditing = useUI((s) => s.setEditing)
  const toast = useUI((s) => s.toast)
  const { t } = useI18n()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (matchesAction(e, 'palette', useUI.getState().shortcutBindings)) {
        e.preventDefault()
        setOpen(true)
        setQ('')
        setIdx(0)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!open) return
    const t = setTimeout(() => inputRef.current?.focus(), 10)
    return () => clearTimeout(t)
  }, [open])

  const commands: Item[] = useMemo(
    () => [
      { id: 'c-new', kind: 'command', title: t('palette.cmd.new'), sub: 'Ctrl N', run: () => setEditing('__new__') },
      {
        id: 'c-import',
        kind: 'command',
        title: t('palette.cmd.import'),
        sub: 'Ctrl I',
        run: actions.onImport,
      },
      {
        id: 'c-export',
        kind: 'command',
        title: t('palette.cmd.export'),
        sub: 'Ctrl E',
        run: actions.onExport,
      },
      { id: 'c-sources', kind: 'command', title: t('palette.cmd.sources'), run: actions.onSources },
      { id: 'c-stats', kind: 'command', title: t('palette.cmd.stats'), run: actions.onStats },
      {
        id: 'c-platform',
        kind: 'command',
        title: t('palette.cmd.platform'),
        sub: 'T2I / I2I',
        run: actions.onPlatform,
      },
      { id: 'c-settings', kind: 'command', title: t('palette.cmd.settings'), run: actions.onSettings },
      { id: 'c-onboarding', kind: 'command', title: t('palette.cmd.onboarding'), run: actions.onOnboarding },
      {
        id: 'c-webdav',
        kind: 'command',
        title: t('palette.cmd.webdav'),
        sub: t('palette.cmd.webdavSub'),
        run: actions.onWebdav,
      },
      {
        id: 'c-sync',
        kind: 'command',
        title: t('palette.cmd.sync'),
        run: async () => {
          const cfg = await getWebdavConfig()
          if (!isConfigured(cfg)) {
            actions.onWebdav()
            return
          }
          try {
            const r = await syncNow('bidirectional')
            toast(r.message)
          } catch (e) {
            toast(t('palette.cmd.syncFailed', { message: (e as Error).message }), 'error')
          }
        },
      },
      { id: 'c-theme', kind: 'command', title: t('palette.cmd.theme'), run: actions.onToggleTheme },
      {
        id: 'c-copy',
        kind: 'command',
        title: t('palette.cmd.copyTitles'),
        run: async () => {
          const ok = await copyText(filtered.map((p) => p.title).join('\n'))
          if (ok) toast(t('palette.cmd.copied'))
          else toast(t('palette.cmd.copyFailed'), 'error')
        },
      },
      {
        id: 'c-undo',
        kind: 'command',
        title: t('palette.cmd.undo'),
        sub: t('palette.cmd.undoSub'),
        run: () => {
          const stack = useUI.getState().undoStack
          const top = stack[stack.length - 1]
          if (!top) {
            toast(t('palette.cmd.nothingToUndo'), 'info')
            return
          }
          void undoEvent(top)
        },
      },
    ],
    [actions, filtered, setEditing, toast, t],
  )

  const items: Item[] = useMemo(() => {
    const kw = q.trim()
    const cmds = commands.filter((c) => !kw || c.title.toLowerCase().includes(kw.toLowerCase()))
    const ps = kw
      ? (() => {
          // 复用主搜索框的中文二元切分 + 模糊匹配（MiniSearch），与主搜索行为一致；
          // 不再用裸 includes 子串匹配（搜「写作 散文」分词命中而 includes 搜不到）
          const scores = engine.searchScores(kw)
          if (!scores) return []
          return prompts
            .filter((p) => p.status === 'active' && scores.has(p.id))
            .sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0))
            .slice(0, 20)
            .map((p) => ({
              id: p.id,
              kind: 'prompt' as const,
              title: p.title,
              sub: previewText(p, 70),
              color: TYPE_MAP[p.type]?.color,
              run: () => onOpen(p.id),
            }))
        })()
      : prompts
          .filter((p) => p.status === 'active')
          .slice()
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 8)
          .map((p) => ({
            id: p.id,
            kind: 'prompt' as const,
            title: p.title,
            sub: t('palette.recent'),
            color: TYPE_MAP[p.type]?.color,
            run: () => onOpen(p.id),
          }))
    return [...cmds, ...ps]
  }, [q, prompts, commands, onOpen, t])

  useEffect(() => {
    setIdx(0)
  }, [q])

  if (!open) return null

  const close = () => setOpen(false)
  const run = (i: Item) => {
    close()
    i.run()
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-black/50 p-4 pt-[12vh] backdrop-blur-sm"
      onClick={close}
    >
      <div
        className="pf-anim w-full max-w-xl overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-3.5 py-3">
          <Search size={16} className="text-fg-subtle" />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setIdx((i) => Math.min(items.length - 1, i + 1))
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                setIdx((i) => Math.max(0, i - 1))
              }
              if (e.key === 'Enter' && items[idx]) {
                e.preventDefault()
                run(items[idx])
              }
              if (e.key === 'Escape') close()
            }}
            placeholder={t('palette.placeholder')}
            className="flex-1 bg-transparent text-[14px] outline-none placeholder:text-fg-subtle"
          />
          <span className="rounded border border-border px-1.5 py-0.5 text-[10px] text-fg-subtle">ESC</span>
        </div>
        <div className="max-h-[52vh] overflow-y-auto py-1.5">
          {items.map((it, i) => (
            <div
              key={it.id}
              onClick={() => run(it)}
              onMouseEnter={() => setIdx(i)}
              className={cn(
                'flex cursor-pointer items-center gap-2.5 px-3.5 py-2 text-[13px]',
                i === idx ? 'bg-accent/15' : 'hover:bg-surface-2',
              )}
            >
              {it.kind === 'command' ? (
                <span className="text-fg-subtle">
                  <CommandIcon id={it.id} />
                </span>
              ) : (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: it.color }} />
              )}
              <span className="flex-1 truncate">{it.title}</span>
              {it.sub && <span className="max-w-[45%] truncate text-[11px] text-fg-subtle">{it.sub}</span>}
              {i === idx && <CornerDownLeft size={12} className="shrink-0 text-fg-subtle" />}
            </div>
          ))}
          {!items.length && (
            <div className="px-3.5 py-6 text-center text-[13px] text-fg-subtle">{t('palette.empty')}</div>
          )}
        </div>
        <div className="flex items-center gap-3 border-t border-border px-3.5 py-2 text-[11px] text-fg-subtle">
          <span>{t('palette.footer.select')}</span>
          <span>{t('palette.footer.open')}</span>
          <span className="ml-auto">{t('palette.footer.hint')}</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}

function CommandIcon({ id }: { id: string }) {
  const size = 14
  switch (id) {
    case 'c-new':
      return <Plus size={size} />
    case 'c-import':
      return <Upload size={size} />
    case 'c-export':
      return <Download size={size} />
    case 'c-sources':
      return <Database size={size} />
    case 'c-stats':
      return <BarChart3 size={size} />
    case 'c-theme':
      return <Sun size={size} />
    case 'c-settings':
      return <Settings size={size} />
    case 'c-webdav':
      return <Cloud size={size} />
    case 'c-sync':
      return <Cloud size={size} />
    default:
      return <Trash2 size={size} />
  }
}
