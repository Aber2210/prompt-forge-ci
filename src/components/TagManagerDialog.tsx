import { useMemo, useState } from 'react'
import { Trash2, Pencil, Sparkles } from 'lucide-react'
import type { Prompt, Tag } from '../lib/types.ts'
import { useUI } from '../store.ts'
import { renameTag, deleteTag } from '../lib/actions.ts'
import { useI18n } from '../hooks/useI18n.ts'
import { Button, IconButton, Modal, useConfirm } from './ui.tsx'
import { renameWithCollision, findOrphanTags, normalizeColor } from '../lib/tagmanage.ts'

interface Props {
  open: boolean
  onClose: () => void
  tags: Tag[]
  prompts: Prompt[]
}

export function TagManagerDialog({ open, onClose, tags, prompts }: Props) {
  const { t } = useI18n()
  const toast = useUI((s) => s.toast)
  const { confirm, prompt: promptDlg, node: dialogNode } = useConfirm()
  const [filter, setFilter] = useState('')

  /** 各标签使用计数 */
  const counts = useMemo(() => {
    const m = new Map<string, number>()
    for (const p of prompts) for (const name of p.tags) m.set(name, (m.get(name) ?? 0) + 1)
    return m
  }, [prompts])

  /** 孤儿标签（0 引用） */
  const orphans = useMemo(() => findOrphanTags(tags, prompts), [tags, prompts])

  const visible = useMemo(() => {
    const kw = filter.trim().toLowerCase()
    return tags
      .map((tag) => ({ ...tag, count: counts.get(tag.name) ?? 0 }))
      .filter((tag) => !kw || tag.name.toLowerCase().includes(kw))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  }, [tags, counts, filter])

  const doRename = (tag: Tag) => {
    promptDlg(t('dialogs.tags.renamePrompt'), tag.name, (newName) => {
      if (!newName || newName.trim() === tag.name) return
      const clean = newName.trim()
      // 检查碰撞：目标名已存在 → 合并
      const existingNames = tags.map((x) => x.name)
      const result = renameWithCollision(
        tag.name,
        clean,
        existingNames,
        prompts.map((p) => ({ id: p.id, tags: p.tags })),
      )
      if (result.action === 'merge' && result.mergePlan) {
        const n = result.mergePlan.affectedCount
        confirm(t('dialogs.tags.mergeConfirm', { clean, old: tag.name, count: n }), () => {
          void renameTag(tag.name, clean).then(() => toast(t('dialogs.tags.merged', { name: clean })))
        })
      } else {
        void renameTag(tag.name, clean).then(() => toast(t('dialogs.tags.renamed', { name: clean })))
      }
    })
  }

  const doDelete = (tag: Tag) => {
    const n = counts.get(tag.name) ?? 0
    const scope = n > 0 ? t('dialogs.tags.deleteScope', { count: n }) : t('dialogs.tags.deleteScopeUnused')
    confirm(t('dialogs.tags.deleteConfirm', { name: tag.name, scope }), () => {
      void deleteTag(tag.name).then(() => toast(t('dialogs.tags.deleted', { name: tag.name })))
    })
  }

  const doCleanupOrphans = () => {
    if (!orphans.length) return
    const names = orphans.map((o) => t('dialogs.tags.orphanName', { name: o.name })).join(t('common.listSep'))
    confirm(t('dialogs.tags.cleanConfirm', { count: orphans.length, names }), () => {
      void Promise.all(orphans.map((o) => deleteTag(o.name))).then(() =>
        toast(t('dialogs.tags.cleaned', { count: orphans.length })),
      )
    })
  }

  return (
    <Modal open={open} onClose={onClose} title={t('dialogs.tags.title')} width="max-w-xl">
      <div className="space-y-3">
        {/* 搜索 + 孤儿清理 */}
        <div className="flex items-center gap-2">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('dialogs.tags.filterPlaceholder')}
            className="h-8 flex-1 rounded-lg border border-border bg-surface-2 px-2.5 text-[13px] outline-none placeholder:text-fg-subtle focus:border-accent"
          />
          {orphans.length > 0 && (
            <Button
              size="sm"
              variant="subtle"
              onClick={doCleanupOrphans}
              title={t('dialogs.tags.cleanTitle', { count: orphans.length })}
            >
              <Sparkles size={13} /> {t('dialogs.tags.cleanButton', { count: orphans.length })}
            </Button>
          )}
        </div>

        {/* 标签列表 */}
        <div className="max-h-[50vh] space-y-0.5 overflow-y-auto">
          {visible.map((tag) => (
            <div key={tag.id} className="group flex items-center gap-2 rounded-lg px-2.5 py-2 hover:bg-surface-2">
              <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: normalizeColor(tag.color) }} />
              <span className="flex-1 truncate text-[13px]">{tag.name}</span>
              <span className="text-[11px] tabular-nums text-fg-subtle">
                {t('dialogs.tags.count', { count: tag.count })}
              </span>
              {tag.count === 0 && (
                <span className="rounded bg-warn/15 px-1 text-[10px] text-warn">{t('dialogs.tags.unused')}</span>
              )}
              <div className="hidden items-center gap-0.5 group-hover:flex">
                <IconButton className="h-7 w-7" title={t('sidebar.rename')} onClick={() => doRename(tag)}>
                  <Pencil size={13} />
                </IconButton>
                <IconButton className="h-7 w-7 hover:text-danger" title={t('ui.delete')} onClick={() => doDelete(tag)}>
                  <Trash2 size={13} />
                </IconButton>
              </div>
            </div>
          ))}
          {!visible.length && (
            <div className="py-6 text-center text-[12px] text-fg-subtle">
              {filter ? t('dialogs.tags.noMatch') : t('dialogs.tags.empty')}
            </div>
          )}
        </div>

        {/* 提示 */}
        <div className="rounded-lg bg-surface-2 px-3 py-2 text-[11px] text-fg-subtle">{t('dialogs.tags.note')}</div>
      </div>
      {dialogNode}
    </Modal>
  )
}
