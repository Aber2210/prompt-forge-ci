/**
 * 数据层回归（真实浏览器 + 真实 IndexedDB，不是模拟）
 *
 * 覆盖三块容易被读代码误判的行为：
 *   1. deleteGroup 深层级：子分组是否真的被删干净、提示词是否被移出、墓碑是否覆盖所有后代
 *   2. 导入自动分组：分组查重有没有退化成每条一次全表扫描（用计数探针取硬证据）
 *   3. 存储维护：超量版本 / 超期回收站是否被清掉，未过期的有没有被误删（墓碑永久保留）
 *
 * 用法：node scripts/smoke-db.mjs
 */
import http from 'node:http'
import { getFreePort, launchBrowser, sleep, startVite, waitForSeed } from './_launch.mjs'

// M-020：端口全部改为系统分配的空闲端口，避免多实例并发/残留占用 5203/5210/9370 冲突
const PORT = await getFreePort()
const STUB_PORT = await getFreePort()
const CDP_PORT = await getFreePort()
const APP = `http://127.0.0.1:${PORT}/`

let failed = 0
let total = 0

function check(name, ok, detail = '') {
  total++
  const line = `${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`
  console.log(line)
  if (!ok) failed++
}

/* ---------- 生成服务桩（真实 HTTP，不是 fetch mock） ---------- */
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
let statusHits = 0
let lastClipAssets = null
const flakyHits = new Map()
const stub = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'content-type,authorization,idempotency-key')
  res.setHeader('Access-Control-Allow-Methods', 'POST,GET,OPTIONS')
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }
  res.setHeader('content-type', 'application/json')
  if (req.method === 'GET' && req.url === '/stats') {
    res.end(JSON.stringify({ lastClipAssets }))
    return
  }
  if (req.method === 'POST' && req.url === '/always-500') {
    res.statusCode = 500
    res.end(JSON.stringify({ ok: false, error: 'always down' }))
    return
  }
  if (req.method === 'POST' && req.url === '/reject') {
    res.end(JSON.stringify({ ok: false, error: 'content policy' }))
    return
  }
  if (req.method === 'GET' && req.url === '/status') {
    statusHits++
    if (statusHits < 2) {
      res.end(JSON.stringify({ ok: true, pending: { statusUrl: `http://127.0.0.1:${STUB_PORT}/status`, pollMs: 100 } }))
      return
    }
    res.end(
      JSON.stringify({
        ok: true,
        asset: { base64: Buffer.from('FAKEVIDEO').toString('base64'), mime: 'video/mp4' },
        cost: 0.02,
      }),
    )
    return
  }
  if (req.method === 'POST' && req.url === '/generate') {
    let body = ''
    req.on('data', (c) => {
      body += c
    })
    req.on('end', () => {
      let json = {}
      try {
        json = JSON.parse(body)
      } catch {
        /* 保持空对象 */
      }
      const prompt = String(json?.shot?.prompt ?? '')
      if (prompt.includes('SLOW')) {
        setTimeout(() => {
          if (res.writableEnded) return
          res.end(JSON.stringify({ ok: true, asset: { base64: PNG_1PX, mime: 'image/png' }, cost: 0.01 }))
        }, 800)
        return
      }
      if (prompt.includes('FLAKY')) {
        const n = (flakyHits.get(prompt) ?? 0) + 1
        flakyHits.set(prompt, n)
        if (n <= 2) {
          res.statusCode = 500
          res.end(JSON.stringify({ ok: false, error: 'flaky' }))
          return
        }
      }
      if (prompt.includes('LIMIT')) {
        res.statusCode = 429
        res.end(JSON.stringify({ ok: false, error: 'rate limited' }))
        return
      }
      if (prompt.includes('REJECT')) {
        res.end(JSON.stringify({ ok: false, error: 'content policy' }))
        return
      }
      if (String(json?.shot?.prompt ?? '').includes('FAIL')) {
        res.statusCode = 500
        res.end(JSON.stringify({ ok: false, error: 'stub failure' }))
        return
      }
      if (json.kind === 'clip') {
        statusHits = 0
        lastClipAssets = json.assets ?? []
        res.end(
          JSON.stringify({ ok: true, pending: { statusUrl: `http://127.0.0.1:${STUB_PORT}/status`, pollMs: 100 } }),
        )
        return
      }
      res.end(JSON.stringify({ ok: true, asset: { base64: PNG_1PX, mime: 'image/png' }, cost: 0.01 }))
    })
    return
  }
  res.statusCode = 404
  res.end(JSON.stringify({ ok: false, error: 'not found' }))
})
await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r))

/* ---------- 起 dev server ---------- */
const vite = await startVite({ port: PORT })

