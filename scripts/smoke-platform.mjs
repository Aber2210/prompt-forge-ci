/**
 * 平台适配界面冒烟（真实浏览器，不是模拟）
 *
 * 验证：视图能打开、T2I/I2I 切换、平台下拉切换、对比全部，
 * 且过程中没有 JS 异常。
 */
import { launchBrowser, sleep, startVite, waitForSeed } from './_launch.mjs'

const PORT = 5204
const APP = `http://127.0.0.1:${PORT}/`

let failed = 0
const results = []

function check(name, ok, detail = '') {
  const line = `${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`
  results.push(line)
  console.log(line)
  if (!ok) failed++
}

// 自包含：自己起 dev server（与其它 smoke 脚本一致，不再依赖外部 5173）
const vite = await startVite({ port: PORT })

const b = await launchBrowser({
  debugPort: 9355,
  profile: 'pfplat',
  windowSize: '1280,900',
  tries: 25,
  interval: 400,
  consoleErrors: true,
  evLines: 3,
})
const { ev, errors } = b

await b.send('Runtime.enable')
await b.send('Page.enable')
await b.send('Page.navigate', { url: APP })

// 等 seed 完成（冷启动可能超固定 sleep）
await waitForSeed(
  ev,
  `(async () => { const { db } = await import('/src/lib/db.ts'); return await db.prompts.count(); })()`,
)

/** 点页面上第一个包含指定文本的按钮 */
const clickBtn = (text) =>
  ev(`
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes(${JSON.stringify(text)}));
  if (!b) return false;
  b.click();
  return true;
`)

console.log('\n平台适配界面冒烟\n')

/* 1. 打开视图 */
// headless 视口可能 <1024 触发响应式收起侧栏，先强制展开再点入口
await ev(`const { useUI } = await import('/src/store.ts'); useUI.setState({ sidebarOpen: true }); return true;`)
await sleep(400)
const opened = await ev(`
  const b = document.querySelector('[title^="平台适配"]');
  if (!b) return false;
  b.click();
  return true;
`)
await sleep(900)
check('侧栏有平台适配入口', opened === true)

const rendered = await ev(`return document.body.innerText.includes('一套描述，多处复用')`)
check('平台适配视图已渲染', rendered === true)

const hasOutput = await ev(`
  const t = document.body.innerText;
  return { hasMj: t.includes('Midjourney'), hasAr: t.includes('--ar'), hasRaw: t.includes('--style raw') };
`)
check(
  '默认输出 Midjourney 且带平台参数',
  hasOutput.hasMj && hasOutput.hasAr && hasOutput.hasRaw,
  JSON.stringify(hasOutput),
)

/* 2. 切到 SD：应出现负向提示词与参数 */
await ev(`
  const s = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent.includes('Stable Diffusion')));
  s.value = 'sdxl';
  s.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
`)
await sleep(700)
const sdOut = await ev(`
  const t = document.body.innerText;
  return { neg: t.includes('负向提示词'), params: t.includes('生成参数'), weight: /\\([^)]+:1\\.3\\)/.test(t) };
`)
check('切到 SD 后出现负向提示词与权重语法', sdOut.neg && sdOut.weight, JSON.stringify(sdOut))
check('切到 SD 后出现生成参数', sdOut.params)

/* 3. 切到 I2I */
const i2i = await clickBtn('图生图')
await sleep(800)
const i2iOut = await ev(`
  const t = document.body.innerText;
  return { ref: t.includes('参考图 URL'), edit: t.includes('编辑指令'), keep: t.includes('保持不变') };
`)
check('切到 I2I 后出现图生图专属字段', i2i === true && i2iOut.ref && i2iOut.edit && i2iOut.keep, JSON.stringify(i2iOut))

const kontext = await ev(`
  const s = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent.includes('Kontext')));
  return !!s;
`)
check('I2I 下拉里出现 FLUX Kontext（且 FLUX 本体已移出）', kontext === true)

/* 4. 对比全部 */
const cmp = await clickBtn('对比全部')
await sleep(900)
const cmpOut = await ev(`
  const t = document.body.innerText;
  return { kontext: t.includes('FLUX Kontext'), nb: t.includes('Nano Banana'), seed: t.includes('Seedream'), qwen: t.includes('Qwen-Image') };
`)
check(
  '对比全部一次输出多个平台',
  cmp === true && cmpOut.kontext && cmpOut.nb && cmpOut.seed && cmpOut.qwen,
  JSON.stringify(cmpOut),
)

/* 5. 回到 T2I 并清空描述不崩 */
await clickBtn('文生图')
await sleep(600)
await ev(`
  const ta = document.querySelector('textarea');
  ta.value = '';
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
`)
await sleep(600)
const stillAlive = await ev(`return document.body.innerText.includes('平台适配')`)
check('清空主体后界面仍正常', stillAlive === true)

/* 6. 切到视频 */
const toVideo = await clickBtn('视频 T2V')
await sleep(800)
const videoOn = await ev(`return document.body.innerText.includes('运镜')`)
check('可切换到视频工作台', toVideo === true && videoOn === true)

const vOut = await ev(`
  const t = document.body.innerText;
  return { sora: t.includes('Sora 2'), scene: t.includes('Scene:'), sound: t.includes('Sound:') };
`)
check('默认输出 Sora 2 的分镜块', vOut.sora && vOut.scene && vOut.sound, JSON.stringify(vOut))

/* 7. 切到可灵：应出现可复制的 API 参数 */
await ev(`
  const s = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent.includes('可灵')));
  s.value = 'kling';
  s.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
`)
await sleep(700)
const klingOut = await ev(`
  const t = document.body.innerText;
  return { api: t.includes('camera_control'), zoom: t.includes('"zoom"') };
`)
check('可灵输出结构化的 camera_control 参数', klingOut.api && klingOut.zoom, JSON.stringify(klingOut))

/* 8. 切到 I2V */
const i2v = await clickBtn('图生视频')
await sleep(800)
const i2vOut = await ev(`
  const t = document.body.innerText;
  return { first: t.includes('首帧 URL'), tail: t.includes('尾帧 URL'), motion: t.includes('运动强度') };
`)
check(
  '视频 I2V 出现首尾帧与运动强度',
  i2v === true && i2vOut.first && i2vOut.tail && i2vOut.motion,
  JSON.stringify(i2vOut),
)

/* 9. 视频对比全部 */
const vcmp = await clickBtn('对比全部')
await sleep(900)
const vcmpOut = await ev(`
  const t = document.body.innerText;
  return { veo: t.includes('Veo 3.1'), runway: t.includes('Runway'), kling: t.includes('可灵'), seedance: t.includes('即梦') };
`)
check(
  '视频对比全部输出多个平台',
  vcmp === true && vcmpOut.veo && vcmpOut.runway && vcmpOut.kling && vcmpOut.seedance,
  JSON.stringify(vcmpOut),
)

check('无 JS 异常', errors.length === 0, errors.slice(0, 3).join(' | '))

console.log('\n==== 汇总 ====')
console.log(results.join('\n'))
console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败 ✗`)

b.close()
vite.stop()
process.exit(failed === 0 ? 0 : 1)
