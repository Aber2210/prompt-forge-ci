import React, { useCallback, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Copy,
  Star,
  Pin,
  MessageSquare,
  Braces,
  Eye,
  EyeOff,
  Trash2,
  Archive,
  ArchiveRestore,
  RotateCcw,
  FlaskConical,
  Pencil,
} from 'lucide-react'
import type { Group, Prompt, Source } from '../lib/types.ts'
import { TYPE_MAP, promptTypeLabel } from '../lib/prompt-meta.ts'
import { cn, copyText, previewText, relativeTime, formatCount, highlight, promptCopyText } from '../lib/utils.ts'
import { normalizeRating } from '../lib/rating.ts'
import { DND_MIME, serializeDragPayload } from '../lib/dnd.ts'
import { Checkbox, useConfirm, useElementSize } from './ui.tsx'
import { useI18n } from '../hooks/useI18n.ts'
import { useUI } from '../store.ts'
import { deleteForever, duplicatePrompt, recordUsage, setStatus, toggleFlag } from '../lib/actions.ts'
import { nextIndex, extendRange, pageStep, type NavKey } from '../lib/listnav.ts'

interface Props {
  items: Prompt[]
  groups: Group[]
  sources: Source[]
  terms: string[]
  /** 主操作：打开「使用」面板（填变量、复制、试跑） */
  onOpen: (id: string) => void
  /** 次级操作：直接进编辑器 */
  onEdit: (id: string) => void
}

const ROW_H = { card: 172, list: 104, compact: 42 }

/** 评分星串：边界归一后再 repeat，脏数据（>5 / 非整数 / 非有限）不会抛 RangeError */
function ratingText(value: number | undefined): string | null {
  const r = normalizeRating(value) ?? 0
  return r > 0 ? '★'.repeat(r) + '☆'.repeat(5 - r) : null
}

