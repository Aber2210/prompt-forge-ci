/**
 * 基础冒烟测试（真实浏览器 + 真断言，绝不 ERR_CONNECTION_REFUSED 假绿，M-104）：
 *   - 默认模式（不传参数）：自起独立随机空闲端口的 Vite dev server 进行冒烟，结束自动清理；
 *   - 指定 URL 模式（node scripts/smoke.mjs http://localhost:5173/）：先探测目标可达再测该实例；
 *   - 断言页面非 chrome-error、#root 有挂载内容、IndexedDB prompts 可读、编辑器抽屉与 Ctrl+K 命令面板可打开；
 *   - 任一断言失败或超时/异常退出码均为 1；finally/exit/看门狗确保浏览器与 Vite 不残留。
 */
import { getFreePort, launchBrowser, startVite } from './_launch.mjs'

const externalUrl = process.argv[2]
const logs = []
let failed = 0
let total = 0

function check(name, ok, detail = '') {
  total++
  if (!ok) failed++
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
}

let vite = null
let b = null
let watchdog = null

async function cleanup() {
  if (watchdog) clearTimeout(watchdog)
  try {
    if (b) await b.close()
  } catch {
    /* noop */
  }
  try {
    vite?.stop()
  } catch {
    /* noop */
  }
}

try {
  let url = externalUrl
  if (url) {
    try {
      const r = await fetch(url)
      check('指定目标 URL 可访问（非连接拒绝）', r.ok, `${url} -> HTTP ${r.status}`)
    } catch (e) {
      check('指定目标 URL 可访问（非连接拒绝）', false, `${url} -> ${String(e?.message ?? e)}`)
      await cleanup()
      console.log(`\n${total} 项，失败 ${failed} 项\n`)
      process.exit(1)
    }
  } else {
    const port = await getFreePort()
    vite = await startVite({ port, tries: 120, interval: 500 })
    url = vite.url
    console.log(`自起 Vite dev server：${url}`)
  }

  const debugPort = await getFreePort()
  b = await launchBrowser({
    debugPort,
    profile: 'pfcdp',
    noProxy: true,
    delay: 500,
    tries: 60,
    interval: 500,
    timeoutMessage: '无法连接 CDP',
    onEvent(msg) {
      if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
        logs.push(
          `[${msg.params.type}] ${(msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ')}`,
        )
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        logs.push(
          `[exception] ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`,
        )
      }
    },
  })
  const { send, ev } = b

  watchdog = setTimeout(() => {
    console.error('smoke 超过 120s 未完成，强制清理退出')
    void cleanup().finally(() => process.exit(1))
  }, 120_000)
  process.on('exit', () => {
    try {
      vite?.stop()
    } catch {
      /* noop */
    }
  })

  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.navigate', { url })

  // 轮询等页面渲染就绪（替代固定 sleep）
  let pageState = null
  let reloadedColdStart = false
  for (let i = 0; i < 120; i++) {
    pageState = await ev(`
      return {
        href: location.href,
        ready: document.readyState,
        rootChildren: document.getElementById('root')?.children.length ?? 0,
        text: document.body.innerText || '',
      }
    `).catch(() => null)
    if (pageState && pageState.ready !== 'loading' && pageState.rootChildren > 0) break
    // 冷启动 Vite 依赖预构建/优化重载期间首屏 HTML 先到而 #root 长时间为空：15s 后自动补一次真实 reload 再轮询
    if (i === 50 && !reloadedColdStart && (pageState?.rootChildren ?? 0) === 0) {
      reloadedColdStart = true
      await send('Page.reload', { ignoreCache: true }).catch(() => {})
    }
    await new Promise((r) => setTimeout(r, 300))
  }

  const text = String(pageState?.text ?? '')
  check(
    '页面非 chrome-error 连接拒绝页',
    !!pageState && !String(pageState.href).startsWith('chrome-error://'),
    pageState?.href,
  )
  check('React #root 已挂载内容', (pageState?.rootChildren ?? 0) > 0, `rootChildren=${pageState?.rootChildren}`)
  check(
    '页面正文正常且不含 ERR_CONNECTION_REFUSED',
    text.trim().length > 0 && !text.includes('ERR_CONNECTION_REFUSED'),
    `textLen=${text.trim().length}`,
  )

  // 新 profile 首启默认弹新手引导模态框：写入已读标记后刷新，再轮询等示例种子落库并渲染到列表
  await ev(`localStorage.setItem('pf:onboarded', '1'); return true;`).catch(() => {})
  await send('Page.reload', { ignoreCache: true })
  let sampleReady = false
  for (let i = 0; i < 100; i++) {
    const st = await ev(
      `return { children: document.getElementById('root')?.children.length ?? 0, hasSample: (document.body.innerText || '').includes('技术博客写作助手') }`,
    ).catch(() => null)
    if (st && st.children > 0 && st.hasSample) {
      sampleReady = true
      break
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  check('首启示例种子已落库并渲染到列表（示例条目可见）', sampleReady, `sampleReady=${sampleReady}`)

  const promptCount = await ev(`
    const req = indexedDB.open('prompt-forge');
    const db = await new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
    try {
      if (!db.objectStoreNames.contains('prompts')) return -1;
      const tx = db.transaction('prompts');
      return await new Promise((resolve, reject) => {
        const q = tx.objectStore('prompts').count();
        q.onsuccess = () => resolve(q.result);
        q.onerror = () => reject(q.error);
      });
    } finally {
      db.close();
    }
  `).catch(() => -1)
  check(
    'IndexedDB prompts 表可读取且含种子条目',
    typeof promptCount === 'number' && promptCount >= 1,
    `count=${promptCount}`,
  )

  // 交互 1：点击示例提示词卡片上的「编辑」按钮打开编辑器抽屉（轮询直到出现含正文 textarea 与保存入口的 dialog）
  let drawer = { found: false, hasSave: false }
  for (let i = 0; i < 20; i++) {
    drawer = await ev(`
      const dialogs = [...document.querySelectorAll('[role="dialog"]')];
      const edDialog = dialogs.find((d) => d.querySelector('textarea') && (d.innerText || '').includes('保存'));
      if (edDialog) return { found: true, hasSave: true };
      const cards = [...document.querySelectorAll('[class*="group/card"]')];
      const card = cards.find((c) => (c.innerText || '').includes('技术博客写作助手')) || cards[0];
      const editBtn = card?.querySelector('button[title="编辑"]');
      if (editBtn) editBtn.click();
      else card?.click();
      return { found: false, hasSave: false };
    `).catch(() => ({ found: false, hasSave: false }))
    if (drawer.found && drawer.hasSave) break
    await new Promise((r) => setTimeout(r, 300))
  }
  check('点击示例提示词可打开编辑器抽屉并含保存入口', drawer.found && drawer.hasSave, `found=${drawer.found}`)

  // 关闭抽屉再开命令面板
  await ev(`
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return true;
  `).catch(() => {})
  await new Promise((r) => setTimeout(r, 400))

  await ev(`
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    return true;
  `).catch(() => {})
  let palette = { text: '' }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250))
    palette = await ev(`
      const inputs = [...document.querySelectorAll('input')];
      const searchInput = inputs.find((inp) => (inp.placeholder || '').includes('搜索提示词'));
      const bodyText = document.body.innerText || '';
      const paletteText = searchInput ? ((searchInput.closest('div[class*="rounded"]')?.parentElement?.innerText) || searchInput.placeholder) : '';
      return { text: (searchInput ? searchInput.placeholder + '\\n' : '') + bodyText + '\\n' + paletteText };
    `).catch(() => ({ text: '' }))
    if (palette.text.includes('搜索提示词')) break
  }
  const paletteKeywords = ['搜索提示词', '新建提示词', '管理云端源']
  const missingPalette = paletteKeywords.filter((k) => !palette.text.includes(k))
  check('Ctrl+K 打开命令面板且关键字齐全', missingPalette.length === 0, missingPalette.join(',') || '全部命中')

  console.log('\n=== 控制台错误 / 警告摘要 ===')
  console.log(logs.length ? logs.slice(0, 10).join('\n') : '（无）')
  if (b.errors.length) console.log('CDP 页面异常:', b.errors.slice(0, 5).join(' | '))
} catch (e) {
  check('smoke 执行期间无未捕获异常', false, String(e?.stack ?? e).slice(0, 500))
} finally {
  await cleanup()
}

console.log(`\n${total} 项，失败 ${failed} 项\n`)
process.exit(failed ? 1 : 0)
