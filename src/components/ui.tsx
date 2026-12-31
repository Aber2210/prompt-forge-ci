import React, { useEffect, useRef, useState, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { X, Copy, Check } from 'lucide-react'
import type { Change } from 'diff'
import { cn } from '../lib/utils.ts'
import { lineDiffStats } from '../lib/timeline.ts'
import { useI18n } from '../hooks/useI18n.ts'
import { useUI } from '../store.ts'
import { useDialogFocus } from './useDialogFocus.ts'

/* ---------- Button ---------- */
type BtnProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'ghost' | 'outline' | 'danger' | 'subtle'
  size?: 'xs' | 'sm' | 'md'
}
export function Button({ variant = 'subtle', size = 'sm', className, ...rest }: BtnProps) {
  const sizes = {
    xs: 'h-6 px-2 text-[11px] gap-1',
    sm: 'h-8 px-3 text-[13px] gap-1.5',
    md: 'h-9 px-4 text-sm gap-2',
  }
  const variants = {
    primary: 'bg-accent text-accent-fg hover:opacity-90',
    ghost: 'hover:bg-surface-3 text-fg-muted hover:text-fg',
    outline: 'border border-border hover:bg-surface-2 text-fg',
    danger: 'bg-danger text-white hover:opacity-90',
    subtle: 'bg-surface-3 hover:bg-surface-2 text-fg',
  }
  return (
    <button
      className={cn(
        'inline-flex items-center justify-center whitespace-nowrap rounded-lg font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed select-none',
        sizes[size],
        variants[variant],
        className,
      )}
      {...rest}
    />
  )
}

export function IconButton({
  className,
  title,
  'aria-label': ariaLabel,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      title={title}
      aria-label={ariaLabel ?? (typeof title === 'string' && title ? title : undefined)}
      className={cn(
        'inline-flex h-8 w-8 items-center justify-center rounded-lg text-fg-muted transition-colors hover:bg-surface-3 hover:text-fg disabled:opacity-40',
        className,
      )}
      {...rest}
    />
  )
}

/* ---------- Input / Textarea / Select ---------- */
export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...rest }, ref) => (
    <input
      ref={ref}
      className={cn(
        'h-8 w-full rounded-lg border border-border bg-surface px-2.5 text-[13px] outline-none placeholder:text-fg-subtle focus:border-accent',
        className,
      )}
      {...rest}
    />
  ),
)
Input.displayName = 'Input'

export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, ...rest }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        'w-full rounded-lg border border-border bg-surface px-3 py-2 text-[13px] leading-relaxed outline-none placeholder:text-fg-subtle focus:border-accent',
        className,
      )}
      {...rest}
    />
  ),
)
Textarea.displayName = 'Textarea'

export function Select({ className, children, ...rest }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        'h-8 rounded-lg border border-border bg-surface px-2 text-[13px] outline-none focus:border-accent',
        className,
      )}
      {...rest}
    >
      {children}
    </select>
  )
}

export function Label({ children, className, htmlFor, ...rest }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label
      htmlFor={htmlFor}
      className={cn('mb-1 block text-[11px] font-medium uppercase tracking-wide text-fg-subtle', className)}
      {...rest}
    >
      {children}
    </label>
  )
}

/* ---------- Badge ---------- */
export function Badge({
  children,
  color,
  className,
  onClick,
  title,
}: {
  children: React.ReactNode
  color?: string
  className?: string
  onClick?: (e: React.MouseEvent) => void
  title?: string
}) {
  return (
    <span
      onClick={onClick}
      title={title}
      className={cn(
        'inline-flex max-w-[160px] items-center gap-1 truncate rounded-md px-1.5 py-0.5 text-[11px] font-medium',
        onClick && 'cursor-pointer hover:opacity-80',
        className,
      )}
      style={color ? { background: `${color}22`, color } : undefined}
    >
      {children}
    </span>
  )
}

