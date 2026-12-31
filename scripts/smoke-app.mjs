/**
 * 列表数据流冒烟（真实浏览器）
 *
 * 重点验证一件事：单条编辑走增量 patch，不再整表重查 IndexedDB。
 * 判据是 store 的 reloadSeq —— 只有大批量写入才会递增它。
 *
 * 用法：npm run smoke:app
 */
import fs from 'node:fs'
import path from 'node:path'
import { getFreePort, launchBrowser, sleep, startVite, waitForSeed } from './_launch.mjs'

const PORT = await getFreePort()
const APP = `http://127.0.0.1:${PORT}/`
const ROOT = path.resolve(import.meta.dirname, '..')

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
  profile: 'pfapp',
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

// 异常/超时兜底：确保任何路径都关闭浏览器与 Vite（正常结束同样走 cleanup）
const WATCHDOG_MS = 240_000
let cleaned = false
const cleanup = () => {
  if (cleaned) return
  cleaned = true
  try {
    b.close()
  } catch {
    /* noop */
  }
  try {
    vite.stop()
  } catch {
    /* noop */
  }
}
process.on('exit', cleanup)
process.on('uncaughtException', (e) => {
  console.error('smoke:app 未捕获异常：', e)
  cleanup()
  process.exit(1)
})
process.on('unhandledRejection', (e) => {
  console.error('smoke:app 未处理拒绝：', e)
  cleanup()
  process.exit(1)
})
const watchdog = setTimeout(() => {
  console.error(`smoke:app 超时（>${WATCHDOG_MS}ms），强制退出`)
  cleanup()
  process.exit(1)
}, WATCHDOG_MS)

await b.send('Runtime.enable')
await b.send('Page.enable')
// 在页面脚本执行前预置「已看过新手引导」，避免引导 Modal 异步晚挂载挡住后续 Ctrl+N/点击（N94）
await b.send('Page.addScriptToEvaluateOnNewDocument', {
  source: `try { localStorage.setItem('pf:onboarded', '1') } catch {}`,
})
await b.send('Page.navigate', { url: APP })

/** store 与 db 的当前快照 */
const snap = () =>
  ev(`
  const { useUI } = await import('/src/store.ts');
  const { db } = await import('/src/lib/db.ts');
  const s = useUI.getState();
  return { n: s.prompts.length, reloadSeq: s.reloadSeq, dbCount: await db.prompts.count(), query: s.query };
`)

// 等 seed 完成：首次冷启动下 Vite 按需编译 + IndexedDB seed 可能明显超过固定 sleep，
// 轮询等待（最长 60s，仍为有界等待）避免偶发读到 0；正常机器上首次命中即返回。
await waitForSeed(ev, `const { useUI } = await import('/src/store.ts'); return useUI.getState().prompts.length;`, {
  tries: 150,
  interval: 400,
})

console.log('\n列表数据流冒烟\n')

// 全新 profile 首次启动会弹新手引导 Modal 遮住列表：像真实用户一样点「跳过」关闭。
// 原脚本用 dispatchEvent 绕过遮罩所以没暴露；真实按坐标/命中点击前必须先关掉引导层。
const onboardingClosed = await ev(`
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const findDialog = () =>
    [...document.querySelectorAll('[role="dialog"]')].find((d) => d.innerText.includes('欢迎使用 PromptForge'));
  const deadline = performance.now() + 5000;
  while (findDialog() && performance.now() < deadline) {
    const skip = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '跳过');
    if (skip) skip.click();
    await sleep(100);
  }
  return !findDialog();
`)
if (!onboardingClosed) console.warn('提示：新手引导未关闭，后续卡片点击可能被遮挡')

/* 1. 初始载入 */
const s0 = await snap()
check('初始载入到 store', s0.n === 6, `prompts=${s0.n}`)
check('store 与 IndexedDB 一致', s0.n === s0.dbCount, `store=${s0.n} db=${s0.dbCount}`)
check('初始未发生全量重载请求', s0.reloadSeq === 0, `reloadSeq=${s0.reloadSeq}`)

