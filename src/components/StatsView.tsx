import React, { useMemo } from 'react'
import { Layers, Tag as TagIcon, Database, Type, BarChart3, Clock } from 'lucide-react'
import type { Group, Prompt, Source } from '../lib/types.ts'
import { PROMPT_TYPES, promptTypeLabel } from '../lib/prompt-meta.ts'
import { cn, relativeTime } from '../lib/utils.ts'
import { usageSummary } from '../lib/usage.ts'
import { useI18n } from '../hooks/useI18n.ts'

interface Props {
  prompts: Prompt[]
  groups: Group[]
  sources: Source[]
}

export function StatsView({ prompts, groups, sources }: Props) {
  const { t, lang } = useI18n()
  const active = useMemo(() => prompts.filter((p) => p.status === 'active'), [prompts])

  const byType = useMemo(() => {
    const m = new Map<string, number>()
    for (const p of active) m.set(p.type, (m.get(p.type) ?? 0) + 1)
    return PROMPT_TYPES.map((tp) => ({ ...tp, n: m.get(tp.value) ?? 0 })).sort((a, b) => b.n - a.n)
  }, [active])

  const byTag = useMemo(() => {
    const m = new Map<string, number>()
    for (const p of active) for (const t of p.tags) m.set(t, (m.get(t) ?? 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16)
  }, [active])

  const byGroup = useMemo(() => {
    const m = new Map<string, number>()
    for (const p of active) m.set(p.groupId ?? '__none__', (m.get(p.groupId ?? '__none__') ?? 0) + 1)
    return [...m.entries()]
      .map(([id, n]) => ({ name: groups.find((g) => g.id === id)?.name ?? t('ui.ungrouped'), n }))
      .sort((a, b) => b.n - a.n)
      .slice(0, 10)
  }, [active, groups, t])

  const bySource = useMemo(() => {
    const m = new Map<string, number>()
    for (const p of active) m.set(p.sourceId ?? '__local__', (m.get(p.sourceId ?? '__local__') ?? 0) + 1)
    return [...m.entries()]
      .map(([id, n]) => ({
        key: id,
        name:
          id === '__local__'
            ? t('ui.localCreated')
            : (sources.find((s) => s.id === id)?.name ?? t('stats.unknownSource')),
        n,
      }))
      .sort((a, b) => b.n - a.n)
  }, [active, sources, t])

  const localCount = bySource.find((s) => s.key === '__local__')?.n ?? 0

  const timeline = useMemo(() => {
    const days = 14
    const buckets: { label: string; n: number }[] = []
    const now = new Date()
    now.setHours(0, 0, 0, 0)
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400000)
      buckets.push({ label: `${d.getMonth() + 1}/${d.getDate()}`, n: 0 })
    }
    for (const p of active) {
      const diff = Math.floor((now.getTime() - new Date(p.createdAt).setHours(0, 0, 0, 0)) / 86400000)
      const idx = days - 1 - diff
      if (idx >= 0 && idx < days) buckets[idx].n++
    }
    return buckets
  }, [active])

  const totalChars = active.reduce((s, p) => s + p.content.length, 0)
  const maxTime = Math.max(1, ...timeline.map((t) => t.n))
  const charValue =
    totalChars > 10000
      ? lang === 'en'
        ? `${(totalChars / 1000).toFixed(1)}k`
        : t('stats.tenThousand', { value: (totalChars / 10000).toFixed(1) })
      : String(totalChars)

  const usage = useMemo(() => usageSummary(active, 5), [active])

  return (
    <div className="h-full overflow-y-auto px-6 py-5">
      <h2 className="mb-4 text-[17px] font-semibold">{t('stats.title')}</h2>

      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat
          icon={<Layers size={15} />}
          label={t('stats.prompts')}
          value={String(active.length)}
          sub={t('stats.archivedTrash', {
            archived: prompts.filter((p) => p.status === 'archived').length,
            trashed: prompts.filter((p) => p.status === 'trashed').length,
          })}
        />
        <Stat
          icon={<Type size={15} />}
          label={t('stats.totalChars')}
          value={charValue}
          sub={t('stats.tokensApprox', { count: Math.ceil(totalChars / 1.6) })}
        />
        <Stat
          icon={<TagIcon size={15} />}
          label={t('ui.tags')}
          value={String(byTag.length)}
          sub={t('stats.groupsCount', { count: groups.length })}
        />
        <Stat
          icon={<Database size={15} />}
          label={t('ui.source')}
          value={String(sources.length)}
          sub={t('stats.localCount', { count: localCount })}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={t('stats.typeDist')}>
          <Bars data={byType.map((tp) => ({ name: promptTypeLabel(tp.value), n: tp.n, color: tp.color }))} />
        </Card>

        <Card title={t('stats.recent14d')}>
          <div className="flex h-[132px] items-end gap-1">
            {timeline.map((t, i) => (
              <div key={i} className="group flex flex-1 flex-col items-center gap-1">
                <div
                  className="relative w-full rounded-t bg-accent/70 transition-all hover:bg-accent"
                  style={{ height: `${Math.max(3, (t.n / maxTime) * 100)}%` }}
                >
                  <span className="absolute -top-5 left-1/2 hidden -translate-x-1/2 rounded bg-surface-3 px-1 text-[10px] group-hover:block">
                    {t.n}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <div className="mt-1 flex justify-between text-[10px] text-fg-subtle">
            <span>{timeline[0]?.label}</span>
            <span>{timeline[timeline.length - 1]?.label}</span>
          </div>
        </Card>

        <Card title={t('stats.tagTop')}>
          <Bars data={byTag.map(([name, n]) => ({ name, n }))} />
        </Card>

        <Card title={t('stats.sourceDist')}>
          <Bars data={bySource.map((s) => ({ name: s.name, n: s.n }))} />
        </Card>

        <Card title={t('stats.groupTop')} className="lg:col-span-2">
          <Bars data={byGroup.map((g) => ({ name: g.name, n: g.n }))} />
        </Card>

        <Card
          title={
            <span className="inline-flex items-center gap-1.5">
              <BarChart3 size={13} /> {t('stats.topUsed')}
            </span>
          }
        >
          {usage.topUsed.length ? (
            <div className="space-y-1.5">
              {usage.topUsed.map((u) => (
                <div key={u.id} className="flex items-center justify-between text-[12px]">
                  <span className="truncate text-fg-muted">{u.title || t('ui.untitled')}</span>
                  <span className="ml-2 shrink-0 text-fg-subtle">{t('stats.usesCount', { count: u.usageCount })}</span>
                </div>
              ))}
              <div className="mt-2 border-t border-border pt-1.5 text-[11px] text-fg-subtle">
                {t('stats.usageSummary', {
                  total: usage.totalUses,
                  used: usage.usedCount,
                  count: usage.totalCount,
                  avg: usage.avgUses.toFixed(1),
                })}
              </div>
            </div>
          ) : (
            <div className="py-6 text-center text-[12px] text-fg-subtle">{t('stats.noUsage')}</div>
          )}
        </Card>

        <Card
          title={
            <span className="inline-flex items-center gap-1.5">
              <Clock size={13} /> {t('stats.recentUsed')}
            </span>
          }
        >
          {usage.recentUsed.length ? (
            <div className="space-y-1.5">
              {usage.recentUsed.map((u) => (
                <div key={u.id} className="flex items-center justify-between text-[12px]">
                  <span className="truncate text-fg-muted">{u.title || t('ui.untitled')}</span>
                  <span className="ml-2 shrink-0 text-fg-subtle">{relativeTime(u.lastUsedAt)}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="py-6 text-center text-[12px] text-fg-subtle">{t('stats.noUsage')}</div>
          )}
        </Card>
      </div>
    </div>
  )
}

function Stat({ icon, label, value, sub }: { icon: React.ReactNode; label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-border bg-surface p-3">
      <div className="flex items-center gap-1.5 text-[11.5px] text-fg-subtle">
        {icon}
        {label}
      </div>
      <div className="mt-1 text-[22px] font-semibold leading-none">{value}</div>
      {sub && <div className="mt-1 text-[11px] text-fg-subtle">{sub}</div>}
    </div>
  )
}

function Card({
  title,
  children,
  className,
}: {
  title: React.ReactNode
  children: React.ReactNode
  className?: string
}) {
  return (
    <div className={cn('rounded-xl border border-border bg-surface p-3.5', className)}>
      <div className="mb-2.5 text-[12.5px] font-semibold text-fg-muted">{title}</div>
      {children}
    </div>
  )
}

function Bars({ data }: { data: { name: string; n: number; color?: string }[] }) {
  const { t } = useI18n()
  const max = Math.max(1, ...data.map((d) => d.n))
  if (!data.length || max === 0)
    return <div className="py-6 text-center text-[12px] text-fg-subtle">{t('stats.noData')}</div>
  return (
    <div className="space-y-1.5">
      {data.map((d) => (
        <div key={d.name} className="flex items-center gap-2">
          <span className="w-[86px] shrink-0 truncate text-[11.5px] text-fg-muted">{d.name}</span>
          <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-surface-3">
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${(d.n / max) * 100}%`, background: d.color ?? 'var(--accent)' }}
            />
          </div>
          <span className="w-8 shrink-0 text-right text-[11px] tabular-nums text-fg-subtle">{d.n}</span>
        </div>
      ))}
    </div>
  )
}
