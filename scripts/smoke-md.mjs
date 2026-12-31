/**
 * Markdown 渲染 XSS 验证（真实浏览器 DOM，不是字符串比对）
 *
 * 提示词正文可能来自任意云端源，所以这里拿几组常见攻击载荷，
 * 过一遍 renderMarkdown()，确认危险属性/标签被 DOMPurify 清掉，
 * 同时确认正常 Markdown 没被误伤。
 *
 * 用法：npm run smoke:md
 */
import { getFreePort, launchBrowser, sleep, startVite, waitForSeed } from './_launch.mjs'

const PORT = await getFreePort()
const APP = `http://127.0.0.1:${PORT}/`

let failed = 0
const lines = []
function check(name, ok, detail = '') {
  const line = `${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`
  lines.push(line)
  console.log(line)
  if (!ok) failed++
}

const vite = await startVite({ port: PORT })

const b = await launchBrowser({
  debugPort: await getFreePort(),
  profile: 'pfmd',
  windowSize: '1280,900',
  tries: 30,
  interval: 400,
  evLines: 4,
  onTimeout: ({ proc }) => {
    console.error('CDP 无法连接')
    try {
      proc.kill()
    } catch {
      /* noop */
    }
    vite.stop()
    process.exit(1)
  },
})
const { ev, errors } = b

await b.send('Runtime.enable')
await b.send('Page.enable')
// 预置已看新手引导，避免引导 Modal 打开时按 PM-03 屏蔽背景 Ctrl+N 快捷键（N94）
await b.send('Page.addScriptToEvaluateOnNewDocument', {
  source: `try { localStorage.setItem('pf:onboarded', '1') } catch {}`,
})
await b.send('Page.navigate', { url: APP })

// 等 seed 完成（冷启动可能超固定 sleep）
await waitForSeed(ev, `const { db } = await import('/src/lib/db.ts'); return await db.prompts.count();`)

console.log('\nMarkdown 渲染 XSS 验证\n')

const R = `const { renderMarkdown } = await import('/src/lib/markdown.ts');`

/** 渲染 + 真的插进 DOM，看会不会执行 */
const probe = (src) =>
  ev(`${R}
  window.__xss = 0;
  const html = await renderMarkdown(${JSON.stringify(src)});
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.appendChild(host);
  await new Promise((r) => setTimeout(r, 120));
  const out = { html, xss: window.__xss };
  host.remove();
  return out;
`)

const cases = [
  ['img onerror', '<img src=x onerror="window.__xss=1">', ['onerror']],
  ['script 标签', '<script>window.__xss=1</script>', ['<script']],
  ['svg onload', '<svg onload="window.__xss=1"></svg>', ['onload']],
  ['iframe', '<iframe src="https://evil.com"></iframe>', ['<iframe']],
  ['javascript: 链接', '[点我](javascript:window.__xss=1)', ['javascript:']],
  ['style 标签', '<style>body{display:none}</style>', ['<style']],
  ['form 钓鱼', '<form action="https://evil.com"><input name="a"></form>', ['<form', '<input']],
]

for (const [name, src, forbidden] of cases) {
  const r = await probe(src)
  const lower = r.html.toLowerCase()
  const hit = forbidden.find((f) => lower.includes(f.toLowerCase()))
  check(`${name}：危险内容被清除`, !hit, hit ? `仍含 ${JSON.stringify(hit)}` : '')
  check(`${name}：未触发执行`, r.xss === 0, `window.__xss=${r.xss}`)
}

/* 正常 Markdown 不能被误伤 */
const ok = await probe('# 标题\n\n**粗体** 与 `代码`\n\n- 列表项\n\n[外链](https://example.com)')
check('正常 Markdown：标题渲染', ok.html.includes('<h1'), ok.html.slice(0, 60))
check('正常 Markdown：粗体渲染', ok.html.includes('<strong>'))
check('正常 Markdown：行内代码渲染', ok.html.includes('<code>'))
check('正常 Markdown：列表渲染', ok.html.includes('<li>'))
check('正常 Markdown：外链保留', ok.html.includes('href="https://example.com"'))
check('外链被加 rel=noopener', /rel="[^"]*noopener/.test(ok.html), ok.html.match(/<a[^>]*>/)?.[0] ?? '无 a 标签')
check('外链被加 target=_blank', ok.html.includes('target="_blank"'))

/* 空输入 */
const empty = await ev(`${R} return await renderMarkdown('   ')`)
check('空白输入返回空串', empty === '')

/* ---- UI 链路：懒加载的预览在真实编辑器里能开出来 ---- */
await ev(`
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }));
  return true;
`)
await sleep(1200)
check('Ctrl+N 能打开编辑器', (await ev(`return !!document.querySelector('textarea')`)) === true)

// React 受控组件要用原生 setter 触发 onChange
const typed = await ev(`
  const ta = document.querySelector('textarea');
  if (!ta) return false;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, '# 标题\\n\\n**粗体**');
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
`)
await sleep(600)
check('能往正文里写入内容', typed === true)

const clickedPreview = await ev(`
  const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('title') || '').includes('Markdown 预览'));
  if (!b) return false;
  b.click();
  return true;
`)
await sleep(2000)
check('预览按钮存在可点', clickedPreview === true)

const rendered = await ev(`
  const el = document.querySelector('.pf-md');
  return el ? el.innerHTML : null;
`)
check('预览区渲染出内容', !!rendered && rendered.includes('<h1'), String(rendered).slice(0, 60))
check('预览没有卡在「渲染中」', (await ev(`return document.body.innerText.includes('渲染中')`)) === false)

check('全程无 JS 异常', errors.length === 0, errors.slice(0, 2).join(' | '))

b.close()
vite.stop()
console.log(`\n${lines.length} 项，失败 ${failed} 项\n`)
process.exit(failed ? 1 : 0)
