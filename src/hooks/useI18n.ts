import { useCallback, useSyncExternalStore } from 'react'
import {
  getLang,
  setLang,
  subscribeLang,
  translate,
  type I18nKey,
  type I18nParams,
  type Lang,
  type TFunction,
} from '../lib/i18n.ts'

/**
 * 界面国际化 hook：订阅语言变化并返回当前语言与绑定语言的 t。
 * 组件里 `const { t } = useI18n()`；设置页用 `{ lang, setLang }` 切换。
 */
export function useI18n(): {
  lang: Lang
  t: TFunction
  setLang: (next: string) => Lang
} {
  const lang = useSyncExternalStore(subscribeLang, getLang, () => 'zh' as const)
  const t = useCallback<TFunction>((key: I18nKey, params?: I18nParams) => translate(lang, key, params), [lang])
  return { lang, t, setLang }
}
