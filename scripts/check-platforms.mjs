/**
 * 平台适配引擎的断言测试
 *
 * 验证「同一套描述」编译到各平台后的语法确实符合该平台的规则，
 * 而不是简单地把字段拼在一起。
 *
 * 用法：node --experimental-strip-types scripts/check-platforms.mjs
 */
import { PLATFORMS, SAMPLE_IR, adapt, adaptAll, platformsFor } from '../src/lib/platforms.ts'
import {
  VIDEO_PLATFORMS,
  SAMPLE_VIDEO_IR,
  adaptVideo,
  adaptVideoAll,
  videoPlatformsFor,
} from '../src/lib/video-platforms.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const T2I = { ...SAMPLE_IR, mode: 't2i' }
const I2I = {
  ...SAMPLE_IR,
  mode: 'i2i',
  editInstruction: '把背景换成黄昏的海滩',
  keepUnchanged: '人物身份、服装、镜头角度',
  imageUrl: 'https://example.com/ref.png',
  strength: 0.6,
}

console.log('\n平台适配引擎断言\n')

/* ---------- 1. 平台注册表 ---------- */

check('平台已全部注册', PLATFORMS.length >= 9, `共 ${PLATFORMS.length} 个`)
check(
  '每个平台都声明了支持的模式',
  PLATFORMS.every((p) => p.modes.length > 0 && p.modes.every((m) => m === 't2i' || m === 'i2i')),
)
check('平台 id 唯一', new Set(PLATFORMS.map((p) => p.id)).size === PLATFORMS.length)

const t2iPlatforms = platformsFor('t2i')
const i2iPlatforms = platformsFor('i2i')
check('T2I 平台数量合理', t2iPlatforms.length >= 7, `${t2iPlatforms.length} 个`)
check('I2I 平台数量合理', i2iPlatforms.length >= 6, `${i2iPlatforms.length} 个`)
check('FLUX（非 Kontext）不出现在 I2I 列表', !i2iPlatforms.some((p) => p.id === 'flux'))
check('Ideogram 不出现在 I2I 列表', !i2iPlatforms.some((p) => p.id === 'ideogram'))

/* ---------- 2. T2I 各平台语法 ---------- */

const mj = adapt('midjourney', T2I)
check('Midjourney：比例写成 --ar', mj.prompt.includes('--ar 3:2'), mj.prompt.slice(-60))
check('Midjourney：负面走 --no 而非独立字段', mj.prompt.includes('--no') && !mj.negative)
check('Midjourney：默认带 --style raw', mj.prompt.includes('--style raw'))
check('Midjourney：主体权重用双冒号', mj.prompt.includes('::1.3'))
check(
  'Midjourney：参数在提示词末尾',
  /--ar 3:2.*--style raw$/.test(mj.prompt.trim()) || mj.prompt.trim().endsWith('--style raw'),
)
check('Midjourney：T2I 不带 --iw', !mj.prompt.includes('--iw'))

const sd = adapt('sdxl', T2I)
check('SD：主体用了 (term:1.3) 权重', /\([^)]+:1\.3\)/.test(sd.prompt))
check('SD：输出是逗号分隔的 tag 串', sd.prompt.includes(', '))
check('SD：有独立的负向提示词', !!sd.negative && sd.negative.includes('watermark'))
check('SD：用户负面词被并入负向框', sd.negative.includes('extra fingers'))
check('SD：参数里给出分辨率', /\d{3,4}x\d{3,4}/.test(sd.params ?? ''), sd.params)
check('SD：3:2 映射到 SDXL 的 1216x832', (sd.params ?? '').includes('1216x832'), sd.params)
check('SD：T2I 不出现 denoising', !/denoising/i.test(sd.params ?? ''))

const sdI2I = adapt('sdxl', I2I)
const denoise = Number(/Denoising strength: ([\d.]+)/.exec(sdI2I.params ?? '')?.[1])
check('SD：I2I 给出 denoising 且在 0.4–0.6 甜区', denoise >= 0.4 && denoise <= 0.6, `denoise=${denoise}`)

