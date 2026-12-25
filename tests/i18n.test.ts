import { createElement } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LANG_KEY, getLang, setLang, subscribeLang, translate } from '../src/lib/i18n.ts'
import { DICTS, LANGS, en, zh, type I18nKey } from '../src/lib/i18n-dict.ts'
import { useI18n } from '../src/hooks/useI18n.ts'
import { Onboarding } from '../src/components/Onboarding.tsx'
import { SettingsDialog } from '../src/components/SettingsDialog.tsx'

/** 每个用例后复位：存储由 tests/setup.ts 统一清空，这里保证语言回到默认中文、DOM lang 复原 */
afterEach(() => {
  setLang('zh')
  localStorage.removeItem(LANG_KEY)
  document.documentElement.lang = ''
})

describe('i18n 默认语言与 localStorage 读取', () => {
  it('无存储值时默认中文，并把 <html lang> 同步为 zh-CN', () => {
    localStorage.removeItem(LANG_KEY)
    expect(getLang()).toBe('zh')
    expect(document.documentElement.lang).toBe('zh-CN')
  })

  it('读取持久化的 en 并同步 <html lang>', () => {
    localStorage.setItem(LANG_KEY, 'en')
    expect(getLang()).toBe('en')
    expect(document.documentElement.lang).toBe('en')
  })

  it.each(['fr', 'EN', '', '{"lang":"en"}', 'zh-CN', ' english'])('非法存储值 %j 回退中文', (bad) => {
    localStorage.setItem(LANG_KEY, bad)
    expect(getLang()).toBe('zh')
    expect(document.documentElement.lang).toBe('zh-CN')
  })

  it('localStorage 读取抛错时回退中文（不崩溃）', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked')
    })
    try {
      expect(getLang()).toBe('zh')
      expect(document.documentElement.lang).toBe('zh-CN')
    } finally {
      spy.mockRestore()
      // 让内部 storageUnavailable 兜底标志经一次成功写入复位
      setLang('zh')
    }
  })
})

describe('setLang 持久化 / 通知 / 去重 / 非法值', () => {
  it('写入 localStorage、同步 DOM lang、通知订阅者与 window 事件', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeLang(listener)
    const onEvent = vi.fn()
    window.addEventListener('pf:langchange', onEvent)
    try {
      expect(setLang('en')).toBe('en')
      expect(localStorage.getItem(LANG_KEY)).toBe('en')
      expect(getLang()).toBe('en')
      expect(document.documentElement.lang).toBe('en')
      expect(listener).toHaveBeenCalledTimes(1)
      expect(onEvent).toHaveBeenCalledTimes(1)
      expect((onEvent.mock.calls[0][0] as CustomEvent).detail).toBe('en')
    } finally {
      window.removeEventListener('pf:langchange', onEvent)
      unsubscribe()
    }
  })

  it('相同语言去重：不重复通知、不重复派发事件', () => {
    setLang('zh')
    const listener = vi.fn()
    const onEvent = vi.fn()
    const unsubscribe = subscribeLang(listener)
    window.addEventListener('pf:langchange', onEvent)
    try {
      expect(setLang('zh')).toBe('zh')
      expect(listener).not.toHaveBeenCalled()
      expect(onEvent).not.toHaveBeenCalled()
      setLang('en')
      setLang('en')
      expect(listener).toHaveBeenCalledTimes(1)
      expect(onEvent).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('pf:langchange', onEvent)
      unsubscribe()
    }
  })

  it('非法参数被忽略：保持当前语言、不改存储、不通知', () => {
    setLang('en')
    const listener = vi.fn()
    const unsubscribe = subscribeLang(listener)
    try {
      expect(setLang('fr')).toBe('en')
      expect(setLang('')).toBe('en')
      expect(setLang('EN')).toBe('en')
      expect(localStorage.getItem(LANG_KEY)).toBe('en')
      expect(getLang()).toBe('en')
      expect(document.documentElement.lang).toBe('en')
      expect(listener).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it('取消订阅后不再收到通知', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeLang(listener)
    unsubscribe()
    setLang('en')
    expect(listener).not.toHaveBeenCalled()
  })

  it('localStorage 写入抛错时仍切换（内存兜底），不崩溃', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded')
    })
    const listener = vi.fn()
    const unsubscribe = subscribeLang(listener)
    try {
      expect(setLang('en')).toBe('en')
      expect(getLang()).toBe('en')
      expect(document.documentElement.lang).toBe('en')
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
      spy.mockRestore()
      // 恢复存储读写并回到默认中文
      setLang('zh')
      localStorage.removeItem(LANG_KEY)
    }
  })
})