/* ---------- 起无头 Edge ---------- */
const b = await launchBrowser({
  debugPort: CDP_PORT,
  profile: 'pfdb',
  tries: 30,
  interval: 400,
  evLines: 5,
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

// M-020：统一幂等清理（关闭浏览器临时 profile、停止 Vite、关闭 stub）+ 异常/信号/看门狗兜底，杜绝中途 ev 抛错残留子进程
const WATCHDOG_MS = Number(process.env.PF_SMOKE_DB_TIMEOUT_MS) || 300_000
let cleaned = false
const cleanup = () => {
  if (cleaned) return
  cleaned = true
  try {
    void b.close()
  } catch {
    /* noop */
  }
  try {
    vite.stop()
  } catch {
    /* noop */
  }
  try {
    stub.close()
  } catch {
    /* noop */
  }
}
process.on('exit', cleanup)
process.on('SIGINT', () => {
  cleanup()
  process.exit(130)
})
process.on('SIGTERM', () => {
  cleanup()
  process.exit(143)
})
process.on('uncaughtException', (e) => {
  console.error('smoke:db 未捕获异常：', e)
  cleanup()
  process.exit(1)
})
process.on('unhandledRejection', (e) => {
  console.error('smoke:db 未处理拒绝：', e)
  cleanup()
  process.exit(1)
})
const watchdog = setTimeout(() => {
  console.error(`smoke:db 超过看门狗时限（${WATCHDOG_MS}ms），强制清理退出`)
  cleanup()
  process.exit(1)
}, WATCHDOG_MS)

await b.send('Runtime.enable')
await b.send('Page.enable')
await b.send('Page.navigate', { url: APP })
// M-020：固定 sleep(7000) 改为条件轮询（页面渲染完成且 #root 有子节点即继续；下方另有 seed 条件循环）
await waitForSeed(
  ev,
  "return document.readyState !== 'loading' && (document.getElementById('root')?.children.length ?? 0) > 0",
  { tries: 80, interval: 250, ok: (v) => v === true },
)

console.log('\n数据层回归断言\n')

const DB = "const { db } = await import('/src/lib/db.ts');"
const ACT = "const A = await import('/src/lib/actions.ts');"

/* ================= 0. 首启示例标记 ================= */
console.log('— 首启示例 —')
let seedCheck = { n: 0, allTagged: false }
for (let i = 0; i < 15; i++) {
  seedCheck = await ev(`${DB}${ACT}
  const n = await A.countSamplePrompts();
  const list = await db.prompts.where('tags').equals('示例').toArray();
  return { n, allTagged: list.every((p) => (p.tags || []).includes('示例')) };
`)
  if (seedCheck.n > 0) break
  await sleep(400)
}
check('首启示例带「示例」标签', seedCheck.n >= 6 && seedCheck.allTagged === true, JSON.stringify(seedCheck))

/* ================= 1. deleteGroup 深层级 ================= */
console.log('— 分组删除 —')
let r = await ev(`${DB}
  // 造 6 层：A > B > C > D > E > F，每层挂一条提示词
  const now = Date.now();
  const ids = [];
  let parent = null;
  for (let i = 0; i < 6; i++) {
    const g = { id: 'grp_d_' + i, name: 'L' + i, parentId: parent, order: 0, createdAt: now, updatedAt: now };
    await db.groups.put(g); ids.push(g.id); parent = g.id;
  }
  for (const [i, gid] of ids.entries()) {
    await db.prompts.put({
      id: 'pm_d_' + i, title: 'T' + i, content: 'C' + i, type: 'text', groupId: gid, tags: [],
      sourceId: null, variables: [], status: 'active', favorite: 0, pinned: 0, usageCount: 0,
      contentHash: 'h' + i, createdAt: now, updatedAt: now,
    });
  }
  return { ids };
`)
const deepIds = r.ids
check('造好 6 层分组与 6 条提示词', deepIds.length === 6, deepIds.join(','))

r = await ev(`${DB} ${ACT}
  await A.deleteGroup('grp_d_0');
  const left = await db.groups.where('id').anyOf(${JSON.stringify(deepIds)}).toArray();
  const toms = await db.tombstones.where('kind').equals('group').toArray();
  const ps = await db.prompts.where('id').anyOf(${JSON.stringify(deepIds.map((_, i) => 'pm_d_' + i))}).toArray();
  return {
    left: left.map((g) => g.id),
    tomb: toms.map((t) => t.entityId ?? t.id),
    stillInGroup: ps.filter((p) => p.groupId !== null).map((p) => p.id),
  };
`)
check('6 层分组全部被删除', r.left.length === 0, `残留 ${r.left.join(',') || '无'}`)
check(
  '所有后代分组都写了墓碑',
  deepIds.every((id) => r.tomb.includes(id)),
  `墓碑 ${r.tomb.length}/${deepIds.length}`,
)
check('各层提示词都被移出分组', r.stillInGroup.length === 0, `未移出 ${r.stillInGroup.join(',') || '无'}`)

/* ================= 2. 导入自动分组 ================= */
console.log('\n— 导入自动分组 —')
// 探针统计 groups.toArray 次数。注意 await 期间 React 可能重渲染（侧栏也会读分组），
// 所以绝对值不说明问题——要看的是「扫描次数是否随条目数增长」，故跑 200 / 1000 两轮对比。
r = await ev(`${DB} ${ACT}
  await db.groups.clear();
  const run = async (n) => {
    let scans = 0;
    const orig = db.groups.toArray.bind(db.groups);
    db.groups.toArray = async (...a) => { scans++; return orig(...a); };
    const raws = [];
    for (let i = 0; i < n; i++) raws.push({ title: 'p' + n + '_' + i, content: 'c' + n + '_' + i, group: 'G' + (i % 5) });
    const res = await A.importRawPrompts(raws, { groupMode: 'auto', dedupe: true });
    db.groups.toArray = orig;
    return { scans, added: res.added };
  };
  const a = await run(200);
  const b = await run(1000);
  const groups = await db.groups.toArray();
  return { s200: a.scans, s1000: b.scans, a200: a.added, a1000: b.added,
           groupCount: groups.length, names: groups.map((g) => g.name).sort() };
`)
check('200 条导入成功', r.a200 === 200, `added=${r.a200}`)
check('1000 条导入成功', r.a1000 === 1000, `added=${r.a1000}`)
check('只建出 5 个分组（查重没漏）', r.groupCount === 5, `实际 ${r.groupCount} 个：${r.names.join(',')}`)
check(
  '分组扫描次数不随条目数增长（5 倍条目不增加扫描）',
  r.s1000 <= r.s200 + 2,
  `200 条 ${r.s200} 次 → 1000 条 ${r.s1000} 次（修复前会是 200 / 1000 次量级）`,
)

/* ================= 3. 存储维护 ================= */
console.log('\n— 存储维护 —')
r = await ev(`${DB}
  const M = await import('/src/lib/maintenance.ts');
  const day = 86400000, now = Date.now();
  await db.tombstones.clear();
  await db.tombstones.bulkPut([
    { id: 'tom_old', kind: 'prompt', deletedAt: now - 200 * day },   // 过期
    { id: 'tom_new', kind: 'prompt', deletedAt: now - 3 * day },      // 保留
  ]);
  // 版本：pm_v 造 30 条，10 条老的超期
  await db.versions.where('promptId').equals('pm_v').toArray().then(vs => db.versions.bulkDelete(vs.map(v => v.id)));
  for (let i = 1; i <= 30; i++) {
    await db.versions.put({ id: 'ver_' + i, promptId: 'pm_v', version: i, title: 't', content: 'c' + i,
      createdAt: now - (i <= 10 ? 400 * day : i * 1000) });
  }
  // 回收站：一条超期、一条新
  await db.prompts.put({ id: 'pm_tr_old', title: 'old', content: 'x', type: 'text', groupId: null, tags: [],
    sourceId: null, variables: [], status: 'trashed', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'ho', createdAt: now - 200 * day, updatedAt: now - 200 * day });
  await db.prompts.put({ id: 'pm_tr_new', title: 'new', content: 'x', type: 'text', groupId: null, tags: [],
    sourceId: null, variables: [], status: 'trashed', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'hn', createdAt: now, updatedAt: now });
  const stat = await M.runMaintenance(true);
  const toms = (await db.tombstones.toArray()).map((t) => t.entityId ?? t.id);
  const vers = await db.versions.where('promptId').equals('pm_v').toArray();
  const trOld = await db.prompts.get('pm_tr_old');
  const trNew = await db.prompts.get('pm_tr_new');
  return { stat, toms, versionCount: vers.length, trOld: !!trOld, trNew: !!trNew };
`)
check('过期墓碑仍保留（删除记录永久保留）', r.toms.includes('tom_old'), `剩余 ${r.toms.join(',')}`)
check('未过期墓碑保留', r.toms.includes('tom_new'), JSON.stringify(r.toms))
check('维护统计不再含墓碑清理字段', !('tombstones' in r.stat), JSON.stringify(r.stat))
check('超量版本被裁剪', r.versionCount < 30, `30 → ${r.versionCount} 条`)
check('回收站超期条目被清空', r.trOld === false)
check('回收站未超期条目保留', r.trNew === true)
check('维护返回统计', r.stat && typeof r.stat === 'object', JSON.stringify(r.stat))

/* ================= 4. 备份包往返还原 ================= */
console.log('\n— 备份包导出→清空→还原 —')
r = await ev(`${DB}
  const E = await import('/src/lib/exporters.ts');
  const A2 = await import('/src/lib/actions.ts');
  const now = Date.now();
  await db.groups.put({ id: 'grp_b0', name: '分组甲', parentId: null, order: 0, createdAt: now, updatedAt: now });
  await db.groups.put({ id: 'grp_b1', name: '子分组乙', parentId: 'grp_b0', order: 0, createdAt: now, updatedAt: now });
  await db.sources.put({ id: 'src_b0', name: '源甲', url: 'https://example.com/p.json', format: 'auto',
    kind: 'remote', enabled: 1, groupId: null, itemCount: 0, createdAt: now, updatedAt: now });
  const vars = [{ name: 'topic', label: '主题', value: '大模型', required: true }];
  await db.prompts.put({ id: 'pm_b0', title: '备份往返', content: '请写一篇关于 {{topic}} 的文章', type: 'text',
    groupId: 'grp_b1', tags: ['标签甲'], sourceId: 'src_b0', variables: vars, params: { steps: 20 },
    // status/pinned/remoteId 用非默认值，验证备份包能还原这些元字段（第八轮 P2-8）
    status: 'archived', favorite: 1, pinned: 1, usageCount: 7, rating: 4, notes: '备注甲',
    remoteId: 'rmt_b0', contentHash: 'hb0', createdAt: now - 100000, updatedAt: now - 50000 });
  const groups = await db.groups.toArray();
  const sources = await db.sources.toArray();
  // 只导出这一条：前面几节造的上千条数据不该混进这次往返
  const prompts = (await db.prompts.toArray()).filter((p) => p.id === 'pm_b0');
  const json = E.toJsonBundle(
    prompts,
    groups.map((g) => ({ id: g.id, name: g.name, parentId: g.parentId ?? null })),
    sources.map((s) => ({ id: s.id, name: s.name, url: s.url })),
  );
  await A2.clearAllData();
  const before = await db.prompts.count();
  const res = await A2.importBundle(json);
  const after = await db.prompts.toArray();
  const src = await db.sources.toArray();
  const gs = await db.groups.toArray();
  const p = after.find((x) => x.title === '备份往返');
  const child = gs.find((g) => g.name === '子分组乙');
  const parent = gs.find((g) => g.name === '分组甲');
  return {
    before, added: res.added,
    title: p?.title ?? '', usage: p?.usageCount, fav: p?.favorite, rating: p?.rating, notes: p?.notes ?? '',
    params: p?.params ? JSON.stringify(p.params) : '',
    vars: p?.variables ? JSON.stringify(p.variables) : '',
    tag: (p?.tags ?? [])[0] ?? '',
    srcName: src.find((s) => s.id === p?.sourceId)?.name ?? '',
    nested: !!child && !!parent && child.parentId === parent.id,
    createdKept: p ? p.createdAt === now - 100000 : false,
    status: p?.status ?? '', pinned: p?.pinned, remoteId: p?.remoteId ?? '',
  };
`)
check('清空后导入备份包成功', r.before === 0 && r.added === 1, `清空后 ${r.before} 条 → 导入 ${r.added} 条`)
check('分组层级还原（子分组仍在父下）', r.nested === true)
check('源关联还原', r.srcName === '源甲', `实际 ${r.srcName || '（无）'}`)
check('使用次数还原', r.usage === 7, `usageCount=${r.usage}`)
check('变量 label/value 还原', r.vars.includes('主题') && r.vars.includes('大模型'), r.vars)
check('收藏状态还原', r.fav === 1, `favorite=${r.fav}`)
check('评分还原', r.rating === 4, `rating=${r.rating}`)
check('备注还原', r.notes === '备注甲', `notes=${r.notes}`)
check('生成参数还原', r.params.includes('steps'), r.params)
check('标签还原', r.tag === '标签甲', `tags[0]=${r.tag}`)
check('创建时间保留（不被重置为导入时刻）', r.createdKept === true)
check('状态还原（非默认 archived）', r.status === 'archived', `status=${r.status}`)
check('置顶还原（pinned=1）', r.pinned === 1, `pinned=${r.pinned}`)
check('远端 ID 还原', r.remoteId === 'rmt_b0', `remoteId=${r.remoteId || '（无）'}`)

/* ================= 5. 维护面板 UI ================= */
console.log('\n— 维护面板 UI —')
r = await ev(`
  const { useUI } = await import('/src/store.ts');
  useUI.getState().setDialog('settings', 'safety');
  // M-020：轮询等「存储维护」渲染出来（上限 8s）替代固定 sleep 1200ms
  for (let i = 0; i < 40 && !document.body.innerText.includes('存储维护'); i++) {
    await new Promise((r) => setTimeout(r, 200));
  }
  const text = document.body.innerText;
  return { hasSection: text.includes('存储维护'), hasClean: text.includes('立即清理'), hasRetention: text.includes('回收站保留') };
`)
check('数据安全面板出现「存储维护」', r.hasSection === true)
check('保留期配置项渲染出来', r.hasRetention === true)
check('「立即清理」按钮存在', r.hasClean === true)

r = await ev(`
  const btns = [...document.querySelectorAll('button')];
  const b = btns.find((x) => x.innerText.includes('立即清理'));
  if (!b) return { clicked: false };
  b.click();
  // M-020：轮询等「清理完成：...」提示出现（上限 15s）替代固定 sleep 2500ms
  for (let i = 0; i < 75 && !/清理完成：版本历史 (\d+) 条、回收站 (\d+) 条/.test(document.body.innerText); i++) {
    await new Promise((r) => setTimeout(r, 200));
  }
  const text = document.body.innerText;
  const m = text.match(/清理完成：版本历史 (\\d+) 条、回收站 (\\d+) 条/);
  return { clicked: true, reported: !!m, summary: m ? m[0] : '' };
`)
check('点「立即清理」有结果反馈', r.clicked === true && r.reported === true, r.summary || '未出现清理完成提示')

/* ================= 6. 运行环境判定 ================= */
console.log('\n— 运行环境判定 —')
r = await ev(`
  const P = await import('/src/lib/platform.ts');
  // 浏览器里应为 browser
  const browser = { isTauri: P.IS_TAURI, runtime: P.RUNTIME };
  // 用查询串骗过 ESM 模块缓存，拿到一个「已注入 Tauri 标记」的实例：detect() 只在模块求值时跑一次
  window.__TAURI_INTERNALS__ = {};
  const T = await import('/src/lib/platform.ts?probe=tauri');
  const tauri = { isTauri: T.IS_TAURI, runtime: T.RUNTIME };
  delete window.__TAURI_INTERNALS__;
  const panel = document.body.innerText;
  return { browser, tauri, panelHasDesktopBanner: panel.includes('数据已脱离浏览器沙箱') };
`)
check(
  '浏览器环境判定为 browser',
  r.browser.isTauri === false && r.browser.runtime === 'browser',
  JSON.stringify(r.browser),
)
check('注入 Tauri 标记后判定为 tauri', r.tauri.isTauri === true && r.tauri.runtime === 'tauri', JSON.stringify(r.tauri))
check('浏览器下不显示桌面版权属说明', r.panelHasDesktopBanner === false)

/* ================= 7. 并发写入（A3 回归） ================= */
console.log('\n— 并发写入 —')
r = await ev(`${DB}
  const now = Date.now();
  await db.prompts.put({
    id: 'pm_race', title: '并发', content: 'A', type: 'text', groupId: null, tags: [],
    sourceId: null, variables: [], status: 'active', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'h0', createdAt: now, updatedAt: now,
  });
  return { ok: true };
`)
check('并发用例初始行已写入', r.ok === true)

r = await ev(`${DB}${ACT}
  const id = 'pm_race';
  // 同时发起「改正文」与「记使用」：旧实现 get→await→put 会在两次 await 之间互相覆盖
  await Promise.all([
    A.updatePrompt(id, { content: 'B' }),
    A.recordUsage(id),
  ]);
  const p = await db.prompts.get(id);
  return { content: p.content, usageCount: p.usageCount };
`)
check('并发改正文 + 记使用：两项都不丢', r.content === 'B' && r.usageCount === 1, JSON.stringify(r))

r = await ev(`${DB}${ACT}
  const id = 'pm_race';
  await Promise.all([
    A.toggleFlag(id, 'favorite'),
    A.recordUsage(id),
  ]);
  const p = await db.prompts.get(id);
  return { favorite: p.favorite, usageCount: p.usageCount };
`)
check('并发收藏 + 记使用：两项都不丢', r.favorite === 1 && r.usageCount === 2, JSON.stringify(r))

r = await ev(`${DB}
  await db.prompts.delete('pm_race');
  return { ok: true };
`)
check('并发用例数据已清理', r.ok === true)

/* ================= 8. 源同步三态（A5 回归） ================= */
console.log('\n— 源同步三态 —')
r = await ev(`${DB}${ACT}
  const now = Date.now();
  await db.prompts.where('sourceId').equals('src_a5').delete();
  await db.sources.delete('src_a5');
  await db.sources.put({
    id: 'src_a5', name: 'A5 测试源', url: 'https://example.com/a5.json', format: 'json',
    kind: 'remote', enabled: 1, itemCount: 0, createdAt: now, updatedAt: now,
  });
  const r1 = await A.importRawPrompts([{ title: 'A5 唯一标题', content: 'v1' }],
    { sourceId: 'src_a5', groupMode: 'none', dedupe: true });
  const list = await db.prompts.where('sourceId').equals('src_a5').toArray();
  // 模拟用户编辑：改正文
  await A.updatePrompt(list[0].id, { content: 'local-edit' });
  return { added: r1.added, count: list.length };
`)
check('源初次导入 1 条', r.added === 1 && r.count === 1, JSON.stringify(r))

r = await ev(`${DB}${ACT}
  const src = await db.sources.get('src_a5');
  // 远端内容已变，且本地在上次同步后改过 → 应保留本地、计冲突、不新增重复
  const r2 = await A.importRawPrompts([{ title: 'A5 唯一标题', content: 'v2' }],
    { sourceId: 'src_a5', groupMode: 'none', dedupe: true, lastSyncAt: src.lastSyncAt });
  const list = await db.prompts.where('sourceId').equals('src_a5').toArray();
  return { added: r2.added, updated: r2.updated, conflicted: r2.conflicted, count: list.length, content: list[0].content };
`)
check('本地已改 + 远端已改：不覆盖', r.content === 'local-edit', JSON.stringify(r))
check('本地已改 + 远端已改：不重复建条', r.added === 0 && r.count === 1, JSON.stringify(r))
check('本地已改 + 远端已改：计入冲突', r.conflicted === 1 && r.updated === 0, JSON.stringify(r))

// N95 PM-01 修正：原脚本在此未撤回本地编辑（本地正文仍是 local-edit），只因源 lastSyncAt 推进就断言
// 第 3 步被远端覆盖成 v3——这恰好把 PM-01「冲突保护跨同步失效」的数据丢失 bug 固化成了预期契约。
// 现拆为两组真语义断言：A) 未撤回的冲突再次同步仍保留本地；B) 真正未改的干净行正常接收远端更新。
r = await ev(`${DB}${ACT}
  const src = await db.sources.get('src_a5');
  // 冲突未被用户撤回/处理（本地仍是 local-edit）：再次同步仍须保留本地，不因 lastSyncAt 推进而被覆盖
  const r3 = await A.importRawPrompts([{ title: 'A5 唯一标题', content: 'v3' }],
    { sourceId: 'src_a5', groupMode: 'none', dedupe: true, lastSyncAt: src.lastSyncAt });
  const list = await db.prompts.where('sourceId').equals('src_a5').toArray();
  return { updated: r3.updated, conflicted: r3.conflicted, count: list.length, content: list[0].content };
`)
check('冲突未撤回再同步：仍保留本地不被覆盖', r.content === 'local-edit' && r.count === 1, JSON.stringify(r))
check('冲突未撤回再同步：仍计冲突不静默更新', r.conflicted === 1 && r.updated === 0, JSON.stringify(r))

r = await ev(`${DB}${ACT}
  // 真正「本地未改」：另一条同步后从未在本地编辑过的行（其 updatedAt 等于上次同步基线 now），远端更新应落地
  await A.importRawPrompts([{ title: 'A5 干净行', content: 'clean-v1', remoteId: 'clean_r1' }],
    { sourceId: 'src_a5', groupMode: 'none', dedupe: true, lastSyncAt: 0 });
  const src2 = await db.sources.get('src_a5');
  const cleanRow = await db.prompts.where('sourceId').equals('src_a5').filter((x) => x.remoteId === 'clean_r1').first();
  const rClean = await A.importRawPrompts([{ title: 'A5 干净行', content: 'clean-v2', remoteId: 'clean_r1' }],
    { sourceId: 'src_a5', groupMode: 'none', dedupe: true, lastSyncAt: src2.lastSyncAt });
  const afterClean = await db.prompts.get(cleanRow.id);
  const totalRows = (await db.prompts.where('sourceId').equals('src_a5').toArray()).filter((x) => x.remoteId === 'clean_r1').length;
  return { updated: rClean.updated, conflicted: rClean.conflicted, content: afterClean?.content, count: totalRows };
`)
check('本地未改：远端更新落地', r.updated === 1 && r.content === 'clean-v2', JSON.stringify(r))
check('本地未改：无冲突、无重复', r.conflicted === 0 && r.count === 1, JSON.stringify(r))

r = await ev(`${DB}
  await db.prompts.where('sourceId').equals('src_a5').delete();
  await db.sources.delete('src_a5');
  return { ok: true };
`)
check('源同步用例数据已清理', r.ok === true)

/* ================= 9. 冲突留档接线（A6 回归） ================= */
console.log('\n— 冲突留档 —')
r = await ev(`${DB}
  const now = Date.now();
  const localEntity = {
    id: 'pm_conf', title: '冲突样例', content: '本地内容', type: 'text', groupId: null, tags: [],
    sourceId: null, variables: [], status: 'active', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'h-conf', createdAt: now, updatedAt: now,
  };
  const cf = {
    id: 'pm_conf', kind: 'prompt', label: '冲突样例',
    localText: '本地内容', remoteText: '远端内容',
    localEntity, remoteEntity: { ...localEntity, content: '远端内容' },
  };
  await db.prompts.put(localEntity);
  await db.settings.put({ key: 'sync:conflicts', value: [cf] });
  const { useUI } = await import('/src/store.ts');
  useUI.getState().setDialog('conflicts');
  await new Promise((r) => setTimeout(r, 500));
  const text = document.body.innerText;
  return {
    hasTitle: text.includes('同步冲突'),
    hasLabel: text.includes('冲突样例'),
    hasRemote: text.includes('远端版'),
    hasActions: text.includes('保留本地') && text.includes('改用远端'),
  };
`)
check('冲突面板可打开', r.hasTitle === true, JSON.stringify(r))
check('面板展示冲突条目与双版本', r.hasLabel === true && r.hasRemote === true, JSON.stringify(r))
check('面板提供三种改判动作', r.hasActions === true, JSON.stringify(r))

r = await ev(`
  const btns = [...document.querySelectorAll('button')].filter((b) => b.innerText.trim() === '保留本地');
  if (btns[0]) btns[0].click();
  await new Promise((r) => setTimeout(r, 500));
  const S = await import('/src/lib/sync.ts');
  const left = await S.loadConflicts();
  const { useUI } = await import('/src/store.ts');
  const count = useUI.getState().conflictCount;
  useUI.getState().setDialog(null);
  return { left: left.length, count };
`)
check('「保留本地」后清账', r.left === 0 && r.count === 0, JSON.stringify(r))

r = await ev(`${DB}
  await db.prompts.delete('pm_conf');
  await db.settings.delete('sync:conflicts');
  return { ok: true };
`)
check('冲突用例数据已清理', r.ok === true)

/* ================= 10. 源请求头密封（C1 回归） ================= */
console.log('\n— 源请求头密封 —')
r = await ev(`${DB}${ACT}
  const S = await import('/src/lib/secrets.ts');
  const src = await A.addSource({
    name: '密封测试源', url: 'https://example.com/secret.json',
    headers: '{"Authorization":"Bearer s3cr3t"}',
  });
  const raw = await db.sources.get(src.id);
  const opened = raw.headers ? await S.openFromStorage(raw.headers) : '';
  return { stored: raw.headers || '', opened, prefix: String(raw.headers || '').slice(0, 8) };
`)
check('源请求头落盘带密封标记', /^(enc|plain):v1:/.test(r.stored), r.prefix)
check('源请求头可还原为原文', r.opened.includes('Bearer s3cr3t'), r.opened)

r = await ev(`${DB}${ACT}
  const src = await db.sources.get((await db.sources.where('name').equals('密封测试源').first()).id);
  await A.updateSource(src.id, { headers: '{"Authorization":"Bearer n3w"}' });
  const raw = await db.sources.get(src.id);
  const S = await import('/src/lib/secrets.ts');
  return { prefix: String(raw.headers || '').slice(0, 9), opened: await S.openFromStorage(raw.headers) };
`)
check('更新后仍密封', /^(enc|plain):v1:/.test(r.prefix), r.prefix)
check('更新后可还原为新值', r.opened.includes('Bearer n3w'), r.opened)

r = await ev(`${DB}
  const s = await db.sources.where('name').equals('密封测试源').first();
  if (s) await db.sources.delete(s.id);
  return { ok: true };
`)
check('密封用例数据已清理', r.ok === true)

/* ================= 11. 显式删除语义（v3 核心） ================= */
console.log('\n— 显式删除语义 —')
r = await ev(`${DB}
  const now = Date.now();
  const mk = (id, title, updatedAt = now) => ({
    id, title, content: 'c', type: 'text', groupId: null, tags: [], sourceId: null,
    variables: [], status: 'active', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'h_' + id, createdAt: now, updatedAt,
  });
  await db.prompts.bulkPut([mk('pm_sem_a', 'A'), mk('pm_sem_b', 'B'), mk('pm_sem_c', 'C')]);
  const S = await import('/src/lib/sync.ts');
  const bundle = {
    format: 'prompt-forge-sync', version: 2, deviceId: 't', deviceName: 't', updatedAt: now,
    prompts: [mk('pm_sem_a', 'A'), mk('pm_sem_b', 'B')],
    groups: [], tags: [], sources: [], tombstones: [],
  };
  await S.applyBundle(bundle);
  const left = (await db.prompts.where('id').anyOf(['pm_sem_a','pm_sem_b','pm_sem_c']).toArray()).map((p) => p.id);
  return { left };
`)
check('包内缺席不等于删除', r.left.includes('pm_sem_c'), r.left.join(','))

r = await ev(`${DB}
  const now = Date.now();
  const S = await import('/src/lib/sync.ts');
  const bundle = {
    format: 'prompt-forge-sync', version: 2, deviceId: 't', deviceName: 't', updatedAt: now,
    prompts: [], groups: [], tags: [], sources: [],
    tombstones: [{ id: 'pm_sem_c', kind: 'prompt', deletedAt: now + 1000 }],
  };
  await S.applyBundle(bundle);
  return { exists: !!(await db.prompts.get('pm_sem_c')) };
`)
check('显式墓碑删除条目', r.exists === false, JSON.stringify(r))

r = await ev(`${DB}
  const now = Date.now();
  const S = await import('/src/lib/sync.ts');
  // D 在墓碑之后又被编辑过：墓碑时间早于 updatedAt → 应保留
  await db.prompts.put({
    id: 'pm_sem_d', title: 'D', content: 'edited', type: 'text', groupId: null, tags: [],
    sourceId: null, variables: [], status: 'active', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'h_d', createdAt: now - 1000, updatedAt: now + 5000,
  });
  const bundle = {
    format: 'prompt-forge-sync', version: 2, deviceId: 't', deviceName: 't', updatedAt: now,
    prompts: [], groups: [], tags: [], sources: [],
    tombstones: [{ id: 'pm_sem_d', kind: 'prompt', deletedAt: now + 1000 }],
  };
  await S.applyBundle(bundle);
  const p = await db.prompts.get('pm_sem_d');
  return { exists: !!p, content: p?.content };
`)
check('墓碑早于本地修改 → 编辑复活', r.exists === true && r.content === 'edited', JSON.stringify(r))

r = await ev(`${DB}
  await db.prompts.bulkDelete(['pm_sem_a','pm_sem_b','pm_sem_d']);
  const allT = await db.tombstones.toArray(); await db.tombstones.bulkDelete(allT.filter((t) => ['pm_sem_c','pm_sem_d'].includes(t.entityId ?? t.id)).map((t) => t.id));
  return { ok: true };
`)
check('显式删除用例数据已清理', r.ok === true)

/* ================= 12. 索引事件化（绕过 commit 的写入） ================= */
console.log('\n— 索引事件化 —')
r = await ev(`${DB}
  const { engine } = await import('/src/lib/search.ts');
  const now = Date.now();
  await db.prompts.put({
    id: 'pm_hook_1', title: '钩子索引甲', content: 'hooktokenabc', type: 'text', groupId: null,
    tags: [], sourceId: null, variables: [], status: 'active', favorite: 0, pinned: 0,
    usageCount: 0, contentHash: 'hh1', createdAt: now, updatedAt: now,
  });
  await new Promise((r) => setTimeout(r, 200));
  const hit = engine.searchScores('hooktokenabc');
  return { has: !!hit && hit.has('pm_hook_1') };
`)
check('直接写库（不经 commit）也会进索引', r.has === true, JSON.stringify(r))

r = await ev(`${DB}
  const { engine } = await import('/src/lib/search.ts');
  const p = await db.prompts.get('pm_hook_1');
  await db.prompts.put({ ...p, content: 'newtokenxyz', contentHash: 'hh2', updatedAt: p.updatedAt + 1 });
  await new Promise((r) => setTimeout(r, 200));
  const oldHit = engine.searchScores('hooktokenabc');
  const newHit = engine.searchScores('newtokenxyz');
  return { old: !!oldHit && oldHit.has('pm_hook_1'), next: !!newHit && newHit.has('pm_hook_1') };
`)
check('更新后旧词不再命中', r.old === false, JSON.stringify(r))
check('更新后新词命中', r.next === true, JSON.stringify(r))

r = await ev(`${DB}
  const { engine } = await import('/src/lib/search.ts');
  await db.prompts.delete('pm_hook_1');
  await new Promise((r) => setTimeout(r, 200));
  const hit = engine.searchScores('newtokenxyz');
  return { has: !!hit && hit.has('pm_hook_1'), dbHas: !!(await db.prompts.get('pm_hook_1')) };
`)
check('直接删除后索引同步移除', r.has === false && r.dbHas === false, JSON.stringify(r))

r = await ev(`${DB}
  const { engine } = await import('/src/lib/search.ts');
  const now = Date.now();
  try {
    await db.transaction('rw', db.prompts, async () => {
      await db.prompts.put({
        id: 'pm_hook_abort', title: '回滚条目', content: 'aborttoken', type: 'text', groupId: null,
        tags: [], sourceId: null, variables: [], status: 'active', favorite: 0, pinned: 0,
        usageCount: 0, contentHash: 'ha', createdAt: now, updatedAt: now,
      });
      throw new Error('force-abort');
    });
  } catch { /* 预期回滚 */ }
  await new Promise((r) => setTimeout(r, 200));
  const hit = engine.searchScores('aborttoken');
  return { inIndex: !!hit && hit.has('pm_hook_abort'), inDb: !!(await db.prompts.get('pm_hook_abort')) };
`)
check('事务回滚不写索引', r.inIndex === false && r.inDb === false, JSON.stringify(r))

r = await ev(`${DB}
  await db.prompts.delete('pm_hook_1');
  await db.prompts.delete('pm_hook_abort');
  return { ok: true };
`)
check('索引用例数据已清理', r.ok === true)

/* ================= 13. 内置示例治理（F2 回归） ================= */
console.log('\n— 内置示例治理 —')
r = await ev(`${DB}${ACT}
  const now = Date.now();
  const mk = (id) => ({
    id, title: '示例' + id, content: 'x', type: 'text', groupId: null, tags: ['示例'],
    sourceId: null, variables: [], status: 'active', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'h_' + id, createdAt: now, updatedAt: now,
  });
  await db.prompts.bulkPut([mk('pm_sample_a'), mk('pm_sample_b')]);
  const before = await A.countSamplePrompts();
  const removed = await A.removeSamplePrompts();
  const after = await A.countSamplePrompts();
  const tombstones = (await db.tombstones.toArray()).filter((t) => ['pm_sample_a', 'pm_sample_b'].includes(t.entityId ?? t.id)).length;
  return { before, removed, after, tombstones };
`)
check('按「示例」标签计数与删除', r.before >= 2 && r.removed >= 2 && r.after === 0, JSON.stringify(r))
check('移除示例写入墓碑（可同步到其他设备）', r.tombstones === 2, JSON.stringify(r))

/* ================= 13.5 旧版内嵌分镜迁移 ================= */
console.log('\n— 旧版分镜迁移 —')
r = await ev(`${DB}
  const M = await import('/src/lib/db.ts');
  const now = Date.now();
  await db.prompts.put({
    id: 'pm_legacy_v', title: '旧分镜', content: '兜底正文', type: 'video', groupId: null, tags: [],
    sourceId: null, variables: [], status: 'active', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'hl', createdAt: now, updatedAt: now,
    pipeline: {
      kind: 'video', logline: '归途', targetDurationSec: 20, aspect: '16:9', style: 'noir',
      shots: [
        { id: 'shot_a', durationSec: 5, camera: '中景', action: '街道', prompt: 'rain', status: 'clip' },
        { id: 'shot_b', durationSec: 5, camera: '近景', action: '门', prompt: '', status: 'draft' },
      ],
    },
  });
  const first = await M.migrateLegacyVideoProjects();
  const second = await M.migrateLegacyVideoProjects();
  const proj = await db.projects.where('legacyPromptId').equals('pm_legacy_v').first();
  const shots = await db.shots.where('projectId').equals(proj.id).toArray();
  return {
    first, second, pid: proj.id, n: shots.length,
    fallback: shots.find((s) => s.order === 1)?.prompt,
    orders: shots.map((s) => s.order).sort().join(','),
    ids: shots.map((s) => s.id),
  };
`)
check('v4 迁移生成项目与 2 个镜头', r.first.projects === 1 && r.first.shots === 2, JSON.stringify(r))
check('迁移幂等（重复调用不产生副本）', r.second.projects === 0 && r.second.shots === 0, JSON.stringify(r.second))
check('迁移镜头顺序与兜底正文正确', r.n === 2 && r.orders === '0,1' && r.fallback === '兜底正文', JSON.stringify(r))

r = await ev(`${DB}
  const p = await db.prompts.get('pm_legacy_v');
  const proj = await db.projects.where('legacyPromptId').equals('pm_legacy_v').first();
  const shots = await db.shots.where('projectId').equals(proj.id).toArray();
  await db.prompts.delete('pm_legacy_v');
  await db.shots.bulkDelete(shots.map((s) => s.id));
  await db.projects.delete(proj.id);
  return { ok: true };
`)
check('迁移用例数据已清理', r.ok === true)

/* ================= 13.6 Studio 项目操作 ================= */
console.log('\n— Studio 项目操作 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const p = await S.createProject({ title: '测试项目', logline: 'x' });
  const a = await S.addShot(p.id, { action: 'A' });
  const b = await S.addShot(p.id, { action: 'B' });
  await S.moveShot(p.id, b.id, -1);
  const after = await db.shots.where('projectId').equals(p.id).sortBy('order');
  const dur = S.shotsDuration(after);
  await S.updateShot(a.id, { status: 'clip' });
  const a2 = await db.shots.get(a.id);
  await S.deleteProject(p.id);
  const left = await db.shots.where('projectId').equals(p.id).count();
  return { pid: p.id, order: after.map((s) => s.action).join(','), dur, status: a2?.status, left };
`)
check('Studio：镜头排序与时长汇总', r.order === 'B,A' && r.dur === 10, JSON.stringify(r))
check('Studio：镜头状态可更新', r.status === 'clip', JSON.stringify(r))
check('Studio：删除项目级联清理镜头', r.left === 0, JSON.stringify(r))

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const now = Date.now();
  const mk = (id, pipeline) => ({
    id, title: '入口测试', content: 'c', type: 'video', groupId: null, tags: [], sourceId: null,
    variables: [], status: 'active', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'h' + id, createdAt: now, updatedAt: now, pipeline,
  });
  await db.prompts.put(mk('pm_studio_e', {
    kind: 'video', logline: '', targetDurationSec: 10, aspect: '16:9', style: '',
    shots: [
      { id: 's1', durationSec: 5, camera: '', action: '', prompt: 'p1', status: 'draft' },
      { id: 's2', durationSec: 5, camera: '', action: '', prompt: 'p2', status: 'draft' },
    ],
  }));
  await db.prompts.put(mk('pm_studio_plain', undefined));
  const pid = await S.ensureProjectForPrompt('pm_studio_e');
  const n = await db.shots.where('projectId').equals(pid).count();
  const again = await S.ensureProjectForPrompt('pm_studio_e');
  const pid2 = await S.ensureProjectForPrompt('pm_studio_plain');
  const n2 = await db.shots.where('projectId').equals(pid2).count();
  return { pid, n, again, pid2, n2 };
`)
check('ensureProjectForPrompt：有 pipeline → 2 镜', r.pid === 'prj_pm_studio_e' && r.n === 2, JSON.stringify(r))
check('ensureProjectForPrompt：幂等', r.again === r.pid, JSON.stringify(r))
check(
  'ensureProjectForPrompt：无 pipeline → 单镜项目',
  r.pid2 === 'prj_pm_studio_plain' && r.n2 === 1,
  JSON.stringify(r),
)

r = await ev(`${DB}
  for (const id of ['pm_studio_e', 'pm_studio_plain']) {
    const proj = await db.projects.where('legacyPromptId').equals(id).first();
    if (proj) {
      const shots = await db.shots.where('projectId').equals(proj.id).primaryKeys();
      await db.shots.bulkDelete(shots);
      await db.projects.delete(proj.id);
    }
    await db.prompts.delete(id);
  }
  return { ok: true };
`)
check('Studio 用例数据已清理', r.ok === true)

/* ================= 13.7 项目资产（OPFS） ================= */
console.log('\n— 项目资产 —')
r = await ev(`${DB}
  const A = await import('/src/lib/assets.ts');
  const blob = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });
  const asset = await A.saveProjectAsset({ projectId: 'prj_asset_test', shotId: 'shot_x', kind: 'keyframe', file: blob, name: 'frame.png' });
  const file = await A.readProjectAsset(asset.uri);
  const url = await A.assetObjectUrl(asset.uri);
  const row = await db.assets.get(asset.id);
  await A.deleteProjectAsset(asset.id);
  const gone = await A.readProjectAsset(asset.uri);
  const rowGone = await db.assets.get(asset.id);
  await A.clearProjectAssets('prj_asset_test');
  return { uri: asset.uri, size: file?.size ?? -1, hasUrl: !!url, row: !!row, gone: gone === null, rowGone: !!rowGone };
`)
check(
  '资产：文件写 OPFS + 数据库留引用',
  r.uri.startsWith('opfs:/assets/prj_asset_test/') && r.size === 8 && r.row === true,
  JSON.stringify(r),
)
check('资产：可生成预览 URL', r.hasUrl === true, JSON.stringify(r))
check('资产：删除同时清文件与行', r.gone === true && r.rowGone === false, JSON.stringify(r))

/* ================= 13.8 项目同步与版本（P3b） ================= */
console.log('\n— 项目同步与版本 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const SY = await import('/src/lib/sync.ts');
  const p = await S.createProject({ title: '同步测试', logline: 'x' });
  await S.addShot(p.id, { action: 'A', prompt: 'pa' });
  await S.addShot(p.id, { action: 'B', prompt: 'pb' });
  const b1 = await SY.buildBundle();
  const found = b1.projects?.find((x) => x.project.id === p.id);
  const remote = JSON.parse(JSON.stringify(b1));
  const rp = remote.projects.find((x) => x.project.id === p.id);
  rp.project.title = '远端标题';
  rp.project.updatedAt = Date.now() + 10000;
  rp.shots = rp.shots.slice(0, 1);
  await SY.applyBundle(remote, 0, false);
  const after = await db.projects.get(p.id);
  const n = await db.shots.where('projectId').equals(p.id).count();
  const b2 = await SY.buildBundle();
  const rp2 = b2.projects.find((x) => x.project.id === p.id);
  rp2.project.title = '旧标题';
  rp2.project.updatedAt = 1;
  await SY.applyBundle(b2, 0, false);
  const after2 = await db.projects.get(p.id);
  return { has: !!found, bundleShots: found?.shots.length, title: after?.title, n, title2: after2?.title, pid: p.id };
`)
check('同步包包含项目聚合', r.has === true && r.bundleShots === 2, JSON.stringify(r))
check('项目较新 → 整组覆盖（含镜头删除）', r.title === '远端标题' && r.n === 1, JSON.stringify(r))
check('本地较新 → 旧包不覆盖', r.title2 === '远端标题', JSON.stringify(r))

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const SY = await import('/src/lib/sync.ts');
  const p1 = await db.projects.where('title').equals('远端标题').first();
  const p2 = await S.createProject({ title: '待删项目' });
  await S.addShot(p2.id, { action: 'X' });
  const b = await SY.buildBundle();
  b.projects = b.projects.filter((x) => x.project.id !== p2.id);
  await SY.applyBundle(b, 0, true);
  const gone = await db.projects.get(p2.id);
  const leftShots = await db.shots.where('projectId').equals(p2.id).count();
  await S.deleteProject(p1.id);
  const tomb = (await db.tombstones.toArray()).find((t) => (t.entityId ?? t.id) === p1.id);
  return { gone: gone === undefined, leftShots, tombKind: tomb?.kind, p1: p1.id, p2: p2.id };
`)
check('整库还原删除包外项目并清镜头', r.gone === true && r.leftShots === 0, JSON.stringify(r))
check('删除项目写入 project 墓碑', r.tombKind === 'project', JSON.stringify(r))

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const V = await import('/src/lib/projectversions.ts');
  const p = await S.createProject({ title: '版本测试' });
  const shot = await S.addShot(p.id, { action: 'A', prompt: 'pa' });
  const v1 = await V.saveProjectVersion(p.id, 'v1', true);
  await S.updateShot(shot.id, { action: 'B' });
  const v2 = await V.saveProjectVersion(p.id, 'v2', true);
  const before = (await db.shots.get(shot.id))?.action;
  await V.restoreProjectVersion(v1.id);
  const after = (await db.shots.get(shot.id))?.action;
  const list = await V.listProjectVersions(p.id);
  return { v1: v1?.id, v2: v2?.id, before, after, count: list.length, pid: p.id };
`)
check('项目版本可保存并按时间列出', !!r.v1 && !!r.v2 && r.count >= 3, JSON.stringify(r))
check('恢复版本回滚镜头内容', r.before === 'B' && r.after === 'A', JSON.stringify(r))

r = await ev(`${DB}
  for (const title of ['远端标题', '版本测试', '待删项目']) {
    const p = await db.projects.where('title').equals(title).first();
    if (!p) continue;
    await db.shots.where('projectId').equals(p.id).primaryKeys().then((ids) => db.shots.bulkDelete(ids));
    await db.assets.where('projectId').equals(p.id).primaryKeys().then((ids) => db.assets.bulkDelete(ids));
    await db.projectVersions.where('projectId').equals(p.id).primaryKeys().then((ids) => db.projectVersions.bulkDelete(ids));
    await db.projects.delete(p.id);
    const tr = (await db.tombstones.toArray()).find((x) => (x.entityId ?? x.id) === p.id); if (tr) await db.tombstones.delete(tr.id);
  }
  return { ok: true };
`)
check('P3b 用例数据已清理', r.ok === true)

/* ================= 13.9 单镜生成运行时（真实 HTTP 桩） ================= */
console.log('\n— 单镜生成运行时 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const G = await import('/src/lib/generation.ts');
  const A = await import('/src/lib/assets.ts');
  const cfg = G.parseProviderConfig({ name: 'stub', endpoint: 'http://127.0.0.1:${STUB_PORT}/generate', timeoutMs: 10000 });
  const P = await import('/src/lib/providers.ts');
  await P.saveProviderStore({ version: 1, providers: [cfg] });
  const p = await S.createProject({ title: '生成测试' });
  const shot = await S.addShot(p.id, { action: 'A', prompt: 'ok', durationSec: 5 });
  const k = await R.runShot(p.id, shot.id, 'keyframe');
  const kAsset = k.outputAssetId ? await db.assets.get(k.outputAssetId) : null;
  const kFile = kAsset ? await A.readProjectAsset(kAsset.uri) : null;
  const afterK = await db.shots.get(shot.id);
  const c = await R.runShot(p.id, shot.id, 'clip');
  const cAsset = c.outputAssetId ? await db.assets.get(c.outputAssetId) : null;
  const cFile = cAsset ? await A.readProjectAsset(cAsset.uri) : null;
  const afterC = await db.shots.get(shot.id);
  return {
    kStatus: k.status, kKind: kAsset?.kind, kSize: kFile?.size ?? -1, kShot: afterK?.status,
    cStatus: c.status, cKind: cAsset?.kind, cSize: cFile?.size ?? -1, cShot: afterC?.status,
    pid: p.id,
  };
`)
check(
  '关键帧生成：同步 asset → OPFS',
  r.kStatus === 'ok' && r.kKind === 'keyframe' && r.kSize > 0 && r.kShot === 'keyframe',
  JSON.stringify(r),
)
check(
  '片段生成：异步轮询 → OPFS',
  r.cStatus === 'ok' && r.cKind === 'clip' && r.cSize === 9 && r.cShot === 'clip',
  JSON.stringify(r),
)
const stubStats = await (await fetch(`http://127.0.0.1:${STUB_PORT}/stats`)).json()
check(
  '片段请求内联关键帧 dataUrl',
  Array.isArray(stubStats.lastClipAssets) &&
    stubStats.lastClipAssets.some((a) => a.kind === 'keyframe' && String(a.dataUrl ?? '').startsWith('data:image/png')),
  JSON.stringify(stubStats),
)

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const p = await db.projects.where('title').equals('生成测试').first();
  const shot = await db.shots.where('projectId').equals(p.id).first();
  await S.updateShot(shot.id, { prompt: 'FAIL' });
  let err = '';
  try { await R.runShot(p.id, shot.id, 'keyframe') } catch (e) { err = e.message }
  const runs = await db.runs.where('shotId').equals(shot.id).reverse().sortBy('startedAt');
  return { err, lastStatus: runs[0]?.status, lastError: runs[0]?.error, n: runs.length };
`)
check(
  '生成失败写入 failed run',
  r.err.includes('500') && r.lastStatus === 'failed' && r.lastError.includes('stub failure'),
  JSON.stringify(r),
)

r = await ev(`${DB}
  const A = await import('/src/lib/assets.ts');
  const p = await db.projects.where('title').equals('生成测试').first();
  if (p) {
    const assets = await db.assets.where('projectId').equals(p.id).toArray();
    for (const a of assets) await A.deleteProjectAsset(a.id);
    await db.shots.where('projectId').equals(p.id).primaryKeys().then((ids) => db.shots.bulkDelete(ids));
    await db.runs.where('projectId').equals(p.id).primaryKeys().then((ids) => db.runs.bulkDelete(ids));
    await db.projectVersions.where('projectId').equals(p.id).primaryKeys().then((ids) => db.projectVersions.bulkDelete(ids));
    await db.projects.delete(p.id);
    await A.clearProjectAssets(p.id);
  }
  await db.settings.delete('studio:provider');
  await db.settings.delete('studio:providers');
  return { ok: true };
`)
check('生成用例数据已清理', r.ok === true)

/* ================= 13.10 批量编排 ================= */
console.log('\n— 批量编排 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const G = await import('/src/lib/generation.ts');
  await (await import('/src/lib/providers.ts')).saveProviderStore({ version: 1, providers: [G.parseProviderConfig({ name: 'stub', endpoint: 'http://127.0.0.1:${STUB_PORT}/generate', timeoutMs: 10000 })] });
  const p = await S.createProject({ title: '批量测试' });
  await S.addShot(p.id, { action: 'A', prompt: 'pa' });
  await S.addShot(p.id, { action: 'B', prompt: 'pb' });
  const first = await (await import('/src/lib/runner-batch.ts')).runGenerationBatch(p.id, { keyframes: 'missing', clips: 'missing', pauseAfterKeyframes: false });
  const assets = await db.assets.where('projectId').equals(p.id).toArray();
  const again = await (await import('/src/lib/runner-batch.ts')).runGenerationBatch(p.id, { keyframes: 'missing', clips: 'missing', pauseAfterKeyframes: false });
  return {
    ok: first.ok, failed: first.failed, skipped: first.skipped,
    n: assets.length,
    k: assets.filter((a) => a.kind === 'keyframe').length,
    c: assets.filter((a) => a.kind === 'clip').length,
    again: again.ok + again.failed,
    pid: p.id,
  };
`)
check('批量：4 步全部成功', r.ok === 4 && r.failed === 0, JSON.stringify(r))
check('批量：生成 2 关键帧 + 2 片段', r.n === 4 && r.k === 2 && r.c === 2, JSON.stringify(r))
check('批量：missing 重跑为 0 步', r.again === 0, JSON.stringify(r))

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const p = await S.createProject({ title: '暂停测试' });
  await S.addShot(p.id, { action: 'A', prompt: 'pa' });
  const res = await (await import('/src/lib/runner-batch.ts')).runGenerationBatch(p.id, { keyframes: 'missing', clips: 'missing', pauseAfterKeyframes: true });
  const n = await db.assets.where('projectId').equals(p.id).count();
  return { ok: res.ok, failed: res.failed, skipped: res.skipped, n, pid: p.id };