const fl = adapt('flux', T2I)
check('FLUX：不含任何权重语法', !/:[0-9.]\)\s|::[0-9]/.test(fl.prompt))
check(
  'FLUX：权重被忽略并给出提醒',
  fl.warnings.some((w) => w.includes('权重')),
)
check('FLUX：负面词被改写成 Avoid 而非丢弃', fl.prompt.includes('Avoid:'))

const nb = adapt('nano-banana', T2I)
check('Nano Banana：T2I 为叙述句且以句号收尾', nb.prompt.trim().endsWith('.'))
check('Nano Banana：不含权重语法', !/::[0-9]/.test(nb.prompt))
// F-32（M-073）：Nano Banana T2I 负面词不得静默丢弃，须按 README 承诺改写为正向表述
const nbNeg = adapt('nano-banana', { ...T2I, negative: 'blurry, watermark', textOnImage: '' })
check(
  'Nano Banana：T2I 把 ir.negative 编入 prompt 且改写为正向画面约束',
  nbNeg.prompt.includes('blurry, watermark') && /clean and professional|no blurry/i.test(nbNeg.prompt),
  nbNeg.prompt,
)
const nbNoNeg = adapt('nano-banana', { ...T2I, negative: '' })
check('Nano Banana：无负面词时不硬塞负面约束', !nbNoNeg.prompt.includes('clean and professional'), nbNoNeg.prompt)

const gpt = adapt('gpt-image', T2I)
check('GPT Image：结构化输出以 Goal 开头', gpt.prompt.startsWith('Goal:'))

const sd4 = adapt('seedream', T2I)
check('Seedream：中文连接、不出现英文逗号分隔', sd4.prompt.includes('，'))

const qwen = adapt('qwen-image', T2I)
check('Qwen-Image：T2I 正常输出', qwen.prompt.includes('fisherman'))

const ideo = adapt('ideogram', { ...T2I, textOnImage: 'MORNING BREW' })
check('Ideogram：图内文字放进引号', ideo.prompt.includes('"MORNING BREW"'))

/* ---------- 3. I2I 各平台语法 ---------- */

const mjI2I = adapt('midjourney', I2I)
check('Midjourney：I2I 把图片链接前置', mjI2I.prompt.startsWith('https://example.com/ref.png'))
const iw = Number(/--iw ([\d.]+)/.exec(mjI2I.prompt)?.[1])
check('Midjourney：重绘强度换算成 --iw（0.5–2）', iw >= 0.5 && iw <= 2, `--iw=${iw}`)

const kontext = adapt('flux-kontext', I2I)
check('FLUX Kontext：指令式且保留约束在最前', kontext.prompt.startsWith('Keep '))
check('FLUX Kontext：包含保持不变项', kontext.prompt.includes('人物身份'))
check('FLUX Kontext：包含编辑指令', kontext.prompt.includes('黄昏的海滩'))

const nbI2I = adapt('nano-banana', I2I)
check('Nano Banana：I2I 明确要求保持不变', /unchanged|exactly the same/i.test(nbI2I.prompt))

const gptI2I = adapt('gpt-image', I2I)
check('GPT Image：I2I 带 Keep unchanged 段', gptI2I.prompt.includes('Keep unchanged:'))

const seedI2I = adapt('seedream', I2I)
check('Seedream：I2I 提示需要上传参考图', (seedI2I.params ?? '').includes('参考图'))

const qwenI2I = adapt('qwen-image', I2I)
check('Qwen：I2I 走 Qwen-Image-Edit', (qwenI2I.params ?? '').includes('Edit'))

/* ---------- 4. 降级与边界 ---------- */

check(
  '所有平台在空描述下都不抛错',
  (() => {
    try {
      for (const p of PLATFORMS) adapt(p.id, { mode: p.modes[0], subject: '' })
      return true
    } catch (e) {
      return false
    }
  })(),
)

check(
  '中文输入在英文平台会给出语言提醒',
  adapt('midjourney', { ...T2I, subject: '一位老渔夫' }).warnings.some((w) => w.includes('英文')),
)