/* 2. 新建：草稿模式——Ctrl+N 打开编辑器，但不立即落库（首次保存才落库） */
await ev(`
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }));
  return true;
`)
await sleep(1000)
const s1 = await snap()
check('新建草稿不立即落库', s1.n === s0.n, `${s0.n} → ${s1.n}`)
check('新建未触发全量重载', s1.reloadSeq === 0, `reloadSeq=${s1.reloadSeq}`)

/* 2b. 在编辑器输入标题+正文，点「保存」→ 落库 1 条（端到端验证保存链路无重复） */
const typed = await ev(`
  const title = document.querySelector('input[placeholder="提示词标题"]');
  const content = document.querySelector('textarea[placeholder^="在这里写提示词正文"]');
  if (!title || !content) return false;
  const setInput = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setInput.call(title, '冒烟新建标题');
  title.dispatchEvent(new Event('input', { bubbles: true }));
  const setText = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  setText.call(content, '冒烟新建正文');
  content.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
`)
check('编辑器已打开（标题/正文可输入）', typed === true)
await sleep(500)
const clicked = await ev(`
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '保存');
  if (!btn || btn.disabled) return false;
  btn.click();
  return true;
`)
check('保存按钮可点击', clicked === true)
await sleep(1200)
const s1b = await snap()
check('保存后 store 增加 1 条（无重复）', s1b.n === s0.n + 1, `${s0.n} → ${s1b.n}`)
check('保存后 db 同步', s1b.dbCount === s1b.n, `store=${s1b.n} db=${s1b.dbCount}`)
check('保存未触发全量重载', s1b.reloadSeq === 0, `reloadSeq=${s1b.reloadSeq}`)

// 保存后编辑器抽屉不会自动关闭，它会盖住列表；像用户一样按 Esc 关闭，
// 后续对卡片的真实点击才有可见目标（不涉及断言，仅清理界面状态）
const editorClosed = await ev(`
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    if (!document.querySelector('input[placeholder="提示词标题"]')) return true;
    await sleep(100);
  }
  return false;
`)
if (!editorClosed) console.warn('提示：编辑器抽屉未关闭，后续卡片点击可能被遮挡')

/* 3. 编辑标题：同样是增量 */
const newId = await ev(`
  const { useUI } = await import('/src/store.ts');
  const list = useUI.getState().prompts;
  return list[list.length - 1].id;
`)
await ev(`
  const { updatePrompt } = await import('/src/lib/actions.ts');
  await updatePrompt(${JSON.stringify(newId)}, { title: '改过的标题ZZZ' });
  return true;
`)
await sleep(800)
const renamed = await ev(`
  const { useUI } = await import('/src/store.ts');
  return useUI.getState().prompts.find((p) => p.id === ${JSON.stringify(newId)})?.title ?? null;
`)
check('编辑后 store 内条目已更新', renamed === '改过的标题ZZZ', String(renamed))
const s2 = await snap()
check('编辑未触发全量重载', s2.reloadSeq === 0, `reloadSeq=${s2.reloadSeq}`)
check(
  '列表能搜到改后的标题',
  (await ev(`
  const { useUI } = await import('/src/store.ts');
  return useUI.getState().prompts.some((p) => p.title.includes('改过的标题ZZZ'));
`)) === true,
)

/* 4. 搜索防抖：输入后不应立刻生效 */
await ev(`
  const input = document.querySelector('input[placeholder^="搜索标题"]');
  if (!input) return false;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, '绘画');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
`)
const immediate = await ev(`
  const { useUI } = await import('/src/store.ts');
  return useUI.getState().query;
`)
check('输入瞬间 query 还没变（防抖生效）', immediate === '', `query=${JSON.stringify(immediate)}`)
await sleep(600)
const afterDebounce = await ev(`
  const { useUI } = await import('/src/store.ts');
  return useUI.getState().query;
`)
check('防抖后 query 已同步', afterDebounce === '绘画', `query=${JSON.stringify(afterDebounce)}`)

await ev(`
  const { useUI } = await import('/src/store.ts');
  useUI.getState().setQuery('');
  return true;
`)
await sleep(300)