`)
check('批量：关键帧后暂停，不执行片段', r.ok === 1 && r.failed === 0 && r.n === 1 && r.skipped >= 1, JSON.stringify(r))

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const p = await S.createProject({ title: '失败测试' });
  await S.addShot(p.id, { action: 'A', prompt: 'FAIL' });
  await S.addShot(p.id, { action: 'B', prompt: 'ok' });
  const res = await (await import('/src/lib/runner-batch.ts')).runGenerationBatch(p.id, { keyframes: 'missing', clips: 'off', pauseAfterKeyframes: false });
  return { ok: res.ok, failed: res.failed, errors: res.errors.map((e) => e.error), pid: p.id };
`)
check(
  '批量：单镜失败不中断整批',
  r.ok === 1 && r.failed === 1 && r.errors[0].includes('stub failure'),
  JSON.stringify(r),
)

r = await ev(`${DB}
  const A = await import('/src/lib/assets.ts');
  for (const title of ['批量测试', '暂停测试', '失败测试']) {
    const p = await db.projects.where('title').equals(title).first();
    if (!p) continue;
    const assets = await db.assets.where('projectId').equals(p.id).toArray();
    for (const a of assets) await A.deleteProjectAsset(a.id);
    await db.shots.where('projectId').equals(p.id).primaryKeys().then((ids) => db.shots.bulkDelete(ids));
    await db.runs.where('projectId').equals(p.id).primaryKeys().then((ids) => db.runs.bulkDelete(ids));
    await db.projectVersions.where('projectId').equals(p.id).primaryKeys().then((ids) => db.projectVersions.bulkDelete(ids));
    await db.projects.delete(p.id);
    await A.clearProjectAssets(p.id);
  }
  await db.settings.delete('studio:provider');
  await db.settings.delete('studio:providers');
  return { ok: true };
`)
check('批量用例数据已清理', r.ok === true)

