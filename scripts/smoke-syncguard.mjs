/**
 * 同步签名与删除保护端到端验证（真实 WebDAV + 真实浏览器）
 *
 * 覆盖：
 *   1. 设置同步口令 → 远端包带 auth 块
 *   2. 篡改远端墓碑 → 同步被拒（签名校验失败）
 *   3. 口令不一致 → 同步被拒
 *   4. 未设口令 + 远端被换成少量条目 → 大批量删除保护拦下
 *
 * 用法：node scripts/smoke-syncguard.mjs（脚本自起 Vite dev server）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { launchBrowser, sleep, startVite, waitForSeed } from './_launch.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const PORT = 5198
const APP = `http://127.0.0.1:${PORT}/`
const DAV = 'http://127.0.0.1:8901/dav/'
const TMP = path.join(os.tmpdir(), 'pf-syncguard-smoke')
const DATA = path.join(TMP, 'PromptForge', 'prompt-forge.json')
const NODE = process.execPath

const kids = []
let failed = 0
let total = 0
function check(name, ok, detail = '') {
  total++
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failed++
}
const cleanup = () => {
  for (const k of kids) {
    try {
      k.kill()
    } catch {
      /* noop */
    }
  }
}
process.on('exit', cleanup)

/* ---------------- mock WebDAV ---------------- */
fs.rmSync(TMP, { recursive: true, force: true })
fs.mkdirSync(TMP, { recursive: true })
kids.push(
  spawn(NODE, ['scripts/mock-webdav.mjs'], {
    cwd: ROOT,
    stdio: 'ignore',
    env: { ...process.env, PORT: '8901', ROOT: TMP },
  }),
)
await sleep(1200)

/* ---------------- dev server（独立端口，CI 无需外部先启动） ---------------- */
await startVite({ port: PORT })

/* ---------------- 浏览器 ---------------- */
const b = await launchBrowser({
  debugPort: 9335,
  profile: 'pf-sg',
  mkdirProfile: true,
  tries: 25,
  interval: 400,
  evFallbackValue: true,
  evLines: 4,
  onTimeout: () => {
    console.error('CDP 无法连接')
    process.exit(1)
  },
})
const { ev } = b

await b.send('Runtime.enable')
await b.send('Page.enable')
await b.send('Page.navigate', { url: APP })
await sleep(6000)

const cfg = (passphrase) => `{
  url: '${DAV}', remoteDir: 'PromptForge', username: 'test', password: 'test',
  mode: 'direct', auto: false, rotateBackups: false, keepBackups: 3,
  passphrase: ${JSON.stringify(passphrase)}
}`

console.log('\n同步签名与删除保护\n')

// 等首启 seed 落库（冷启动/CI 上可能慢于固定等待），否则远端包不含种子数据
await waitForSeed(ev, `const { db } = await import('/src/lib/db.ts'); return await db.prompts.count();`, {
  tries: 25,
  ok: (n) => n >= 6,
})

/* 1. 带口令初始化 */
const r1 = await ev(`
  const s = await import('/src/lib/sync.ts');
  await s.saveWebdavConfig(${cfg('alpha-pass-2026')});
  const r = await s.syncNow('bidirectional');
  return { msg: r.message };
`)
check('带口令首次同步成功', /初始化|同步完成/.test(r1.msg), r1.msg)

const rawText = fs.readFileSync(DATA, 'utf-8')
const remote = JSON.parse(rawText)
check('远端包带 auth 块', !!remote.auth && remote.auth.alg === 'HMAC-SHA256')
check('远端包含种子数据', Array.isArray(remote.prompts) && remote.prompts.length >= 6, String(remote.prompts?.length))

/* 2. 篡改墓碑 → 验签失败 */
const tampered = JSON.parse(rawText)
tampered.tombstones = [...(tampered.tombstones ?? []), { id: 'pm_tamper', kind: 'prompt', deletedAt: Date.now() }]
fs.writeFileSync(DATA, JSON.stringify(tampered), 'utf-8')

const r2 = await ev(`
  const s = await import('/src/lib/sync.ts');
  try { await s.syncNow('bidirectional'); return { ok: true, msg: '' }; }
  catch (e) { return { ok: false, msg: e.message }; }
`)
check('篡改墓碑被签名拦下', r2.ok === false && r2.msg.includes('签名校验失败'), r2.msg)

/* 3. 恢复原包，口令不一致 → 验签失败 */
fs.writeFileSync(DATA, rawText, 'utf-8')
const r3 = await ev(`
  const s = await import('/src/lib/sync.ts');
  await s.saveWebdavConfig(${cfg('wrong-pass')});
  try { await s.syncNow('bidirectional'); return { ok: true, msg: '' }; }
  catch (e) { return { ok: false, msg: e.message }; }
`)
check('口令不一致被拦下', r3.ok === false && r3.msg.includes('签名校验失败'), r3.msg)

/* 4. 恢复口令，准备删除保护用例：先造 46 条本地数据 */
const r4 = await ev(`
  const s = await import('/src/lib/sync.ts');
  const A = await import('/src/lib/actions.ts');
  await s.saveWebdavConfig(${cfg('alpha-pass-2026')});
  const raws = Array.from({ length: 40 }, (_, i) => ({ title: '批量' + i, content: '内容' + i }));
  await A.importRawPrompts(raws, { groupMode: 'none', dedupe: true });
  const r = await s.syncNow('bidirectional');
  const { db } = await import('/src/lib/db.ts');
  return { msg: r.message, count: await db.prompts.count() };
`)
check('本地扩充到 46 条并成功上传', r4.count === 46, JSON.stringify(r4))

/* 5. 未设口令 + 远端伪造 41 条墓碑 → 大批量删除保护 */
const uploaded = JSON.parse(fs.readFileSync(DATA, 'utf-8'))
delete uploaded.auth
const doomed = uploaded.prompts.slice(5)
uploaded.tombstones = doomed.map((p) => ({ id: p.id, kind: 'prompt', deletedAt: Date.now() + 5000 }))
fs.writeFileSync(DATA, JSON.stringify(uploaded), 'utf-8')

const r5 = await ev(`
  const s = await import('/src/lib/sync.ts');
  await s.saveWebdavConfig(${cfg('')});
  try { await s.syncNow('bidirectional'); return { ok: true, msg: '' }; }
  catch (e) { return { ok: false, msg: e.message }; }
`)
check('大批量删除被拦下', r5.ok === false && r5.msg.includes('净删除'), r5.msg)

/* 6. 勾选允许后放行 */
const r6 = await ev(`
  const s = await import('/src/lib/sync.ts');
  await s.saveWebdavConfig({ allowBulkDelete: true });
  try { const r = await s.syncNow('bidirectional'); return { ok: true, msg: r.message }; }
  catch (e) { return { ok: false, msg: e.message }; }
`)
check('显式允许后放行', r6.ok === true, r6.msg)

const r7 = await ev(`
  const { db } = await import('/src/lib/db.ts');
  return { count: await db.prompts.count() };
`)
check('放行后本地确实只剩 5 条', r7.count === 5, String(r7.count))

console.log(`\n${total} 项，失败 ${failed} 项\n`)
fs.rmSync(TMP, { recursive: true, force: true })
try {
  fs.rmSync(b.profile, { recursive: true, force: true })
} catch {
  /* 浏览器可能仍占用 */
}
cleanup()
process.exit(failed ? 1 : 0)