/* ---------- Checkbox ---------- */
export function Checkbox({
  checked,
  onChange,
  className,
  'aria-label': ariaLabel,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  className?: string
  'aria-label'?: string
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-label={ariaLabel}
      aria-checked={checked}
      onClick={(e) => {
        e.stopPropagation()
        onChange(!checked)
      }}
      className={cn(
        'flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors',
        checked ? 'border-accent bg-accent text-white' : 'border-border bg-surface hover:border-fg-subtle',
        className,
      )}
    >
      {checked && (
        <svg viewBox="0 0 12 12" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M2.5 6.2 4.8 8.5 9.5 3.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  )
}

/* ---------- Tabs ---------- */
export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: { value: T; label: React.ReactNode }[]
  value: T
  onChange: (v: T) => void
}) {
  const idx = tabs.findIndex((t) => t.value === value)
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([])
  const moveTo = (next: number) => {
    const target = tabs[next]
    if (!target) return
    onChange(target.value)
    tabRefs.current[next]?.focus()
  }
  const handleKey = (e: React.KeyboardEvent) => {
    if (tabs.length === 0) return
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      moveTo(e.key === 'ArrowRight' ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length)
    } else if (e.key === 'Home') {
      e.preventDefault()
      moveTo(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      moveTo(tabs.length - 1)
    }
  }
  return (
    <div role="tablist" className="flex gap-1 border-b border-border" onKeyDown={handleKey}>
      {tabs.map((t, i) => (
        <button
          key={t.value}
          ref={(el) => {
            tabRefs.current[i] = el
          }}
          role="tab"
          aria-selected={value === t.value}
          tabIndex={i === idx ? 0 : -1}
          onClick={() => onChange(t.value)}
          className={cn(
            '-mb-px border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
            value === t.value ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:text-fg',
          )}
        >
          {t.label}
        </button>
      ))}
    </div>
  )
}