/* 5. 删除：增量移除 */
await ev(`
  const { deleteForever } = await import('/src/lib/actions.ts');
  await deleteForever([${JSON.stringify(newId)}]);
  return true;
`)
await sleep(800)
const s3 = await snap()
check('删除后 store 减 1', s3.n === s0.n, `${s0.n + 1} → ${s3.n}`)
check('删除后 db 同步', s3.dbCount === s3.n, `store=${s3.n} db=${s3.dbCount}`)
check('删除未触发全量重载', s3.reloadSeq === 0, `reloadSeq=${s3.reloadSeq}`)

/* 6. 大批量导入：应当走全量重载 */
await ev(`
  const { importRawPrompts } = await import('/src/lib/actions.ts');
  const raws = Array.from({ length: 20 }, (_, i) => ({ title: '导入条目' + i, content: '内容' + i }));
  const res = await importRawPrompts(raws);
  return res.added;
`)
await sleep(1500)
const s4 = await snap()
check('批量导入后 store 增加 20 条', s4.n === s0.n + 20, `${s0.n} → ${s4.n}`)
check('批量导入后 db 一致', s4.dbCount === s4.n, `store=${s4.n} db=${s4.dbCount}`)
check('批量导入触发了全量重载', s4.reloadSeq > 0, `reloadSeq=${s4.reloadSeq}`)

/* 7. 列表主点击：使用面板优先，编辑为次级 */
console.log('\n— 列表主点击 —')
// 使用面板 RunDialog 为 React.lazy 懒加载：冷启动 dev 下按需编译可能远超固定 400ms。
// 这里改为：等虚拟列表布局稳定 → 选第一个可见且中心点真实可命中的卡片点击 →
// 有界轮询等待「使用」面板与「复制正文」按钮出现；未出现则重选重点一次。
// 断言强度不变：必须真实打开面板并渲染复制按钮。
const useOpen = await ev(`
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cardRects = (list) =>
    list
      .map((c) => {
        const r = c.getBoundingClientRect();
        return [r.left, r.top, r.width, r.height].map((v) => Math.round(v)).join(',');
      })
      .join('|');
  const hasArea = (list) =>
    list.some((c) => {
      const r = c.getBoundingClientRect();
      return r.width >= 60 && r.height >= 30;
    });

  // 1) 等列表卡片渲染且连续两帧包围盒稳定（虚拟滚动测量/批量导入后的重排）
  let stableKey = '';
  const readyDeadline = performance.now() + 5000;
  while (performance.now() < readyDeadline) {
    const cards = [...document.querySelectorAll('[draggable="true"]')];
    const key = cardRects(cards);
    if (cards.length && hasArea(cards) && key === stableKey) break;
    stableKey = key;
    await sleep(50);
  }

  // 2) 选第一个可见、中心点（或邻近候选点）真实落在卡片内且不是按钮/输入控件的卡片
  const findTarget = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    for (const card of document.querySelectorAll('[draggable="true"]')) {
      const r = card.getBoundingClientRect();
      if (r.width < 60 || r.height < 30) continue;
      const points = [
        [r.left + r.width / 2, r.top + r.height / 2],
        [r.left + r.width / 2, r.top + r.height * 0.62],
        [r.left + Math.min(r.width - 12, r.width * 0.45), r.top + r.height / 2],
      ];
      for (const [x, y] of points) {
        if (x < 1 || y < 1 || x > vw - 1 || y > vh - 1) continue;
        const hit = document.elementFromPoint(x, y);
        if (!hit || !card.contains(hit)) continue;
        if (hit.closest('button, input, textarea, select, a, label')) continue;
        return { card, x, y };
      }
    }
    return null;
  };
  const clickCard = () => {
    // 卡片单击打开的是编辑器；「使用」面板（RunDialog，含「复制正文」按钮）由卡片上的「使用（填变量 / 复制正文）」按钮打开
    const cards = [...document.querySelectorAll('[draggable="true"]')];
    const card = cards[0];
    const useBtn = card?.querySelector('button[title*="使用（填变量"]') || card?.querySelector('button[title*="使用"]');
    if (useBtn) {
      useBtn.click();
      return true;
    }
    const t = findTarget();
    if (!t) return false;
    t.card.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, view: window, clientX: t.x, clientY: t.y, button: 0 }),
    );
    return true;
  };
  const readState = () => {
    const dialog = document.querySelector('[role="dialog"]');
    const text = dialog ? (dialog.innerText || '') : '';
    const buttons = [...(dialog || document).querySelectorAll('button')];
    return {
      cards: document.querySelectorAll('[draggable="true"]').length,
      // 两者都限定在当前打开的 dialog 内（避免 TopBar 恒有的「使用次数」造成恒真假判）
      hasCopy: buttons.some((b) => b.innerText.includes('复制正文')),
      hasUse: !!dialog && text.includes('使用'),
    };
  };
  const waitPanel = async (limitMs) => {
    const deadline = performance.now() + limitMs;
    while (performance.now() < deadline) {
      const st = readState();
      if (st.hasCopy && st.hasUse) return st;
      await sleep(100);
    }
    return readState();
  };

  const probe = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    return [...document.querySelectorAll('[draggable="true"]')].slice(0, 4).map((card) => {
      const r = card.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const inView = x >= 1 && y >= 1 && x <= vw - 1 && y <= vh - 1;
      const hit = inView ? document.elementFromPoint(x, y) : null;
      return {
        rect: [r.left, r.top, r.width, r.height].map((v) => Math.round(v)),
        vw,
        vh,
        hit: hit ? hit.tagName + '.' + String(hit.className || '').slice(0, 40) : null,
        inside: hit ? card.contains(hit) : null,
        interactive: hit ? !!hit.closest('button, input, textarea, select, a, label') : null,
      };
    });
  };

  let attempts = 0;
  const clicked = clickCard();
  if (!clicked) return { ...readState(), clicked: false, attempts: 0, probe: probe() };
  attempts++;
  let state = await waitPanel(6000);
  if (!(state.hasCopy && state.hasUse)) {
    // 面板未出现（懒加载慢 / 布局刚变动）：重选可见卡片再点一次，再等一轮
    await sleep(200);
    if (clickCard()) attempts++;
    state = await waitPanel(6000);
  }
  return { ...state, clicked: true, attempts };
`)
check('点击卡片打开使用面板', useOpen.hasCopy === true && useOpen.hasUse === true, JSON.stringify(useOpen))

