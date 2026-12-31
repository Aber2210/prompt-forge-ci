/**
 * WebDAV 端到端验证（真跑，不是模拟）
 *
 * 1. 起一个最小 WebDAV 服务器
 * 2. 设备 A：配置 → 首次同步（初始化远端）
 * 3. 设备 A：新建一条 → 同步
 * 4. 设备 B（全新浏览器 profile）：同步拉取 → 应拿到 A 的数据
 * 5. 设备 B：删除一条 → 同步；设备 A：再同步 → 该条应被删除（验证墓碑传播）
 * 6. 代理模式：起一个「不返回 CORS 头」的服务 + 本地代理，验证浏览器经代理仍能同步
 *
 * 用法：node scripts/smoke-webdav.mjs（自起 Vite dev server + mock-webdav A/B / 本地代理，全部动态空闲端口，无需另开终端）
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { getFreePort, launchBrowser, sleep, startVite, waitForSeed } from './_launch.mjs'

/** QA-14：全部端口动态分配且互不重复（Vite / WebDAV A / WebDAV B / 本地代理 / CDP A / CDP B） */
async function allocUniquePorts(n) {
  const set = new Set()
  for (let guard = 0; set.size < n && guard < 200; guard++) set.add(await getFreePort())
  if (set.size !== n) throw new Error(`无法分配 ${n} 个互不重复的空闲端口`)
  return [...set]
}

const [PORT, DAV_A_PORT, DAV_B_PORT, PROXY_PORT, CDP_A_PORT, CDP_B_PORT] = await allocUniquePorts(6)
const APP = `http://127.0.0.1:${PORT}/`
const WEBDAV_A = `http://127.0.0.1:${DAV_A_PORT}/dav/`
const WEBDAV_B = `http://127.0.0.1:${DAV_B_PORT}/dav/`
const PROXY = `http://127.0.0.1:${PROXY_PORT}`
const NODE = process.execPath

/**
 * 测试数据必须放在项目目录之外：WebDAV 同步会往服务端根目录写文件，
 * 若放在项目内会触发 Vite 的文件监听 → HMR full-reload → CDP 会话失效
 * （表现为 "Inspected target navigated or closed"）。
 */
// 每次运行独立随机 TMP，绝不删改其他并发/残留实例的数据目录
const TMP = path.join(os.tmpdir(), `pf-webdav-smoke-${process.pid}-${Date.now().toString(36)}`)
const ROOT_A = path.join(TMP, 'a')
const ROOT_B = path.join(TMP, 'b')

const kids = []
let viteServer = null
const results = []
let failed = 0

// 崩溃退出时也要收掉子进程，否则端口被占、下次运行会复用脏服务
let cleaned = false
function cleanup() {
  if (cleaned) return
  cleaned = true
  for (const k of kids) {
    try {
      if (process.platform === 'win32' && k.pid) {
        spawnSync('taskkill', ['/pid', String(k.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      } else {
        k.kill('SIGKILL')
      }
    } catch {
      /* noop */
    }
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 })
  } catch {
    /* noop */
  }
}
process.on('exit', cleanup)
process.on('SIGINT', () => {
  cleanup()
  process.exit(130)
})
process.on('uncaughtException', (e) => {
  console.error('未捕获异常：', e)
  cleanup()
  process.exit(1)
})

function check(name, ok, detail = '') {
  results.push(`${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failed++
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
}

function start(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts })
  kids.push(p)
  return p
}

function isTcpPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}

/**
 * QA-14：严格自起受控子服务——启动前端口必须空闲（绝不复用已有 200/401 服务），
 * 启动后必须确认本次子进程仍存活且能收到该端口 HTTP 响应才算就绪；子进程提前退出立即报错带 stderr。
 */
async function startManaged(name, args, env, port, probePath = '/dav/') {
  if (!(await isTcpPortFree(port))) {
    throw new Error(
      `${name} 端口 ${port} 已被其它进程占用，拒绝复用脏服务（端口由 getFreePort 分配，若冲突直接失败退出）`,
    )
  }
  const p = start(NODE, args, { env: { ...process.env, ...env }, cwd: process.cwd() })
  let exited = false
  let stderrTail = ''
  p.stderr?.on('data', (d) => {
    stderrTail = (stderrTail + String(d)).slice(-2000)
  })
  p.stdout?.on('data', () => {})
  p.once('exit', () => {
    exited = true
  })
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    if (exited || p.exitCode !== null || p.signalCode !== null) {
      throw new Error(`${name} 子进程提前退出（端口 ${port}）：${stderrTail.slice(-400)}`)
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}${probePath}`, { signal: AbortSignal.timeout(1500) })
      // 任何合法 HTTP 状态码（含代理根路径 400/404）均说明端口上有 HTTP 服务应答；再结合子进程存活确认归属本次子进程
      if (res.status >= 100 && res.status < 600 && !exited && p.exitCode === null) return p
    } catch {
      /* retry */
    }
    if (!exited) await sleep(150)
  }
  throw new Error(`${name} 在端口 ${port} 25s 内未就绪：${stderrTail.slice(-400)}`)
}