/* ================= 13.11 预算与重试分类 ================= */
console.log('\n— 预算与重试分类 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const G = await import('/src/lib/generation.ts');
  await (await import('/src/lib/providers.ts')).saveProviderStore({ version: 1, providers: [G.parseProviderConfig({ name: 'stub', endpoint: 'http://127.0.0.1:${STUB_PORT}/generate', timeoutMs: 10000 })] });
  const p = await S.createProject({ title: '预算测试', budget: 0.01 });
  const a = await S.addShot(p.id, { action: 'A', prompt: 'ok-a' });
  const b = await S.addShot(p.id, { action: 'B', prompt: 'ok-b' });
  const res = await (await import('/src/lib/runner-batch.ts')).runGenerationBatch(p.id, { keyframes: 'missing', clips: 'off', pauseAfterKeyframes: false });
  let err = '';
  try { await R.runShot(p.id, b.id, 'keyframe') } catch (e) { err = e.message }
  const spent = await R.projectSpend(p.id);
  return { ok: res.ok, failed: res.failed, skipped: res.skipped, stopped: res.stoppedByBudget, spent, err, pid: p.id, aid: a.id };
`)
check('预算：达到上限后批量停止', r.ok === 1 && r.stopped === true && r.skipped >= 1, JSON.stringify(r))
check('预算：单次生成也拒绝', r.spent === 0.01 && r.err.includes('预算已用尽'), JSON.stringify(r))

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const p = await S.createProject({ title: '重试测试' });
  const a = await S.addShot(p.id, { action: 'A', prompt: 'FLAKY-1' });
  const b = await S.addShot(p.id, { action: 'B', prompt: 'LIMIT-1' });
  const c = await S.addShot(p.id, { action: 'C', prompt: 'REJECT-1' });
  const ra = await R.runShot(p.id, a.id, 'keyframe');
  const raRow = await db.runs.get(ra.id);
  let errB = '';
  try { await R.runShot(p.id, b.id, 'keyframe') } catch (e) { errB = e.message }
  const rbRow = (await db.runs.where('shotId').equals(b.id).reverse().sortBy('startedAt'))[0];
  let errC = '';
  try { await R.runShot(p.id, c.id, 'keyframe') } catch (e) { errC = e.message }
  const rcRow = (await db.runs.where('shotId').equals(c.id).reverse().sortBy('startedAt'))[0];
  return {
    aStatus: raRow?.status, aAttempts: raRow?.attempts,
    bStatus: rbRow?.status, bAttempts: rbRow?.attempts, errB,
    cStatus: rcRow?.status, cAttempts: rcRow?.attempts, errC,
    pid: p.id,
  };
`)
check('重试：5xx 两次后成功（3 次尝试）', r.aStatus === 'ok' && r.aAttempts === 3, JSON.stringify(r))
check(
  '重试：429 重试耗尽（3 次尝试）',
  r.bStatus === 'failed' && r.bAttempts === 3 && r.errB.includes('429'),
  JSON.stringify(r),
)
check(
  '重试：内容拒绝不重试（1 次尝试）',
  r.cStatus === 'failed' && r.cAttempts === 1 && r.errC.includes('content policy'),
  JSON.stringify(r),
)

