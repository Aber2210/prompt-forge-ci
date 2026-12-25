import { Archive, CheckSquare, SlidersHorizontal, Star, Tag as TagIcon, Trash2, X } from 'lucide-react'
import type { Group, Prompt } from '../lib/types.ts'
import type { ViewKind } from '../store.ts'
import { useUI } from '../store.ts'
import { addTagToPrompts, batchPatch, deleteForever, ensureTags, movePromptToGroup, setStatus } from '../lib/actions.ts'
import { useI18n } from '../hooks/useI18n.ts'
import { Button, IconButton, Select, useConfirm } from './ui.tsx'

interface BatchActionBarProps {
  selected: Set<string>
  groups: Group[]
  filtered: Prompt[]
  /** 当前视图类型：仅回收站显示「彻底删除当前 N 条」 */
  viewKind: ViewKind
  onBatchEdit: () => void
}

/**
 * 批量操作条与回收站「彻底删除当前 N 条」。
 * 仅在选中条目（或回收站有可删除条目）时呈现，动作全部经领域层执行。
 */
export function BatchActionBar({ selected, groups, filtered, viewKind, onBatchEdit }: BatchActionBarProps) {
  const { t } = useI18n()
  const toast = useUI((s) => s.toast)
  const setSelected = useUI((s) => s.setSelected)
  const clearSelected = useUI((s) => s.clearSelected)
  const { confirm, prompt: promptDlg, node: dialogNode } = useConfirm()

  /* 批量操作 */
  const batchToGroup = async (groupId: string | null) => {
    await movePromptToGroup([...selected], groupId)
  }
  const batchAddTag = () => {
    promptDlg(t('batch.addTagPrompt'), '', (name) => {
      if (!name) return
      const add = name
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
      void (async () => {
        await ensureTags(add)
        const ids = [...selected]
        if (!ids.length) return
        const count = await addTagToPrompts(ids, add, (n) => t('batch.addTagDone', { count: n }))
        if (!count) toast(t('batch.addTagExists'))
      })()
    })
  }

  return (
    <>
      {/* 批量操作条 */}
      {selected.size > 0 && (
        <div className="pointer-events-none fixed bottom-5 left-1/2 z-30 -translate-x-1/2">
          <div className="pf-anim pointer-events-auto flex items-center gap-1.5 rounded-xl border border-border bg-surface px-2 py-1.5 shadow-xl">
            <span className="px-1.5 text-[12.5px] font-medium">
              {t('batch.selectedCount', { count: selected.size })}
            </span>
            <div className="h-5 w-px bg-border" />
            <IconButton className="h-7 w-7" title={t('batch.editTitle')} onClick={() => onBatchEdit()}>
              <SlidersHorizontal size={14} />
            </IconButton>
            <Select
              className="h-7 text-[12px]"
              value=""
              onChange={(e) => {
                // '__none__' 哨兵值：占位选项与「未分组」共用 value="" 时，
                // 多数浏览器从占位切到同值的「未分组」不会触发 change
                const v = e.target.value
                if (!v) return
                void batchToGroup(v === '__none__' ? null : v)
                clearSelected()
              }}
            >
              <option value="">{t('batch.moveToGroup')}</option>
              <option value="__none__">{t('ui.ungrouped')}</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </Select>
            <IconButton className="h-7 w-7" title={t('batch.addTagTitle')} onClick={() => void batchAddTag()}>
              <TagIcon size={14} />
            </IconButton>
            <IconButton
              className="h-7 w-7"
              title={t('ui.favoriteToggle')}
              onClick={() => {
                // 全部已收藏 → 批量取消；否则批量收藏。原来固定置 1，与「取消收藏」文案不符
                const items = filtered.filter((p) => selected.has(p.id))
                const allFav = items.length > 0 && items.every((p) => p.favorite)
                void batchPatch([...selected], { favorite: allFav ? 0 : 1 })
                clearSelected()
                toast(allFav ? t('batch.unfavorited') : t('batch.favorited'))
              }}
            >
              <Star size={14} />
            </IconButton>
            <IconButton
              className="h-7 w-7"
              title={t('ui.archive')}
              onClick={() => {
                void setStatus([...selected], 'archived')
                clearSelected()
              }}
            >
              <Archive size={14} />
            </IconButton>
            <IconButton
              className="h-7 w-7 hover:text-danger"
              title={t('ui.moveToTrash')}
              onClick={() => {
                void setStatus([...selected], 'trashed')
                clearSelected()
              }}
            >
              <Trash2 size={14} />
            </IconButton>
            <div className="h-5 w-px bg-border" />
            <IconButton
              className="h-7 w-7"
              title={t('batch.selectAll')}
              onClick={() => setSelected(new Set(filtered.map((p) => p.id)))}
            >
              <CheckSquare size={14} />
            </IconButton>
            <IconButton className="h-7 w-7" title={t('batch.clearSelection')} onClick={clearSelected}>
              <X size={14} />
            </IconButton>
          </div>
        </div>
      )}

      {/* 回收站 / 归档的批量提示 */}
      {viewKind === 'trash' && filtered.length > 0 && (
        <div className="fixed bottom-5 right-5 z-30">
          <Button
            variant="danger"
            onClick={() => {
              confirm(t('batch.deleteConfirm', { count: filtered.length }), () => {
                void deleteForever(filtered.map((p) => p.id))
              })
            }}
          >
            <Trash2 size={14} /> {t('batch.deleteButton', { count: filtered.length })}
          </Button>
        </div>
      )}

      {dialogNode}
    </>
  )
}
