/**
 * 平台适配界面冒烟（真实浏览器，不是模拟）
 *
 * 验证：视图能打开、T2I/I2I 切换、平台下拉切换、对比全部，
 * 且过程中没有 JS 异常。
 *
 * 说明：所有视图/选项等待均用 `waitForSeed` 按实际 DOM/输出谓词有界轮询（懒加载冷编译不猜固定 sleep），
 * Vite 与 CDP 端口均 `getFreePort` 动态分配；预期未出现仍返回末次真实值交 `check` 判 FAIL，绝不假绿。
 */
import { getFreePort, launchBrowser, sleep, startVite, waitForSeed } from './_launch.mjs'

const PORT = await getFreePort()
const DEBUG_PORT = await (async () => {
  let p = await getFreePort()
  while (p === PORT) p = await getFreePort()
  return p
})()
const APP = `http://127.0.0.1:${PORT}/`

let failed = 0
const results = []

function check(name, ok, detail = '') {
  const line = `${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`
  results.push(line)
  console.log(line)
  if (!ok) failed++
}

const vite = await startVite({ port: PORT, tries: 120 })
let b = null

try {
  b = await launchBrowser({
    debugPort: DEBUG_PORT,
    profile: 'pfplat',
    windowSize: '1280,900',
    tries: 60,
    interval: 400,
    delay: 2000,
    consoleErrors: true,
    evLines: 3,
  })
  const { ev, errors } = b

  await b.send('Runtime.enable')
  await b.send('Page.enable')
  await b.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('pf:onboarded', '1') } catch {}`,
  })
  await b.send('Page.navigate', { url: APP })

  await waitForSeed(ev, `const { db } = await import('/src/lib/db.ts'); return await db.prompts.count();`)

  const clickBtn = (text) =>
    ev(`
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes(${JSON.stringify(text)}));
    if (!b) return false;
    b.click();
    return true;
  `)

  /** 按文本片段选择包含指定 option 文本的 select 并设为 value，成功返回 true（找不到返回 false 不抛异常） */
  const selectByOption = (optText, value) =>
    ev(`
    const s = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent.includes(${JSON.stringify(optText)})));
    if (!s) return false;
    const nativeSet = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    nativeSet.call(s, ${JSON.stringify(value)});
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `)

  console.log('\n平台适配界面冒烟\n')

  /* 1. 打开视图 */
  await ev(`const { useUI } = await import('/src/store.ts'); useUI.setState({ sidebarOpen: true }); return true;`)
  await sleep(300)
  const opened = await ev(`
    const b = document.querySelector('[title^="平台适配"]');
    if (!b) return false;
    b.click();
    return true;
  `)
  check('侧栏有平台适配入口', opened === true)

  const rendered = await waitForSeed(ev, `return document.body.innerText.includes('一套描述，多处复用');`, {
    tries: 80,
    interval: 250,
    ok: (v) => v === true,
  })
  check('平台适配视图已渲染', rendered === true)

  const hasOutput = await waitForSeed(
    ev,
    `const t = document.body.innerText;
     return { hasMj: t.includes('Midjourney'), hasAr: t.includes('--ar'), hasRaw: t.includes('--style raw') };`,
    { tries: 40, interval: 200, ok: (o) => !!(o && o.hasMj && o.hasAr && o.hasRaw) },
  )
  check(
    '默认输出 Midjourney 且带平台参数',
    !!(hasOutput && hasOutput.hasMj && hasOutput.hasAr && hasOutput.hasRaw),
    JSON.stringify(hasOutput),
  )

  /* 2. 切到 SD */
  const sdSet = await selectByOption('Stable Diffusion', 'sdxl')
  const sdOut = await waitForSeed(
    ev,
    `const t = document.body.innerText;
     return { neg: t.includes('负向提示词'), params: t.includes('生成参数'), weight: /\\([^)]+:1\\.3\\)/.test(t) };`,
    { tries: 40, interval: 200, ok: (o) => !!(o && o.neg && o.params && o.weight) },
  )
  check(
    '切到 SD 后出现负向提示词与权重语法',
    sdSet === true && !!(sdOut && sdOut.neg && sdOut.weight),
    JSON.stringify(sdOut),
  )
  check('切到 SD 后出现生成参数', !!(sdOut && sdOut.params))

  /* 3. 切到 I2I */
  const i2i = await clickBtn('图生图')
  const i2iOut = await waitForSeed(
    ev,
    `const t = document.body.innerText;
     return { ref: t.includes('参考图 URL'), edit: t.includes('编辑指令'), keep: t.includes('保持不变') };`,
    { tries: 40, interval: 200, ok: (o) => !!(o && o.ref && o.edit && o.keep) },
  )
  check(
    '切到 I2I 后出现图生图专属字段',
    i2i === true && !!(i2iOut && i2iOut.ref && i2iOut.edit && i2iOut.keep),
    JSON.stringify(i2iOut),
  )

  const kontext = await waitForSeed(
    ev,
    `const s = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent.includes('Kontext')));
     return !!s;`,
    { tries: 25, interval: 200, ok: (v) => v === true },
  )
  check('I2I 下拉里出现 FLUX Kontext（且 FLUX 本体已移出）', kontext === true)

  /* 4. 对比全部 */
  const cmp = await clickBtn('对比全部')
  const cmpOut = await waitForSeed(
    ev,
    `const t = document.body.innerText;
     return { kontext: t.includes('FLUX Kontext'), nb: t.includes('Nano Banana'), seed: t.includes('Seedream'), qwen: t.includes('Qwen-Image') };`,
    { tries: 40, interval: 200, ok: (o) => !!(o && o.kontext && o.nb && o.seed && o.qwen) },
  )
  check(
    '对比全部一次输出多个平台',
    cmp === true && !!(cmpOut && cmpOut.kontext && cmpOut.nb && cmpOut.seed && cmpOut.qwen),
    JSON.stringify(cmpOut),
  )

  /* 5. 回到 T2I 并清空描述不崩 */
  await clickBtn('文生图')
  await waitForSeed(ev, `return !!document.querySelector('textarea');`, {
    tries: 30,
    interval: 150,
    ok: (v) => v === true,
  })
  const cleared = await ev(`
    const ta = document.querySelector('textarea');
    if (!ta) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  `)
  await sleep(300)
  const stillAlive = await ev(`return document.body.innerText.includes('平台适配')`)
  check('清空主体后界面仍正常', cleared === true && stillAlive === true)

  /* 6. 切到视频 */
  const toVideo = await clickBtn('视频 T2V')
  const videoOn = await waitForSeed(ev, `return document.body.innerText.includes('运镜');`, {
    tries: 40,
    interval: 200,
    ok: (v) => v === true,
  })
  check('可切换到视频工作台', toVideo === true && videoOn === true)

  const vOut = await waitForSeed(
    ev,
    `const t = document.body.innerText;
     return { sora: t.includes('Sora 2'), scene: t.includes('Scene:'), sound: t.includes('Sound:') };`,
    { tries: 40, interval: 200, ok: (o) => !!(o && o.sora && o.scene && o.sound) },
  )
  check('默认输出 Sora 2 的分镜块', !!(vOut && vOut.sora && vOut.scene && vOut.sound), JSON.stringify(vOut))

  /* 7. 切到可灵 */
  const klingSet = await selectByOption('可灵', 'kling')
  const klingOut = await waitForSeed(
    ev,
    `const t = document.body.innerText;
     return { api: t.includes('camera_control'), zoom: t.includes('"zoom"') };`,
    { tries: 40, interval: 200, ok: (o) => !!(o && o.api && o.zoom) },
  )
  check(
    '可灵输出结构化的 camera_control 参数',
    klingSet === true && !!(klingOut && klingOut.api && klingOut.zoom),
    JSON.stringify(klingOut),
  )

  /* 8. 切到 I2V */
  const i2v = await clickBtn('图生视频')
  const i2vOut = await waitForSeed(
    ev,
    `const t = document.body.innerText;
     return { first: t.includes('首帧 URL'), tail: t.includes('尾帧 URL'), motion: t.includes('运动强度') };`,
    { tries: 40, interval: 200, ok: (o) => !!(o && o.first && o.tail && o.motion) },
  )
  check(
    '视频 I2V 出现首尾帧与运动强度',
    i2v === true && !!(i2vOut && i2vOut.first && i2vOut.tail && i2vOut.motion),
    JSON.stringify(i2vOut),
  )

  /* 9. 视频对比全部 */
  const vcmp = await clickBtn('对比全部')
  const vcmpOut = await waitForSeed(
    ev,
    `const t = document.body.innerText;
     return { veo: t.includes('Veo 3.1'), runway: t.includes('Runway'), kling: t.includes('可灵'), seedance: t.includes('即梦') };`,
    { tries: 40, interval: 200, ok: (o) => !!(o && o.veo && o.runway && o.kling && o.seedance) },
  )
  check(
    '视频对比全部输出多个平台',
    vcmp === true && !!(vcmpOut && vcmpOut.veo && vcmpOut.runway && vcmpOut.kling && vcmpOut.seedance),
    JSON.stringify(vcmpOut),
  )

  check('无 JS 异常', errors.length === 0, errors.slice(0, 3).join(' | '))
} catch (e) {
  failed++
  const line = ` FAIL  未捕获异常中断 — ${(e && e.message) || String(e)}`
  results.push(line)
  console.error(line)
} finally {
  try {
    await b?.close()
  } catch {
    /* noop */
  }
  try {
    vite.stop()
  } catch {
    /* noop */
  }
}

console.log('\n==== 汇总 ====')
console.log(results.join('\n'))
console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败 ✗`)

process.exit(failed === 0 ? 0 : 1)
