import { useEffect, useMemo, useRef, useState } from 'react'
import {
  X,
  Star,
  Pin,
  Copy,
  Trash2,
  Archive,
  Eye,
  Code2,
  Plus,
  History,
  Save,
  Wand2,
  Braces,
  FlaskConical,
  Clapperboard,
} from 'lucide-react'
import type { Group, Prompt, PromptMessage, PromptType, Source, Tag } from '../lib/types.ts'
import { PROMPT_TYPES, TYPE_MAP, paramHint, promptTypeLabel } from '../lib/prompt-meta.ts'
import { AgentPipelineEditor } from './PipelineEditor.tsx'
import { ensureProjectForPrompt } from '../lib/studio.ts'
import {
  cn,
  copyText,
  formatDate,
  promptCopyText,
  renderPrompt,
  isDraftDirty,
  DIRTY_FIELDS,
  DIRTY_JSON_FIELDS,
} from '../lib/utils.ts'
import {
  collectDraftVariables,
  countVariableOccurrences,
  flushPolicy,
  mergeVariables,
  pickEditablePatch,
} from '../lib/editorlogic.ts'
import { renderMarkdown } from '../lib/markdown.ts'
import {
  Badge,
  Button,
  Drawer,
  IconButton,
  Input,
  Label,
  Select,
  StarRating,
  Tabs,
  Textarea,
  useConfirm,
} from './ui.tsx'
import { matchesAction } from '../lib/shortcuts.ts'
import { relatedPrompts } from '../lib/related.ts'
import { useI18n } from '../hooks/useI18n.ts'
import { useUI } from '../store.ts'
import {
  deleteForever,
  duplicatePrompt,
  recordUsage,
  saveVersionSnapshot,
  setStatus,
  toggleFlag,
  updatePrompt,
  createPrompt,
} from '../lib/actions.ts'
import { ParamsEditor } from './editor/ParamsEditor.tsx'
import { VersionHistory } from './editor/VersionHistory.tsx'

interface Props {
  prompt: Prompt | null
  groups: Group[]
  tags: Tag[]
  sources: Source[]
  creating: boolean
  /** 全库条目，用于「相似条目」推荐；缺省时跳过推荐 */
  allPrompts?: Prompt[]
  onClose: () => void
}

const EMPTY: Partial<Prompt> = { title: '', content: '', type: 'text', tags: [] }

interface DraftSession {
  /** 当前会话对应的 prop 目标标识（'__new__' 或 prompt.id） */
  propKey: string | null
  /** 已落库的行 id（新建首次 create 后回填），同会话后续写一律 update 该行 */
  id: string | null
  /** 已保存基线，用于脏判定与队列任务合并 */
  baseline: Partial<Prompt>
  creating: boolean
  /** 用户显式选择「丢弃」后置 true：后续未执行写任务跳过，在途 create 落库后立即补偿删除（DEV-02） */
  cancelled?: boolean
}

/** 防抖值：值稳定 ms 毫秒后才更新，用于给昂贵的派生计算（如全库相似条目）节流 */
function useDebouncedValue<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return debounced
}