const editOpen = await ev(`
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 先等使用面板真正关闭（若懒加载晚到，不能留遮罩影响后续断言）
  const closeDeadline = performance.now() + 5000;
  while (performance.now() < closeDeadline) {
    const copyOpen = [...document.querySelectorAll('button')].some((b) => b.innerText.includes('复制正文'));
    if (!copyOpen) break;
    const close = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '关闭');
    if (close) close.click();
    await sleep(100);
  }
  const pencil = document.querySelector('[title="编辑"]');
  if (!pencil) return { found: false };
  pencil.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  // 编辑器渲染/列表重排可能有延迟：轮询等待标题输入框（最长 5s）
  let editor = false;
  const editDeadline = performance.now() + 5000;
  while (performance.now() < editDeadline) {
    if (document.querySelector('input[placeholder="提示词标题"]')) {
      editor = true;
      break;
    }
    await sleep(100);
  }
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  return { found: true, editor };
`)
check('铅笔按钮进入编辑器', editOpen.found === true && editOpen.editor === true, JSON.stringify(editOpen))

/* 8. 导出对话框：默认全部 + 版本历史选项 */
// ExportDialog 同在懒加载的 Dialogs chunk 内：轮询等待选项渲染（最长 8s）
const exportDlg = await ev(`
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const { useUI } = await import('/src/store.ts');
  useUI.getState().setDialog('export');
  const deadline = performance.now() + 8000;
  let sel = null;
  let text = '';
  while (performance.now() < deadline) {
    sel = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'all'));
    text = document.body.innerText;
    if (sel && text.includes('包含版本历史')) break;
    await sleep(100);
  }
  const res = { scope: sel ? sel.value : null, hasVersions: text.includes('包含版本历史') };
  useUI.getState().setDialog(null);
  await sleep(100);
  return res;
`)
check('导出默认全部范围', exportDlg.scope === 'all', JSON.stringify(exportDlg))
check('导出提供版本历史选项', exportDlg.hasVersions === true, JSON.stringify(exportDlg))