describe('字典完整性与回退策略', () => {
  it('zh / en 键集合一致，且每个值非空', () => {
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(enKeys).toEqual(zhKeys)
    for (const key of zhKeys) {
      expect(zh[key as I18nKey].trim().length, `zh:${key}`).toBeGreaterThan(0)
      expect(en[key as I18nKey].trim().length, `en:${key}`).toBeGreaterThan(0)
    }
    expect(Object.keys(DICTS).sort()).toEqual(['en', 'zh'])
    expect(LANGS.map((l) => l.value)).toEqual(['zh', 'en'])
  })

  it('缺键回退：en 缺键回退 zh；两边都缺时返回 key 本身', () => {
    const saved = en['sidebar.nav.all']
    try {
      delete (en as Partial<Record<I18nKey, string>>)['sidebar.nav.all']
      expect(translate('en', 'sidebar.nav.all')).toBe('全部')
    } finally {
      en['sidebar.nav.all'] = saved
    }
    expect(translate('zh', 'no.such.key' as I18nKey)).toBe('no.such.key')
    expect(translate('en', 'no.such.key' as I18nKey)).toBe('no.such.key')
  })

  it('插值：多占位符替换（含数字）', () => {
    expect(translate('zh', 'topbar.count.shown', { shown: 3, total: 10 })).toBe('3 / 10 条')
    expect(translate('en', 'topbar.count.shown', { shown: 3, total: 10 })).toBe('3 / 10 items')
    expect(translate('zh', 'sidebar.promptCount', { count: 0 })).toBe('0 条提示词')
  })

  it('插值：缺少参数时保留原占位符，不出现 undefined', () => {
    expect(translate('zh', 'topbar.count.shown', { shown: 3 })).toBe('3 / {total} 条')
    expect(translate('en', 'sidebar.deleteGroupConfirm', { name: 'Work' })).toContain('{scope}')
    expect(translate('en', 'sidebar.deleteGroupConfirm', { name: 'Work' })).not.toContain('undefined')
  })

  it('插值：替换值中的 $& / $1 / 花括号等特殊字符按字面量输出，且不做二次替换', () => {
    const name = "$& $1 {total} 'quoted' \\"
    const out = translate('en', 'topbar.saveView.savedToast', { name })
    expect(out).toBe(`Saved "${name}"`)
  })

  it('未传 params 时原样返回模板（占位符保留）', () => {
    expect(translate('zh', 'topbar.saveView.savedToast')).toBe('已保存「{name}」')
  })
})

describe('React hook 与组件语言切换', () => {
  function Probe() {
    const { lang, t, setLang: change } = useI18n()
    return createElement(
      'div',
      null,
      createElement('span', { 'data-testid': 'lang' }, lang),
      createElement('span', { 'data-testid': 'label' }, t('sidebar.nav.all')),
      createElement('button', { onClick: () => change('en') }, 'to-en'),
      createElement('button', { onClick: () => change('zh') }, 'to-zh'),
    )
  }

  it('useI18n 订阅语言变化：切换后无需重新挂载即更新文本', () => {
    render(createElement(Probe))
    expect(screen.getByTestId('lang').textContent).toBe('zh')
    expect(screen.getByTestId('label').textContent).toBe('全部')

    act(() => {
      setLang('en')
    })
    expect(screen.getByTestId('lang').textContent).toBe('en')
    expect(screen.getByTestId('label').textContent).toBe('All')
    expect(document.documentElement.lang).toBe('en')

    act(() => {
      screen.getByText('to-zh').click()
    })
    expect(screen.getByTestId('lang').textContent).toBe('zh')
    expect(screen.getByTestId('label').textContent).toBe('全部')
  })

  it('持久化恢复：下次挂载直接以 localStorage 中的语言渲染', () => {
    localStorage.setItem(LANG_KEY, 'en')
    render(createElement(Probe))
    expect(screen.getByTestId('lang').textContent).toBe('en')
    expect(screen.getByTestId('label').textContent).toBe('All')
    expect(document.documentElement.lang).toBe('en')
  })

  it('设置 → 常规：语言下拉切换即时生效并持久化', () => {
    render(
      createElement(SettingsDialog, {
        open: true,
        onClose: () => {},
        proxy: 'direct',
        setProxyMode: () => {},
      }),
    )
    const select = screen.getByDisplayValue('中文')
    expect(select).toBeTruthy()
    expect(screen.getByText('界面语言')).toBeTruthy()

    fireEvent.change(select, { target: { value: 'en' } })
    expect(localStorage.getItem(LANG_KEY)).toBe('en')
    expect(document.documentElement.lang).toBe('en')
    expect((select as HTMLSelectElement).value).toBe('en')
    expect(screen.getByText('Interface language')).toBeTruthy()
  })

  it('Onboarding 英文/中文切换即时生效且保留当前步骤', () => {
    render(createElement(Onboarding, { onDone: () => {} }))
    expect(screen.getByText('欢迎使用 PromptForge')).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Welcome to PromptForge')).toBeTruthy()
    expect(screen.getByText('Skip')).toBeTruthy()

    act(() => {
      screen.getByRole('button', { name: /Next/ }).click()
    })
    expect(screen.getByText('Ctrl K command palette')).toBeTruthy()

    act(() => {
      setLang('zh')
    })
    expect(screen.getByText('Ctrl K 命令面板')).toBeTruthy()
    expect(screen.getByText('上一步')).toBeTruthy()
  })
})
