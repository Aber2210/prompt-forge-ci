import type { ReactNode } from 'react'
import { ArrowRight, Check, Copy, Layers, Save, Sparkles } from 'lucide-react'
import { Button, OutputCard, Select } from './ui.tsx'
import { StudioOutputNotes } from './StudioOutputNotes.tsx'
import { useI18n } from '../hooks/useI18n.ts'
import { cn } from '../lib/utils.ts'
import type { Prompt } from '../lib/types.ts'

export interface StudioPanelOutput {
  prompt: string
  negative?: string
  params?: string
  api?: string
  warnings: string[]
  tips: string[]
}

/** 右栏单平台输出面板：提示词/负向/参数/API 卡片 + 提示与警告（图像/视频共用） */
export function StudioOutputPanel({
  platform,
  badges,
  output,
  copied,
  onCopy,
  onSave,
}: {
  platform: { name: string; lang: 'en' | 'zh' | 'both'; desc: string }
  badges?: string[]
  output: StudioPanelOutput
  copied: string | null
  onCopy: (key: string, text: string) => void
  onSave: () => void
}) {
  const { t } = useI18n()
  const outNegative = output.negative ?? ''
  const outParams = output.params ?? ''
  const outApi = output.api ?? ''
  const langLabel =
    platform.lang === 'en'
      ? t('studioPanels.lang.en')
      : platform.lang === 'zh'
        ? t('studioPanels.lang.zh')
        : t('studioPanels.lang.both')
  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3 rounded-xl border border-border bg-surface px-3 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[14px] font-semibold">{platform.name}</span>
            {badges?.map((b, i) => (
              <span key={i} className="rounded-md bg-surface-3 px-1.5 py-0.5 text-[11px] text-fg-muted">
                {b}
              </span>
            ))}
            <span className="rounded-md bg-surface-3 px-1.5 py-0.5 text-[11px] text-fg-muted">{langLabel}</span>
          </div>
          <div className="mt-1 text-[12px] text-fg-muted">{platform.desc}</div>
        </div>
        <Button variant="primary" onClick={onSave}>
          <Save size={13} /> {t('studioPanels.saveToLibrary')}
        </Button>
      </div>

      <OutputCard
        title={t('studioPanels.output.prompt')}
        value={output.prompt}
        copied={copied === 'prompt'}
        onCopy={() => onCopy('prompt', output.prompt)}
      />

      {outNegative && (
        <OutputCard
          title={t('ui.negativePrompt')}
          value={outNegative}
          copied={copied === 'neg'}
          onCopy={() => onCopy('neg', outNegative)}
        />
      )}

      {outParams && (
        <OutputCard
          title={t('studioPanels.output.params')}
          value={outParams}
          copied={copied === 'params'}
          onCopy={() => onCopy('params', outParams)}
          mono
        />
      )}

      {outApi && (
        <OutputCard
          title={t('studioPanels.output.api')}
          value={outApi}
          copied={copied === 'api'}
          onCopy={() => onCopy('api', outApi)}
          mono
        />
      )}

      <StudioOutputNotes platformName={platform.name} warnings={output.warnings} tips={output.tips} />
    </div>
  )
}

export interface StudioComparePlatform {
  id: string
  name: string
  vendor: string
}

export interface StudioCompareOutput {
  prompt: string
  negative?: string
  params?: string
  warnings: string[]
}

