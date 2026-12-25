import { useEffect, useState } from 'react'

import type { Group, Prompt, PromptType } from '../lib/types.ts'

import { applyBatchEdit } from '../lib/actions.ts'

import { batchStatusLabel, planBatchEdit, type BatchEditForm } from '../lib/batch.ts'

import { KNOWN_TYPES } from '../lib/search.ts'
import { promptTypeLabel } from '../lib/prompt-meta.ts'
import { useI18n } from '../hooks/useI18n.ts'
import { Button, Input, Label, Modal, Select } from './ui.tsx'
import { useUI } from '../store.ts'

// 设置页的两个重面板只在切到对应标签时加载，避免拖进首屏主包

/* ---------- 批量编辑工作台 ---------- */
export function BatchEditDialog({
  open,
  onClose,
  ids,
  groups,
  onDone,
}: {
  open: boolean
  onClose: () => void
  ids: string[]
  groups: Group[]
  onDone: () => void
}) {
  const { t } = useI18n()
  const toast = useUI((s) => s.toast)
  const [status, setStatus] = useState<'keep' | Prompt['status']>('keep')
  const [fav, setFav] = useState<'keep' | '1' | '0'>('keep')
  const [pin, setPin] = useState<'keep' | '1' | '0'>('keep')
  const [type, setType] = useState<'keep' | PromptType>('keep')
  const [modelMode, setModelMode] = useState<'keep' | 'set' | 'clear'>('keep')
  const [modelVal, setModelVal] = useState('')
  const [group, setGroup] = useState<string>('keep')
  const [tagAdd, setTagAdd] = useState('')
  const [tagRm, setTagRm] = useState('')
  const [busy, setBusy] = useState(false)

  // 打开时重置表单，避免上次残留状态直接套到新的选择集上
  useEffect(() => {
    if (!open) return
    setStatus('keep')
    setFav('keep')
    setPin('keep')
    setType('keep')
    setModelMode('keep')
    setModelVal('')
    setGroup('keep')
    setTagAdd('')
    setTagRm('')
  }, [open])

  const form: BatchEditForm = {
    status: status === 'keep' ? { mode: 'keep' } : { mode: 'set', value: status },
    favorite: fav === 'keep' ? { mode: 'keep' } : { mode: 'set', value: fav === '1' ? 1 : 0 },
    pinned: pin === 'keep' ? { mode: 'keep' } : { mode: 'set', value: pin === '1' ? 1 : 0 },
    type: type === 'keep' ? { mode: 'keep' } : { mode: 'set', value: type },
    // 选了「设为」但值为空 → 退回不修改，避免把模型写成空串语义不清
    model:
      modelMode === 'keep'
        ? { mode: 'keep' }
        : modelMode === 'clear'
          ? { mode: 'clear' }
          : modelVal.trim()
            ? { mode: 'set', value: modelVal.trim() }
            : { mode: 'keep' },
    groupId: group === 'keep' ? { mode: 'keep' } : { mode: 'set', value: group === '__none__' ? null : group },
    tagsAdd: tagAdd
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean),
    tagsRemove: tagRm
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean),
  }
  const groupLabel = (id: string | null) => {
    if (id === null) return t('ui.ungrouped')
    return groups.find((x) => x.id === id)?.name ?? id
  }
  const { ops, isEmpty } = planBatchEdit(form, { typeLabel: promptTypeLabel, groupLabel })

  const doApply = async () => {
    if (isEmpty || !ids.length) return
    setBusy(true)
    try {
      const n = await applyBatchEdit(ids, form)
      if (!n) {
        toast(t('batch.nothingToChange'), 'info')
        return
      }
      onDone()
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('batch.title', { count: ids.length })}
      width="max-w-lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" disabled={isEmpty || busy || !ids.length} onClick={() => void doApply()}>
            {t('batch.apply', { count: ids.length })}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-x-3 gap-y-2.5">
          <div>
            <Label>{t('ui.status')}</Label>
            <Select
              value={status}
              onChange={(e) => setStatus(e.target.value as 'keep' | Prompt['status'])}
              className="w-full"
            >
              <option value="keep">{t('batch.keep')}</option>
              <option value="active">{batchStatusLabel('active')}</option>
              <option value="archived">{batchStatusLabel('archived')}</option>
              <option value="trashed">{batchStatusLabel('trashed')}</option>
            </Select>
          </div>
          <div>
            <Label>{t('ui.type')}</Label>
            <Select value={type} onChange={(e) => setType(e.target.value as 'keep' | PromptType)} className="w-full">
              <option value="keep">{t('batch.keep')}</option>
              {KNOWN_TYPES.map((tp) => (
                <option key={tp} value={tp}>
                  {promptTypeLabel(tp)}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label>{t('ui.favorite')}</Label>
            <Select value={fav} onChange={(e) => setFav(e.target.value as 'keep' | '1' | '0')} className="w-full">
              <option value="keep">{t('batch.keep')}</option>
              <option value="1">{t('batch.setFavorite')}</option>
              <option value="0">{t('ui.unfavorite')}</option>
            </Select>
          </div>
          <div>
            <Label>{t('ui.pin')}</Label>
            <Select value={pin} onChange={(e) => setPin(e.target.value as 'keep' | '1' | '0')} className="w-full">
              <option value="keep">{t('batch.keep')}</option>
              <option value="1">{t('ui.pin')}</option>
              <option value="0">{t('ui.unpin')}</option>
            </Select>
          </div>
          <div>
            <Label>{t('ui.model')}</Label>
            <div className="flex gap-1.5">
              <Select
                value={modelMode}
                onChange={(e) => setModelMode(e.target.value as 'keep' | 'set' | 'clear')}
                className="w-24"
              >
                <option value="keep">{t('batch.keep')}</option>
                <option value="set">{t('batch.set')}</option>
                <option value="clear">{t('batch.clear')}</option>
              </Select>
              <Input
                value={modelVal}
                onChange={(e) => setModelVal(e.target.value)}
                disabled={modelMode !== 'set'}
                placeholder={modelMode === 'set' ? t('batch.modelPlaceholder') : '—'}
                className="h-8 flex-1"
              />
            </div>
          </div>
          <div>
            <Label>{t('ui.group')}</Label>
            <Select value={group} onChange={(e) => setGroup(e.target.value)} className="w-full">
              <option value="keep">{t('batch.keep')}</option>
              <option value="__none__">{t('batch.moveToUngrouped')}</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label>{t('batch.tagsAddLabel')}</Label>
            <Input
              value={tagAdd}
              onChange={(e) => setTagAdd(e.target.value)}
              placeholder={t('batch.tagsAddPlaceholder')}
              className="h-8"
            />
          </div>
          <div>
            <Label>{t('batch.tagsRemoveLabel')}</Label>
            <Input
              value={tagRm}
              onChange={(e) => setTagRm(e.target.value)}
              placeholder={t('batch.tagsRemovePlaceholder')}
              className="h-8"
            />
          </div>
        </div>

        <div className="rounded-lg bg-surface-2 p-2.5 text-[11.5px]">
          <div className="mb-1 font-medium text-fg-muted">{t('batch.previewTitle')}</div>
          {isEmpty ? (
            <div className="text-fg-subtle">{t('batch.previewEmpty')}</div>
          ) : (
            <ul className="space-y-0.5 text-fg-muted">
              {ops.map((op, i) => (
                <li key={i}>
                  {op.kind === 'field' && (
                    <span>
                      {op.label} → {op.detail}
                    </span>
                  )}
                  {op.kind === 'tagsAdd' && (
                    <span>{t('batch.previewTagsAdd', { tags: op.tags.join(t('common.listSep')) })}</span>
                  )}
                  {op.kind === 'tagsRemove' && (
                    <span>{t('batch.previewTagsRemove', { tags: op.tags.join(t('common.listSep')) })}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className="mt-1.5 text-fg-subtle">{t('batch.footNote', { count: ids.length })}</div>
        </div>
      </div>
    </Modal>
  )
}
