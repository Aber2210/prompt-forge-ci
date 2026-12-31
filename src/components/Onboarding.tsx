import { useMemo, useState } from 'react'
import { Search, Command, CloudUpload, ChevronRight, ChevronLeft, Download } from 'lucide-react'
import { Button, Modal } from './ui.tsx'
import { cn } from '../lib/utils.ts'
import { useI18n } from '../hooks/useI18n.ts'
import type { TFunction } from '../lib/i18n.ts'

/**
 * 新手引导：首次进入的 4 步浮层（搜索语法 / Ctrl K / 导入与变量使用 / 同步入口）。
 *
 * 只在第一次启动出现（localStorage 标记），跳过或走完都记为已读；
 * 想再看可从命令面板「新手引导」再次打开（actions 里挂了入口）。
 */

const SEEN_KEY = 'pf:onboarded'

export function hasSeenOnboarding(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === '1'
  } catch {
    return true
  } // 读不到就别打扰
}

interface Step {
  icon: React.ReactNode
  title: string
  body: React.ReactNode
}

/** 步骤文案随当前语言重建；代码示例（group:绘画 等）也是字典项，便于英文语境替换示例词 */
function buildSteps(t: TFunction): Step[] {
  const codeCls = 'rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11.5px]'
  return [
    {
      icon: <Search size={18} />,
      title: t('onboarding.step1.title'),
      body: (
        <div className="space-y-2 text-[12.5px] leading-relaxed text-fg-muted">
          <p>{t('onboarding.step1.p')}</p>
          <ul className="space-y-1.5">
            <li>
              <code className={codeCls}>{t('onboarding.step1.codeGroup')}</code> {t('onboarding.step1.li1')}
            </li>
            <li>
              <code className={codeCls}>{t('onboarding.step1.codeTag')}</code> /{' '}
              <code className={codeCls}>{t('onboarding.step1.codeHash')}</code> {t('onboarding.step1.li2')}
            </li>
            <li>
              <code className={codeCls}>is:fav</code>
              {t('onboarding.step1.sep')}
              <code className={codeCls}>is:var</code>
              {t('onboarding.step1.vars')}
              {t('onboarding.step1.sep')}
              <code className={codeCls}>type:code</code>
            </li>
            <li>
              <code className={codeCls}>{t('onboarding.step1.codePhrase')}</code> {t('onboarding.step1.exact')}
              <code className={codeCls}>{t('onboarding.step1.codeExclude')}</code> {t('onboarding.step1.exclude')}
            </li>
          </ul>
        </div>
      ),
    },
    {
      icon: <Command size={18} />,
      title: t('onboarding.step2.title'),
      body: (
        <div className="space-y-2 text-[12.5px] leading-relaxed text-fg-muted">
          <p>
            {t('onboarding.step2.p1')}
            <code className={codeCls}>Ctrl K</code>
            {t('onboarding.step2.p2')}
            <code className={codeCls}>⌘ K</code>
            {t('onboarding.step2.p3')}
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t('onboarding.step2.li1')}</li>
            <li>{t('onboarding.step2.li2')}</li>
            <li>{t('onboarding.step2.li3')}</li>
          </ul>
          <p>{t('onboarding.step2.p4')}</p>
        </div>
      ),
    },
    {
      icon: <Download size={18} />,
      title: t('onboarding.stepImport.title'),
      body: (
        <div className="space-y-2 text-[12.5px] leading-relaxed text-fg-muted">
          <p>{t('onboarding.stepImport.p1')}</p>
          <p>
            {t('onboarding.stepImport.p2')} <code className={codeCls}>{'{{topic}}'}</code>
          </p>
          <p>{t('onboarding.stepImport.p3')}</p>
        </div>
      ),
    },
    {
      icon: <CloudUpload size={18} />,
      title: t('onboarding.step3.title'),
      body: (
        <div className="space-y-2 text-[12.5px] leading-relaxed text-fg-muted">
          <p>{t('onboarding.step3.p1')}</p>
          <p>{t('onboarding.step3.p2')}</p>
          <p>{t('onboarding.step3.p3')}</p>
        </div>
      ),
    },
  ]
}

export function Onboarding({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(0)
  const { t } = useI18n()
  const steps = useMemo(() => buildSteps(t), [t])
  const last = step === steps.length - 1

  const finish = () => {
    try {
      localStorage.setItem(SEEN_KEY, '1')
    } catch {
      /* 忽略 */
    }
    onDone()
  }

  return (
    <Modal
      open
      onClose={finish}
      title={t('onboarding.title')}
      width="max-w-lg"
      footer={
        <div className="flex w-full items-center">
          <Button variant="ghost" size="sm" onClick={finish}>
            {t('onboarding.skip')}
          </Button>
          <div className="ml-auto flex items-center gap-2">
            <span className="text-[11px] text-fg-subtle">
              {step + 1} / {steps.length}
            </span>
            {step > 0 && (
              <Button variant="outline" size="sm" onClick={() => setStep(step - 1)}>
                <ChevronLeft size={13} /> {t('onboarding.prev')}
              </Button>
            )}
            <Button variant="primary" size="sm" onClick={() => (last ? finish() : setStep(step + 1))}>
              {last ? (
                t('onboarding.start')
              ) : (
                <>
                  {t('onboarding.next')} <ChevronRight size={13} />
                </>
              )}
            </Button>
          </div>
        </div>
      }
    >
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
          {steps[step].icon}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold">{steps[step].title}</div>
          <div className="mt-1.5">{steps[step].body}</div>
        </div>
      </div>
      <div className="mt-4 flex justify-center gap-1.5">
        {steps.map((_, i) => (
          <button
            key={i}
            aria-label={t('onboarding.stepLabel', { n: i + 1 })}
            onClick={() => setStep(i)}
            className={cn(
              'h-1.5 rounded-full transition-all',
              i === step ? 'w-5 bg-accent' : 'w-1.5 bg-border hover:bg-fg-subtle',
            )}
          />
        ))}
      </div>
    </Modal>
  )
}
