import { useState } from 'react'
import { ChevronDown, ChevronRight, Plus, X } from 'lucide-react'
import {
  beginRename,
  cancelRename,
  commitRename,
  editRename,
  nextParamKey,
  type RenameSession,
} from '../../lib/editorlogic.ts'
import { useI18n } from '../../hooks/useI18n.ts'
import { Button, IconButton, Input } from '../ui.tsx'

interface ParamsEditorProps {
  value: Record<string, string | number>
  onChange: (v: Record<string, string | number>) => void
  hint?: string
}

/** 生成参数编辑：自由增减参数、就地改名（防碰撞）、删除 */
export function ParamsEditor({ value, onChange, hint }: ParamsEditorProps) {
  const { t } = useI18n()
  const entries = Object.entries(value)
  const [show, setShow] = useState(entries.length > 0)
  const [session, setSession] = useState<RenameSession>({ editingKey: null, draft: '' })

  const handleKeyCommit = (k: string) => {
    const result = commitRename({ editingKey: k, draft: session.draft }, value)
    if (result.ok) onChange(result.map)
    setSession(result.session)
  }

  return (
    <div>
      <button
        onClick={() => setShow(!show)}
        className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-fg-subtle hover:text-fg"
      >
        {show ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {t('editor.params.title')}
      </button>
      {hint && (
        <div className="mt-1 text-[11px] leading-relaxed text-fg-subtle">
          {t('editor.params.commonPrefix')}
          <span className="font-mono">{hint}</span>
          {t('editor.params.hintNote')}
        </div>
      )}
      {show && (
        <div className="mt-1.5 space-y-1.5 rounded-xl border border-border p-2.5">
          {entries.map(([k, v], i) => (
            <div key={i} className="flex items-center gap-2">
              <Input
                value={session.editingKey === k ? session.draft : k}
                onFocus={() => {
                  if (session.editingKey !== k) setSession(beginRename(k))
                }}
                onChange={(e) => setSession(editRename(session, e.target.value))}
                onBlur={() => handleKeyCommit(k)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleKeyCommit(k)
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setSession(cancelRename())
                  }
                }}
                className="h-7 w-1/3 text-[12px]"
                placeholder={t('editor.params.namePlaceholder')}
              />
              <Input
                value={String(v)}
                onChange={(e) => onChange({ ...value, [k]: e.target.value })}
                className="h-7 flex-1 text-[12px]"
                placeholder={t('editor.params.valuePlaceholder')}
              />
              <IconButton
                className="h-7 w-7"
                title={t('editor.params.deleteTitle')}
                onClick={() => {
                  const n = { ...value }
                  delete n[k]
                  onChange(n)
                }}
              >
                <X size={13} />
              </IconButton>
            </div>
          ))}
          <Button size="xs" variant="subtle" onClick={() => onChange({ ...value, [nextParamKey(value)]: '' })}>
            <Plus size={12} /> {t('editor.params.add')}
          </Button>
        </div>
      )}
    </div>
  )
}