r = await ev(`${DB}
  const A = await import('/src/lib/assets.ts');
  for (const title of ['预算测试', '重试测试']) {
    const p = await db.projects.where('title').equals(title).first();
    if (!p) continue;
    const assets = await db.assets.where('projectId').equals(p.id).toArray();
    for (const a of assets) await A.deleteProjectAsset(a.id);
    await db.shots.where('projectId').equals(p.id).primaryKeys().then((ids) => db.shots.bulkDelete(ids));
    await db.runs.where('projectId').equals(p.id).primaryKeys().then((ids) => db.runs.bulkDelete(ids));
    await db.projectVersions.where('projectId').equals(p.id).primaryKeys().then((ids) => db.projectVersions.bulkDelete(ids));
    await db.projects.delete(p.id);
    await A.clearProjectAssets(p.id);
  }
  await db.settings.delete('studio:provider');
  await db.settings.delete('studio:providers');
  return { ok: true };
`)
check('预算/重试用例数据已清理', r.ok === true)

/* ================= 13.12 Agent 计划 ================= */
console.log('\n— Agent 计划 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const G = await import('/src/lib/generation.ts');
  const P = await import('/src/lib/agentplan.ts');
  await (await import('/src/lib/providers.ts')).saveProviderStore({ version: 1, providers: [G.parseProviderConfig({ name: 'stub', endpoint: 'http://127.0.0.1:${STUB_PORT}/generate', timeoutMs: 10000 })] });
  const p = await S.createProject({ title: '计划测试' });
  await S.addShot(p.id, { action: 'A', prompt: 'ok' });
  await P.ensurePlan(p.id);
  const p1 = await P.runPlan(p.id);
  const k = await db.assets.where('projectId').equals(p.id).and((a) => a.kind === 'keyframe').count();
  const c = await db.assets.where('projectId').equals(p.id).and((a) => a.kind === 'clip').count();
  const p2 = await P.resumePlan(p.id);
  const c2 = await db.assets.where('projectId').equals(p.id).and((a) => a.kind === 'clip').count();
  const p3 = await P.resumePlan(p.id);
  const versions = await db.projectVersions.where('projectId').equals(p.id).count();
  return {
    s1: p1.status, cursor1: p1.cursor, note1: p1.note,
    k, c,
    s2: p2.status, cursor2: p2.cursor, c2,
    s3: p3.status, versions, pid: p.id,
  };
`)
check('计划：关键帧后停在检查点', r.s1 === 'paused' && r.cursor1 === 1 && r.k === 1 && r.c === 0, JSON.stringify(r))
check('计划：片段后停在第二个检查点', r.s2 === 'paused' && r.cursor2 === 3 && r.c2 === 1, JSON.stringify(r))
check('计划：确认后完成并保存快照', r.s3 === 'done' && r.versions >= 1, JSON.stringify(r))

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const P = await import('/src/lib/agentplan.ts');
  const p = await S.createProject({ title: '计划预算', budget: 0.01 });
  await S.addShot(p.id, { action: 'A', prompt: 'ok-a' });
  await S.addShot(p.id, { action: 'B', prompt: 'ok-b' });
  const first = await P.runPlan(p.id);
  const result = first.results.find((x) => x.index === 0);
  await db.plans.update(first.id, { status: 'running' });
  const recovered = await P.recoverPlan(p.id);
  return {
    status: first.status, note: first.note,
    stepStatus: result?.status, stepError: result?.error,
    recStatus: recovered.status, recNote: recovered.note, pid: p.id,
  };
`)
check(
  '计划：预算用尽 → 暂停并记录失败步骤',
  r.status === 'paused' && r.stepStatus === 'failed' && String(r.stepError).includes('预算'),
  JSON.stringify(r),
)
check('计划：中断标记为暂停', r.recStatus === 'paused' && String(r.recNote).includes('中断'), JSON.stringify(r))

