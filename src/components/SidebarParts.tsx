import type { Group, Prompt, Source, Tag } from '../lib/types.ts'
import { useState } from 'react'
import { ChevronDown, ChevronRight, Pencil, Trash, Bookmark } from 'lucide-react'

import { cn, formatCount } from '../lib/utils.ts'

import { IconButton } from './ui.tsx'
import { useI18n } from '../hooks/useI18n.ts'
import { type SavedView } from '../lib/savedviews.ts'

export interface SidebarProps {
  prompts: Prompt[]
  groups: Group[]
  tags: Tag[]
  sources: Source[]
  onOpenSources: () => void
  onOpenStats: () => void
  onOpenPlatform: () => void
  onOpenStudio: () => void
  onOpenSettings: () => void
}

export function Section({
  label,
  action,
  children,
}: {
  label: string
  action?: React.ReactNode
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(true)
  return (
    <div className="mb-3">
      <div className="flex items-center gap-1 px-1.5 pb-1">
        <button
          onClick={() => setOpen(!open)}
          className="flex flex-1 items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-fg-subtle hover:text-fg"
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {label}
        </button>
        {action}
      </div>
      {open && <div className="space-y-0.5">{children}</div>}
    </div>
  )
}

export function SavedViewRow({
  sv,
  onApply,
  onRename,
  onDelete,
  onMoveUp,
  onMoveDown,
  isFirst,
  isLast,
}: {
  sv: SavedView
  onApply: () => void
  onRename: () => void
  onDelete: () => void
  onMoveUp?: () => void
  onMoveDown?: () => void
  isFirst?: boolean
  isLast?: boolean
}) {
  const { t } = useI18n()
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onApply}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onApply()
        }
      }}
      className="group flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg"
    >
      <Bookmark size={14} className="shrink-0 text-fg-subtle" />
      <span className="flex-1 truncate" title={sv.query}>
        {sv.name}
      </span>
      {sv.types.length > 0 && (
        <span className="rounded bg-surface-3 px-1 text-[10px] text-fg-subtle">
          {t('sidebar.savedView.typesCount', { count: sv.types.length })}
        </span>
      )}
      <span className="hidden items-center group-hover:flex">
        {onMoveUp && (
          <IconButton
            className="h-6 w-6"
            title={t('sidebar.moveUp')}
            disabled={isFirst}
            onClick={(e) => {
              e.stopPropagation()
              onMoveUp()
            }}
          >
            <ChevronRight size={12} className="-rotate-90" />
          </IconButton>
        )}
        {onMoveDown && (
          <IconButton
            className="h-6 w-6"
            title={t('sidebar.moveDown')}
            disabled={isLast}
            onClick={(e) => {
              e.stopPropagation()
              onMoveDown()
            }}
          >
            <ChevronRight size={12} className="rotate-90" />
          </IconButton>
        )}
        <IconButton
          className="h-6 w-6"
          title={t('sidebar.rename')}
          onClick={(e) => {
            e.stopPropagation()
            onRename()
          }}
        >
          <Pencil size={12} />
        </IconButton>
        <IconButton
          className="h-6 w-6 hover:text-danger"
          title={t('sidebar.savedView.delete')}
          onClick={(e) => {
            e.stopPropagation()
            onDelete()
          }}
        >
          <Trash size={12} />
        </IconButton>
      </span>
    </div>
  )
}

export function NavItem({
  icon,
  label,
  count,
  active,
  onClick,
}: {
  icon: React.ReactNode
  label: string
  count?: number
  active?: boolean
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors',
        active ? 'bg-accent/15 text-fg' : 'text-fg-muted hover:bg-surface-2 hover:text-fg',
      )}
    >
      <span className={cn('shrink-0', active && 'text-accent')}>{icon}</span>
      <span className="flex-1 truncate text-left">{label}</span>
      {count !== undefined && <span className="text-[11px] tabular-nums text-fg-subtle">{formatCount(count)}</span>}
    </button>
  )
}
