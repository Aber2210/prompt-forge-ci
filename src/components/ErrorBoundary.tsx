import { Component, type ReactNode } from 'react'
import { recordDiag } from '../lib/diagnostics.ts'
import { getLang, translate } from '../lib/i18n.ts'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/**
 * 全局错误边界：渲染异常时兜底展示「恢复 / 重新加载」，而不是白屏，
 * 并把错误栈记录进诊断日志，供用户导出诊断包排查。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: { componentStack?: string }): void {
    recordDiag('error', error.message, `${error.stack ?? ''}\n${info.componentStack ?? ''}`)
  }

  render() {
    if (this.state.error) {
      const lang = getLang()
      return (
        <div className="flex min-h-screen items-center justify-center p-6">
          <div className="w-full max-w-md rounded-xl border border-border bg-surface p-5 text-center">
            <div className="text-[15px] font-medium">{translate(lang, 'error.title')}</div>
            <div className="mt-1.5 break-words text-[12px] leading-relaxed text-fg-muted">
              {this.state.error.message}
            </div>
            <div className="mt-4 flex justify-center gap-2">
              <button
                className="rounded-lg border border-border px-3 py-1.5 text-[12.5px] hover:bg-surface-2"
                onClick={() => this.setState({ error: null })}
              >
                {translate(lang, 'error.retry')}
              </button>
              <button
                className="rounded-lg border border-border px-3 py-1.5 text-[12.5px] hover:bg-surface-2"
                onClick={() => window.location.reload()}
              >
                {translate(lang, 'error.reload')}
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
