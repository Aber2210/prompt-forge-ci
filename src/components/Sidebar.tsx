import { useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Hash,
  Database,
  RefreshCw,
  Star,
  Clock,
  Archive,
  Trash2,
  Plus,
  Pencil,
  Trash,
  Boxes,
  Settings,
  BarChart3,
  Inbox,
  Wand2,
  Clapperboard,
} from 'lucide-react'
import type { Group } from '../lib/types.ts'
import { cn, formatCount } from '../lib/utils.ts'
import { useUI, type ViewKind, type ViewState } from '../store.ts'
import {
  createGroup,
  deleteGroup,
  movePromptToGroup,
  renameGroup,
  syncSource,
  addTagToPrompts,
  reorderGroup,
} from '../lib/actions.ts'
import { IconButton, useConfirm } from './ui.tsx'
import { useI18n } from '../hooks/useI18n.ts'
import { renameView, deleteView as removeSavedView, viewQueryText } from '../lib/savedviews.ts'
import { DND_MIME, parseDragPayload, moveUp, moveDown } from '../lib/dnd.ts'
import { TagManagerDialog } from './TagManagerDialog.tsx'
import { BrandMark } from './BrandMark.tsx'
import { IS_TAURI } from '../lib/platform.ts'
import { NavItem, SavedViewRow, Section, type SidebarProps } from './SidebarParts.tsx'
import { buildGroupStats, countPrompts } from '../lib/sidebar-model.ts'

/** 无 hover 设备（触屏/平板）检测：分组操作按钮在这些设备上常驻，而不是靠 hover 才出现 */
const IS_TOUCH = typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none)').matches