/* ---------------- CDP ---------------- */

async function launch(port, tag) {
  const b = await launchBrowser({
    debugPort: port,
    profile: `pfwd-${tag}`,
    // M-105：冷启动/CDP 就绪轮询预算放宽到 150×400ms ≈ 60s，与本脚本 Vite 60s 就绪预算一致，避免慢负载下抖动超时
    tries: 150,
    interval: 400,
    timeoutMessage: `CDP ${port} 无法连接`,
    evFallbackValue: true,
    evLines: 4,
    evUndefinedCheck: true,
  })
  await b.send('Runtime.enable')
  await b.send('Page.enable')
  await b.send('Page.navigate', { url: APP })
  await sleep(6000)
  return b
}

/* ---------------- 主流程 ---------------- */

console.log('\n启动 WebDAV 测试服务器…')
fs.rmSync(ROOT_A, { recursive: true, force: true })
fs.mkdirSync(ROOT_A, { recursive: true })
await startManaged(
  'mock-webdav',
  ['scripts/mock-webdav.mjs'],
  { PORT: String(DAV_A_PORT), ROOT: ROOT_A },
  DAV_A_PORT,
  '/dav/',
)
// 自起 Vite dev server（独立端口，CI / 本地均无需外部先启动）；进程退出时由 _launch 自动收掉。
// 慢机 / 冷启动 Vite 可能 >30s 才就绪，放宽到 120 次轮询（约 60s）。
viteServer = await startVite({ port: PORT, tries: 120 })

const cfgA = `{
  url: '${WEBDAV_A}', remoteDir: 'PromptForge', username: 'test', password: 'test',
  mode: 'direct', auto: false, rotateBackups: true, keepBackups: 5
}`