r = await ev(`${DB}
  const A = await import('/src/lib/assets.ts');
  for (const title of ['计划测试', '计划预算']) {
    const p = await db.projects.where('title').equals(title).first();
    if (!p) continue;
    const assets = await db.assets.where('projectId').equals(p.id).toArray();
    for (const a of assets) await A.deleteProjectAsset(a.id);
    await db.plans.where('projectId').equals(p.id).primaryKeys().then((ids) => db.plans.bulkDelete(ids));
    await db.shots.where('projectId').equals(p.id).primaryKeys().then((ids) => db.shots.bulkDelete(ids));
    await db.runs.where('projectId').equals(p.id).primaryKeys().then((ids) => db.runs.bulkDelete(ids));
    await db.projectVersions.where('projectId').equals(p.id).primaryKeys().then((ids) => db.projectVersions.bulkDelete(ids));
    await db.projects.delete(p.id);
    await A.clearProjectAssets(p.id);
  }
  await db.settings.delete('studio:provider');
  await db.settings.delete('studio:providers');
  return { ok: true };
`)
check('计划用例数据已清理', r.ok === true)

/* ================= 13.13 取消 ================= */
console.log('\n— 取消 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const G = await import('/src/lib/generation.ts');
  await (await import('/src/lib/providers.ts')).saveProviderStore({ version: 1, providers: [G.parseProviderConfig({ name: 'stub', endpoint: 'http://127.0.0.1:${STUB_PORT}/generate', timeoutMs: 10000 })] });
  const p = await S.createProject({ title: '取消测试' });
  const s = await S.addShot(p.id, { action: 'A', prompt: 'SLOW' });
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 150);
  let err = '';
  try { await R.runShot(p.id, s.id, 'keyframe', { signal: ctrl.signal }) } catch (e) { err = e.message }
  const runs = await db.runs.where('shotId').equals(s.id).reverse().sortBy('startedAt');
  const assets = await db.assets.where('projectId').equals(p.id).count();
  return { err, status: runs[0]?.status, attempts: runs[0]?.attempts, assets, pid: p.id };