/** 右栏「对比全部」列表：各平台输出卡片 + 复制 / 只看该平台（图像/视频共用） */
export function StudioCompareList({
  title,
  items,
  copied,
  onCopy,
  onFocus,
  showNegative = true,
}: {
  title: string
  items: { platform: StudioComparePlatform; output: StudioCompareOutput; badge?: string }[]
  copied: string | null
  onCopy: (key: string, text: string) => void
  onFocus: (platformId: string) => void
  showNegative?: boolean
}) {
  const { t } = useI18n()
  return (
    <div className="space-y-3">
      <div className="text-[12px] text-fg-muted">{title}</div>
      {items.map(({ platform: p, output: o, badge }) => (
        <div key={p.id} className="rounded-xl border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold">{p.name}</span>
              <span className="text-[11px] text-fg-subtle">{p.vendor}</span>
              {badge && (
                <span className="rounded-md bg-surface-3 px-1.5 py-0.5 text-[11px] text-fg-muted">{badge}</span>
              )}
            </div>
            <div className="flex gap-1">
              {showNegative && o.negative && (
                <Button size="xs" variant="ghost" onClick={() => onCopy(`${p.id}-neg`, o.negative!)}>
                  {copied === `${p.id}-neg` ? <Check size={12} /> : <Copy size={12} />}{' '}
                  {t('studioPanels.compare.negative')}
                </Button>
              )}
              <Button size="xs" variant="ghost" onClick={() => onCopy(p.id, o.prompt)}>
                {copied === p.id ? <Check size={12} /> : <Copy size={12} />} {t('ui.copy')}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => onFocus(p.id)}
                title={t('studioPanels.compare.focusTitle')}
              >
                <ArrowRight size={12} />
              </Button>
            </div>
          </div>
          <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 text-[12.5px] leading-relaxed">
            {o.prompt}
          </pre>
          {showNegative && o.negative && (
            <div className="border-t border-border px-3 py-2">
              <div className="mb-0.5 text-[11px] font-medium uppercase tracking-wide text-fg-subtle">
                {t('ui.negativePrompt')}
              </div>
              <div className="whitespace-pre-wrap break-words text-[12px] text-fg-muted">{o.negative}</div>
            </div>
          )}
          {o.params && (
            <div className="border-t border-border px-3 py-2">
              <div className="mb-0.5 text-[11px] font-medium uppercase tracking-wide text-fg-subtle">
                {t('studioPanels.output.params')}
              </div>
              <div className="whitespace-pre-wrap break-words font-mono text-[12px] text-fg-muted">{o.params}</div>
            </div>
          )}
          {o.warnings.length > 0 && (
            <div className="border-t border-warn/30 bg-warn/10 px-3 py-2">
              {o.warnings.map((w, i) => (
                <div key={i} className="text-[11.5px] leading-relaxed text-fg-muted">
                  ⚠ {w}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

/* ---------------- 图像/视频工作台共用头部控件 ---------------- */

export interface StudioModeOption<T extends string> {
  value: T
  label: string
  icon?: ReactNode
}

export function StudioModeSwitch<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T
  options: StudioModeOption<T>[]
  onChange: (mode: T) => void
}) {
  return (
    <div className="flex rounded-lg border border-border bg-surface p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            'flex h-7 items-center gap-1 rounded-md px-2.5 text-[12.5px] font-medium transition-colors',
            value === o.value ? 'bg-accent text-accent-fg' : 'text-fg-muted hover:text-fg',
          )}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  )
}

export interface StudioPlatformOption {
  id: string
  label: string
}

export function StudioToolbar({
  left,
  options,
  value,
  onSelect,
  compare,
  onToggleCompare,
  onSample,
  compareTitle,
}: {
  left?: ReactNode
  options: StudioPlatformOption[]
  value: string
  onSelect: (id: string) => void
  compare: boolean
  onToggleCompare: () => void
  onSample: () => void
  compareTitle?: string
}) {
  const { t } = useI18n()
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
      {left}
      <div className="ml-auto flex items-center gap-2">
        <Select
          className={cn('h-8', compare && 'opacity-50')}
          value={value}
          disabled={compare}
          onChange={(e) => onSelect(e.target.value)}
        >
          {options.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </Select>
        <Button variant={compare ? 'primary' : 'outline'} onClick={onToggleCompare} title={compareTitle}>
          <Layers size={13} /> {t('studioPanels.toolbar.compareAll')}
        </Button>
        <Button variant="ghost" onClick={onSample} title={t('studioPanels.toolbar.sampleTitle')}>
          <Sparkles size={13} /> {t('studioPanels.toolbar.sample')}
        </Button>
      </div>
    </div>
  )
}

/** 「从现有提示词载入」下拉（图像/视频共用） */
export function ImportPromptSelect({ prompts, onPick }: { prompts: Prompt[]; onPick: (id: string) => void }) {
  const { t } = useI18n()
  if (!prompts.length) return null
  return (
    <select
      className="h-7 max-w-[170px] rounded-lg border border-border bg-surface px-1.5 text-[11.5px] outline-none"
      value=""
      onChange={(e) => e.target.value && onPick(e.target.value)}
    >
      <option value="">{t('studioPanels.importPrompt')}</option>
      {prompts.map((p) => (
        <option key={p.id} value={p.id}>
          {p.title.slice(0, 24)}
        </option>
      ))}
    </select>
  )
}
