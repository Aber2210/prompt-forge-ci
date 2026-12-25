/**
 * 窄屏基线（375px）：真实浏览器 + CDP 设备度量
 *
 * 断言主界面、编辑器、设置面板、使用面板在 375×812 下不产生横向滚动。
 * 失败时会列出溢出元素（tag/class/右边界），便于定位。
 *
 * 用法：node scripts/smoke-narrow.mjs
 */
import { launchBrowser, sleep, startVite } from './_launch.mjs'

const PORT = 5204
const APP = `http://127.0.0.1:${PORT}/`

let failed = 0
let total = 0
function check(name, ok, detail = '') {
  total++
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failed++
}

const vite = await startVite({ port: PORT })

const b = await launchBrowser({
  debugPort: 9336,
  profile: 'pf-narrow',
  delay: 2200,
  tries: 25,
  interval: 400,
  evLines: 3,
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
const { ev } = b

await b.send('Runtime.enable')
await b.send('Page.enable')
// 设备度量必须在导航前生效；--window-size 会被 headless 裁切，不能用来测布局
await b.send('Emulation.setDeviceMetricsOverride', {
  width: 375,
  height: 812,
  deviceScaleFactor: 1,
  mobile: false,
})
await b.send('Page.navigate', { url: APP })
await sleep(6000)

/** 返回溢出元素摘要（最多 6 条）：只查交互控件，容器溢出由 scrollWidth 兜住 */
const OVERFLOW = `
  const vw = window.innerWidth;
  const bad = [];
  for (const el of document.querySelectorAll('button, input, select, textarea, a[href], [role="button"]')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (r.right > vw + 1 || r.left < -1) {
      const label = (el.innerText || el.getAttribute('title') || el.getAttribute('placeholder') || '').trim().slice(0, 16);
      bad.push(el.tagName.toLowerCase() + '「' + label + '」[L' + Math.round(r.left) + ' R' + Math.round(r.right) + ']');
      if (bad.length >= 6) break;
    }
  }
  return {
    vw,
    scrollW: document.documentElement.scrollWidth,
    overflow: Math.max(0, document.documentElement.scrollWidth - vw),
    bad,
  };
`

console.log('\n窄屏基线（375px）\n')

let r = await ev(OVERFLOW)
check(
  '主界面无横向滚动且控件可达',
  r.scrollW <= r.vw + 1 && r.bad.length === 0,
  `scrollW=${r.scrollW} vw=${r.vw} · ${r.bad.join(' | ')}`,
)

r = await ev(`
  const { useUI } = await import('/src/store.ts');
  useUI.getState().setDialog('settings');
  await new Promise((r) => setTimeout(r, 500));
  ${OVERFLOW}
`)
check(
  '设置面板无横向滚动且控件可达',
  r.scrollW <= r.vw + 1 && r.bad.length === 0,
  `scrollW=${r.scrollW} · ${r.bad.join(' | ')}`,
)

r = await ev(`
  const { useUI } = await import('/src/store.ts');
  useUI.getState().setDialog(null);
  useUI.getState().setEditing('__new__');
  await new Promise((r) => setTimeout(r, 600));
  ${OVERFLOW}
`)
check(
  '编辑器无横向滚动且控件可达',
  r.scrollW <= r.vw + 1 && r.bad.length === 0,
  `scrollW=${r.scrollW} · ${r.bad.join(' | ')}`,
)

r = await ev(`
  const { useUI } = await import('/src/store.ts');
  const { db } = await import('/src/lib/db.ts');
  useUI.getState().setEditing(null);
  const p = await db.prompts.toCollection().first();
  if (p) useUI.getState().setRunPrompt(p);
  await new Promise((r) => setTimeout(r, 500));
  ${OVERFLOW}
`)
check(
  '使用面板无横向滚动且控件可达',
  r.scrollW <= r.vw + 1 && r.bad.length === 0,
  `scrollW=${r.scrollW} · ${r.bad.join(' | ')}`,
)

console.log(`\n${total} 项，失败 ${failed} 项\n`)
b.close()
vite.stop()
process.exit(failed ? 1 : 0)
