import { useEffect, useMemo, useState } from 'react'
import { History, GitCompare, RotateCcw, ExternalLink, X } from 'lucide-react'
import type { PromptVersion } from '../lib/types.ts'
import {
  buildTimeline,
  filterTimeline,
  groupTimeline,
  timelineStats,
  versionText,
  compareEvents,
} from '../lib/timeline.ts'
import { restoreVersion } from '../lib/actions.ts'
import { formatDate, pickOrdered, togglePairPick } from '../lib/utils.ts'
import { db } from '../lib/db.ts'
import type { I18nKey } from '../lib/i18n.ts'
import { useI18n } from '../hooks/useI18n.ts'
import { Button, DiffCompare, IconButton, Input, Modal, Select } from './ui.tsx'
import { useUI } from '../store.ts'

const RANGE_OPTIONS: { value: string; labelKey: I18nKey }[] = [
  { value: 'all', labelKey: 'dialogs.timeline.range.all' },
  { value: '1', labelKey: 'dialogs.timeline.range.today' },
  { value: '7', labelKey: 'dialogs.timeline.range.7d' },
  { value: '30', labelKey: 'dialogs.timeline.range.30d' },
]

/**
 * 版本时间线：跨条目事件流（按日分组）+ 筛选 + 任选两版对比。
 * 数据源 = db.versions 全表 + store 条目标题；对比走 versionText（正文/负向/消息统一参与）。
 */