export function Sidebar({
  prompts,
  groups,
  tags,
  sources,
  onOpenSources,
  onOpenStats,
  onOpenPlatform,
  onOpenStudio,
  onOpenSettings,
}: SidebarProps) {
  const view = useUI((s) => s.view)
  const setView = useUI((s) => s.setView)
  const toast = useUI((s) => s.toast)
  const savedViews = useUI((s) => s.savedViews)
  const setSavedViews = useUI((s) => s.setSavedViews)
  const setQuery = useUI((s) => s.setQuery)
  const { t } = useI18n()
  const [tagMgrOpen, setTagMgrOpen] = useState(false)
  const [dropTag, setDropTag] = useState<string | null>(null)
  const { confirm, prompt: promptDlg, node: dialogNode } = useConfirm()

  const active = useMemo(() => prompts.filter((p) => p.status === 'active'), [prompts])
  const counts = useMemo(() => countPrompts(prompts), [prompts])
  const groupStats = useMemo(() => buildGroupStats(groups, counts.byGroup), [groups, counts.byGroup])
  const { childrenOf, roots } = groupStats

  const nav = (
    kind: ViewKind,
    extra?: Partial<{ groupId: string | null; tag: string | null; sourceId: string | null }>,
  ) => setView({ kind, ...extra } as ViewState)

  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [dropTarget, setDropTarget] = useState<string | null>(null)

  const onDrop = async (groupId: string | null, e?: React.DragEvent) => {
    setDropTarget(null)
    // 类型校验：外部拖文件/文本不应命中
    const raw = e?.dataTransfer.getData(DND_MIME) ?? ''
    const types = e ? [...e.dataTransfer.types] : undefined
    const ids = parseDragPayload(raw, types)
    if (ids.length) {
      await movePromptToGroup(ids, groupId)
    }
  }

  // render 函数而非组件：每次渲染都是同一引用，避免整棵分组树 remount
  const renderGroupNode = (g: Group, depth: number, sibs?: Group[], sibIdx?: number): React.ReactNode => {
    const children = childrenOf.get(g.id) ?? []
    const isOpen = expanded[g.id] ?? false
    const isActive = view.kind === 'group' && view.groupId === g.id
    return (
      <div key={g.id}>
        {/* 分组行只作为拖放目标，自身不可拖——原来 draggable 会把「选中的条目」
            写进 pf:drag，拖一下分组就静默把选中条目移进目标组 */}
        <div
          role="button"
          tabIndex={0}
          onDragOver={(e) => {
            e.preventDefault()
            setDropTarget(g.id)
          }}
          onDragLeave={() => setDropTarget(null)}
          onDrop={(e) => {
            e.preventDefault()
            void onDrop(g.id, e)
          }}
          onClick={() => nav('group', { groupId: g.id })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              nav('group', { groupId: g.id })
            }
          }}
          className={cn(
            'group flex items-center gap-1.5 rounded-lg pr-1.5 text-[13px] transition-colors',
            isActive ? 'bg-accent/15 text-fg' : 'text-fg-muted hover:bg-surface-2 hover:text-fg',
            dropTarget === g.id && 'ring-1 ring-accent',
          )}
          style={{ paddingLeft: 6 + depth * 12 }}
        >
          <button
            aria-expanded={children.length ? isOpen : undefined}
            aria-label={
              children.length
                ? isOpen
                  ? t('sidebar.groupCollapse', { name: g.name })
                  : t('sidebar.groupExpand', { name: g.name })
                : t('sidebar.groupLabel', { name: g.name })
            }
            className="flex h-5 w-4 items-center justify-center opacity-70"
            onClick={(e) => {
              e.stopPropagation()
              setExpanded((s) => ({ ...s, [g.id]: !isOpen }))
            }}
          >
            {children.length ? (
              isOpen ? (
                <ChevronDown size={13} />
              ) : (
                <ChevronRight size={13} />
              )
            ) : (
              <span className="w-3" />
            )}
          </button>
          <span style={{ color: g.color ?? 'var(--fg-muted)' }}>
            {isOpen && children.length ? <FolderOpen size={14} /> : <Folder size={14} />}
          </span>
          <span className="flex-1 truncate py-1.5">{g.name}</span>
          <span className="text-[11px] tabular-nums text-fg-subtle">
            {formatCount(groupStats.subtreeTotal.get(g.id) ?? 0)}
          </span>
          <span className={IS_TOUCH ? 'flex items-center' : 'hidden items-center group-hover:flex'}>
            {sibs && sibIdx !== undefined && sibIdx > 0 && (
              <IconButton
                className="h-6 w-6"
                title={t('sidebar.moveUp')}
                onClick={(e) => {
                  e.stopPropagation()
                  void reorderGroup(g.id, 'up')
                }}
              >
                <ChevronRight size={12} className="-rotate-90" />
              </IconButton>
            )}
            {sibs && sibIdx !== undefined && sibIdx < sibs.length - 1 && (
              <IconButton
                className="h-6 w-6"
                title={t('sidebar.moveDown')}
                onClick={(e) => {
                  e.stopPropagation()
                  void reorderGroup(g.id, 'down')
                }}
              >
                <ChevronRight size={12} className="rotate-90" />
              </IconButton>
            )}
            <IconButton
              className="h-6 w-6"
              title={t('sidebar.newSubgroup')}
              onClick={(e) => {
                e.stopPropagation()
                void createGroup(t('sidebar.defaultGroupName'), g.id).then((ng) =>
                  setExpanded((s) => ({ ...s, [g.id]: true, [ng.id]: true })),
                )
              }}
            >
              <FolderPlus size={13} />
            </IconButton>
            <IconButton
              className="h-6 w-6"
              title={t('sidebar.rename')}
              onClick={(e) => {
                e.stopPropagation()
                promptDlg(t('sidebar.groupNamePrompt'), g.name, (name) => {
                  if (name) void renameGroup(g.id, name)
                })
              }}
            >
              <Pencil size={12} />
            </IconButton>
            <IconButton
              className="h-6 w-6 hover:text-danger"
              title={t('sidebar.deleteGroupTitle')}
              onClick={(e) => {
                e.stopPropagation()
                const desc = groupStats.descendantCount.get(g.id) ?? 0
                const scope = desc ? t('sidebar.deleteGroupScope', { count: desc }) : ''
                confirm(t('sidebar.deleteGroupConfirm', { name: g.name, scope }), () => void deleteGroup(g.id))
              }}
            >
              <Trash size={12} />
            </IconButton>
          </span>
        </div>
        {isOpen && children.map((c, ci) => renderGroupNode(c, depth + 1, children, ci))}
      </div>
    )
  }

  return (
    <aside className="flex h-full w-[248px] shrink-0 flex-col border-r border-border bg-surface">
      {/* 品牌：浏览器版无原生标题栏，此处展示标识；桌面端由原生标题栏承载图标与应用名，避免左上角重复 */}
      <div className="flex items-center gap-2 px-3.5 py-3">
        {!IS_TAURI && (
          <>
            <BrandMark size={28} className="shrink-0" />
            <div className="flex-1">
              <div className="text-[13px] font-semibold leading-tight">PromptForge</div>
              <div className="text-[10px] text-fg-subtle">
                {t('sidebar.promptCount', { count: formatCount(active.length) })}
              </div>
            </div>
          </>
        )}
        {IS_TAURI && (
          <div className="flex-1 text-[11px] text-fg-subtle">
            {t('sidebar.promptCount', { count: formatCount(active.length) })}
          </div>
        )}
        <IconButton title={t('sidebar.statsTitle')} onClick={onOpenStats}>
          <BarChart3 size={15} />
        </IconButton>
        <IconButton title={t('sidebar.platformTitle')} onClick={onOpenPlatform}>
          <Wand2 size={15} />
        </IconButton>
        <IconButton title={t('sidebar.settingsTitle')} onClick={onOpenSettings}>
          <Settings size={15} />
        </IconButton>
      </div>

      <div className="flex-1 overflow-y-auto px-2 pb-4">
        {/* 视图 */}
        <Section label={t('sidebar.section.views')}>
          <NavItem
            icon={<Boxes size={14} />}
            label={t('sidebar.nav.all')}
            count={active.length}
            active={view.kind === 'all'}
            onClick={() => nav('all')}
          />
          <NavItem
            icon={<Star size={14} />}
            label={t('sidebar.nav.favorites')}
            count={counts.favCount}
            active={view.kind === 'favorites'}
            onClick={() => nav('favorites')}
          />
          <NavItem
            icon={<Clock size={14} />}
            label={t('sidebar.nav.recent')}
            count={counts.recentCount}
            active={view.kind === 'recent'}
            onClick={() => nav('recent')}
          />
          <NavItem
            icon={<Inbox size={14} />}
            label={t('sidebar.nav.ungrouped')}
            count={counts.ungroupedCount}
            active={view.kind === 'ungrouped'}
            onClick={() => nav('ungrouped')}
          />
          <NavItem
            icon={<Archive size={14} />}
            label={t('sidebar.nav.archived')}
            count={counts.archivedCount}
            active={view.kind === 'archived'}
            onClick={() => nav('archived')}
          />
          <NavItem
            icon={<Trash2 size={14} />}
            label={t('sidebar.nav.trash')}
            count={counts.trashedCount}
            active={view.kind === 'trash'}
            onClick={() => nav('trash')}
          />
        </Section>

        {/* 视频工作室：与提示词库并列的工作区，不是过滤器 */}
        <Section label={t('sidebar.section.create')}>
          <NavItem
            icon={<Clapperboard size={14} />}
            label={t('sidebar.nav.studio')}
            active={view.kind === 'studio'}
            onClick={onOpenStudio}
          />
        </Section>

        {/* 智能集合 */}
        {savedViews.length > 0 && (
          <Section label={t('sidebar.section.savedViews')}>
            {savedViews.map((sv, svIdx) => (
              <SavedViewRow
                key={sv.id}
                sv={sv}
                isFirst={svIdx === 0}
                isLast={svIdx === savedViews.length - 1}
                onMoveUp={() => setSavedViews(moveUp(savedViews, sv.id))}
                onMoveDown={() => setSavedViews(moveDown(savedViews, sv.id))}
                onApply={() => {
                  setQuery(viewQueryText(sv.query))
                  // 走持久化入口（原来直接 useUI.setState 改 types/sort，刷新即回退）
                  useUI.getState().setTypes([...sv.types])
                  useUI.getState().applySort(sv.sort, sv.sortDir)
                  setView({ kind: 'all' })
                }}
                onRename={() => {
                  promptDlg(t('sidebar.savedView.renamePrompt'), sv.name, (name) => {
                    if (name) setSavedViews(renameView(savedViews, sv.id, name))
                  })
                }}
                onDelete={() => {
                  confirm(t('sidebar.savedView.deleteConfirm', { name: sv.name }), () => {
                    setSavedViews(removeSavedView(savedViews, sv.id))
                  })
                }}
              />
            ))}
          </Section>
        )}

        {/* 分组 */}
        <Section
          label={t('sidebar.section.groups')}
          action={
            <IconButton
              className="h-6 w-6"
              title={t('sidebar.newGroup')}
              onClick={() => void createGroup(`${t('sidebar.defaultGroupName')} ${groups.length + 1}`)}
            >
              <FolderPlus size={13} />
            </IconButton>
          }
        >
          <div
            onDragOver={(e) => {
              e.preventDefault()
              setDropTarget('__none__')
            }}
            onDrop={(e) => {
              e.preventDefault()
              void onDrop(null, e)
            }}
            className={cn('rounded-lg', dropTarget === '__none__' && 'ring-1 ring-accent')}
          >
            <NavItem
              icon={<Hash size={14} />}
              label={t('sidebar.nav.ungrouped')}
              count={counts.ungroupedCount}
              active={view.kind === 'ungrouped'}
              onClick={() => nav('ungrouped')}
            />
          </div>
          {roots.map((g, ri) => renderGroupNode(g, 0, roots, ri))}
          {!roots.length && <div className="px-2 py-1 text-[11px] text-fg-subtle">{t('sidebar.groups.empty')}</div>}
        </Section>

        {/* 源 */}
        <Section
          label={t('sidebar.section.sources')}
          action={
            <IconButton className="h-6 w-6" title={t('sidebar.sources.manage')} onClick={onOpenSources}>
              <Database size={13} />
            </IconButton>
          }
        >
          {sources.map((s) => (
            <div
              key={s.id}
              role="button"
              tabIndex={0}
              onClick={() => nav('source', { sourceId: s.id })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  nav('source', { sourceId: s.id })
                }
              }}
              className={cn(
                'group flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] transition-colors',
                view.kind === 'source' && view.sourceId === s.id
                  ? 'bg-accent/15 text-fg'
                  : 'text-fg-muted hover:bg-surface-2 hover:text-fg',
              )}
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  s.lastSyncStatus === 'error' ? 'bg-danger' : s.enabled ? 'bg-ok' : 'bg-fg-subtle',
                )}
              />
              <span className="flex-1 truncate">{s.name}</span>
              <span className="text-[11px] tabular-nums text-fg-subtle">{formatCount(s.itemCount)}</span>
              <IconButton
                className="hidden h-6 w-6 group-hover:flex"
                title={t('sidebar.sources.syncNow')}
                onClick={(e) => {
                  e.stopPropagation()
                  void syncSource(s.id).catch((err: Error) => toast(err.message, 'error'))
                }}
              >
                <RefreshCw size={12} />
              </IconButton>
            </div>
          ))}
          {!sources.length && (
            <button
              onClick={onOpenSources}
              className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12px] text-fg-subtle hover:bg-surface-2 hover:text-fg"
            >
              <Plus size={13} /> {t('sidebar.sources.add')}
            </button>
          )}
        </Section>

        {/* 标签 */}
        <Section
          label={t('sidebar.section.tags')}
          action={
            <IconButton className="h-6 w-6" title={t('sidebar.tags.manageTitle')} onClick={() => setTagMgrOpen(true)}>
              <Settings size={13} />
            </IconButton>
          }
        >
          <div className="flex flex-wrap gap-1 px-1">
            {tags
              .map((tag) => ({ tag, n: counts.byTag.get(tag.name) ?? 0 }))
              .sort((a, b) => b.n - a.n)
              .map(({ tag, n }) => (
                <button
                  key={tag.id}
                  onClick={() => nav('tag', { tag: tag.name })}
                  onDragOver={(e) => {
                    if (e.dataTransfer.types.includes(DND_MIME)) {
                      e.preventDefault()
                      setDropTag(tag.name)
                    }
                  }}
                  onDragLeave={() => setDropTag(null)}
                  onDrop={(e) => {
                    e.preventDefault()
                    setDropTag(null)
                    const ids = parseDragPayload(e.dataTransfer.getData(DND_MIME), [...e.dataTransfer.types])
                    if (ids.length) {
                      void (async () => {
                        // 事务内重读目标行并合并标签，避免用渲染闭包快照覆盖并发更新
                        const count = await addTagToPrompts(ids, [tag.name], (n) =>
                          t('sidebar.tags.addedToast', { count: n, tag: tag.name }),
                        )
                        if (!count) toast(t('sidebar.tags.addedToast', { count: 0, tag: tag.name }))
                      })()
                    }
                  }}
                  className={cn(
                    'rounded-md px-1.5 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-80',
                    view.kind === 'tag' && view.tag === tag.name && 'ring-1 ring-accent',
                    dropTag === tag.name && 'ring-2 ring-accent',
                  )}
                  style={{ background: `${tag.color}22`, color: tag.color }}
                  title={t('sidebar.tags.dropTitle', { name: tag.name, count: n })}
                >
                  {tag.name}
                  <span className="ml-1 opacity-60">{n}</span>
                </button>
              ))}
            {!tags.length && <div className="px-1 py-1 text-[11px] text-fg-subtle">{t('sidebar.tags.empty')}</div>}
          </div>
        </Section>
      </div>
      {dialogNode}
      <TagManagerDialog open={tagMgrOpen} onClose={() => setTagMgrOpen(false)} tags={tags} prompts={prompts} />
    </aside>
  )
}