`)
check(
  '单镜取消：状态 canceled 且无资产',
  r.err === '已取消' && r.status === 'canceled' && r.attempts === 1 && r.assets === 0,
  JSON.stringify(r),
)

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const p = await S.createProject({ title: '取消批量' });
  await S.addShot(p.id, { action: 'A', prompt: 'SLOW' });
  await S.addShot(p.id, { action: 'B', prompt: 'SLOW' });
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 150);
  const res = await (await import('/src/lib/runner-batch.ts')).runGenerationBatch(p.id, { keyframes: 'missing', clips: 'off', pauseAfterKeyframes: false }, undefined, ctrl.signal);
  const assets = await db.assets.where('projectId').equals(p.id).count();
  return { canceled: res.canceled, ok: res.ok, failed: res.failed, skipped: res.skipped, assets, pid: p.id };
`)
check(
  '批量取消：剩余步骤跳过且无资产',
  r.canceled === true && r.ok === 0 && r.skipped === 2 && r.assets === 0,
  JSON.stringify(r),
)

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const P = await import('/src/lib/agentplan.ts');
  const p = await S.createProject({ title: '取消计划' });
  await S.addShot(p.id, { action: 'A', prompt: 'SLOW' });
  await P.ensurePlan(p.id);
  const promise = P.runPlan(p.id);
  setTimeout(() => P.cancelPlan(p.id), 300);
  const res = await promise;
  const first = res.results.find((x) => x.index === 0);
  return { status: res.status, note: res.note, step: first?.status, pid: p.id };
`)
check(
  '计划取消：暂停并标记步骤 canceled',
  r.status === 'paused' && r.note === '已取消' && r.step === 'canceled',
  JSON.stringify(r),
)

r = await ev(`${DB}
  const A = await import('/src/lib/assets.ts');
  for (const title of ['取消测试', '取消批量', '取消计划']) {
    const p = await db.projects.where('title').equals(title).first();
    if (!p) continue;
    const assets = await db.assets.where('projectId').equals(p.id).toArray();
    for (const a of assets) await A.deleteProjectAsset(a.id);
    await db.plans.where('projectId').equals(p.id).primaryKeys().then((ids) => db.plans.bulkDelete(ids));
    await db.shots.where('projectId').equals(p.id).primaryKeys().then((ids) => db.shots.bulkDelete(ids));
    await db.runs.where('projectId').equals(p.id).primaryKeys().then((ids) => db.runs.bulkDelete(ids));
    await db.projectVersions.where('projectId').equals(p.id).primaryKeys().then((ids) => db.projectVersions.bulkDelete(ids));
    await db.projects.delete(p.id);
    await A.clearProjectAssets(p.id);
  }
  await db.settings.delete('studio:provider');
  await db.settings.delete('studio:providers');
  return { ok: true };
`)
check('取消用例数据已清理', r.ok === true)

/* ================= 13.14 计划编辑 ================= */
console.log('\n— 计划编辑 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const P = await import('/src/lib/agentplan.ts');
  const PM = await import('/src/lib/planmodel.ts');
  const p = await S.createProject({ title: '计划编辑' });
  const plan = await P.ensurePlan(p.id);
  await db.plans.put({ ...plan, status: 'paused', cursor: 2, results: [{ index: 0, status: 'done' }] });
  const next = await P.updatePlanSteps(p.id, [PM.newPlanStep('checkpoint'), PM.newPlanStep('keyframes')]);
  const stored = await db.plans.get(plan.id);
  let invalid = '';
  try { await P.updatePlanSteps(p.id, []); } catch (e) { invalid = e.message }
  return {
    status: next.status, cursor: next.cursor, results: next.results.length,
    order: next.steps.map((s) => s.kind).join(','), note: next.note,
    stored: stored?.steps.length, invalid, pid: p.id,
  };
`)
check(
  '编辑：结构变更重置进度',
  r.status === 'idle' && r.cursor === 0 && r.results === 0 && r.note.includes('已更新'),
  JSON.stringify(r),
)
check('编辑：新步骤持久化', r.order === 'checkpoint,skill' && r.stored === 2, JSON.stringify(r))
check('编辑：空计划被拒绝', r.invalid.includes('至少'), JSON.stringify(r))

r = await ev(`${DB}
  const A = await import('/src/lib/assets.ts');
  const p = await db.projects.where('title').equals('计划编辑').first();
  if (p) {
    await db.plans.where('projectId').equals(p.id).primaryKeys().then((ids) => db.plans.bulkDelete(ids));
    await db.shots.where('projectId').equals(p.id).primaryKeys().then((ids) => db.shots.bulkDelete(ids));
    await db.projects.delete(p.id);
    await A.clearProjectAssets(p.id);
  }
  return { ok: true };
`)
check('计划编辑用例数据已清理', r.ok === true)

/* ================= 13.15 多 provider 路由 ================= */
console.log('\n— 多 provider 路由 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const PR = await import('/src/lib/providers.ts');
  await PR.saveProviderStore({ version: 1, providers: [
    { id: 'a', name: 'A-故障', endpoint: 'http://127.0.0.1:${STUB_PORT}/always-500', timeoutMs: 10000, capabilities: ['keyframe', 'clip'] },
    { id: 'b', name: 'B-正常', endpoint: 'http://127.0.0.1:${STUB_PORT}/generate', timeoutMs: 10000, capabilities: ['keyframe', 'clip'] },
  ] });
  const p = await S.createProject({ title: '路由测试' });
  const shot = await S.addShot(p.id, { action: 'A', prompt: 'ok' });
  const run = await R.runShot(p.id, shot.id, 'keyframe');
  const assets = await db.assets.where('projectId').equals(p.id).count();
  const by = await R.projectSpendByProvider(p.id);
  const resolved = PR.resolveProviders(await PR.loadProviderStore(), 'keyframe');
  return { provider: run.provider, status: run.status, attempts: run.attempts, assets, by, order: resolved.map((x) => x.id).join(','), pid: p.id };
`)
check(
  '路由：故障服务重试耗尽后自动回退',
  r.provider === 'B-正常' && r.status === 'ok' && r.assets === 1,
  JSON.stringify(r),
)
check('路由：按配置顺序排列候选', r.order === 'a,b', JSON.stringify(r))
check('成本：按服务汇总', r.by['B-正常'] === 0.01 && r.by['A-故障'] === undefined, JSON.stringify(r))

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const PR = await import('/src/lib/providers.ts');
  await PR.saveProviderStore({ version: 1, providers: [
    { id: 'a', name: 'A-拒绝', endpoint: 'http://127.0.0.1:${STUB_PORT}/reject', timeoutMs: 10000, capabilities: ['keyframe', 'clip'] },
    { id: 'b', name: 'B-正常', endpoint: 'http://127.0.0.1:${STUB_PORT}/generate', timeoutMs: 10000, capabilities: ['keyframe', 'clip'] },
  ] });
  const p = await S.createProject({ title: '路由拒绝' });
  const shot = await S.addShot(p.id, { action: 'A', prompt: 'ok' });
  let err = '';
  try { await R.runShot(p.id, shot.id, 'keyframe') } catch (e) { err = e.message }
  const latest = (await db.runs.where('shotId').equals(shot.id).reverse().sortBy('startedAt'))[0];
  const assets = await db.assets.where('projectId').equals(p.id).count();
  return { err, provider: latest?.provider, attempts: latest?.attempts, assets, pid: p.id };
`)
check(
  '路由：内容拒绝不回退、不重试',
  r.err.includes('content policy') && r.provider === 'A-拒绝' && r.attempts === 1 && r.assets === 0,
  JSON.stringify(r),
)

r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const P = await import('/src/lib/agentplan.ts');
  const PR = await import('/src/lib/providers.ts');
  await PR.saveProviderStore({ version: 1, providers: [
    { id: 'a', name: 'A-故障', endpoint: 'http://127.0.0.1:${STUB_PORT}/always-500', timeoutMs: 10000, capabilities: ['keyframe', 'clip'] },
    { id: 'b', name: 'B-正常', endpoint: 'http://127.0.0.1:${STUB_PORT}/generate', timeoutMs: 10000, capabilities: ['keyframe', 'clip'] },
  ] });
  const p = await S.createProject({ title: '路由指定' });
  const shot = await S.addShot(p.id, { action: 'A', prompt: 'ok' });
  const direct = await R.runShot(p.id, shot.id, 'keyframe', { providerId: 'b' });

  const p2 = await S.createProject({ title: '路由计划' });
  await S.addShot(p2.id, { action: 'B', prompt: 'ok' });
  await P.ensurePlan(p2.id);
  await P.updatePlanSteps(p2.id, [{ id: 'k', kind: 'skill', skill: 'keyframes.generate', title: '关键帧', scope: 'missing', providerId: 'b' }]);
  const plan = await P.runPlan(p2.id);
  const planRun = (await db.runs.where('projectId').equals(p2.id).reverse().sortBy('startedAt'))[0];
  return { directProvider: direct.provider, directAttempts: direct.attempts, planStatus: plan.status, planProvider: planRun?.provider, planAttempts: planRun?.attempts, pid: p.id, pid2: p2.id };
`)
check(
  '路由：显式 provider 优先且不试故障服务',
  r.directProvider === 'B-正常' && r.directAttempts === 1,
  JSON.stringify(r),
)
check(
  '路由：计划步骤 providerId 生效',
  r.planStatus === 'done' && r.planProvider === 'B-正常' && r.planAttempts === 1,
  JSON.stringify(r),
)

r = await ev(`${DB}
  const A = await import('/src/lib/assets.ts');
  for (const title of ['路由测试', '路由拒绝', '路由指定', '路由计划']) {
    const p = await db.projects.where('title').equals(title).first();
    if (!p) continue;
    const assets = await db.assets.where('projectId').equals(p.id).toArray();
    for (const a of assets) await A.deleteProjectAsset(a.id);
    await db.plans.where('projectId').equals(p.id).primaryKeys().then((ids) => db.plans.bulkDelete(ids));
    await db.shots.where('projectId').equals(p.id).primaryKeys().then((ids) => db.shots.bulkDelete(ids));
    await db.runs.where('projectId').equals(p.id).primaryKeys().then((ids) => db.runs.bulkDelete(ids));
    await db.projectVersions.where('projectId').equals(p.id).primaryKeys().then((ids) => db.projectVersions.bulkDelete(ids));
    await db.projects.delete(p.id);
    await A.clearProjectAssets(p.id);
  }
  await db.settings.delete('studio:provider');
  await db.settings.delete('studio:providers');
  return { ok: true };