export function TimelineDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, lang } = useI18n()
  const prompts = useUI((s) => s.prompts)
  const setEditing = useUI((s) => s.setEditing)
  const [versions, setVersions] = useState<PromptVersion[]>([])
  const [loaded, setLoaded] = useState(false)
  const [promptId, setPromptId] = useState('')
  const [query, setQuery] = useState('')
  const [range, setRange] = useState('all')
  const [picked, setPicked] = useState<string[]>([])
  const [reloadSeq, setReloadSeq] = useState(0)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoaded(false)
    void db.versions.toArray().then((vs) => {
      if (cancelled) return
      setVersions(vs)
      setLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [open, reloadSeq])

  const base = useMemo(() => buildTimeline(versions, prompts), [versions, prompts])
  // 跨午夜 tick：每分钟刷新一次，确保「今天/昨天」标签与时间筛选不过期
  const [nowTick, setNowTick] = useState(() => Date.now())
  useEffect(() => {
    // 只在时间线打开时每分钟刷新，避免常驻组件在后台空转重渲染
    if (!open) return
    const timer = setInterval(() => setNowTick(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [open])
  const events = useMemo(() => {
    const since =
      range === 'all' || range === '1'
        ? range === '1'
          ? new Date(nowTick).setHours(0, 0, 0, 0)
          : undefined
        : nowTick - Number(range) * 86_400_000
    return filterTimeline(base, { promptId: promptId || null, query, since })
  }, [base, promptId, query, range, nowTick])
  // groupTimeline 内部按 getLang() 生成日标签（不体现为参数），切换语言时需重算
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const days = useMemo(() => groupTimeline(events, nowTick), [events, nowTick, lang])
  const stats = useMemo(() => timelineStats(events), [events])

  // 有版本事件的条目（筛选下拉数据源：不受 promptId/query 影响）
  const promptOptions = useMemo(() => {
    const seen = new Map<string, string>()
    for (const ev of base) if (!seen.has(ev.promptId)) seen.set(ev.promptId, ev.promptTitle)
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1], 'zh'))
  }, [base])

  // 对比池：任选两条（可跨条目），按时间定新旧
  const pickedEvents = pickOrdered(picked, base, compareEvents)

  const togglePick = (id: string) => {
    setPicked((p) => togglePairPick(p, id))
  }

  const doRestore = async (ev: { promptId: string; id: string }) => {
    await restoreVersion(ev.promptId, ev.id)
    setReloadSeq((n) => n + 1)
    setPicked([])
    onClose()
    setEditing(ev.promptId)
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <History size={16} /> {t('dialogs.timeline.title')}
        </span>
      }
      width="max-w-3xl"
    >
      {/* 筛选行 */}
      <div className="flex flex-wrap items-center gap-2">
        <Select value={promptId} onChange={(e) => setPromptId(e.target.value)} className="max-w-[180px]">
          <option value="">{t('dialogs.timeline.allPrompts')}</option>
          {promptOptions.map(([id, title]) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
        </Select>
        <Select value={range} onChange={(e) => setRange(e.target.value)}>
          {RANGE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {t(o.labelKey)}
            </option>
          ))}
        </Select>
        <Input
          className="h-8 flex-1 text-[12.5px]"
          placeholder={t('dialogs.timeline.searchPlaceholder')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {/* 统计行 */}
      <div className="mt-2 text-[11.5px] text-fg-subtle">
        {loaded
          ? t('dialogs.timeline.stats', {
              events: stats.total,
              prompts: stats.promptCount,
              days: stats.dayCount,
            })
          : t('common.loading')}
        {picked.length > 0 && (
          <span className="ml-2 text-accent">{t('dialogs.timeline.picked', { count: picked.length })}</span>
        )}
      </div>

      {/* 对比面板（任选两版，可跨条目） */}
      {pickedEvents.length === 2 && (
        <DiffCompare
          aLabel={`v${pickedEvents[0].version} ${pickedEvents[0].promptTitle}`}
          aText={versionText(pickedEvents[0])}
          bLabel={`v${pickedEvents[1].version} ${pickedEvents[1].promptTitle}`}
          bText={versionText(pickedEvents[1])}
          maxHeight="max-h-[260px]"
        />
      )}

      {/* 事件流 */}
      <div className="mt-3 space-y-4">
        {!loaded ? null : !events.length ? (
          <div className="rounded-lg border border-dashed border-border p-4 text-[12.5px] text-fg-muted">
            {versions.length ? t('dialogs.timeline.emptyFiltered') : t('dialogs.timeline.empty')}
          </div>
        ) : (
          days.map((day) => (
            <div key={day.key}>
              <div className="sticky top-0 z-10 bg-surface py-1 text-[11.5px] font-medium text-fg-subtle">
                {day.label}
                <span className="ml-1.5 font-normal">
                  {t('dialogs.timeline.dayCount', { count: day.events.length })}
                </span>
              </div>
              <div className="space-y-1.5">
                {day.events.map((ev) => {
                  const isPicked = picked.includes(ev.id)
                  const gone = ev.promptTitle === '（已删除）'
                  return (
                    <div
                      key={ev.id}
                      className={`rounded-lg border p-2 transition-colors ${isPicked ? 'border-accent bg-accent/10' : 'border-border hover:border-border-strong'}`}
                    >
                      <div className="flex items-center gap-2 text-[12px]">
                        <span className="w-11 shrink-0 tabular-nums text-fg-subtle">
                          {new Date(ev.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                        </span>
                        <span className="rounded bg-surface-3 px-1.5 py-0.5 font-mono">v{ev.version}</span>
                        <button
                          className="truncate text-fg hover:text-accent hover:underline disabled:cursor-default disabled:no-underline"
                          disabled={gone}
                          title={gone ? t('dialogs.timeline.deletedTitle') : t('dialogs.timeline.openTitle')}
                          onClick={() => {
                            setEditing(ev.promptId)
                            onClose()
                          }}
                        >
                          {ev.promptTitle}
                          {!gone && <ExternalLink size={10} className="ml-0.5 inline -translate-y-px" />}
                        </button>
                        {ev.changeNote && (
                          <span className="shrink-0 truncate text-[11px] text-fg-muted" title={ev.changeNote}>
                            {ev.changeNote}
                          </span>
                        )}
                        <span className="ml-auto shrink-0 text-[11px] text-fg-subtle">{formatDate(ev.createdAt)}</span>
                        <IconButton
                          className={`h-6 w-6 ${isPicked ? 'text-accent' : ''}`}
                          title={isPicked ? t('dialogs.timeline.unpick') : t('dialogs.timeline.pick')}
                          onClick={() => togglePick(ev.id)}
                        >
                          {isPicked ? <X size={12} /> : <GitCompare size={12} />}
                        </IconButton>
                        {!gone && (
                          <Button size="xs" variant="outline" onClick={() => void doRestore(ev)}>
                            <RotateCcw size={11} /> {t('dialogs.timeline.restoreHere')}
                          </Button>
                        )}
                      </div>
                      <div className="mt-1 line-clamp-2 text-[11.5px] text-fg-subtle">
                        {ev.preview || t('dialogs.timeline.emptyContent')}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ))
        )}
      </div>
    </Modal>
  )
}