export function PromptEditor({ prompt, groups, tags, sources, creating, allPrompts, onClose }: Props) {
  const { t } = useI18n()
  const [draft, setDraft] = useState<Prompt | null>(() =>
    prompt ? { ...prompt } : creating ? ({ ...EMPTY } as Prompt) : null,
  )
  const [tab, setTab] = useState<'edit' | 'vars' | 'history' | 'info'>('edit')
  const [preview, setPreview] = useState(false)
  const [previewHtml, setPreviewHtml] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [saved, setSaved] = useState(false)
  const toast = useUI((s) => s.toast)
  const setEditing = useUI((s) => s.setEditing)
  const { confirm, choose, node: confirmNode } = useConfirm()

  const [previewError, setPreviewError] = useState('')
  // 编辑会话：同一草稿从创建到首次落库共享同一个 session 对象；写队列里的任务各自持有其会话引用，
  // 切换条目后旧会话的排队写仍落到旧行（或旧会话首次 create 回填的同一 id），绝不串到新草稿上。
  const sessionRef = useRef<DraftSession>(
    creating
      ? { propKey: '__new__', id: null, baseline: EMPTY, creating: true }
      : { propKey: prompt?.id ?? null, id: prompt?.id ?? null, baseline: prompt ?? EMPTY, creating: false },
  )
  // 已通过 requestClose 显式保存/丢弃时置 true，避免卸载 cleanup 再次落库（尤其丢弃新建草稿）
  const skipUnmountFlushRef = useRef(false)
  const closingRef = useRef(false)
  const mountedRef = useRef(true)
  const writeChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const dirty = useMemo(() => {
    if (!draft) return false
    // 与「本会话已保存基线」比较，覆盖 negative/tags/params/notes 等所有字段
    return isDraftDirty(draft, sessionRef.current.baseline, [...DIRTY_FIELDS], [...DIRTY_JSON_FIELDS])
  }, [draft])

  // 卸载 cleanup / 队列任务只能读取最新一次渲染的值：每轮渲染同步更新 ref
  const liveRef = useRef<{ dirty: boolean; draft: Prompt | null; creating: boolean }>({
    dirty,
    draft,
    creating,
  })
  liveRef.current = { dirty, draft, creating }

  const reportError = (e: unknown) => {
    toast((e as Error)?.message || t('common.saveFailed'), 'error')
  }

  const markSavedBadge = () => {
    if (!mountedRef.current) return
    setSaved(true)
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    savedTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setSaved(false)
    }, 1500)
  }

  // 串行写队列 + 会话基线仲裁：所有写任务依次执行，落库前重算「该快照相对会话基线是否仍脏」。
  // - 已被前序写保存的快照自动合并跳过（不重复写库）；
  // - 新建草稿会话 create 成功即回填 session.id，后续排队写自动转为 update 同一行（绝不二次 create）；
  // - 任何异常都在任务内捕获并 toast，返回 boolean，绝不产生 unhandledrejection（M-037/038/039/040）。
  const enqueueDraftWrite = (session: DraftSession, snap: Prompt): Promise<boolean> => {
    const run = async (): Promise<boolean> => {
      try {
        if (session.cancelled) return false
        if (!isDraftDirty(snap, session.baseline, [...DIRTY_FIELDS], [...DIRTY_JSON_FIELDS])) return true
        if (!session.id) {
          const p = await createPrompt(snap)
          // DEV-02：create 在途期间用户已选择「丢弃」——不进入编辑态回填，立即补偿删除刚落库的行
          if (session.cancelled) {
            try {
              await deleteForever([p.id])
            } catch {
              // 尽力补偿删除，不让补偿异常中断串行队列
            }
            return false
          }
          session.id = p.id
          session.baseline = p
          if (mountedRef.current && sessionRef.current === session) {
            session.propKey = p.id
            session.creating = false
            // 保留 await 期间的新输入，仅补上新行 id；父级 editingId 切到 p.id 后 effect 识别同会话不重置草稿
            setDraft((cur) => (cur ? { ...cur, id: p.id } : { ...p }))
            markSavedBadge()
            toast(t('editor.created'))
            setEditing(p.id)
          }
        } else {
          const rowId = session.id
          // 白名单过滤：只传可编辑字段，防止 stale draft 覆盖 favorite/pinned/status/usageCount
          await updatePrompt(rowId, pickEditablePatch(snap) as Partial<Prompt>)
          session.baseline = snap
          if (mountedRef.current && sessionRef.current === session) {
            setDraft((cur) => (cur ? { ...cur } : cur))
            markSavedBadge()
          }
        }
        return true
      } catch (e) {
        reportError(e)
        return false
      }
    }
    const next = writeChainRef.current.then(run, run)
    writeChainRef.current = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  // 最新 prompt / 写队列经 ref 读取：只在目标条目切换时重置会话，不因保存后 prompt 对象引用刷新或 draft 输入而重跑
  const promptPropRef = useRef(prompt)
  promptPropRef.current = prompt
  const enqueueDraftWriteRef = useRef(enqueueDraftWrite)
  enqueueDraftWriteRef.current = enqueueDraftWrite

  // 切换/新建条目：旧会话若仍脏则经串行队列 flush（与在途写串行、按旧会话落库），再加载新条目草稿。
  useEffect(() => {
    const curSession = sessionRef.current
    const pNow = promptPropRef.current
    const targetKey = creating ? '__new__' : (prompt?.id ?? null)
    if (targetKey === curSession.propKey && (targetKey !== null || liveRef.current.draft === null)) return
    // 新建保存后 setEditing 触发短暂 prompt=null 过渡：会话已晋升新行 id，不清空正在编辑的草稿
    if (!creating && !pNow && curSession.propKey !== '__new__' && curSession.propKey !== null && curSession.id) {
      curSession.creating = false
      return
    }
    const outgoing = liveRef.current.draft
    if (outgoing) void enqueueDraftWriteRef.current(curSession, outgoing)
    const nextSession: DraftSession = {
      propKey: targetKey,
      id: pNow?.id ?? null,
      baseline: pNow ? pNow : EMPTY,
      creating,
    }
    sessionRef.current = nextSession
    const next = pNow ? { ...pNow } : creating ? ({ ...EMPTY } as Prompt) : null
    setDraft(next)
    setTab('edit')
    setPreview(false)
    // 依赖仅随条目切换/新建触发；draft 由 liveRef 读取最新值，pNow/enqueueDraftWrite 由 ref 读取
  }, [prompt?.id, creating])

  // 预览按需渲染：marked + DOMPurify 是懒加载的，且输出已经过消毒；失败必须复位 loading 并提示（M-038）
  useEffect(() => {
    if (!preview) {
      setPreviewHtml('')
      setPreviewError('')
      setPreviewLoading(false)
      return
    }
    let cancelled = false
    setPreviewLoading(true)
    setPreviewError('')
    void renderMarkdown(draft?.content ?? '')
      .then((html) => {
        if (cancelled) return
        setPreviewHtml(html)
        setPreviewLoading(false)
      })
      .catch((e: unknown) => {
        if (cancelled) return
        setPreviewHtml('')
        setPreviewError((e as Error)?.message || String(e))
        setPreviewLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [preview, draft?.content])

  // 统一保存入口：永不 reject；成功返回 true，失败 toast 后返回 false。
  // 不在此处用 savingRef 直接丢弃请求——交给串行队列按会话基线合并，避免在途期间新输入被静默丢弃。
  const save = async (): Promise<boolean> => {
    const session = sessionRef.current
    const snap = liveRef.current.draft
    if (!snap) return true
    if (!isDraftDirty(snap, session.baseline, [...DIRTY_FIELDS], [...DIRTY_JSON_FIELDS])) return true
    return enqueueDraftWrite(session, snap)
  }

  const saveRef = useRef(save)
  saveRef.current = save

  // DEV-01：关闭前排空保存——requestClose 的 await save 期间用户可能继续输入，
  // 只要最新草稿相对已保存基线仍脏就继续排入同一串行写链，直到干净且队列排空后再关闭。
  const flushForClose = async (session: DraftSession): Promise<boolean> => {
    for (let round = 0; round < 25; round++) {
      const snap = liveRef.current.draft
      if (!snap || session.cancelled) return true
      if (isDraftDirty(snap, session.baseline, [...DIRTY_FIELDS], [...DIRTY_JSON_FIELDS])) {
        const ok = await enqueueDraftWrite(session, snap)
        if (!ok) return false
      }
      await writeChainRef.current.catch(() => undefined)
      const after = liveRef.current.draft
      if (!after || session.cancelled) return true
      if (!isDraftDirty(after, session.baseline, [...DIRTY_FIELDS], [...DIRTY_JSON_FIELDS])) return true
    }
    const lastSnap = liveRef.current.draft
    if (!lastSnap || session.cancelled) return true
    return enqueueDraftWrite(session, lastSnap)
  }

  // 卸载兜底 flush：requestClose 显式保存/丢弃已置 skip；「在工作室中打开」等直接卸载路径
  // 同样入队串行链（即便上一轮保存仍在 await 也不跳过，排在它之后把最新 draft 落库，M-040）。
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
      if (skipUnmountFlushRef.current) return
      const session = sessionRef.current
      const s = liveRef.current.draft
      if (!s) return
      void enqueueDraftWriteRef.current(session, s).catch(() => undefined)
    }
  }, [])

  // 自动保存：1.4s 防抖 + 5s 最长等待。
  const dirtySinceRef = useRef<number | null>(null)
  useEffect(() => {
    // 新建草稿（creating）不参与自动保存——「首次保存才落库、取消不留垃圾条目」的承诺
    if (!dirty || !draft || creating) {
      dirtySinceRef.current = null
      return
    }
    if (dirtySinceRef.current == null) dirtySinceRef.current = Date.now()
    // 与 check-editor 断言的纯函数同一实现，避免生产逻辑与测试逻辑漂移（T-02）
    const decision = flushPolicy({ dirty: true, dirtySince: dirtySinceRef.current }, Date.now())
    const delay = decision.shouldSave ? 0 : decision.delay
    const timer = setTimeout(() => {
      dirtySinceRef.current = null
      void saveRef.current().catch(() => undefined)
    }, delay)
    return () => clearTimeout(timer)
  }, [draft, dirty, creating])

  // 页面刷新/关闭前拦截，避免浏览器直接卸载丢掉未保存内容
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      if (!dirty) return
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [dirty])

  /** 关闭抽屉：编辑态有未保存内容先 flush 落库（保存失败留在编辑器内提示，不丢现场）；新建草稿问「保存 / 丢弃」 */
  const requestClose = () => {
    if (closingRef.current) return
    if (!dirty || !draft) {
      // 不设 skip：交给卸载对账任务在执行时比会话基线；无变化是零写库 no-op，
      // 若存在更早的在途保存则能把「在途期间改回基线」的最终内容对账回草稿
      onClose()
      return
    }
    if (creating) {
      choose(
        t('editor.unsavedNewConfirm'),
        [
          { label: t('ui.save'), value: 'save', variant: 'primary' },
          { label: t('editor.discard'), value: 'discard', variant: 'ghost' },
        ],
        (v) => {
          if (v === 'save') {
            if (closingRef.current) return
            closingRef.current = true
            void (async () => {
              try {
                const ok = await flushForClose(sessionRef.current)
                if (!ok) {
                  closingRef.current = false
                  return
                }
                skipUnmountFlushRef.current = true
                onClose()
              } catch (e) {
                closingRef.current = false
                reportError(e)
              }
            })()
          } else if (v === 'discard') {
            // DEV-02：标记会话作废，在途 create 完成后会自行补偿删除，未执行的排队写不再落库
            sessionRef.current.cancelled = true
            skipUnmountFlushRef.current = true
            onClose()
          }
        },
      )
      return
    }
    closingRef.current = true
    void (async () => {
      try {
        const ok = await flushForClose(sessionRef.current)
        if (!ok) {
          closingRef.current = false
          return
        }
        skipUnmountFlushRef.current = true
        onClose()
      } catch (e) {
        closingRef.current = false
        reportError(e)
      }
    })()
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 编辑器内保存不做 inField 判定（正文就是字段）；精确匹配防 Shift+Ctrl+S 误触发
      if (matchesAction(e, 'saveEditor', useUI.getState().shortcutBindings)) {
        e.preventDefault()
        void saveRef.current().catch(() => undefined)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // 相似条目：全库 O(N·分词) 重算较贵，仅在「信息」页可见且草稿稳定(400ms)后才算，
  // 避免正文每次按键触发全库分词。用 useMemo 避免 info 页打开时每次重渲染都跑一遍。
  // 注意必须放在 `if (!draft) return null` 之前——否则 draft 空/非空两条渲染路径的 hook 数量
  // 不一致，违反 Hooks 规则（Rendered more hooks than during the previous render）。
  const debouncedDraft = useDebouncedValue(draft, 400)
  const related = useMemo(() => {
    if (tab !== 'info' || creating || !debouncedDraft || !allPrompts || allPrompts.length <= 1) return []
    return relatedPrompts(debouncedDraft, allPrompts, 5)
  }, [tab, creating, debouncedDraft, allPrompts])

  // 渲染变量替换与变量提取只随草稿正文/变量/消息变化，任意字段输入不重扫全文
  const rendered = useMemo(
    () => renderPrompt(draft?.content ?? '', draft?.variables ?? []),
    [draft?.content, draft?.variables],
  )
  const draftHasValue = draft !== null
  const draftContentText = draft?.content ?? ''
  const draftMessagesArr = draft?.messages
  const draftNegativeText = draft?.negative
  const detected = useMemo(
    () => (draftHasValue ? collectDraftVariables(draftContentText, draftMessagesArr, draftNegativeText) : []),
    [draftHasValue, draftContentText, draftMessagesArr, draftNegativeText],
  )

  if (!draft) return null

  const set = <K extends keyof Prompt>(k: K, v: Prompt[K]) => setDraft((d) => (d ? { ...d, [k]: v } : d))
  const meta = TYPE_MAP[draft.type] ?? TYPE_MAP.text

  return (
    <>
      <Drawer open onClose={requestClose} label={t('editor.drawerLabel')}>
        {/* 头部 */}
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          <span
            className="rounded px-1.5 py-0.5 text-[11px] font-medium"
            style={{ background: `${meta.color}22`, color: meta.color }}
          >
            {promptTypeLabel(draft.type)}
          </span>
          <span className={cn('text-[12px]', dirty ? 'text-warn' : 'text-fg-subtle')}>
            {dirty
              ? t('editor.unsaved')
              : saved
                ? t('common.saved')
                : prompt
                  ? t('editor.updatedAt', { date: formatDate(prompt.updatedAt) })
                  : ''}
          </span>
          <div className="ml-auto flex items-center gap-1">
            {!creating && (
              <>
                <IconButton
                  title={t('ui.favorite')}
                  onClick={() => void toggleFlag(draft.id, 'favorite').catch(reportError)}
                >
                  <Star
                    size={15}
                    className={prompt?.favorite ? 'text-warn' : ''}
                    fill={prompt?.favorite ? 'currentColor' : 'none'}
                  />
                </IconButton>
                <IconButton title={t('ui.pin')} onClick={() => void toggleFlag(draft.id, 'pinned').catch(reportError)}>
                  <Pin size={15} className={prompt?.pinned ? 'text-accent' : ''} />
                </IconButton>
                <IconButton title={t('editor.tryRunTitle')} onClick={() => useUI.getState().setRunPrompt(draft)}>
                  <FlaskConical size={15} />
                </IconButton>
                <IconButton
                  title={t('editor.copyContentTitle')}
                  onClick={async () => {
                    const ok = await copyText(promptCopyText(draft))
                    if (ok) {
                      void recordUsage(draft.id)
                      toast(t('ui.copied'))
                    } else {
                      toast(t('ui.copyFailed'), 'error')
                    }
                  }}
                >
                  <Copy size={15} />
                </IconButton>
                <IconButton
                  title={t('editor.snapshotTitle')}
                  onClick={() => {
                    void saveVersionSnapshot(draft, t('editor.snapshotNote'))
                      .then(() => toast(t('editor.snapshotSaved')))
                      .catch((e: unknown) =>
                        toast(t('editor.snapshotFailed', { msg: e instanceof Error ? e.message : String(e) }), 'error'),
                      )
                  }}
                >
                  <Save size={15} />
                </IconButton>
                <IconButton
                  title={prompt?.status === 'active' ? t('ui.archive') : t('ui.restore')}
                  onClick={() =>
                    void setStatus([draft.id], prompt?.status === 'active' ? 'archived' : 'active').catch(reportError)
                  }
                >
                  <Archive size={15} />
                </IconButton>
                <IconButton
                  title={prompt?.status === 'trashed' ? t('ui.deleteForever') : t('ui.delete')}
                  className="hover:text-danger"
                  onClick={() => {
                    if (prompt?.status === 'trashed') {
                      confirm(t('ui.deleteForeverConfirm'), () => {
                        void deleteForever([draft.id])
                          .then(() => {
                            skipUnmountFlushRef.current = true
                            onClose()
                          })
                          .catch(reportError)
                      })
                    } else {
                      confirm(t('editor.moveToTrashConfirm'), () => {
                        // N6 收口：先 flush dirty 草稿（保存）再移入回收站；保存失败给错误提示且不执行回收站状态修改（M-039）
                        void (async () => {
                          try {
                            const ok = await save()
                            if (!ok) return
                            await setStatus([draft.id], 'trashed')
                            skipUnmountFlushRef.current = true
                            onClose()
                          } catch (e) {
                            reportError(e)
                          }
                        })()
                      })
                    }
                  }}
                >
                  <Trash2 size={15} />
                </IconButton>
              </>
            )}
            <Button variant="primary" size="sm" onClick={() => void save().catch(() => undefined)} disabled={!dirty}>
              {t('ui.save')}
            </Button>
            <IconButton aria-label={t('ui.close')} title={t('ui.close')} onClick={requestClose}>
              <X size={16} />
            </IconButton>
          </div>
        </div>

        {/* 标题 */}
        <div className="border-b border-border px-4 py-3">
          <input
            value={draft.title}
            onChange={(e) => set('title', e.target.value)}
            placeholder={t('editor.titlePlaceholder')}
            className="w-full bg-transparent text-[17px] font-semibold outline-none placeholder:text-fg-subtle"
          />
          <input
            value={draft.description ?? ''}
            onChange={(e) => set('description', e.target.value)}
            placeholder={t('editor.descPlaceholder')}
            className="mt-1 w-full bg-transparent text-[12.5px] text-fg-muted outline-none placeholder:text-fg-subtle"
          />
        </div>

        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'edit', label: t('ui.edit') },
            {
              value: 'vars',
              label: detected.length > 0 ? t('editor.tab.varsCount', { count: detected.length }) : t('editor.tab.vars'),
            },
            {
              value: 'history',
              label: creating ? (
                t('editor.tab.history')
              ) : (
                <span className="inline-flex items-center gap-1">
                  <History size={12} /> {t('editor.tab.history')}
                </span>
              ),
            },
            { value: 'info', label: t('editor.tab.info') },
          ]}
        />

        <div className="flex-1 overflow-y-auto px-4 py-3">
          {tab === 'edit' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={draft.type}
                  onChange={(e) => set('type', e.target.value as PromptType)}
                  className="h-7 text-[12px]"
                >
                  {PROMPT_TYPES.map((tp) => (
                    <option key={tp.value} value={tp.value}>
                      {promptTypeLabel(tp.value)}
                    </option>
                  ))}
                </Select>
                <Select
                  value={draft.groupId ?? ''}
                  onChange={(e) => set('groupId', e.target.value || null)}
                  className="h-7 max-w-[180px] text-[12px]"
                >
                  <option value="">{t('ui.ungrouped')}</option>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </Select>
                <Input
                  value={draft.model ?? ''}
                  onChange={(e) => set('model', e.target.value)}
                  placeholder={t('editor.modelPlaceholder')}
                  className="h-7 w-[150px] text-[12px]"
                />
                <div className="ml-auto flex items-center gap-1">
                  <IconButton
                    className="h-7 w-7"
                    title={preview ? t('editor.closePreview') : t('editor.markdownPreview')}
                    onClick={() => setPreview(!preview)}
                  >
                    {preview ? <Code2 size={14} /> : <Eye size={14} />}
                  </IconButton>
                </div>
              </div>

              {draft.type === 'chat' ? (
                <MessageEditor
                  messages={draft.messages ?? []}
                  onChange={(ms) => {
                    setDraft((d) => {
                      if (!d) return d
                      const next = { ...d, messages: ms }
                      // messages 变更同步变量元数据（含 negative，mergeVariables 保留 label/required）
                      next.variables = mergeVariables(d.variables, undefined, [
                        d.content ?? '',
                        d.negative ?? '',
                        ...(ms ?? []).map((m) => m.content),
                      ])
                      return next
                    })
                  }}
                />
              ) : (
                <div className="relative">
                  <Textarea
                    value={draft.content}
                    onChange={(e) => {
                      set('content', e.target.value)
                      // 同步变量元数据（含 negative/messages，mergeVariables 保留 label/required）
                      setDraft((d) =>
                        d
                          ? {
                              ...d,
                              variables: mergeVariables(d.variables, undefined, [
                                e.target.value,
                                d.negative ?? '',
                                ...(d.messages ?? []).map((m) => m.content),
                              ]),
                            }
                          : d,
                      )
                    }}
                    placeholder={t('editor.contentPlaceholder')}
                    className="min-h-[260px] resize-y font-mono text-[12.5px]"
                  />
                  <div className="mt-1 flex items-center gap-3 text-[11px] text-fg-subtle">
                    <span>{t('editor.charCount', { count: draft.content.length })}</span>
                    <span>{t('editor.tokenEstimate', { count: Math.ceil(draft.content.length / 1.6) })}</span>
                    {(draft.type === 'structured' || draft.type === 'code') && (
                      <button
                        className="hover:text-fg"
                        onClick={() => {
                          try {
                            set('content', JSON.stringify(JSON.parse(draft.content), null, 2))
                          } catch {
                            toast(t('editor.invalidJson'), 'error')
                          }
                        }}
                      >
                        <Braces size={11} className="mr-1 inline" />
                        {t('editor.formatJson')}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {preview &&
                (previewLoading ? (
                  <div className="rounded-xl border border-border bg-surface-2 p-3 text-[12px] text-fg-subtle">
                    {t('editor.rendering')}
                  </div>
                ) : previewError ? (
                  <div
                    className="rounded-xl border border-border bg-surface-2 p-3 text-[12px] text-danger"
                    role="alert"
                  >
                    {previewError}
                  </div>
                ) : previewHtml ? (
                  <div
                    className="pf-md rounded-xl border border-border bg-surface-2 p-3 text-[13px]"
                    dangerouslySetInnerHTML={{ __html: previewHtml }}
                  />
                ) : (
                  <div className="rounded-xl border border-border bg-surface-2 p-3 text-[12px] text-fg-subtle">
                    {t('editor.noPreview')}
                  </div>
                ))}

              {(draft.type === 'image' || draft.type === 'video' || draft.type === 'audio') && (
                <div>
                  <Label>{t('ui.negativePrompt')}</Label>
                  <Textarea
                    value={draft.negative ?? ''}
                    onChange={(e) => set('negative', e.target.value)}
                    placeholder={t('editor.negativePlaceholder')}
                    className="min-h-[70px] resize-y font-mono text-[12.5px]"
                  />
                </div>
              )}

              {draft.type === 'agent' && (
                <AgentPipelineEditor value={draft.pipeline} onChange={(p) => set('pipeline', p)} />
              )}
              {draft.type === 'video' &&
                (creating || !prompt ? (
                  <div className="rounded-xl border border-dashed border-border p-3 text-[11.5px] leading-relaxed text-fg-muted">
                    {t('editor.videoSaveHint')}
                  </div>
                ) : (
                  <VideoStudioEntry promptId={prompt.id} />
                ))}

              <TagEditor value={draft.tags} suggestions={tags.map((tg) => tg.name)} onChange={(v) => set('tags', v)} />

              <ParamsEditor
                value={draft.params ?? {}}
                onChange={(v) => set('params', v)}
                hint={paramHint(draft.type)}
              />

              <div>
                <Label>{t('editor.notes')}</Label>
                <Textarea
                  value={draft.notes ?? ''}
                  onChange={(e) => set('notes', e.target.value)}
                  placeholder={t('editor.notesPlaceholder')}
                  className="min-h-[60px] resize-y text-[12.5px]"
                />
              </div>
            </div>
          )}

          {tab === 'vars' && (
            <div className="space-y-3">
              {!detected.length && (
                <div className="rounded-lg border border-dashed border-border p-4 text-[12.5px] text-fg-muted">
                  {t('editor.varsEmptyPrefix')}
                  <code className="rounded bg-surface-3 px-1">{t('editor.varsEmptyCode')}</code>
                  {t('editor.varsEmptySuffix')}
                </div>
              )}
              {detected.map((v) => {
                const cur = draft.variables?.find((x) => x.name === v.name) ?? v
                return (
                  <div key={v.name} className="rounded-xl border border-border p-3">
                    <div className="mb-1.5 flex items-center gap-2">
                      <code className="rounded bg-surface-3 px-1.5 py-0.5 text-[12px] text-accent">{`{{${v.name}}}`}</code>
                      <span className="text-[11px] text-fg-subtle">
                        {t('editor.occurrences', {
                          count: countVariableOccurrences(
                            [draft.content, draft.negative ?? '', ...(draft.messages?.map((m) => m.content) ?? [])],
                            v.name,
                          ),
                        })}
                      </span>
                      <label className="ml-auto flex items-center gap-1 text-[11px] text-fg-muted">
                        <input
                          type="checkbox"
                          checked={!!cur.required}
                          onChange={(e) => {
                            const next = (draft.variables ?? []).filter((x) => x.name !== v.name)
                            set('variables', [...next, { ...cur, required: e.target.checked || undefined }])
                          }}
                        />
                        {t('editor.required')}
                      </label>
                    </div>
                    <input
                      value={cur.label ?? ''}
                      onChange={(e) => {
                        const next = (draft.variables ?? []).filter((x) => x.name !== v.name)
                        set('variables', [...next, { ...cur, label: e.target.value }])
                      }}
                      placeholder={t('editor.varLabelPlaceholder', { name: v.name })}
                      className="mb-1.5 h-7 w-full rounded-lg border border-border bg-surface-2 px-2 text-[12px] outline-none placeholder:text-fg-subtle focus:border-accent"
                    />
                    <Textarea
                      value={cur.value ?? ''}
                      onChange={(e) => {
                        const next = (draft.variables ?? []).filter((x) => x.name !== v.name)
                        set('variables', [...next, { ...cur, value: e.target.value }])
                      }}
                      placeholder={t('editor.varValuePlaceholder', { name: v.name })}
                      className="min-h-[60px] resize-y text-[12.5px]"
                    />
                  </div>
                )
              })}
              {detected.length > 0 && (
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <Label className="mb-0">{t('ui.rendered')}</Label>
                    <Button
                      size="xs"
                      variant="subtle"
                      onClick={async () => {
                        const ok = await copyText(rendered)
                        if (ok) toast(t('editor.copiedRendered'))
                        else toast(t('ui.copyFailed'), 'error')
                      }}
                    >
                      <Copy size={12} /> {t('ui.copy')}
                    </Button>
                  </div>
                  <pre className="whitespace-pre-wrap rounded-xl border border-border bg-surface-2 p-3 text-[12.5px] leading-relaxed">
                    {rendered}
                  </pre>
                </div>
              )}
            </div>
          )}

          {tab === 'history' && (
            <VersionHistory
              promptId={creating ? '' : draft.id}
              current={draft}
              onRestored={(p) => setDraft({ ...p })}
            />
          )}

          {tab === 'info' && (
            <div className="space-y-2 text-[12.5px]">
              <InfoRow label="ID" value={draft.id} />
              <InfoRow label={t('ui.type')} value={promptTypeLabel(draft.type)} />
              <InfoRow
                label={t('ui.source')}
                value={
                  draft.sourceId
                    ? (sources.find((s) => s.id === draft.sourceId)?.name ?? draft.sourceId)
                    : t('ui.localCreated')
                }
              />
              <InfoRow label={t('ui.author')} value={draft.author ?? '—'} />
              <InfoRow label={t('editor.info.usageCount')} value={String(draft.usageCount)} />
              <div className="flex gap-3 border-b border-border py-1.5">
                <span className="w-20 shrink-0 text-fg-subtle">{t('editor.info.rating')}</span>
                <StarRating value={draft.rating} onChange={(v) => set('rating', v)} />
              </div>
              <InfoRow label={t('editor.info.createdAt')} value={formatDate(draft.createdAt)} />
              <InfoRow label={t('editor.info.updatedAt')} value={formatDate(draft.updatedAt)} />
              {draft.remoteId && <InfoRow label={t('editor.info.remoteId')} value={draft.remoteId} />}
              {!creating && (
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-2"
                  onClick={() => {
                    void duplicatePrompt(draft.id)
                  }}
                >
                  {t('ui.duplicate')}
                </Button>
              )}
              {related.length > 0 && (
                <div className="mt-4">
                  <div className="mb-1.5 text-[11px] font-medium text-fg-subtle">{t('editor.related')}</div>
                  {related.map((r) => {
                    const p = allPrompts?.find((x) => x.id === r.id)
                    if (!p) return null
                    return (
                      <button
                        key={r.id}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors hover:bg-bg-hover"
                        onClick={() => setEditing(r.id)}
                      >
                        <span className="flex-1 truncate">{p.title || t('ui.untitled')}</span>
                        <span className="shrink-0 text-[10px] text-fg-subtle">{Math.round(r.score * 100)}%</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {detected.length > 0 && tab === 'edit' && (
          <div className="border-t border-border px-4 py-2 text-[11.5px] text-fg-subtle">
            <Wand2 size={11} className="mr-1 inline" />
            {t('editor.detectedVars', { count: detected.length })}
            {draft.variables?.some((v) => v.value) ? t('editor.detectedVarsFilledHint') : ''}
          </div>
        )}
      </Drawer>
      {confirmNode}
    </>
  )
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-3 border-b border-border py-1.5 last:border-0">
      <span className="w-20 shrink-0 text-fg-subtle">{label}</span>
      <span className="flex-1 break-all text-fg-muted">{value}</span>
    </div>
  )
}

function MessageEditor({ messages, onChange }: { messages: PromptMessage[]; onChange: (m: PromptMessage[]) => void }) {
  const { t } = useI18n()
  return (
    <div className="space-y-2">
      {messages.map((m, i) => (
        <div key={i} className="rounded-xl border border-border p-2.5">
          <div className="mb-1.5 flex items-center gap-2">
            <Select
              value={m.role}
              onChange={(e) => {
                const next = [...messages]
                next[i] = { ...m, role: e.target.value as PromptMessage['role'] }
                onChange(next)
              }}
              className="h-7 text-[12px]"
            >
              <option value="system">system</option>
              <option value="user">user</option>
              <option value="assistant">assistant</option>
            </Select>
            <div className="ml-auto flex gap-1">
              <IconButton
                className="h-7 w-7"
                title={t('sidebar.moveUp')}
                onClick={() => {
                  if (i === 0) return
                  const n = [...messages]
                  ;[n[i - 1], n[i]] = [n[i], n[i - 1]]
                  onChange(n)
                }}
              >
                ↑
              </IconButton>
              <IconButton
                className="h-7 w-7"
                title={t('sidebar.moveDown')}
                onClick={() => {
                  if (i === messages.length - 1) return
                  const n = [...messages]
                  ;[n[i + 1], n[i]] = [n[i], n[i + 1]]
                  onChange(n)
                }}
              >
                ↓
              </IconButton>
              <IconButton
                className="h-7 w-7"
                title={t('ui.delete')}
                onClick={() => onChange(messages.filter((_, j) => j !== i))}
              >
                <X size={14} />
              </IconButton>
            </div>
          </div>
          <Textarea
            value={m.content}
            onChange={(e) => {
              const n = [...messages]
              n[i] = { ...m, content: e.target.value }
              onChange(n)
            }}
            className="min-h-[70px] resize-y font-mono text-[12.5px]"
          />
        </div>
      ))}
      <div className="flex gap-2">
        {(['user', 'assistant', 'system'] as const).map((r) => (
          <Button key={r} size="xs" variant="subtle" onClick={() => onChange([...messages, { role: r, content: '' }])}>
            <Plus size={12} /> {r}
          </Button>
        ))}
      </div>
    </div>
  )
}

function TagEditor({
  value,
  suggestions,
  onChange,
}: {
  value: string[]
  suggestions: string[]
  onChange: (v: string[]) => void
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const add = (raw: string) => {
    const v = raw.trim()
    if (!v || value.includes(v)) {
      setText('')
      return
    }
    onChange([...value, v])
    setText('')
  }
  const avail = suggestions
    .filter((s) => !value.includes(s) && s.toLowerCase().includes(text.toLowerCase()))
    .slice(0, 8)
  return (
    <div>
      <Label>{t('ui.tags')}</Label>
      <div className="mb-1.5 flex flex-wrap items-center gap-1">
        {value.map((tag) => (
          <Badge key={tag} color="var(--accent)">
            {tag}
            <button
              className="ml-0.5 opacity-60 hover:opacity-100"
              onClick={() => onChange(value.filter((x) => x !== tag))}
            >
              ×
            </button>
          </Badge>
        ))}
      </div>
      <Input
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
            e.preventDefault()
            add(text)
          }
          if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1))
        }}
        placeholder={t('editor.tagPlaceholder')}
        className="h-7 text-[12.5px]"
      />
      {text && avail.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {avail.map((s) => (
            <button
              key={s}
              onClick={() => add(s)}
              className="rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-fg-muted hover:text-fg"
            >
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * 视频条目 → 工作室入口。
 * 分镜、锚点、关键帧、装配属于项目级状态，不再塞进单条 prompt 的表单。
 */
function VideoStudioEntry({ promptId }: { promptId: string }) {
  const { t } = useI18n()
  const setEditing = useUI((s) => s.setEditing)
  const toast = useUI((s) => s.toast)
  const [busy, setBusy] = useState(false)

  const open = async () => {
    setBusy(true)
    try {
      const id = await ensureProjectForPrompt(promptId)
      if (!id) {
        toast(t('editor.notVideo'), 'error')
        return
      }
      setEditing(null)
      useUI.setState({ view: { kind: 'studio', projectId: id } })
    } catch (e) {
      toast((e as Error).message || t('editor.openStudioFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-xl border border-border p-3">
      <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-fg-subtle">
        <Clapperboard size={12} /> {t('editor.videoProject')}
      </div>
      <p className="mt-1.5 text-[11.5px] leading-relaxed text-fg-muted">{t('editor.videoProjectDesc')}</p>
      <Button className="mt-2" size="sm" variant="outline" disabled={busy} onClick={() => void open()}>
        <Clapperboard size={13} /> {busy ? t('editor.openingStudio') : t('editor.openInStudio')}
      </Button>
    </div>
  )
}