check(
  '中英双语平台不报语言提醒（但保留权重提醒）',
  (() => {
    const w = adapt('qwen-image', { ...T2I, subject: '一位老渔夫' }).warnings
    return !w.some((x) => x.includes('英文')) && w.some((x) => x.includes('权重'))
  })(),
)
check('纯中文平台不报语言提醒', adapt('seedream', { ...T2I, subject: '一位老渔夫', emphasis: 1 }).warnings.length === 0)

check(
  '权重超过 2.0 时 SD 会警告',
  adapt('sdxl', { ...T2I, emphasis: 2.5 }).warnings.some((w) => w.includes('2.0')),
)

const all = adaptAll(T2I)
check('对比模式覆盖全部 T2I 平台', all.length === t2iPlatforms.length, `${all.length} 条`)
check(
  '对比模式每条都有输出',
  all.every(({ output }) => output.prompt.trim().length > 0),
)

check('不支持当前模式时自动回退（FLUX 只支持 T2I）', adapt('flux', I2I).prompt.length > 0)

/* ---------- 5. 视频平台 ---------- */

const V2V = { ...SAMPLE_VIDEO_IR, mode: 't2v' }
const I2V = {
  ...SAMPLE_VIDEO_IR,
  mode: 'i2v',
  action: '蒸汽缓缓升起，咖啡液面轻微晃动',
  imageUrl: 'https://example.com/first.png',
  tailImageUrl: 'https://example.com/last.png',
}

check('视频平台已全部注册', VIDEO_PLATFORMS.length >= 8, `共 ${VIDEO_PLATFORMS.length} 个`)
check('视频平台 id 唯一', new Set(VIDEO_PLATFORMS.map((p) => p.id)).size === VIDEO_PLATFORMS.length)
check('T2V 平台数量合理', videoPlatformsFor('t2v').length >= 8)
check('I2V 平台数量合理', videoPlatformsFor('i2v').length >= 8)

/* 时长吸附：这是视频和图像最大的差别之一 */
check(
  '可灵把 6 秒吸附到 5 秒（只允许 5/10）',
  (adaptVideo('kling', { ...V2V, duration: 6 }).params ?? '').includes('5s'),
)
check(
  '可灵吸附时给出提醒',
  adaptVideo('kling', { ...V2V, duration: 6 }).warnings.some((w) => w.includes('吸附')),
)
check(
  'Veo 把 7 秒吸附到合法档位 4/6/8 之一',
  (() => {
    const p = adaptVideo('veo-31', { ...V2V, duration: 7 }).params ?? ''
    return /Duration: (4|6|8)s/.test(p)
  })(),
  adaptVideo('veo-31', { ...V2V, duration: 7 }).params,
)
check(
  'Sora 对超过 8 秒给出可靠性提醒',
  adaptVideo('sora-2', { ...V2V, duration: 16 }).warnings.some((w) => w.includes('8 秒')),
)
check(
  'Runway 把超范围的 30 秒夹回 2–10',
  (() => {
    const o = adaptVideo('runway-gen45', { ...V2V, duration: 30 })
    return /\b10 seconds\b/.test(o.prompt) && o.warnings.some((w) => w.includes('2–10'))
  })(),
)

/* 运镜：同一字段各平台编译成不同形态 */
check(
  '可灵把运镜编译成结构化 camera_control',
  (() => {
    const api = adaptVideo('kling', { ...V2V, cameraMove: 'dolly_in' }).api ?? ''
    return api.includes('camera_control') && api.includes('"zoom": -5')
  })(),
)
check(
  '可灵静止机位时不输出 camera_control',
  !(adaptVideo('kling', { ...V2V, cameraMove: 'static' }).api ?? '').includes('camera_control'),
)
check(
  'Runway 把运镜放在提示词最前面',
  /^(Slow dolly in|locked-off)/i.test(adaptVideo('runway-gen45', { ...V2V, cameraMove: 'dolly_in' }).prompt),
  adaptVideo('runway-gen45', { ...V2V, cameraMove: 'dolly_in' }).prompt.slice(0, 40),
)
check('Sora 用 Cinematography 块承载运镜', adaptVideo('sora-2', V2V).prompt.includes('Cinematography:'))
check('Veo 用独立的 Camera 行承载运镜', adaptVideo('veo-31', V2V).prompt.includes('Camera:'))