/* ---------- Progress ---------- */
export function Progress({ value, className }: { value: number; className?: string }) {
  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(value)}
      aria-valuemin={0}
      aria-valuemax={100}
      className={cn('h-1.5 w-full overflow-hidden rounded-full bg-surface-3', className)}
    >
      <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${Math.min(100, value)}%` }} />
    </div>
  )
}

/* ---------- Empty ---------- */
export function EmptyState({
  icon,
  title,
  desc,
  action,
}: {
  icon?: React.ReactNode
  title: string
  desc?: string
  action?: React.ReactNode
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
      {icon && <div className="text-fg-subtle">{icon}</div>}
      <div className="text-[15px] font-medium">{title}</div>
      {desc && <div className="max-w-md text-[13px] leading-relaxed text-fg-muted">{desc}</div>}
      {action}
    </div>
  )
}

/* ---------- 表单字段 ---------- */
export function Field({
  label,
  hint,
  children,
  wide,
}: {
  label: string
  hint?: string
  children: React.ReactNode
  wide?: boolean
}) {
  return (
    <div className={cn(wide ? 'col-span-2' : 'col-span-1')}>
      <Label>{label}</Label>
      {children}
      {hint && <div className="mt-1 text-[11px] leading-snug text-fg-subtle">{hint}</div>}
    </div>
  )
}

/* ---------- 输出卡片 ---------- */
export function OutputCard({
  title,
  value,
  copied,
  onCopy,
  mono,
  maxH = 'max-h-64',
}: {
  title: string
  value: string
  copied: boolean
  onCopy: () => void
  mono?: boolean
  maxH?: string
}) {
  const { t } = useI18n()
  return (
    <div className="rounded-xl border border-border bg-surface">
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <span className="text-[12px] font-medium text-fg-muted">{title}</span>
        <Button size="xs" variant="ghost" onClick={onCopy}>
          {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
          {copied ? t('ui.copied') : t('ui.copy')}
        </Button>
      </div>
      <pre
        className={cn(
          'overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 text-[12.5px] leading-relaxed text-fg',
          mono ? 'font-mono' : 'font-sans',
          maxH,
        )}
      >
        {value}
      </pre>
    </div>
  )
}

/* ---------- DiffView ----------
 * 通用逐行对比（版本回滚 / 同步冲突共用）。
 * 约定：红删 = 仅 a 有，绿增 = 仅 b 有。diff 库懒加载，别把 diff 打进主包。
 */
export function DiffView({ a, b, maxHeight = 'max-h-[240px]' }: { a: string; b: string; maxHeight?: string }) {
  const { t } = useI18n()
  const [parts, setParts] = useState<Change[] | null>(null)
  useEffect(() => {
    let cancelled = false
    setParts(null)
    void import('diff')
      .then(({ diffLines }) => {
        if (!cancelled) setParts(diffLines(a, b))
      })
      .catch(() => {
        // 懒加载 chunk 失败时不永久卡在加载态，回退展示原文（React 文本节点自动转义）
        if (!cancelled) setParts([{ value: a || ' ', added: false, removed: false } as Change])
      })
    return () => {
      cancelled = true
    }
  }, [a, b])
  return (
    <div
      className={cn(
        'mt-2 overflow-auto rounded-lg bg-surface-2 p-2 font-mono text-[11.5px] leading-relaxed',
        maxHeight,
      )}
    >
      {parts === null ? (
        <div className="text-fg-subtle">{t('ui.diff.loading')}</div>
      ) : (
        parts.map((p, i) => (
          <div
            key={i}
            className={cn(
              'whitespace-pre-wrap',
              p.added && 'bg-ok/15 text-ok',
              p.removed && 'bg-danger/15 text-danger line-through',
            )}
          >
            {p.value}
          </div>
        ))
      )}
    </div>
  )
}

/* ---------- DiffCompare ----------
 * 两版对比面板：版本标签 + 行增减徽标 + DiffView。a=旧版（红删）b=新版（绿增）。
 */
export function DiffCompare({
  aLabel,
  aText,
  bLabel,
  bText,
  maxHeight,
}: {
  aLabel: string
  aText: string
  bLabel: string
  bText: string
  maxHeight?: string
}) {
  const { t } = useI18n()
  const stats = lineDiffStats(aText, bText)
  return (
    <div className="mt-2 rounded-lg border border-border p-2.5">
      <div className="flex items-center gap-2 text-[11.5px]">
        <span className="rounded bg-danger/15 px-1.5 py-0.5 font-mono text-danger">{aLabel}</span>
        <span className="text-fg-subtle">→</span>
        <span className="rounded bg-ok/15 px-1.5 py-0.5 font-mono text-ok">{bLabel}</span>
        <span className="ml-auto text-fg-muted">
          <span className="text-ok">+{stats.added}</span> <span className="text-danger">-{stats.removed}</span>
          {t('ui.diff.lines')}
        </span>
      </div>
      <DiffView a={aText} b={bText} maxHeight={maxHeight} />
    </div>
  )
}

/* ---------- Modal ---------- */
export function Modal({
  open,
  onClose,
  title,
  children,
  width = 'max-w-2xl',
  footer,
}: {
  open: boolean
  onClose: () => void
  title: React.ReactNode
  children: React.ReactNode
  width?: string
  footer?: React.ReactNode
}) {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useMemo(() => `modal-title-${Math.random().toString(36).slice(2, 8)}`, [])
  useDialogFocus(open, dialogRef, onClose)

  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-auto bg-black/50 p-4 pt-[6vh] backdrop-blur-sm">
      <div className="absolute inset-0" onClick={onClose} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cn('pf-anim relative w-full rounded-2xl border border-border bg-surface shadow-2xl', width)}
      >
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <div id={titleId} className="text-[15px] font-semibold">
            {title}
          </div>
          <IconButton aria-label={t('ui.close')} title={t('ui.close')} onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
        <div className="max-h-[68vh] overflow-auto px-5 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-border px-5 py-3">{footer}</div>}
      </div>
    </div>,
    document.body,
  )
}

/* ---------- Drawer ---------- */
export function Drawer({
  open,
  onClose,
  children,
  width = 'w-[min(680px,92vw)]',
  label: labelProp,
}: {
  open: boolean
  onClose: () => void
  children: React.ReactNode
  width?: string
  /** 抽屉的可访问名称（role=dialog 必须有可读名称） */
  label?: string
}) {
  const { t } = useI18n()
  const drawerRef = useRef<HTMLDivElement>(null)
  useDialogFocus(open, drawerRef, onClose)
  const label = labelProp ?? t('ui.drawer.label')

  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-40 flex justify-end">
      <div className="absolute inset-0 bg-black/45 backdrop-blur-[2px]" onClick={onClose} />
      <div
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={cn('pf-drawer relative flex h-full flex-col border-l border-border bg-surface shadow-2xl', width)}
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}

/* ---------- Toasts ---------- */
export function Toasts() {
  const toasts = useUI((s) => s.toasts)
  const dismiss = useUI((s) => s.dismissToast)
  return createPortal(
    <div
      aria-live="polite"
      role="status"
      className="pointer-events-none fixed bottom-5 left-1/2 z-[60] flex -translate-x-1/2 flex-col items-center gap-2"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          onClick={() => dismiss(t.id)}
          className={cn(
            'pf-anim pointer-events-auto cursor-pointer rounded-lg px-3.5 py-2 text-[13px] font-medium shadow-lg',
            t.kind === 'ok' && 'bg-ok text-black',
            t.kind === 'error' && 'bg-danger text-white',
            t.kind === 'info' && 'bg-surface-3 text-fg',
          )}
        >
          {t.message}
          {t.action && (
            <button
              className="ml-2 rounded-md bg-black/15 px-2 py-0.5 text-[12px] font-semibold hover:bg-black/25"
              onClick={(e) => {
                e.stopPropagation()
                t.action?.onClick()
                dismiss(t.id)
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>,
    document.body,
  )
}

/* ---------- Confirm / Prompt / Choice ----------
 * 应用内对话框统一入口，替代 window.confirm / window.prompt：
 * 原生对话框在 Tauri / 深色主题下风格突兀，且无法做多按钮语义（如源删除三态）。
 * 三种能力共用一个 Modal 节点，组件里同时取用即可。
 */
type ChoiceItem = { label: string; value: string; variant?: 'primary' | 'ghost' | 'outline' | 'danger' | 'subtle' }

export function useConfirm() {
  const { t } = useI18n()
  const [state, setState] = React.useState<
    | { kind: 'confirm'; message: string; onOk: () => void }
    | { kind: 'prompt'; message: string; defaultValue: string; onOk: (v: string | null) => void }
    | { kind: 'choose'; message: string; choices: ChoiceItem[]; onOk: (v: string | null) => void }
    | null
  >(null)
  const [text, setText] = React.useState('')

  // 用 ref 取最新 state，让 cancel 引用稳定——否则 Modal 的 onClose 每次渲染换引用，
  // 焦点 effect 反复触发，抢走 prompt 输入框的焦点
  const stateRef = React.useRef(state)
  stateRef.current = state

  /** 二选一确认（破坏性操作用红色「确定」） */
  const confirm = (message: string, onOk: () => void) => setState({ kind: 'confirm', message, onOk })

  /** 单行输入；取消 / Esc / 关闭回调 null */
  const prompt = (message: string, defaultValue: string, onOk: (v: string | null) => void) => {
    setText(defaultValue)
    setState({ kind: 'prompt', message, defaultValue, onOk })
  }

  /** 多按钮选择（如源删除三态）；Esc / 遮罩 = 不动作 */
  const choose = (message: string, choices: ChoiceItem[], onOk: (v: string | null) => void) =>
    setState({ kind: 'choose', message, choices, onOk })

  const cancel = React.useCallback(() => {
    const s = stateRef.current
    if (s?.kind === 'prompt') s.onOk(null)
    setState(null)
  }, [])

  const node = (
    <Modal
      open={!!state}
      onClose={cancel}
      title={
        state?.kind === 'prompt'
          ? t('ui.confirm.titleInput')
          : state?.kind === 'choose'
            ? t('ui.confirm.titleChoose')
            : t('ui.confirm.titleConfirm')
      }
      width="max-w-sm"
      footer={
        state?.kind === 'choose' ? (
          <>
            <Button variant="ghost" onClick={cancel}>
              {t('common.cancel')}
            </Button>
            {state.choices.map((c) => (
              <Button
                key={c.value}
                variant={c.variant ?? 'subtle'}
                onClick={() => {
                  state.onOk(c.value)
                  setState(null)
                }}
              >
                {c.label}
              </Button>
            ))}
          </>
        ) : state?.kind === 'prompt' ? (
          <>
            <Button variant="ghost" onClick={cancel}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                state.onOk(text)
                setState(null)
              }}
            >
              {t('ui.confirm.ok')}
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={() => setState(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                state?.onOk()
                setState(null)
              }}
            >
              {t('ui.confirm.ok')}
            </Button>
          </>
        )
      }
    >
      <div className="text-[13px] leading-relaxed text-fg-muted">{state?.message}</div>
      {state?.kind === 'prompt' && (
        <Input
          className="mt-3"
          value={text}
          autoFocus
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              state.onOk(text)
              setState(null)
            }
          }}
        />
      )}
    </Modal>
  )
  return { confirm, prompt, choose, node }
}

/* ---------- 测量容器尺寸 ---------- */
export function useElementSize<T extends HTMLElement>() {
  const ref = useRef<T | null>(null)
  const [size, setSize] = React.useState({ width: 0, height: 0 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect
      if (r) setSize({ width: r.width, height: r.height })
    })
    ro.observe(el)
    setSize({ width: el.clientWidth, height: el.clientHeight })
    return () => ro.disconnect()
  }, [])
  return { ref, ...size }
}

/* ---------- 星级评分 ---------- */
export function StarRating({
  value,
  onChange,
  size = 16,
  readOnly = false,
}: {
  value?: number
  onChange?: (v: number | undefined) => void
  size?: number
  readOnly?: boolean
}) {
  const { t } = useI18n()
  const [hover, setHover] = React.useState<number | null>(null)
  const display = hover ?? value ?? 0
  return (
    <span role="radiogroup" className="inline-flex items-center gap-0.5" onMouseLeave={() => setHover(null)}>
      {[1, 2, 3, 4, 5].map((n) => {
        const filled = n <= display
        return (
          <button
            key={n}
            type="button"
            role="radio"
            aria-checked={value === n}
            disabled={readOnly}
            className={cn('transition-colors', readOnly ? 'cursor-default' : 'cursor-pointer hover:scale-110')}
            style={{ fontSize: size, lineHeight: 1 }}
            onMouseEnter={() => !readOnly && setHover(n)}
            onClick={() => {
              if (readOnly || !onChange) return
              // 点当前值 = 取消评分
              onChange(value === n ? undefined : n)
            }}
            aria-label={t('ui.stars', { count: n })}
          >
            {filled ? '★' : '☆'}
          </button>
        )
      })}
    </span>
  )
}
