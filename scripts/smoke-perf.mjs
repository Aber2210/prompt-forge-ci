/**
 * 万级真实浏览器性能与跨页面 Web Locks 冒烟（PM-28 / QA-11 / DEV-13 复核）。
 *
 * 与 `scripts/check-perf.mjs`（纯 Node 函数基准）互补：本脚本启动 Vite + 真实 Chromium，
 * 向 IndexedDB 写入 10,000 条提示词后实测：
 *   1. 冷刷新页面到 `store.prompts` 全部加载与搜索索引 ready 的端到端耗时；
 *   2. 搜索框真实 `input` 事件 → 浏览器双 rAF 帧提交延迟、以及查询收敛到 store 的延迟（含 UI 防抖）；
 *   3. MiniSearch `engine.searchScores` 查询耗时、10k 列表虚拟滚动帧间隔（avg / p95 / max）与 longtask；
 *   4. 同一浏览器两个独立页面通过真实 `navigator.locks` + `src/lib/cross-tab.ts` `runExclusive`
 *      验证 `ifAvailable` 互斥不并发与排队锁无重叠（全程不 mock LockManager）。
 *
 * 所有断言超预算或失败即 exit 1；基准报告 JSON 落盘（默认 os.tmpdir()，可用环境变量 PF_PERF_REPORT 覆盖）。
 * 用法：npm run smoke:perf
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getFreePort, launchBrowser, openExtraPage, sleep, startVite, waitForSeed } from './_launch.mjs'

// 固定预算（非自适应）：覆盖 Windows 高负载抖动余量，同时远严于 LR-16 批评的「过滤 3000ms 纯 Node 预算」
const BUDGETS = {
  bulkPutSetupGuardMs: 60_000, // 预置含 DB 索引钩子的超时护栏（非核心体感指标）
  coldReloadToStoreMs: 20_000,
  indexReadyAfterColdLoadMs: 20_000,
  searchInputFrameMaxMs: 200, // 单次输入事件 → 双 rAF 视觉提交最大延迟
  searchSettleP95Ms: 2_000, // 含搜索防抖收敛到 store 并渲染完成（窄/宽查询混合样本 p95）
  engineQueryMaxMs: 60, // 单次 MiniSearch searchScores
  scrollP95FrameMs: 90, // 10k 虚拟列表增量滚动的 p95 帧间隔
  scrollMaxFrameMs: 350, // 增量滚动单次最长帧
  maxLongTaskMs: 1_500,
}

const results = []
let failed = 0
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail })
  if (!ok) failed++
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
}

async function allocUniquePorts(n) {
  const set = new Set()
  for (let guard = 0; set.size < n && guard < 200; guard++) set.add(await getFreePort())
  if (set.size !== n) throw new Error(`无法分配 ${n} 个互不重复的空闲端口`)
  return [...set]
}

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

const [PORT, DEBUG_PORT] = await allocUniquePorts(2)
const APP = `http://127.0.0.1:${PORT}/`
const REPORT_PATH = process.env.PF_PERF_REPORT || path.join(os.tmpdir(), `prompt-forge-smoke-perf-${Date.now()}.json`)

let vite = null
let b = null
let extra = null
const startedAt = new Date().toISOString()

async function cleanup() {
  try {
    await extra?.close()
  } catch {
    /* noop */
  }
  try {
    await b?.close()
  } catch {
    /* noop */
  }
  try {
    vite?.stop()
  } catch {
    /* noop */
  }
}

const watchdog = setTimeout(() => {
  console.error('smoke:perf 看门狗超时（>300s），强制退出')
  void cleanup().finally(() => process.exit(1))
}, 300_000)