/* 音频：有的平台原生支持，有的必须降级 */
check('Sora 把音效写进 Sound 块', adaptVideo('sora-2', V2V).prompt.includes('Sound:'))
check('Veo 把音效写进 Audio 行', adaptVideo('veo-31', V2V).prompt.includes('Audio:'))
check(
  'Runway 不支持音频时给出降级提醒',
  adaptVideo('runway-gen45', V2V).warnings.some((w) => w.includes('不生成原生音频')),
)
check('Runway 的提示词里不会残留音频描述', !adaptVideo('runway-gen45', V2V).prompt.includes('低鸣'))
check(
  'Midjourney 同样提示不支持音频',
  adaptVideo('mj-video', V2V).warnings.some((w) => w.includes('不生成音频')),
)

/* 负面词 */
check(
  'Veo 把负面词改写成名词式（去掉 no / do not）',
  (() => {
    const o = adaptVideo('veo-31', { ...V2V, negative: 'no text, do not blur, watermark' })
    return o.negative === 'text, blur, watermark'
  })(),
  adaptVideo('veo-31', { ...V2V, negative: 'no text, do not blur, watermark' }).negative,
)
check(
  'Sora 提示没有独立负面字段',
  adaptVideo('sora-2', { ...V2V, negative: 'blurry' }).warnings.some((w) => w.includes('负向提示词')),
)

/* 图生视频 */
check(
  '可灵首尾帧与 camera_control 互斥时给出提醒',
  adaptVideo('kling', { ...I2V, cameraMove: 'orbit' }).warnings.some((w) => w.includes('互斥')),
)
check('可灵首帧写进 API 的 image 字段', (adaptVideo('kling', I2V).api ?? '').includes('"image"'))
check(
  'Midjourney 尾帧写成 --end 参数',
  adaptVideo('mj-video', I2V).prompt.includes('--end https://example.com/last.png'),
)
check(
  'Midjourney 运动强度换算成 --motion',
  (() => {
    const hi = adaptVideo('mj-video', { ...V2V, motionStrength: 0.9 }).prompt
    const lo = adaptVideo('mj-video', { ...V2V, motionStrength: 0.2 }).prompt
    return hi.includes('--motion high') && lo.includes('--motion low')
  })(),
)
check('Midjourney 超过 8 秒自动加 --loop', adaptVideo('mj-video', { ...V2V, duration: 12 }).prompt.includes('--loop'))
check(
  'Sora 的图生视频只写「从参考帧开始发生什么」',
  adaptVideo('sora-2', I2V).prompt.includes('Start from the provided reference frame'),
)

/* 边界 */
check(
  '所有视频平台在空描述下都不抛错',
  (() => {
    try {
      for (const p of VIDEO_PLATFORMS) adaptVideo(p.id, { mode: p.modes[0], subject: '' })
      return true
    } catch {
      return false
    }
  })(),
)
check('视频对比模式覆盖全部 T2V 平台', adaptVideoAll(V2V).length === videoPlatformsFor('t2v').length)
check(
  '视频对比模式每条都有输出',
  adaptVideoAll(V2V).every(({ output }) => output.prompt.trim().length > 0),
)

/* ---------- F-44（M-097）：Midjourney Video params 纯参数串可直接复制 ---------- */
{
  const mv = adaptVideo('mj-video', { ...SAMPLE_VIDEO_IR, mode: 't2v' })
  check(
    'Midjourney Video：params 仅为可复制纯参数 --video，不混中文说明伪参数',
    mv.params === '--video',
    String(mv.params),
  )
}

summary({
  render: ({ failed, lines }) =>
    `\n==== 汇总 ====\n${lines.join('\n')}${failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败 ✗`}`,
})
