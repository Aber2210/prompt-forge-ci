import { useEffect, useMemo, useRef, useState } from 'react'
import { FlaskConical, Copy, Pencil } from 'lucide-react'
import type { Prompt } from '../lib/types.ts'
import { copyText, formatMessagesText } from '../lib/utils.ts'

import { listRunPresets, saveRunPreset, deleteRunPreset, recordUsage, type RunPreset } from '../lib/actions.ts'

import { collectRunFields, mergeRunValues, missingRequired, renderRun, type RunValues } from '../lib/run.ts'
import { resolveIncludes, resolveLookup, type IncludeLookup } from '../lib/compose.ts'

import { useI18n } from '../hooks/useI18n.ts'
import { Button, Input, Label, Modal, Select } from './ui.tsx'
import { useUI } from '../store.ts'

// 设置页的两个重面板只在切到对应标签时加载，避免拖进首屏主包

/* ---------- 变量试跑工作台 ---------- */
export function RunDialog({ allPrompts }: { allPrompts?: Prompt[] }) {
  const { t } = useI18n()
  const prompt = useUI((s) => s.runPrompt)
  const setRunPrompt = useUI((s) => s.setRunPrompt)
  const setEditing = useUI((s) => s.setEditing)
  const toast = useUI((s) => s.toast)
  const [values, setValues] = useState<RunValues>({})
  const [presets, setPresets] = useState<RunPreset[]>([])
  const [presetSel, setPresetSel] = useState('')
  const [presetName, setPresetName] = useState('')

  // include 查找器：ID 精确 > 标题 active 优先 > 确定性排序；过滤回收站
  // 预建 id/title 索引，避免解析每个 [[include]] 都全量过滤全部提示词
  const ambiguousSet = useRef(new Set<string>())
  const lookupIndex = useMemo(() => {
    const byId = new Map<string, Prompt>()
    const byTitle = new Map<string, Prompt[]>()
    for (const p of allPrompts ?? []) {
      if (p.status === 'trashed') continue
      byId.set(p.id, p)
      const arr = byTitle.get(p.title)
      if (arr) arr.push(p)
      else byTitle.set(p.title, [p])
    }
    return { byId, byTitle }
  }, [allPrompts])
  const lookup: IncludeLookup = useMemo(
    () => (ref: string) => {
      const hit = lookupIndex.byId.get(ref)
      if (hit) return hit
      const list = lookupIndex.byTitle.get(ref)
      if (!list?.length) return null
      const { source, ambiguous } = resolveLookup(list, ref)
      if (ambiguous.length) ambiguousSet.current.add(ref)
      return source
    },
    [lookupIndex],
  )

  // 先展开 include，再同时返回 ambiguousRefs（同一次计算产出，不再跨 useMemo 读 ref 形成隐式依赖）
  const { composed, ambiguousRefs } = useMemo(() => {
    ambiguousSet.current.clear()
    const c = prompt ? resolveIncludes(prompt, lookup) : null
    return { composed: c, ambiguousRefs: [...ambiguousSet.current] }
  }, [prompt, lookup])

  const fields = useMemo(() => (composed ? collectRunFields(composed) : []), [composed])
  const result = useMemo(() => (composed ? renderRun(composed, values) : null), [composed, values])
  const missing = useMemo(() => missingRequired(fields, values), [fields, values])

  // 打开/切换目标时载入默认值与预设
  useEffect(() => {
    if (!prompt) return
    setValues(mergeRunValues(collectRunFields(prompt)))
    setPresetSel('')
    setPresetName('')
    void listRunPresets(prompt.id).then(setPresets)
  }, [prompt])

  const close = () => setRunPrompt(null)

  const doCopy = async (kind: 'text' | 'negative' | 'messages') => {
    if (!prompt || !result) return
    if (missing.length) toast(t('run.missingRequiredToast', { count: missing.length }), 'info')
    let s = result.text
    if (kind === 'negative') s = result.negative
    if (kind === 'messages') s = formatMessagesText(result.messages)
    const ok = await copyText(s)
    if (ok) {
      if (kind === 'text') void recordUsage(prompt.id)
      toast(t('ui.copied'))
    } else {
      toast(t('run.copyFailedManual'), 'error')
    }
  }

  const doSavePreset = async () => {
    if (!prompt || !presetName.trim()) {
      toast(t('run.needPresetName'), 'info')
      return
    }
    const next = await saveRunPreset(prompt.id, presetName, values)
    setPresets(next)
    setPresetSel(presetName.trim())
    setPresetName('')
    toast(t('run.presetSaved'))
  }

  const doDeletePreset = async () => {
    if (!prompt || !presetSel) return
    const next = await deleteRunPreset(prompt.id, presetSel)
    setPresets(next)
    setPresetSel('')
    toast(t('run.presetDeleted'))
  }

  return (
    <Modal
      open={!!prompt}
      onClose={close}
      title={
        <span className="inline-flex items-center gap-1.5">
          <FlaskConical size={14} /> {prompt ? t('run.titleWith', { title: prompt.title }) : t('run.title')}
        </span>
      }
      width="max-w-2xl"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('ui.close')}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              const id = prompt?.id
              close()
              if (id) setEditing(id)
            }}
          >
            <Pencil size={13} /> {t('ui.edit')}
          </Button>
          {result?.negative ? (
            <Button onClick={() => void doCopy('negative')}>
              <Copy size={13} /> {t('run.copyNegative')}
            </Button>
          ) : null}
          {result?.messages.length ? (
            <Button onClick={() => void doCopy('messages')}>
              <Copy size={13} /> {t('run.copyMessages')}
            </Button>
          ) : null}
          <Button variant="primary" onClick={() => void doCopy('text')}>
            <Copy size={13} /> {t('run.copyText')}
          </Button>
        </>
      }
    >
      {prompt && (
        <div className="space-y-3">
          {/* 预设 */}
          {fields.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Label className="!text-[11.5px]">{t('run.presets')}</Label>
              <Select
                value={presetSel}
                onChange={(e) => {
                  const v = e.target.value
                  setPresetSel(v)
                  const p = presets.find((x) => x.name === v)
                  if (p) setValues(mergeRunValues(collectRunFields(prompt), p.values))
                }}
                className="h-8 w-36 text-[12px]"
              >
                <option value="">{t('run.noPreset')}</option>
                {presets.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}
                  </option>
                ))}
              </Select>
              <Input
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                placeholder={t('run.newPresetPlaceholder')}
                className="h-8 w-28 text-[12px]"
              />
              <Button size="sm" onClick={() => void doSavePreset()}>
                {t('run.saveValues')}
              </Button>
              {presetSel && (
                <Button size="sm" variant="ghost" onClick={() => void doDeletePreset()}>
                  {t('run.deletePreset')}
                </Button>
              )}
            </div>
          )}

          {/* 变量填值 */}
          {fields.length > 0 ? (
            <div className="grid grid-cols-2 gap-x-3 gap-y-2">
              {fields.map((f) => (
                <div key={f.name}>
                  <Label>
                    {f.label}
                    {f.required && <span className="ml-1 text-danger">*</span>}
                    {f.label !== f.name && <span className="ml-1 font-mono text-[10px] text-fg-subtle">{f.name}</span>}
                  </Label>
                  <Input
                    value={values[f.name] ?? ''}
                    onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                    placeholder={t('run.valuePlaceholder')}
                    className="h-8"
                  />
                </div>
              ))}
            </div>
          ) : (
            <div className="text-[12px] text-fg-subtle">{t('run.noVariables')}</div>
          )}

          {/* 状态提示 */}
          {missing.length > 0 || result?.unfilled.length ? (
            <div className="space-y-0.5 text-[11px]">
              {missing.length > 0 && (
                <div className="text-danger">{t('run.missing', { names: missing.join(t('common.listSep')) })}</div>
              )}
              {result?.unfilled.length ? (
                <div className="text-warn">
                  {t('run.unfilled', { names: result.unfilled.join(t('common.listSep')) })}
                </div>
              ) : null}
            </div>
          ) : fields.length > 0 ? (
            <div className="text-[11px] text-ok">{t('run.allFilled')}</div>
          ) : null}

          {/* include 状态 */}
          {composed &&
            (composed.missing.length > 0 ||
              composed.circular.length > 0 ||
              composed.depthExceeded.length > 0 ||
              ambiguousRefs.length > 0) && (
              <div className="space-y-0.5 text-[11px]">
                {composed.missing.length > 0 && (
                  <div className="text-danger">
                    {t('run.missingIncludes', { names: composed.missing.join(t('common.listSep')) })}
                  </div>
                )}
                {composed.circular.length > 0 && (
                  <div className="text-warn">
                    {t('run.circular', { names: composed.circular.join(t('common.listSep')) })}
                  </div>
                )}
                {composed.depthExceeded.length > 0 && (
                  <div className="text-warn">
                    {t('run.depthExceeded', { names: composed.depthExceeded.join(t('common.listSep')) })}
                  </div>
                )}
                {ambiguousRefs.length > 0 && (
                  <div className="text-warn">
                    {t('run.ambiguous', { names: ambiguousRefs.join(t('common.listSep')) })}
                  </div>
                )}
              </div>
            )}

          {/* 渲染结果 */}
          <div>
            <Label>{t('ui.rendered')}</Label>
            <pre className="mt-1 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-2 p-2.5 text-[11px] leading-relaxed text-fg-muted">
              {result?.text}
            </pre>
          </div>
          {result?.negative ? (
            <div>
              <Label>{t('ui.negativePrompt')}</Label>
              <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-2 p-2.5 text-[11px] leading-relaxed text-fg-muted">
                {result.negative}
              </pre>
            </div>
          ) : null}
          {result?.messages.length ? (
            <div>
              <Label>{t('run.messages')}</Label>
              <div className="mt-1 max-h-52 space-y-1 overflow-auto">
                {result.messages.map((m, i) => (
                  <div key={i} className="rounded-lg border border-border px-2.5 py-1.5">
                    <div className="text-[10px] uppercase text-fg-subtle">{m.role}</div>
                    <div className="whitespace-pre-wrap break-words text-[11px] text-fg-muted">{m.content}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  )
}
