/**
 * 数据固化层冒烟（真实浏览器 + 真实 IndexedDB / OPFS，不是模拟）
 *
 * 做法：起一个 vite dev server，用无头 Edge 打开应用，
 * 然后通过 CDP 动态 import('/src/lib/persistence.ts') 直接调用真实模块，
 * 再点一遍「设置 → 数据安全」面板，确认 UI 不报错。
 *
 * 用法：node scripts/smoke-safety.mjs
 */
import { launchBrowser, sleep, startVite, waitForSeed } from './_launch.mjs'

const PORT = 5199
const APP = `http://127.0.0.1:${PORT}/`

const results = []
let failed = 0

function check(name, ok, detail = '') {
  const line = `${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`
  results.push(line)
  console.log(line)
  if (!ok) failed++
}

/* ---------- 1. 起 dev server ---------- */
const vite = await startVite({ port: PORT })
console.log(`dev server ready ${APP}\n`)

/* ---------- 2. 起无头 Edge ---------- */
const b = await launchBrowser({
  debugPort: 9366,
  profile: 'pfsafe',
  windowSize: '1280,900',
  tries: 30,
  interval: 400,
  consoleErrors: true,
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
await b.send('Page.navigate', { url: APP })

// 等 seed 完成：冷启动下 IndexedDB seed 可能超过固定 sleep，轮询等待避免快照到「半成品数据」
await waitForSeed(
  ev,
  `(async () => { const { db } = await import('/src/lib/db.ts'); return await db.prompts.count(); })()`,
)

console.log('数据固化层冒烟\n')

/* ---------- 3. 模块级断言 ---------- */
const M = "const m = await import('/src/lib/persistence.ts');"

let r = await ev(`${M} return { persist: m.persistSupported(), fs: m.fsAccessSupported() }`)
check('navigator.storage.persist 可用', r.persist === true)
check('File System Access 选择器存在（Edge）', r.fs === true)

r = await ev(`${M} const ok = await m.requestPersistence(); return { ok }`)
check('申请持久化配额返回布尔值', typeof r.ok === 'boolean', `ok=${r.ok}`)

// Chrome 按「站点使用频次」自动判定是否授予，全新 profile 通常直接拒绝，
// 且不会弹窗询问——所以这里不断言 true，只断言我们如实反映了浏览器真值。
r = await ev(`${M}
  const s = await m.getSafetyStatus();
  const real = await navigator.storage.persisted();
  return { reported: s.persisted, real, quota: s.quota, target: s.target };
`)
check(
  '持久化状态如实反映浏览器真值',
  r.reported === r.real,
  `reported=${r.reported} real=${r.real}${r.real ? '' : '（新 profile 被拒属预期，故本地快照才是主保障）'}`,
)
check('配额可读', r.quota > 0, `quota=${r.quota}`)

// 关键：未绑定镜像文件时，快照必须退化为 OPFS
r = await ev(`${M} const res = await m.takeSnapshot(true); return res`)
check('未绑定文件时快照退化到 OPFS', r.ok === true && r.target === 'opfs', `target=${r.target} bytes=${r.bytes}`)
check('快照有实际内容', r.bytes > 100, `${r.bytes} B`)

r = await ev(`${M} const l = await m.listOpfsSnapshots(); return { n: l.length, first: l[0]?.name ?? '' }`)
check('OPFS 快照列表可见', r.n >= 1, `${r.n} 份，最新 ${r.first}`)

r = await ev(`${M} const s = await m.getSafetyStatus(); return { count: s.opfsCount, last: s.lastSnapshotAt }`)
check('状态汇总读到快照数', r.count >= 1, `opfsCount=${r.count}`)
check('状态汇总读到上次快照时间', r.last > 0)

// 指纹未变 → 跳过写盘
r = await ev(`${M} const res = await m.takeSnapshot(false); return res`)
check('数据未变时跳过写盘', r.skipped === true, JSON.stringify(r))

// 强制快照后再取一份，做恢复往返
r = await ev(`${M}
  await m.takeSnapshot(true);
  const list = await m.listOpfsSnapshots();
  const json = await m.readOpfsSnapshot(list[0].name);
  const before = await (await import('/src/lib/db.ts')).db.prompts.count();
  const res = await m.restoreSnapshot(json);
  const after = await (await import('/src/lib/db.ts')).db.prompts.count();
  return { res, before, after };
`)
check('快照可解析并恢复', r.res.ok === true, `imported=${r.res.imported}`)
check('恢复后条目数一致', r.before === r.after && r.before > 0, `${r.before} → ${r.after}`)

// 坏数据必须被拒绝
r = await ev(`${M} const res = await m.restoreSnapshot('{"format":"nope"}'); return res`)
check('非 PromptForge 包被拒绝', r.ok === false, r.error)

// Source.headers 存私有仓库 Token，不能随备份 / 同步外流；
// 且远端包不含 headers 时，applyBundle 不能反过来把本机 Token 抹掉
r = await ev(`
  const dbm = await import('/src/lib/db.ts');
  const s = await import('/src/lib/sync.ts');
  await dbm.db.sources.put({
    id: 'src_probe', name: '探测源', url: 'https://example.com/x.csv',
    format: 'csv', kind: 'remote', enabled: 1, itemCount: 0,
    headers: '{"Authorization":"Bearer TOPSECRET123"}',
  });
  const b = await s.buildBundle();
  const json = JSON.stringify(b);
  const probe = b.sources.find((x) => x.id === 'src_probe') || {};
  await s.applyBundle(b);
  const after = await dbm.db.sources.get('src_probe');
  await dbm.db.sources.delete('src_probe');
  return {
    leaked: json.includes('TOPSECRET123'),
    hasHeadersKey: 'headers' in probe,
    headersAfter: after ? (after.headers ?? null) : null,
  };
`)
check('备份/同步包不含源请求头密钥', r.leaked === false)
check('备份包里 headers 字段被移除', r.hasHeadersKey === false)
check('应用远端包不会抹掉本机 Token', (r.headersAfter ?? '').includes('TOPSECRET123'), String(r.headersAfter))

/* ---------- 4. UI 面板 ---------- */
// headless 默认视口 <1024 会触发响应式收起侧栏，导致设置按钮不渲染——这里先强制展开
await ev(`const { useUI } = await import('/src/store.ts'); useUI.setState({ sidebarOpen: true }); return true;`)
await sleep(400)
await ev(`document.querySelector('[title="设置"]').click(); return true;`)
await sleep(900)
check('设置弹窗可打开', (await ev(`return !!document.body.innerText.match(/快捷键|常规/)`)) === true)

const tabbed = await ev(`
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('数据安全'));
  if (!b) return false;
  b.click();
  return true;
`)
await sleep(900)
check('「数据安全」页签存在可点', tabbed === true)
check(
  '面板渲染出四层结构',
  (await ev(
    `return document.body.innerText.includes('浏览器持久化配额') && document.body.innerText.includes('OPFS 轮转历史')`,
  )) === true,
)

const clicked = await ev(`
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('立即快照'));
  if (!b) return false;
  b.click();
  return true;
`)
await sleep(1500)
check('「立即快照」按钮存在可点', clicked === true)
check('点击后出现结果提示', (await ev(`return document.body.innerText.includes('已写入')`)) === true)

check('全程无 JS 异常', errors.length === 0, errors.slice(0, 3).join(' | '))

/* ---------- 收尾 ---------- */
b.close()
vite.stop()

console.log(`\n${results.length} 项，失败 ${failed} 项\n`)
process.exit(failed ? 1 : 0)
