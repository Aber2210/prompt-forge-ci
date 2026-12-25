/**
 * Markdown 渲染：懒加载 + 强制消毒
 *
 * 提示词正文可能来自任意云端源（本项目的核心功能就是从 URL 导入），
 * 把 marked 的输出直接塞进 innerHTML 就是 XSS——<img onerror=...> 即可执行。
 * marked v15 已移除 sanitize 选项，官方要求外接 DOMPurify。
 *
 * marked + dompurify 合计约 90KB，只在真正打开预览时才加载，不拖慢首屏。
 */

type Marked = typeof import('marked').marked
type Purify = typeof import('dompurify').default

let loading: Promise<{ marked: Marked; purify: Purify }> | null = null

function load() {
  if (!loading) {
    loading = (async () => {
      const [m, d] = await Promise.all([import('marked'), import('dompurify')])
      const purify = d.default
      // 外链一律新窗口打开，并切断 window.opener，避免反向 Tab-nabbing
      purify.addHook('afterSanitizeAttributes', (node) => {
        const el = node as unknown as Element
        if (el?.tagName !== 'A') return
        const href = el.getAttribute('href') ?? ''
        // 覆盖 http/https 与协议相对（//evil.com）及 mailto/tel 外链；# 锚点保持页内跳转、
        // / 相对路径不动（避免把 SPA 内部路由错误地开新窗口）
        if (/^(https?:)?\/\//i.test(href) || /^(mailto|tel):/i.test(href)) {
          el.setAttribute('target', '_blank')
          el.setAttribute('rel', 'noopener noreferrer nofollow')
        }
      })
      return { marked: m.marked, purify }
    })()
  }
  return loading
}

/** 把 Markdown 渲染成可安全注入 innerHTML 的字符串 */
export async function renderMarkdown(src: string): Promise<string> {
  if (!src.trim()) return ''
  const { marked, purify } = await load()
  const raw = marked.parse(src, { async: false, gfm: true, breaks: true }) as string
  return purify.sanitize(raw, {
    USE_PROFILES: { html: true },
    // style 标签能带 @import / expression，form 系能做钓鱼
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed', 'link', 'meta'],
    FORBID_ATTR: ['style'],
    ALLOW_DATA_ATTR: false,
    // 只放行 http/https/mailto/tel 与 #、/ 开头的相对引用，
    // javascript: / data: / vbscript: 等协议一律剥离
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|[#/])/i,
  })
}