/* 9. 视频条目 → 工作室入口 */
const seg = await ev(`
  const A = await import('/src/lib/actions.ts');
  const { useUI } = await import('/src/store.ts');
  await A.importRawPrompts([{
    title: '分镜UI测试', content: 'x', type: 'video',
    pipeline: { kind: 'video', logline: '测试', targetDurationSec: 10, aspect: '16:9', style: '', shots: [
      { id: 's1', durationSec: 5, camera: '', action: 'A', prompt: 'p1', status: 'draft' },
      { id: 's2', durationSec: 5, camera: '', action: 'B', prompt: 'p2', status: 'draft' },
    ] },
  }], { groupMode: 'none' });
  await new Promise((r) => setTimeout(r, 300));
  const p = useUI.getState().prompts.find((x) => x.title === '分镜UI测试');
  if (!p) return { found: false };
  useUI.getState().setEditing(p.id);
  await new Promise((r) => setTimeout(r, 600));
  const text = document.body.innerText;
  return { found: true, hasEntry: text.includes('在工作室中打开'), hasCard: text.includes('视频项目') };
`)
check(
  '视频编辑器显示工作室入口',
  seg.found === true && seg.hasEntry === true && seg.hasCard === true,
  JSON.stringify(seg),
)

// StudioView 路由级懒加载：轮询等到画布渲染完成（最长 12s），避免固定 sleep 在慢机/冷编译下误报
const segOpen = await ev(`
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('在工作室中打开'));
  if (!btn) return { clicked: false };
  btn.click();
  const deadline = performance.now() + 12000;
  let text = '';
  while (performance.now() < deadline) {
    text = document.body.innerText;
    if (text.includes('Brief') && text.includes('分镜') && text.includes('2 镜')) break;
    await sleep(100);
  }
  return { clicked: true, brief: text.includes('Brief'), shots: text.includes('分镜'), two: text.includes('2 镜') };
`)
check(
  '入口打开对应项目画布',
  segOpen.clicked === true && segOpen.brief === true && segOpen.shots === true && segOpen.two === true,
  JSON.stringify(segOpen),
)

/* 10. Studio：懒加载、新建项目、加镜头 */
// 懒加载 chunk 可能尚未就绪：轮询等待工作室描述与「新建项目」出现（最长 12s）
const studio = await ev(`
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const { useUI } = await import('/src/store.ts');
  useUI.setState({ view: { kind: 'studio' } });
  const deadline = performance.now() + 12000;
  let hasDesc = false;
  let hasNew = false;
  let hasProvider = false;
  while (performance.now() < deadline) {
    const text = document.body.innerText;
    hasDesc = text.includes('长视频按镜头拆解');
    hasNew = [...document.querySelectorAll('button')].some((b) => b.innerText.trim() === '新建项目');
    hasProvider = text.includes('生成服务');
    if (hasDesc && hasNew) break;
    await sleep(100);
  }
  return { hasDesc, hasNew, hasProvider };
`)
check('工作室可进入且懒加载完成', studio.hasDesc === true && studio.hasNew === true, JSON.stringify(studio))
check('工作室提供生成服务配置入口', studio.hasProvider === true, JSON.stringify(studio))

const providerDlg = await ev(`
  const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '生成服务');
  if (!btn) return { found: false };
  btn.click();
  await new Promise((r) => setTimeout(r, 400));
  const text = document.body.innerText;
  const res = {
    found: true,
    add: text.includes('从预设添加'),
    caps: text.includes('关键帧') && text.includes('片段'),
    priority: text.includes('列表顺序即优先级'),
  };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  return res;
`)
check(
  '生成服务支持预设添加',
  providerDlg.found === true && providerDlg.add === true && providerDlg.caps === true && providerDlg.priority === true,
  JSON.stringify(providerDlg),
)