try {
  vite = await startVite({ port: PORT, tries: 120 })
  b = await launchBrowser({
    debugPort: DEBUG_PORT,
    profile: 'pfperfn101',
    tries: 80,
    interval: 400,
    delay: 2000,
    consoleErrors: true,
    evLines: 4,
  })
  await b.send('Runtime.enable')
  await b.send('Page.enable')
  await b.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('pf:onboarded', '1') } catch {}`,
  })
  await b.send('Page.navigate', { url: APP })
  await waitForSeed(b.ev, `const { useUI } = await import('/src/store.ts'); return useUI.getState().prompts.length;`, {
    tries: 150,
    interval: 400,
  })

  console.log('\n万级真实浏览器性能冒烟（目标：10,000 条 IndexedDB 条目）\n')

  // 1. 写入 10,000 条基准数据
  const seedInfo = await b.ev(`
    const { db } = await import('/src/lib/db.ts');
    const { promptHashOf } = await import('/src/lib/utils.ts');
    const seeds = await db.prompts.toArray();
    const proto = seeds[0];
    const N = 10000;
    const now = Date.now();
    const rows = Array.from({ length: N }, (_, i) => {
      const tagWord = 'perfkey' + (i % 10);
      const title = '性能基准样本 ' + i + ' ' + tagWord;
      const content = '提示词正文内容 ' + i + ' 包含关键词 ' + tagWord + ' 与中文短语，用于万级浏览器基准。' + '填充'.repeat(20);
      return {
        ...structuredClone(proto),
        id: 'perf_p_' + String(i).padStart(6, '0'),
        title,
        content,
        description: 'perf bench item ' + i,
        tags: ['perf', tagWord],
        groupId: null,
        sourceId: null,
        status: 'active',
        favorite: i % 7 === 0 ? 1 : 0,
        pinned: 0,
        usageCount: i % 50,
        createdAt: now - i * 1000,
        updatedAt: now - i * 1000,
        contentHash: promptHashOf({ title, content, negative: proto.negative || '', messages: proto.messages }),
      };
    });
    const t0 = performance.now();
    await db.prompts.bulkPut(rows);
    const bulkPutMs = performance.now() - t0;
    await db.settings.put({ key: 'onboarding:seeded', value: true });
    return { bulkPutMs, dbCount: await db.prompts.count(), n: N };
  `)
  check(
    'IndexedDB 成功预置 10,000 条基准数据且写入耗时在预算内',
    seedInfo.dbCount >= seedInfo.n && seedInfo.bulkPutMs < BUDGETS.bulkPutSetupGuardMs,
    `dbCount=${seedInfo.dbCount}, bulkPut含索引钩子=${seedInfo.bulkPutMs.toFixed(0)}ms（准备超时护栏 <${BUDGETS.bulkPutSetupGuardMs}ms）`,
  )

  // 2. 冷刷新：从 IndexedDB 重新加载 10k 到 store，并等搜索索引 ready
  await b.send('Page.reload', { ignoreCache: false })
  const tReload0 = Date.now()
  const reloadStore = await (async () => {
    const deadline = Date.now() + 30_000
    let lastN = 0
    while (Date.now() < deadline) {
      lastN = await b.ev(`const { useUI } = await import('/src/store.ts'); return useUI.getState().prompts.length;`)
      if (lastN >= seedInfo.dbCount) break
      await sleep(60)
    }
    return { n: lastN, ms: Date.now() - tReload0 }
  })()
  const indexReady = await b.ev(`
    const { engine } = await import('/src/lib/search.ts');
    const t0 = performance.now();
    while ((!engine.ready || engine.size < 10000) && performance.now() - t0 < 30000) {
      await new Promise((r) => setTimeout(r, 80));
    }
    return { ready: engine.ready, size: engine.size, extraWaitMs: performance.now() - t0 };
  `)
  check(
    '10,000 条冷刷新后 store.prompts 与搜索索引全部就绪且在预算内',
    reloadStore.n >= seedInfo.dbCount &&
      indexReady.ready &&
      indexReady.size >= seedInfo.dbCount &&
      reloadStore.ms < BUDGETS.coldReloadToStoreMs &&
      indexReady.extraWaitMs < BUDGETS.indexReadyAfterColdLoadMs,
    `store=${reloadStore.n}/${seedInfo.dbCount}，store加载=${reloadStore.ms}ms，索引追加等待=${indexReady.extraWaitMs.toFixed(0)}ms，索引规模=${indexReady.size}`,
  )

  // 安装 longtask 观察器
  await b.ev(`
    window.__pfLongTasks = [];
    try {
      window.__pfLongTaskObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__pfLongTasks.push(e.duration);
      });
      window.__pfLongTaskObs.observe({ entryTypes: ['longtask'] });
    } catch {}
  `)

  // 3. 搜索输入端到端：真实原生 input 事件 → 双 rAF → store 收敛
  const queries = [
    'perfkey',
    'perfkey3',
    '样本 1234',
    'tag:perfkey5',
    'perfkey',
    'perfkey7',
    'perfkey9',
    '样本 8888',
    'perfkey0',
    'perfkey6',
    'perfkey',
    '样本 5000',
    'perfkey2',
    '样本 42',
    '',
  ]
  const searchSamples = []
  for (const q of queries) {
    const s = await b.ev(`
      const { useUI } = await import('/src/store.ts');
      const input = [...document.querySelectorAll('input[role="combobox"]')].find((el) => el.getClientRects().length > 0);
      if (!input) return { error: 'search input not found' };
      const q = ${JSON.stringify(q)};
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const t0 = performance.now();
      setter.call(input, q);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const frameMs = performance.now() - t0;
      const deadline = performance.now() + 5000;
      while (useUI.getState().query !== q && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { frameMs, settleMs: performance.now() - t0, queryOk: useUI.getState().query === q };
    `)
    if (s.error) throw new Error(s.error)
    searchSamples.push({ q, ...s })
  }
  const frameSorted = searchSamples.map((x) => x.frameMs).sort((a, b) => a - b)
  const settleSorted = searchSamples.map((x) => x.settleMs).sort((a, b) => a - b)
  const frameMax = Math.max(...frameSorted)
  const settleAvg = settleSorted.reduce((a, v) => a + v, 0) / settleSorted.length
  const settleP95 = percentile(settleSorted, 95)
  check(
    '10k 列表真实输入搜索的帧提交最大延迟与查询收敛 p95 均在预算内',
    searchSamples.every((x) => x.queryOk) &&
      frameMax < BUDGETS.searchInputFrameMaxMs &&
      settleP95 < BUDGETS.searchSettleP95Ms,
    `input→双rAF max=${frameMax.toFixed(1)}ms（预算<${BUDGETS.searchInputFrameMaxMs}ms）；收敛 avg=${settleAvg.toFixed(1)}ms / p95=${settleP95.toFixed(1)}ms（预算<${BUDGETS.searchSettleP95Ms}ms）`,
  )

  // 4. MiniSearch 引擎查询耗时（10 个关键词各 5 次）
  const engineQ = await b.ev(`
    const { engine } = await import('/src/lib/search.ts');
    const times = [];
    for (let i = 0; i < 10; i++) {
      const q = 'perfkey' + i;
      for (let k = 0; k < 5; k++) {
        const t0 = performance.now();
        const r = engine.searchScores(q);
        times.push({ ms: performance.now() - t0, hits: r ? r.size : 0 });
      }
    }
    return { maxMs: Math.max(...times.map((t) => t.ms)), avgMs: times.reduce((a, t) => a + t.ms, 0) / times.length, minHits: Math.min(...times.map((t) => t.hits)) };
  `)
  check(
    '10k 规模 MiniSearch searchScores 查询耗时在预算内且返回非空命中',
    engineQ.minHits > 0 && engineQ.maxMs < BUDGETS.engineQueryMaxMs,
    `avg=${engineQ.avgMs.toFixed(2)}ms, max=${engineQ.maxMs.toFixed(2)}ms（预算<${BUDGETS.engineQueryMaxMs}ms）, minHits=${engineQ.minHits}`,
  )

  // 5. 虚拟滚动帧间隔（60 帧连续滚动）
  const scrollStat = await b.ev(`
    const { useUI } = await import('/src/store.ts');
    useUI.getState().setQuery('');
    useUI.getState().setView({ kind: 'all' });
    await new Promise((r) => setTimeout(r, 150));
    const candidates = [...document.querySelectorAll('div')].filter(
      (el) => el.scrollHeight > el.clientHeight + 2000 && el.clientHeight > 250 && /(auto|scroll)/.test(getComputedStyle(el).overflowY),
    );
    candidates.sort((a, b) => b.scrollHeight - a.scrollHeight);
    const sc = candidates[0];
    if (!sc) return { error: 'scroll container not found' };
    sc.scrollTop = 0;
    const deltas = [];
    await new Promise((resolve) => {
      let prev = performance.now();
      let i = 0;
      const step = (now) => {
        deltas.push(now - prev);
        prev = now;
        // 模拟真实滚轮增量（每帧向下滚约 140px，接近底部循环），而非每帧跳 30% 列表制造极端重挂载
        const maxTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
        const next = sc.scrollTop + 140;
        sc.scrollTop = next >= maxTop ? 0 : next;
        i++;
        if (i < 80) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame((t) => { prev = t; requestAnimationFrame(step); });
    });
    deltas.shift();
    const sorted = [...deltas].sort((a, b) => a - b);
    return {
      count: deltas.length,
      avgMs: deltas.reduce((a, v) => a + v, 0) / deltas.length,
      p95Ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
      maxMs: Math.max(...deltas),
      clientHeight: sc.clientHeight,
      scrollHeight: sc.scrollHeight,
    };
  `)
  if (scrollStat.error) throw new Error(scrollStat.error)
  const fps = 1000 / scrollStat.avgMs
  check(
    '10k 虚拟列表滚动帧间隔 p95 与最大帧均在预算内',
    scrollStat.p95Ms < BUDGETS.scrollP95FrameMs && scrollStat.maxMs < BUDGETS.scrollMaxFrameMs,
    `fps≈${fps.toFixed(1)}，avg=${scrollStat.avgMs.toFixed(1)}ms，p95=${scrollStat.p95Ms.toFixed(1)}ms（预算<${BUDGETS.scrollP95FrameMs}ms），max=${scrollStat.maxMs.toFixed(1)}ms（预算<${BUDGETS.scrollMaxFrameMs}ms）`,
  )

  const longTasks = await b.ev(`
    const arr = window.__pfLongTasks || [];
    if (window.__pfLongTaskObs) window.__pfLongTaskObs.disconnect();
    return arr;
  `)
  const maxLongTask = longTasks.length ? Math.max(...longTasks) : 0
  check(
    '搜索+滚动全程无超过预算的 Main-thread long task',
    maxLongTask < BUDGETS.maxLongTaskMs,
    `longtask count=${longTasks.length}, max=${maxLongTask.toFixed(1)}ms（预算<${BUDGETS.maxLongTaskMs}ms）`,
  )

  // 6. QA-11：同一浏览器两个独立页面真实 Web Locks 竞争（不 mock navigator.locks）
  extra = await openExtraPage({
    debugPort: DEBUG_PORT,
    initScript: `try { localStorage.setItem('pf:onboarded', '1') } catch {}`,
  })
  await extra.send('Page.navigate', { url: `${APP}?second-tab=1` })
  await waitForSeed(
    extra.ev,
    `const { useUI } = await import('/src/store.ts'); return useUI.getState().prompts.length;`,
    { tries: 120, interval: 400 },
  )

  // 页面 A 持排他锁 700ms，回调内不调用 skipWaiting/不走 mock
  await b.ev(`
    window.__lockHeld = false;
    window.__lockDone = false;
    navigator.locks.request('pf:smoke-qa11-real-lock', async (lock) => {
      if (!lock) return 'no-lock';
      window.__lockHeld = true;
      await new Promise((r) => setTimeout(r, 700));
      window.__lockReleasedAt = Date.now();
      window.__lockDone = true;
      return 'A-done';
    });
    return true;
  `)
  for (let i = 0; i < 50; i++) {
    const held = await b.ev(`return !!window.__lockHeld;`)
    if (held) break
    await sleep(50)
  }
  const aHeld = await b.ev(`return !!window.__lockHeld;`)
  check('页面 A 已在真实 LockManager 中持有排他锁', aHeld === true)

  // 页面 B 调 runExclusive（ifAvailable）应返回 ran:false 且任务函数不执行
  const bTry = await extra.ev(`
    const { runExclusive } = await import('/src/lib/cross-tab.ts');
    const out = await runExclusive('pf:smoke-qa11-real-lock', async () => {
      window.__bIfAvailRan = true;
      return 'should-not-run';
    });
    return { ran: out.ran, value: out.value ?? null, fnRan: !!window.__bIfAvailRan };
  `)
  check(
    'A 持锁期间 B 调 runExclusive(ifAvailable) 返回 ran:false 且不执行任务（真跨页面锁竞争）',
    bTry.ran === false && bTry.fnRan === false,
    JSON.stringify(bTry),
  )

  // B 再排一个阻塞式锁：必须等 A 释放后才进入临界区
  await extra.ev(`
    window.__bQueuedResult = null;
    navigator.locks.request('pf:smoke-qa11-real-lock', async (lock) => {
      window.__bEnteredAt = Date.now();
      await new Promise((r) => setTimeout(r, 60));
      window.__bLeftAt = Date.now();
      return 'B-entered';
    }).then((v) => { window.__bQueuedResult = v; });
    return true;
  `)
  const lockSettleDeadline = Date.now() + 8_000
  let aReleasedAt = 0
  let bEnteredAt = 0
  while (Date.now() < lockSettleDeadline) {
    const st = await b.ev(`return { done: !!window.__lockDone, at: window.__lockReleasedAt || 0 };`)
    const bt = await extra.ev(
      `return { res: window.__bQueuedResult, at: window.__bEnteredAt || 0, ran: !!window.__bIfAvailRan };`,
    )
    if (st.done && bt.res === 'B-entered') {
      aReleasedAt = st.at
      bEnteredAt = bt.at
      break
    }
    await sleep(40)
  }
  const bIfAvailRanAfter = await extra.ev(`return !!window.__bIfAvailRan;`)
  check(
    'B 的阻塞排他锁严格在 A 释放后进入（临界区零重叠）',
    aReleasedAt > 0 && bEnteredAt >= aReleasedAt && bIfAvailRanAfter === false,
    `A释放=${aReleasedAt}, B进入=${bEnteredAt}, 差=${bEnteredAt - aReleasedAt}ms`,
  )

  const bAfter = await extra.ev(`
    const { runExclusive } = await import('/src/lib/cross-tab.ts');
    let calls = 0;
    const out = await runExclusive('pf:smoke-qa11-real-lock', async () => { calls++; return 42; });
    return { ran: out.ran, value: out.value ?? null, calls };
  `)
  check(
    '锁释放后 B 调 runExclusive(ifAvailable) 正常获取锁并恰好执行一次',
    bAfter.ran === true && bAfter.value === 42 && bAfter.calls === 1,
    JSON.stringify(bAfter),
  )

  await extra.close()
  extra = null

  check('性能与双页面锁冒烟全程无页面未捕获 JS 异常', b.errors.length === 0, b.errors.slice(0, 2).join(' | '))

  const report = {
    schema: 'prompt-forge/browser-perf-report-v1',
    startedAt,
    finishedAt: new Date().toISOString(),
    environment: {
      browser: 'headless Chromium (via _launch)',
      server: 'vite dev',
      dataItemsInIndexedDB: seedInfo.dbCount,
      benchmarkPrompts: 10000,
    },
    budgets: BUDGETS,
    metrics: {
      bulkPut10kMs: seedInfo.bulkPutMs,
      coldReloadToStoreMs: reloadStore.ms,
      indexReadyExtraWaitMs: indexReady.extraWaitMs,
      searchInputFrame: { maxMs: frameMax, samples: searchSamples },
      searchSettle: { avgMs: settleAvg, p95Ms: settleP95 },
      engineQuery: engineQ,
      scroll: { ...scrollStat, approxFps: fps },
      longTasks: { count: longTasks.length, maxMs: maxLongTask, durations: longTasks },
      webLocksTwoPage: { aHeld, bTry, aReleasedAt, bEnteredAt, bIfAvailRanAfter, bAfter },
    },
    passed: failed === 0,
    checks: results,
  }
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true })
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8')
  console.log(`\n基准报告已落盘：${REPORT_PATH}`)
  console.log(`smoke:perf 汇总：${results.length} 项检查，失败 ${failed} 项（预算 ${JSON.stringify(BUDGETS)}）`)
} catch (e) {
  failed++
  console.error('smoke:perf 未捕获异常：', e)
  try {
    fs.writeFileSync(
      REPORT_PATH,
      JSON.stringify({ startedAt, passed: false, error: String(e?.stack || e), checks: results }, null, 2),
      'utf8',
    )
  } catch {
    /* noop */
  }
} finally {
  clearTimeout(watchdog)
  await cleanup()
}

process.exit(failed === 0 ? 0 : 1)