console.log('启动设备 A…')
const A = await launch(CDP_A_PORT, 'a')
try {
  // 冷启动（CI 无缓存）时首启 seed 可能慢于固定等待，先等种子数据落库再断言「6 条」
  await waitForSeed(A.ev, `const { db } = await import('/src/lib/db.ts'); return await db.prompts.count();`, {
    tries: 25,
    ok: (n) => n >= 6,
  })
  await A.ev(`
    const s = await import('/src/lib/sync.ts');
    await s.saveWebdavConfig(${cfgA});
    return 'configured';
  `)

  /* 1. 首次同步：初始化远端 */
  const r1 = await A.ev(`
    const s = await import('/src/lib/sync.ts');
    const r = await s.syncNow('bidirectional');
    return { msg: r.message, stats: r.stats };
  `)
  const remoteFile = path.join(ROOT_A, 'PromptForge', 'prompt-forge.json')
  const exists1 = fs.existsSync(remoteFile)
  check('首次同步在远端创建数据文件', exists1, r1.msg)
  const bundle1 = exists1 ? JSON.parse(fs.readFileSync(remoteFile, 'utf-8')) : null
  check('远端包含 6 条种子提示词', bundle1?.prompts?.length === 6, `实际 ${bundle1?.prompts?.length}`)
  check('远端同步包格式正确', bundle1?.format === 'prompt-forge-sync')

  /* 2. 设备 A 新建并同步 */
  const r2 = await A.ev(`
    const s = await import('/src/lib/sync.ts');
    const a = await import('/src/lib/actions.ts');
    await a.createPrompt({ title: 'A 设备新建的提示词', content: '来自 A', tags: ['同步测试'] });
    const r = await s.syncNow('bidirectional');
    return { msg: r.message, stats: r.stats };
  `)
  const bundle2 = JSON.parse(fs.readFileSync(remoteFile, 'utf-8'))
  check('新增提示词已推送到远端（7 条）', bundle2.prompts.length === 7, `实际 ${bundle2.prompts.length} · ${r2.msg}`)
  const backupDir = path.join(ROOT_A, 'PromptForge', 'backups')
  const hasBackup = fs.existsSync(backupDir) && fs.readdirSync(backupDir).length > 0
  check('同步前已生成历史备份', hasBackup)

  /* 3. 设备 B 全新 profile 拉取 */
  console.log('启动设备 B…')
  const B = await launch(CDP_B_PORT, 'b')
  try {
    const cfgB = cfgA
    await B.ev(`
      const s = await import('/src/lib/sync.ts');
      await s.saveWebdavConfig(${cfgB});
      return 'ok';
    `)
    const r3 = await B.ev(`
      const s = await import('/src/lib/sync.ts');
      const r = await s.syncNow('bidirectional');
      const { db } = await import('/src/lib/db.ts');
      const n = await db.prompts.count();
      const t = await db.prompts.where('title').equals('A 设备新建的提示词').count();
      return { msg: r.message, n, gotA: t };
    `)
    check('设备 B 拉取后共 7 条', r3.n === 7, `实际 ${r3.n}`)
    check('设备 B 拿到了 A 新建的条目', r3.gotA === 1, `${r3.msg}`)

    const tg = await B.ev(`
      const { db } = await import('/src/lib/db.ts');
      const all = await db.tags.toArray();
      const names = new Set(all.map((t) => t.name.trim().toLowerCase()));
      return { total: all.length, unique: names.size };
    `)
    check(
      '同步后标签无重复（同名已折叠）',
      tg.total === tg.unique && tg.total > 0,
      `共 ${tg.total} 条 / ${tg.unique} 个名字`,
    )

    /* 4. B 删除一条 → 同步；A 再同步 → 应同步删除（墓碑） */
    const r4 = await B.ev(`
      const s = await import('/src/lib/sync.ts');
      const a = await import('/src/lib/actions.ts');
      const { db } = await import('/src/lib/db.ts');
      const p = await db.prompts.where('title').equals('A 设备新建的提示词').first();
      await a.deleteForever([p.id]);
      const r = await s.syncNow('bidirectional');
      return { msg: r.message, deleted: p.id };
    `)
    const r5 = await A.ev(`
      const s = await import('/src/lib/sync.ts');
      const { db } = await import('/src/lib/db.ts');
      const r = await s.syncNow('bidirectional');
      const n = await db.prompts.count();
      const still = await db.prompts.where('title').equals('A 设备新建的提示词').count();
      return { msg: r.message, n, still };
    `)
    check(
      '设备 A 同步后条目被删除（墓碑生效）',
      r5.still === 0 && r5.n === 6,
      `剩余 ${r5.n} 条，残留 ${r5.still} · ${r4.msg}`,
    )

    /* 5. 代理模式：对不返回 CORS 的服务也能同步 */
    console.log('测试本地代理模式…')
    fs.rmSync(ROOT_B, { recursive: true, force: true })
    fs.mkdirSync(ROOT_B, { recursive: true })
    await startManaged(
      'mock-webdav(no-cors)',
      ['scripts/mock-webdav.mjs'],
      { PORT: String(DAV_B_PORT), ROOT: ROOT_B, NO_CORS: '1' },
      DAV_B_PORT,
      '/dav/',
    )
    // 测试场景就是转发到环回 mock-webdav，需显式放行私网/环回（生产默认拒绝）
    await startManaged(
      'webdav-proxy',
      ['scripts/webdav-proxy.mjs'],
      { PORT: String(PROXY_PORT), ALLOW_PRIVATE: '1' },
      PROXY_PORT,
      '/',
    )

    const r6 = await A.ev(`
      const s = await import('/src/lib/sync.ts');
      await s.saveWebdavConfig({ url: '${WEBDAV_B}', remoteDir: 'PromptForge', mode: 'proxy', proxyUrl: '${PROXY}' });
      const r = await s.syncNow('bidirectional');
      return { msg: r.message, stats: r.stats };
    `)
    const proxyFile = path.join(ROOT_B, 'PromptForge', 'prompt-forge.json')
    check('经本地代理可同步到无 CORS 的服务', fs.existsSync(proxyFile), r6.msg)

    // 直连同一个无 CORS 服务应当失败（反证代理确实在起作用）
    let directFailed = false
    try {
      await A.ev(`
        const s = await import('/src/lib/sync.ts');
        await s.saveWebdavConfig({ mode: 'direct' });
        await s.syncNow('bidirectional');
        return 'ok';
      `)
    } catch {
      directFailed = true
    }
    check('直连无 CORS 服务确实会失败（反证）', directFailed)

    check('设备 B 无 JS 异常', B.errors.length === 0, B.errors.slice(0, 2).join(' | '))
  } finally {
    await B.close()
  }

  check('设备 A 无 JS 异常', A.errors.length === 0, A.errors.slice(0, 2).join(' | '))
} finally {
  await A.close()
}

console.log('\n==== 汇总 ====')
console.log(results.join('\n'))
console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败 ✗`)

try {
  viteServer?.stop()
} catch {
  /* noop */
}
cleanup()
process.exit(failed === 0 ? 0 : 1)