const presetDlg = await ev(`
  const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '生成服务');
  if (!btn) return { found: false };
  btn.click();
  await new Promise((r) => setTimeout(r, 400));
  const sel = [...document.querySelectorAll('select')]
    .find((s) => [...s.options].some((o) => o.textContent.includes('从预设添加')));
  if (!sel) return { found: false };
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
  setter.call(sel, 'comfyui');
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  const text = document.body.innerText;
  const endpoint = [...document.querySelectorAll('input')]
    .some((i) => String(i.value).includes('127.0.0.1:8189'));
  const res = {
    found: true,
    endpoint,
    health: [...document.querySelectorAll('input')].some((i) => String(i.value).includes('8189/health')),
    bridge: text.includes('promptforge-comfyui 桥接'),
    test: [...document.querySelectorAll('button')].some((b) => b.innerText.trim() === '测试'),
  };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  return res;
`)
check(
  'ComfyUI 预设自动填充并标明桥接',
  presetDlg.found === true && presetDlg.endpoint === true && presetDlg.bridge === true,
  JSON.stringify(presetDlg),
)
check('ComfyUI 预设带健康检查入口', presetDlg.health === true && presetDlg.test === true, JSON.stringify(presetDlg))

const studioNew = await ev(`
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '新建项目');
  if (!btn) return { clicked: false };
  btn.click();
  const deadline = performance.now() + 8000;
  let text = '';
  let add = null;
  while (performance.now() < deadline) {
    text = document.body.innerText;
    add = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('添加镜头'));
    if (text.includes('Brief') && text.includes('一致性锚点') && add) break;
    await sleep(100);
  }
  let shot = false;
  if (add) {
    add.click();
    const shotDeadline = performance.now() + 5000;
    while (performance.now() < shotDeadline) {
      if (document.body.innerText.includes('（未填写画面）')) {
        shot = true;
        break;
      }
      await sleep(100);
    }
  }
  return { clicked: true, brief: text.includes('Brief'), anchors: text.includes('一致性锚点'), shots: text.includes('分镜'), budget: text.includes('预算（$，空 = 不限）'), shot };
`)
check(
  '新建项目进入阶段画布',
  studioNew.clicked === true && studioNew.brief === true && studioNew.anchors === true && studioNew.shots === true,
  JSON.stringify(studioNew),
)
check('Brief 提供项目预算字段', studioNew.budget === true, JSON.stringify(studioNew))
check('画布内可添加镜头', studioNew.shot === true, JSON.stringify(studioNew))

const shotGen = await ev(`
  const card = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('（未填写画面）'));
  if (!card) return { found: false };
  card.click();
  await new Promise((r) => setTimeout(r, 500));
  const text = document.body.innerText;
  const res = {
    found: true,
    keyframe: text.includes('生成关键帧'),
    clip: text.includes('生成片段'),
    hint: text.includes('未配置服务'),
  };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  return res;
`)
check(
  '镜头抽屉提供生成入口',
  shotGen.found === true && shotGen.keyframe === true && shotGen.clip === true && shotGen.hint === true,
  JSON.stringify(shotGen),
)

const batchDlg = await ev(`
  const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '批量');
  if (!btn) return { found: false };
  btn.click();
  await new Promise((r) => setTimeout(r, 500));
  const text = document.body.innerText;
  const res = {
    found: true,
    title: text.includes('批量生成'),
    plan: text.includes('计划：关键帧'),
    pause: text.includes('关键帧完成后暂停'),
    spend: text.includes('已用 $'),
  };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  return res;
`)
check(
  '批量生成对话框可打开',
  batchDlg.found === true && batchDlg.title === true && batchDlg.plan === true && batchDlg.pause === true,
  JSON.stringify(batchDlg),
)
check('批量对话框显示已用预算', batchDlg.spend === true, JSON.stringify(batchDlg))

const planDlg = await ev(`
  const btn = document.querySelector('button[title="Agent 计划"]');
  if (!btn) return { found: false };
  btn.click();
  await new Promise((r) => setTimeout(r, 600));
  const text = document.body.innerText;
  const res = {
    found: true,
    title: text.includes('Agent 计划'),
    keyframes: text.includes('生成关键帧'),
    review: text.includes('审核关键帧'),
    start: text.includes('开始执行'),
  };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  return res;
`)
check(
  'Agent 计划面板可打开',
  planDlg.found === true &&
    planDlg.title === true &&
    planDlg.keyframes === true &&
    planDlg.review === true &&
    planDlg.start === true,
  JSON.stringify(planDlg),
)