export function PromptList({ items, groups, sources, terms, onOpen, onEdit }: Props) {
  const { t } = useI18n()
  const { ref, width } = useElementSize<HTMLDivElement>()
  const layout = useUI((s) => s.layout)
  const selected = useUI((s) => s.selected)
  const selectMode = useUI((s) => s.selectMode)
  const toggleSelected = useUI((s) => s.toggleSelected)
  const setSelected = useUI((s) => s.setSelected)
  const toast = useUI((s) => s.toast)
  const { confirm, node: confirmNode } = useConfirm()
  // Shift 范围选择的锚点是「最近一次点击的行」，不是「第一个已选中项」——后者在
  // 多轮选择后锚点漂移，选区会跳到莫名其妙的位置
  const anchorRef = useRef<number | null>(null)
  const [focusIdx, setFocusIdx] = useState<number | null>(null)

  const groupName = useMemo(() => {
    const m = new Map<string, string>()
    for (const g of groups) m.set(g.id, g.name)
    return m
  }, [groups])

  // id → 当前显示下标：点击/焦点判定避免每行 findIndex 的 O(N²)
  const indexById = useMemo(() => new Map(items.map((p, i) => [p.id, i])), [items])

  const sourceName = useMemo(() => {
    const m = new Map<string, string>()
    for (const s of sources) m.set(s.id, s.name)
    return m
  }, [sources])

  const gap = 10
  const minCardW = 300
  const columns = layout === 'card' ? Math.max(1, Math.floor((width + gap) / (minCardW + gap))) : 1
  const rowCount = Math.ceil(items.length / columns)
  const rowHeight = ROW_H[layout] + gap

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => ref.current,
    estimateSize: () => rowHeight,
    overscan: 6,
  })

  // 虚拟滚动「加载占位」：快速滚动/初次挂载时 getVirtualItems() 会短暂为空，
  // 不给占位会被误认为卡死（评审 P2：缺的只是感知反馈）
  const virtualItems = virtualizer.getVirtualItems()
  const mounting = items.length > 0 && virtualItems.length === 0

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const navKeys: NavKey[] = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']
      const isNav = navKeys.includes(e.key as NavKey)
      if (!isNav && e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Delete') return
      if (!items.length) return

      const cur = focusIdx ?? 0
      const visibleRows = Math.floor((ref.current?.clientHeight ?? rowHeight * 11) / rowHeight)
      const navOpts = { columns, wrap: false, pageSize: pageStep(visibleRows) }

      if (isNav) {
        e.preventDefault()
        if (e.shiftKey && anchorRef.current != null) {
          const { start, end } = extendRange(anchorRef.current, cur, e.key as NavKey, items.length, navOpts)
          setFocusIdx(end === anchorRef.current ? start : end)
          const ids = items.slice(start, end + 1).map((x) => x.id)
          setSelected(new Set(ids))
          virtualizer.scrollToIndex(Math.floor((start + end) / 2 / columns))
        } else {
          const next = nextIndex(cur, e.key as NavKey, items.length, navOpts)
          setFocusIdx(next)
          anchorRef.current = next
          virtualizer.scrollToIndex(Math.floor(next / columns))
        }
        return
      }

      const p = items[cur]
      if (!p) return
      if (e.key === 'Enter') {
        e.preventDefault()
        onOpen(p.id)
        return
      }
      if (e.key === ' ') {
        e.preventDefault()
        toggleSelected(p.id)
        return
      }
      if (e.key === 'Delete') {
        e.preventDefault()
        const ids = selected.size > 0 ? [...selected] : [p.id]
        void setStatus(ids, 'trashed')
        toast(t('list.movedToTrash', { count: ids.length }))
      }
    },
    [items, focusIdx, columns, virtualizer, onOpen, toggleSelected, setSelected, selected, toast, t],
  )

  // 复用 utils.highlight（先在原文上匹配、再分段转义）。
  // 旧实现「先 escapeHtml 再替换」会让查询词命中实体内部（搜 amp/lt/quot 时
  // 把 &amp; 撕成 &<mark>amp</mark>;），utils 里的修复版有断言守着，别再复制旧版。
  const hl = (text: string) => highlight(text, terms)

  return (
    <>
      {confirmNode}
      <div
        ref={ref}
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="h-full overflow-y-auto overflow-x-hidden px-4 py-3 outline-none"
      >
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
          {virtualItems.map((row) => {
            const start = row.index * columns
            const slice = items.slice(start, start + columns)
            return (
              <div
                key={row.key}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: row.size - gap,
                  transform: `translateY(${row.start}px)`,
                  display: 'grid',
                  gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                  gap,
                }}
              >
                {slice.map((p) => {
                  const isSel = selected.has(p.id)
                  const rowIdx = indexById.get(p.id) ?? 0
                  const isFocus = focusIdx !== null && focusIdx === rowIdx
                  const meta = TYPE_MAP[p.type] ?? TYPE_MAP.text
                  return (
                    <div
                      key={p.id}
                      onClick={(e) => {
                        const idx = rowIdx
                        setFocusIdx(idx)
                        if (e.metaKey || e.ctrlKey) {
                          anchorRef.current = idx
                          toggleSelected(p.id)
                          return
                        }
                        if (e.shiftKey && anchorRef.current != null) {
                          const anchor = anchorRef.current
                          const [a, b] = anchor < idx ? [anchor, idx] : [idx, anchor]
                          setSelected(new Set(items.slice(a, b + 1).map((x) => x.id)))
                          return
                        }
                        anchorRef.current = idx
                        // 批量选择模式：点行即切换选中，不再打开编辑器
                        if (selectMode) {
                          toggleSelected(p.id)
                          return
                        }
                        onOpen(p.id)
                      }}
                      onDragStart={(e) => {
                        const ids = selected.has(p.id) ? [...selected] : [p.id]
                        e.dataTransfer.setData(DND_MIME, serializeDragPayload(ids))
                        e.dataTransfer.effectAllowed = 'move'
                      }}
                      onDragEnd={(e) => {
                        e.dataTransfer.clearData(DND_MIME)
                      }}
                      draggable
                      className={cn(
                        'group/card relative flex cursor-pointer flex-col overflow-hidden rounded-xl border bg-surface transition-all',
                        isSel
                          ? 'border-accent ring-1 ring-accent'
                          : 'border-border hover:border-fg-subtle hover:shadow-md',
                        isFocus && !isSel && 'ring-2 ring-accent/50',
                        layout === 'compact' ? 'flex-row items-center gap-2 px-3 py-0' : 'p-3',
                      )}
                    >
                      {layout !== 'compact' && (
                        <div className="absolute left-0 top-0 h-full w-[3px]" style={{ background: meta.color }} />
                      )}

                      {layout === 'compact' ? (
                        <>
                          <Checkbox
                            checked={isSel}
                            onChange={() => toggleSelected(p.id)}
                            className={cn(
                              !isSel && !selectMode && 'invisible group-hover/card:visible focus-within:visible',
                            )}
                          />
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ background: meta.color }}
                            title={promptTypeLabel(p.type)}
                          />
                          <span
                            className="min-w-0 flex-1 truncate text-[13px] font-medium"
                            dangerouslySetInnerHTML={{ __html: hl(p.title) }}
                          />
                          {p.sourceId && (
                            <span className="hidden shrink-0 text-[11px] text-fg-subtle md:inline">
                              {sourceName.get(p.sourceId) ?? t('ui.source')}
                            </span>
                          )}
                          <span className="hidden shrink-0 text-[11px] text-fg-subtle lg:inline">
                            {groupName.get(p.groupId ?? '') ?? t('ui.ungrouped')}
                          </span>
                          <span className="shrink-0 text-[11px] tabular-nums text-fg-subtle">
                            {relativeTime(p.updatedAt)}
                          </span>
                          <CompactActions p={p} toast={toast} confirm={confirm} />
                        </>
                      ) : (
                        <>
                          <div className="flex items-start gap-2">
                            <Checkbox
                              checked={isSel}
                              onChange={() => toggleSelected(p.id)}
                              className={cn(
                                'mt-0.5',
                                !isSel && !selectMode && 'invisible group-hover/card:visible focus-within:visible',
                              )}
                            />
                            <div
                              className="min-w-0 flex-1 text-[13.5px] font-semibold leading-snug"
                              dangerouslySetInnerHTML={{ __html: hl(p.title) }}
                            />
                            {p.pinned ? <Pin size={13} className="shrink-0 text-accent" /> : null}
                            <button
                              aria-label={p.favorite ? t('ui.unfavorite') : t('ui.favorite')}
                              title={p.favorite ? t('ui.unfavorite') : t('ui.favorite')}
                              onClick={(e) => {
                                e.stopPropagation()
                                void toggleFlag(p.id, 'favorite')
                              }}
                              className={cn(
                                'shrink-0 transition-opacity',
                                p.favorite
                                  ? 'text-warn'
                                  : 'text-fg-subtle invisible group-hover/card:visible focus-within:visible hover:text-warn',
                              )}
                            >
                              <Star size={14} fill={p.favorite ? 'currentColor' : 'none'} />
                            </button>
                          </div>

                          <div className="mt-1 flex items-center gap-1.5 text-[10.5px] text-fg-subtle">
                            <span
                              className="rounded px-1 py-px font-medium"
                              style={{ background: `${meta.color}22`, color: meta.color }}
                            >
                              {promptTypeLabel(p.type)}
                            </span>
                            {p.type === 'chat' && (
                              <span title={t('list.multiTurnTitle')}>
                                <MessageSquare size={11} />
                              </span>
                            )}
                            {p.type === 'structured' && (
                              <span title={t('list.structuredTitle')}>
                                <Braces size={11} />
                              </span>
                            )}
                            {p.variables?.length ? (
                              <span>{t('list.varsSuffix', { count: p.variables.length })}</span>
                            ) : null}
                            {p.usageCount > 0 && (
                              <span>{t('list.usedSuffix', { count: formatCount(p.usageCount) })}</span>
                            )}
                            {ratingText(p.rating) && <span className="text-warn">{ratingText(p.rating)}</span>}
                          </div>

                          {layout === 'card' ? (
                            <div
                              className="mt-2 line-clamp-3 flex-1 text-[12px] leading-relaxed text-fg-muted"
                              dangerouslySetInnerHTML={{ __html: hl(previewText(p, 220)) }}
                            />
                          ) : (
                            <div
                              className="mt-2 line-clamp-2 flex-1 text-[12px] leading-relaxed text-fg-muted"
                              dangerouslySetInnerHTML={{ __html: hl(previewText(p, 320)) }}
                            />
                          )}

                          <div className="mt-2 flex items-center gap-1 overflow-hidden">
                            {p.tags.slice(0, 3).map((t) => (
                              <span
                                key={t}
                                className="shrink-0 rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-fg-muted"
                              >
                                {t}
                              </span>
                            ))}
                            {p.tags.length > 3 && (
                              <span className="text-[10.5px] text-fg-subtle">+{p.tags.length - 3}</span>
                            )}
                            <span className="ml-auto shrink-0 text-[10.5px] text-fg-subtle">
                              {relativeTime(p.updatedAt)}
                            </span>
                          </div>

                          <div className="mt-1.5 flex items-center gap-1 text-[10.5px] text-fg-subtle">
                            <span className="truncate">
                              {p.sourceId ? sourceName.get(p.sourceId) : t('list.local')}
                            </span>
                            <span>·</span>
                            <span className="truncate">{groupName.get(p.groupId ?? '') ?? t('ui.ungrouped')}</span>
                            <div className="ml-auto flex items-center gap-0.5 invisible transition-opacity group-hover/card:visible focus-within:visible">
                              <IconAction title={t('ui.edit')} onClick={() => onEdit(p.id)}>
                                <Pencil size={13} />
                              </IconAction>
                              <IconAction
                                title={t('list.copyPromptTitle')}
                                onClick={async () => {
                                  const ok = await copyText(promptCopyText(p))
                                  if (ok) {
                                    void recordUsage(p.id)
                                    toast(t('list.copiedToClipboard'))
                                  } else {
                                    toast(t('ui.copyFailed'), 'error')
                                  }
                                }}
                              >
                                <Copy size={13} />
                              </IconAction>
                              <IconAction title={t('list.useTitle')} onClick={() => useUI.getState().setRunPrompt(p)}>
                                <FlaskConical size={13} />
                              </IconAction>
                              <IconAction title={t('ui.pin')} onClick={() => void toggleFlag(p.id, 'pinned')}>
                                <Pin size={13} />
                              </IconAction>
                              <IconAction
                                title={p.status === 'active' ? t('ui.archive') : t('list.unarchive')}
                                onClick={() => void setStatus([p.id], p.status === 'active' ? 'archived' : 'active')}
                              >
                                {p.status === 'active' ? <Archive size={13} /> : <ArchiveRestore size={13} />}
                              </IconAction>
                              <IconAction title={t('ui.duplicate')} onClick={() => void duplicatePrompt(p.id)}>
                                <Copy size={13} />
                              </IconAction>
                              <IconAction
                                title={p.status === 'trashed' ? t('ui.deleteForever') : t('ui.moveToTrash')}
                                onClick={() => {
                                  // 彻底删除不可恢复（连版本历史一起删），必须二次确认——
                                  // 原来悬浮按钮一键即删，鼠标划过就可能误触
                                  if (p.status === 'trashed')
                                    confirm(t('ui.deleteForeverConfirm'), () => void deleteForever([p.id]))
                                  else void setStatus([p.id], 'trashed')
                                }}
                                danger
                              >
                                <Trash2 size={13} />
                              </IconAction>
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          })}
          {/* 加载占位：快速滚动到未渲染区/初次挂载时 virtualItems 短暂为空，
            骨架行 + 到底脚标让「在渲染」和「已经到底」可感知，避免被误认为卡死 */}
          {mounting && (
            <div className="space-y-2 py-1">
              {Array.from({ length: 3 }, (_, i) => (
                <div key={i} className="h-9 animate-pulse rounded-xl border border-border bg-surface-2" />
              ))}
            </div>
          )}
        </div>
        {items.length > 0 && (
          <div className="pt-2 text-center text-[11px] text-fg-subtle">
            {t('list.allLoaded', { count: items.length })}
          </div>
        )}
      </div>
    </>
  )
}

function IconAction({
  children,
  onClick,
  title,
  danger,
}: {
  children: React.ReactNode
  onClick: () => void
  title: string
  danger?: boolean
}) {
  return (
    <button
      title={title}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className={cn(
        'flex h-6 w-6 items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-surface-3',
        danger ? 'hover:text-danger' : 'hover:text-fg',
      )}
    >
      {children}
    </button>
  )
}

function CompactActions({
  p,
  toast,
  confirm,
}: {
  p: Prompt
  toast: (m: string, kind?: 'ok' | 'error' | 'info') => void
  confirm: (msg: string, onOk: () => void) => void
}) {
  const { t } = useI18n()
  return (
    <div className="flex shrink-0 items-center gap-0.5 invisible transition-opacity group-hover/card:visible focus-within:visible">
      <IconAction
        title={t('ui.copy')}
        onClick={async () => {
          // chat 类型复制多轮对话（与卡片视图共用 promptCopyText），否则复制正文
          const ok = await copyText(promptCopyText(p))
          if (ok) {
            void recordUsage(p.id)
            toast(t('ui.copied'))
          } else {
            toast(t('ui.copyFailed'), 'error')
          }
        }}
      >
        <Copy size={13} />
      </IconAction>
      <IconAction
        title={t('list.restoreArchiveTitle')}
        onClick={() => void setStatus([p.id], p.status === 'active' ? 'archived' : 'active')}
      >
        {p.status === 'active' ? <EyeOff size={13} /> : <Eye size={13} />}
      </IconAction>
      <IconAction
        title={p.status === 'trashed' ? t('ui.deleteForever') : t('list.trashTitle')}
        onClick={() => {
          if (p.status === 'trashed') confirm(t('ui.deleteForeverConfirm'), () => void deleteForever([p.id]))
          else void setStatus([p.id], 'trashed')
        }}
        danger
      >
        {p.status === 'trashed' ? <RotateCcw size={13} className="rotate-180" /> : <Trash2 size={13} />}
      </IconAction>
    </div>
  )
}
