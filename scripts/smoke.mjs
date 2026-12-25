/**
 * 真·冒烟测试：用 CDP 连接无头 Edge，等待真实时间后读取页面文本与控制台错误。
 * 用法：node scripts/smoke.mjs http://localhost:5173/
 */
import { launchBrowser, sleep } from './_launch.mjs'

const url = process.argv[2] ?? 'http://localhost:5173/'
const logs = []

const b = await launchBrowser({
  debugPort: 9333,
  profile: 'pfcdp',
  noProxy: false,
  delay: 2500,
  tries: 20,
  interval: 500,
  timeoutMessage: '无法连接 CDP',
  onTimeout: ({ proc }) => {
    console.error('无法连接 CDP')
    try {
      proc.kill()
    } catch {
      /* noop */
    }
    process.exit(1)
  },
  onEvent(msg) {
    if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
      logs.push(`[${msg.params.type}] ${msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ')}`)
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      logs.push(`[exception] ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`)
    }
  },
})
const { send } = b

await send('Runtime.enable')
await send('Page.enable')
await send('Page.navigate', { url })
await sleep(6000)

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  return r.result?.result?.value
}

const text = await evalJs('document.body.innerText')
const promptCount = await evalJs(`(async () => {
  const req = indexedDB.open('prompt-forge');
  await new Promise(r => req.onsuccess = r);
  const db = req.result;
  const tx = db.transaction('prompts');
  const count = await new Promise(r => { const q = tx.objectStore('prompts').count(); q.onsuccess = () => r(q.result) });
  return count;
})()`)

console.log('=== 控制台错误 / 警告 ===')
console.log(logs.length ? logs.slice(0, 20).join('\n') : '（无）')
console.log('\n=== IndexedDB prompts 条数 ===')
console.log(promptCount)
console.log('\n=== 页面文本（前 600 字）===')
console.log(String(text ?? '').slice(0, 600))

/* ---- 交互：打开编辑器抽屉 ---- */
logs.length = 0
await evalJs(`
  (() => {
    const el = [...document.querySelectorAll('div')].find(d => d.className.includes('cursor-pointer') && d.innerText.includes('技术博客写作助手'));
    if (el) { el.click(); return 'clicked' } return 'not-found'
  })()
`)
await sleep(1800)
const drawerText = await evalJs('document.body.innerText')
console.log('\n=== 打开编辑器后（含错误）===')
console.log(logs.length ? logs.slice(0, 10).join('\n') : '（无新增错误）')
console.log(
  '抽屉关键字：',
  ['保存', '编辑', '变量', '版本', '信息'].map((k) => `${k}:${String(drawerText ?? '').includes(k)}`).join(' '),
)

/* ---- 交互：命令面板 Ctrl+K ---- */
logs.length = 0
await evalJs(`
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
`)
await sleep(1200)
const paletteText = await evalJs('document.body.innerText')
console.log('\n=== 命令面板 ===')
console.log(logs.length ? logs.slice(0, 10).join('\n') : '（无新增错误）')
console.log(
  '面板关键字：',
  ['搜索提示词', '新建提示词', '管理云端源'].map((k) => `${k}:${String(paletteText ?? '').includes(k)}`).join(' '),
)

b.close()
process.exit(0)