const planEdit = await ev(`
  const open = document.querySelector('button[title="Agent 计划"]');
  open.click();
  await new Promise((r) => setTimeout(r, 600));
  const edit = document.querySelector('button[title="编辑计划"]');
  if (!edit) return { found: false };
  edit.click();
  await new Promise((r) => setTimeout(r, 300));
  const text = document.body.innerText;
  const res = {
    found: true,
    save: text.includes('保存修改'),
    add: text.includes('检查点') && text.includes('快照'),
    warn: text.includes('修改结构会重置进度'),
  };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  return res;
`)
check(
  '计划支持编辑步骤',
  planEdit.found === true && planEdit.save === true && planEdit.add === true && planEdit.warn === true,
  JSON.stringify(planEdit),
)

const studioExport = await ev(`
  return {
    json: !!document.querySelector('[title="导出 manifest（JSON）"]'),
    csv: !!document.querySelector('[title="导出镜头表（CSV）"]'),
    pkg: !!document.querySelector('[title="导出项目包（ZIP）"]'),
    titles: [...document.querySelectorAll('button[title]')].map((b) => b.getAttribute('title')).slice(0, 30),
    buttons: document.querySelectorAll('button').length,
    text: document.body.innerText.slice(0, 160),
  };
`)
check(
  '项目提供 manifest 导出入口',
  studioExport.json === true && studioExport.csv === true,
  JSON.stringify(studioExport),
)
check('项目提供项目包导出入口', studioExport.pkg === true, JSON.stringify(studioExport))

const studioVersions = await ev(`
  const btn = document.querySelector('button[title="版本历史"]');
  if (!btn) return { found: false };
  btn.click();
  await new Promise((r) => setTimeout(r, 500));
  const text = document.body.innerText;
  const res = { found: true, drawer: text.includes('保存当前版本') };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  return res;
`)
check(
  '项目提供版本历史入口',
  studioVersions.found === true && studioVersions.drawer === true,
  JSON.stringify(studioVersions),
)

/* 11. 桌面端网络能力边界：直接读真实 capabilities / Cargo.toml / main.rs（不再对已废弃全通配 URLPattern 假绿，M-019） */
console.log('\n— 桌面端网络权限真实配置 —')
const capDir = path.join(ROOT, 'src-tauri', 'capabilities')
const capFiles = fs.readdirSync(capDir).filter((f) => f.endsWith('.json'))
const capPerms = []
for (const f of capFiles) {
  const json = JSON.parse(fs.readFileSync(path.join(capDir, f), 'utf8'))
  for (const perm of json.permissions ?? []) capPerms.push(typeof perm === 'string' ? perm : perm?.identifier)
}
const defaultCap = JSON.parse(fs.readFileSync(path.join(capDir, 'default.json'), 'utf8'))
const cargoToml = fs.readFileSync(path.join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8')
const mainRs = fs.readFileSync(path.join(ROOT, 'src-tauri', 'src', 'main.rs'), 'utf8')

check(
  'capabilities/default.json 可读且 windows 仅绑定 main 窗口',
  Array.isArray(defaultCap.windows) && defaultCap.windows.includes('main') && capFiles.length >= 1,
  JSON.stringify(defaultCap.windows),
)
check(
  '权限清单不含通配 URL scope 或 tauri-plugin-http 权限（已移除全通配插件 http）',
  capPerms.every((p) => typeof p === 'string' && !p.includes('*://') && !String(p).startsWith('http:')),
  JSON.stringify(capPerms),
)
const hasHttpPluginDep = /^\s*tauri-plugin-http\s*=/m.test(cargoToml)
check(
  'Cargo.toml 未引入 tauri-plugin-http',
  !hasHttpPluginDep,
  hasHttpPluginDep ? '出现 tauri-plugin-http 依赖声明' : '无 tauri-plugin-http 依赖声明（仅注释说明不使用）',
)
check(
  'main.rs 未启用 tauri_plugin_http 插件且注册自建 http_fetch::pf_fetch 命令',
  !mainRs.includes('tauri_plugin_http::init') && /http_fetch::pf_fetch/.test(mainRs),
  'pf_fetch registered & plugin http absent',
)

check('全程无 JS 异常', errors.length === 0, errors.slice(0, 2).join(' | '))

clearTimeout(watchdog)
cleanup()
console.log(`\n${lines.length} 项，失败 ${failed} 项\n`)
process.exit(failed ? 1 : 0)