`)
check('路由用例数据已清理', r.ok === true)

/* ================= 13.16 项目包导出 ================= */
console.log('\n— 项目包导出 —')
r = await ev(`${DB}
  const S = await import('/src/lib/studio.ts');
  const R = await import('/src/lib/runner.ts');
  const G = await import('/src/lib/generation.ts');
  const PP = await import('/src/lib/projectpackage.ts');
  await (await import('/src/lib/providers.ts')).saveProviderStore({ version: 1, providers: [G.parseProviderConfig({ name: 'stub', endpoint: 'http://127.0.0.1:${STUB_PORT}/generate', timeoutMs: 10000 })] });
  const p = await S.createProject({ title: '打包测试', logline: '一个包裹' });
  const shot = await S.addShot(p.id, { action: 'A', prompt: 'ok' });
  await R.runShot(p.id, shot.id, 'keyframe');
  await R.runShot(p.id, shot.id, 'clip');
  const pkg = await PP.buildProjectPackage(p.id);
  const buf = new Uint8Array(await pkg.blob.arrayBuffer());
  function parseZip(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let off = 0;
    const out = [];
    while (off + 4 <= bytes.length && dv.getUint32(off, true) === 0x04034b50) {
      const size = dv.getUint32(off + 18, true);
      const nl = dv.getUint16(off + 26, true);
      const name = new TextDecoder().decode(bytes.subarray(off + 30, off + 30 + nl));
      const start = off + 30 + nl;
      out.push({ name, data: bytes.slice(start, start + size) });
      off = start + size;
    }
    return out;
  }
  const entries = parseZip(buf);
  const manifest = JSON.parse(new TextDecoder().decode(entries.find((e) => e.name === 'manifest.json').data));
  const readme = new TextDecoder().decode(entries.find((e) => e.name === 'README.md').data);
  const concat = new TextDecoder().decode(entries.find((e) => e.name === 'assembly/concat.txt').data);
  const A = await import('/src/lib/assets.ts');
  const assets = await db.assets.where('projectId').equals(p.id).toArray();
  return {
    size: pkg.blob.size, missing: pkg.missing, warnings: manifest.warnings,
    names: entries.map((e) => e.name), uri: manifest.shots[0].assets[0]?.uri,
    readmeOk: readme.includes('manifest.json'), concat,
    bytes: await A.projectAssetBytes(p.id),
    sizes: assets.reduce((n, a) => n + (a.size ?? 0), 0),
    hasSize: assets.every((a) => typeof a.size === 'number'),
    pid: p.id,
  };
`)
check(
  '项目包：包含 manifest / README / 资产',
  r.names.includes('manifest.json') &&
    r.names.includes('README.md') &&
    r.names.some((n) => /^assets\/shot-01-keyframe-.*\.png$/.test(n)),
  JSON.stringify(r.names),
)
check(
  '项目包：manifest uri 重写为包内路径',
  String(r.uri).startsWith('assets/') && r.missing.length === 0,
  JSON.stringify(r),
)
check(
  '项目包：README 可读',
  r.readmeOk === true && r.size > 100,
  JSON.stringify({ size: r.size, readmeOk: r.readmeOk }),
)
check(
  '项目包：包含 ffmpeg 拼接脚本',
  r.names.includes('assembly/concat.txt') && r.names.includes('assembly/assemble.sh'),
  JSON.stringify(r.names),
)
check('项目包：concat 指向片段', r.concat.includes('assets/shot-01-clip-'), r.concat.trim())
check(
  '资产体积：size 落库且可汇总',
  r.hasSize === true && r.bytes > 0 && r.bytes === r.sizes,
  JSON.stringify({ bytes: r.bytes, sizes: r.sizes }),
)

r = await ev(`${DB}
  const PP = await import('/src/lib/projectpackage.ts');
  const p = await db.projects.where('title').equals('打包测试').first();
  const now = Date.now();
  await db.assets.put({ id: 'ast_missing', projectId: p.id, kind: 'reference', uri: 'fsref:/missing.png', createdAt: now });
  const pkg = await PP.buildProjectPackage(p.id);
  const buf = new Uint8Array(await pkg.blob.arrayBuffer());
  function parseZip(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let off = 0; const out = [];
    while (off + 4 <= bytes.length && dv.getUint32(off, true) === 0x04034b50) {
      const size = dv.getUint32(off + 18, true);
      const nl = dv.getUint16(off + 26, true);
      const name = new TextDecoder().decode(bytes.subarray(off + 30, off + 30 + nl));
      const start = off + 30 + nl;
      out.push({ name, data: bytes.slice(start, start + size) });
      off = start + size;
    }
    return out;
  }
  const entries = parseZip(buf);
  const manifest = JSON.parse(new TextDecoder().decode(entries.find((e) => e.name === 'manifest.json').data));
  const readme = new TextDecoder().decode(entries.find((e) => e.name === 'README.md').data);
  return { missing: pkg.missing, warnings: manifest.warnings, readmeMissing: readme.includes('缺失资产'), pid: p.id };
`)
check(
  '项目包：缺失资产被列出且写进警告',
  r.missing.length === 1 && r.missing[0].includes('非 OPFS') && r.warnings.length === 1 && r.readmeMissing === true,
  JSON.stringify(r),
)

r = await ev(`${DB}
  const A = await import('/src/lib/assets.ts');
  const p = await db.projects.where('title').equals('打包测试').first();
  if (p) {
    const assets = await db.assets.where('projectId').equals(p.id).toArray();
    for (const a of assets) await A.deleteProjectAsset(a.id);
    await db.plans.where('projectId').equals(p.id).primaryKeys().then((ids) => db.plans.bulkDelete(ids));
    await db.shots.where('projectId').equals(p.id).primaryKeys().then((ids) => db.shots.bulkDelete(ids));
    await db.runs.where('projectId').equals(p.id).primaryKeys().then((ids) => db.runs.bulkDelete(ids));
    await db.projectVersions.where('projectId').equals(p.id).primaryKeys().then((ids) => db.projectVersions.bulkDelete(ids));
    await db.projects.delete(p.id);
    await A.clearProjectAssets(p.id);
  }
  await db.settings.delete('studio:provider');
  await db.settings.delete('studio:providers');
  return { ok: true };
`)
check('项目包用例数据已清理', r.ok === true)

/* ================= 14. 版本历史导出与还原（E1 回归） ================= */
console.log('\n— 版本历史还原 —')
r = await ev(`${DB}
  const now = Date.now();
  const p = {
    id: 'pm_vr_1', title: '版本还原', content: '当前正文', type: 'video', groupId: null, tags: [],
    sourceId: null, variables: [], status: 'active', favorite: 0, pinned: 0, usageCount: 0,
    contentHash: 'hv', createdAt: now - 1000, updatedAt: now,
    pipeline: {
      kind: 'video', logline: '雨夜归途', targetDurationSec: 10, aspect: '16:9', style: 'noir',
      shots: [{ id: 'shot_1', durationSec: 5, camera: '中景', action: '雨夜街道', prompt: 'cinematic rain', status: 'clip' }],
    },
  };
  await db.prompts.put(p);
  await db.versions.bulkPut([
    { id: 'ver_a', promptId: 'pm_vr_1', version: 1, title: '版本还原', content: '第一版', createdAt: now - 2000 },
    { id: 'ver_b', promptId: 'pm_vr_1', version: 2, title: '版本还原', content: '第二版', createdAt: now - 1500 },
  ]);
  const E = await import('/src/lib/exporters.ts');
  const P = await import('/src/lib/persistence.ts');
  const groups = await db.groups.toArray();
  const sources = await db.sources.toArray();
  const versions = await db.versions.where('promptId').equals('pm_vr_1').toArray();
  const proj = {
    id: 'prj_export_1', title: '导出项目', logline: 'x', targetDurationSec: 10, aspect: '16:9',
    style: '', status: 'storyboard', createdAt: now, updatedAt: now,
  };
  const shot = {
    id: 'sh_export_1', projectId: 'prj_export_1', order: 0, durationSec: 5, camera: '', action: 'A',
    prompt: 'pa', status: 'draft', createdAt: now, updatedAt: now,
  };
  const json = E.toJsonBundle([p], groups, sources, versions, [{ project: proj, shots: [shot] }]);
  // 改坏当前内容，再走真实还原入口
  await db.prompts.put({ ...p, content: '被改坏', updatedAt: now + 1 });
  const res = await P.restoreSnapshot(json);
  const after = await db.prompts.get('pm_vr_1');
  const vers = await db.versions.where('promptId').equals('pm_vr_1').toArray();
  const projAfter = await db.projects.get('prj_export_1');
  const projShots = await db.shots.where('projectId').equals('prj_export_1').count();
  return { ok: res.ok, err: res.error, versions: res.versions, content: after?.content, count: vers.length, ids: vers.map((v) => v.id).sort(),
    pipelineKind: after?.pipeline?.kind, pipelineShots: after?.pipeline?.kind === 'video' ? after.pipeline.shots.length : -1, logline: after?.pipeline?.logline,
    projTitle: projAfter?.title, projShots };
`)
check('还原含版本备份 → 内容恢复', r.ok === true && r.content === '当前正文', JSON.stringify(r))
check(
  '还原含版本备份 → 版本历史恢复',
  r.versions === 2 && r.count === 2 && r.ids.join(',') === 'ver_a,ver_b',
  JSON.stringify(r),
)
check(
  '还原含版本备份 → 结构化工作流保留',
  r.pipelineKind === 'video' && r.pipelineShots === 1 && r.logline === '雨夜归途',
  JSON.stringify(r),
)
check('v3 导出还原 → 视频项目恢复', r.projTitle === '导出项目' && r.projShots === 1, JSON.stringify(r))

r = await ev(`${DB}
  const E = await import('/src/lib/exporters.ts');
  const P = await import('/src/lib/persistence.ts');
  const p = await db.prompts.get('pm_vr_1');
  // 不带 versions 的 v1 包：还原后现有历史不应被清空
  const json = E.toJsonBundle([p], [], []);
  const res = await P.restoreSnapshot(json);
  const vers = await db.versions.where('promptId').equals('pm_vr_1').toArray();
  return { ok: res.ok, versions: res.versions, count: vers.length };
`)
check('旧包（无 versions）保留现有历史', r.ok === true && r.versions === 0 && r.count === 2, JSON.stringify(r))

/* ================= 15. 大文本导入解析 Worker（P-02） ================= */
console.log('\n— 导入解析 Worker —')
r = await ev(`${DB}
  const I = await import('/src/lib/importers.ts');
  let workerCalls = 0;
  const OrigWorker = window.Worker;
  window.Worker = class extends OrigWorker {
    constructor(...args) { super(...args); workerCalls++; }
  };
  let ok = false, err = '', count = 0, mapping = 0, badRejected = false, bad = '', yamlCount = 0;
  try {
    const items = [];
    for (let i = 0; i < 4000; i++) items.push({ title: 'T' + i, content: 'C' + i, tags: ['x', 'y'] });
    const res = await I.parsePromptsDetailed(JSON.stringify(items), 'json');
    count = res.prompts.length;
    mapping = res.mapping.length;
    ok = count === 4000 && res.prompts[0].title === 'T0' && res.prompts[0].content === 'C0' && res.prompts[3999].title === 'T3999';
    try { await I.parsePromptsDetailed('{"bad":', 'json'); } catch (e) { badRejected = true; bad = String((e && e.message) || e); }
    const yaml = await I.parsePromptsDetailed(['prompts:', '  - title: Y1', '    content: YC1', ''].join(String.fromCharCode(10)), 'yaml');
    yamlCount = yaml.prompts.length;
  } catch (e) { err = String((e && e.stack) || e); }
  finally { window.Worker = OrigWorker; }
  return { ok, err, count, mapping, badRejected, bad, yamlCount, workerCalls };
`)
check(
  '大文本 JSON/YAML 解析在 Worker 中执行且结果正确',
  r.ok === true && r.workerCalls >= 1 && r.count === 4000 && r.yamlCount === 1 && r.mapping > 0,
  JSON.stringify(r),
)
check(
  '畸形 JSON 在 Worker 内报错并传回主线程',
  r.badRejected === true && typeof r.bad === 'string' && r.bad.length > 0,
  JSON.stringify(r),
)

clearTimeout(watchdog)
cleanup()
console.log(`\n${total} 项，失败 ${failed} 项\n`)
process.exit(failed ? 1 : 0)
