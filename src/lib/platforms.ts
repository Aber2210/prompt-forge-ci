/**
 * 平台适配引擎
 *
 * 思路：用户只维护「一套」平台无关的结构化描述（ImageIR），
 * 选择目标平台后由对应的适配器「编译」成该平台的方言。
 *
 * 之所以能这么做，是因为主流图像模型在提示词上的差异本质上只有几类：
 *   1. 组合形态 —— 逗号 tag 串（SD 系）/ 自然语言短句（MJ、Flux、Seedream）/ 祈使指令（Kontext、Nano Banana 编辑）
 *   2. 权重语法 —— (term:1.3)（SD 系）/ term::1.3（MJ）/ 不支持（Flux 及多数新模型）
 *   3. 负向词载体 —— 独立 Negative 框（SD 系）/ 尾部 --no（MJ）/ 无原生支持，改用正向表述（Gemini、Flux）
 *   4. 参数落点 —— 尾部 --flag（MJ）/ 采样面板（SD 系、ComfyUI）/ 对话框里的自然语言（Nano Banana）
 *   5. 图生图入口 —— 图片 URL 前置 + --iw（MJ）/ denoising strength（SD 系）/ 指令式编辑（Kontext、Qwen-Edit）
 */

import { clean, parts } from './platform-utils.ts'
import {
  SDXL_SIZES,
  UNIVERSAL_NEGATIVE,
  joinTags,
  langWarning,
  toDenoise,
  toImageWeight,
  type AdaptedOutput,
  type GenMode,
  type ImageIR,
  type Platform,
} from './image-platform-core.ts'

export type { AdaptedOutput, GenMode, ImageIR, OutputShape, Platform } from './image-platform-core.ts'

/* ---------------- 各平台适配器 ---------------- */

const midjourney: Platform = {
  id: 'midjourney',
  name: 'Midjourney',
  vendor: 'Midjourney',
  modes: ['t2i', 'i2i'],
  shape: 'natural',
  lang: 'en',
  desc: '短句优先，参数一律放末尾且参数内不加标点',
  adapt(ir) {
    const w = ir.emphasis && ir.emphasis !== 1 ? ir.emphasis : null
    // MJ 的权重用双冒号：subject::1.3
    const subject = w ? `${clean(ir.subject)}::${w}` : clean(ir.subject)
    const body = joinTags(
      parts(subject, ir.action, ir.environment, ir.style, ir.lighting, ir.camera, ir.color, ir.mood, ir.quality),
    )

    const flags: string[] = []
    if (ir.ratio) flags.push(`--ar ${ir.ratio}`)
    if (ir.negative) flags.push(`--no ${clean(ir.negative).replace(/[，]/g, ',')}`)
    if (ir.mode === 'i2i') flags.push(`--iw ${toImageWeight(ir.strength)}`)
    flags.push('--style raw')

    const head = ir.mode === 'i2i' && ir.imageUrl ? `${ir.imageUrl} ` : ''
    const tips = [
      '参数必须在提示词最后，且与正文之间留一个空格，参数内部不要加逗号句号。',
      '--style raw 会关掉 Midjourney 自带的美化，写真类更贴近你的描述。',
      '想让画面更贴近描述就调低 --s，想要更多艺术加工就调高（0–1000，默认 100）。',
    ]
    if (ir.mode === 'i2i') {
      tips.push(
        '图生图时把图片链接放在提示词最前面，--iw 控制参考图话语权（0–3，默认 1）；V7 起角色/物体参考用 --oref。',
      )
    }
    if (ir.textOnImage) {
      tips.push('Midjourney 的文字渲染仍不可靠，重要文字建议后期加，或换用 Ideogram / GPT Image / Qwen-Image。')
    }

    return {
      prompt: `${head}${body} ${flags.join(' ')}`.trim(),
      tips,
      warnings: [langWarning(ir, midjourney)].filter(Boolean) as string[],
    }
  },
}

const stableDiffusion: Platform = {
  id: 'sdxl',
  name: 'Stable Diffusion / SDXL',
  vendor: 'A1111 · ComfyUI · Forge',
  modes: ['t2i', 'i2i'],
  shape: 'tags',
  lang: 'en',
  desc: '逗号分隔 tag，靠前的词权重更高，支持 (term:1.3) 精确加权',
  adapt(ir) {
    const w = ir.emphasis && ir.emphasis !== 1 ? ir.emphasis : null
    // SD 系权重：强调 (term:1.3)，抑制 (term:0.8)
    const subject = w ? `(${clean(ir.subject)}:${w})` : clean(ir.subject)
    const size = SDXL_SIZES[ir.ratio ?? ''] ?? (ir.ratio ? '按同比例换算到 1MP 左右' : '1024x1024')

    // tag 串的权重随位置衰减，顺序即优先级
    const positive = joinTags(
      parts(
        subject,
        ir.action,
        ir.environment,
        ir.style,
        ir.lighting,
        ir.camera,
        ir.color,
        ir.mood,
        ir.quality,
        'masterpiece, best quality, highly detailed, sharp focus',
      ),
    )

    const neg = joinTags(parts(ir.negative, UNIVERSAL_NEGATIVE))

    const paramList = [`Size: ${size}`, 'Sampler: DPM++ 2M Karras', 'Steps: 28', 'CFG scale: 7']
    if (ir.mode === 'i2i') {
      paramList.push(`Denoising strength: ${toDenoise(ir.strength)}`)
    }

    const tips = [
      'tag 越靠前影响越大，主体务必放第一位。',
      '权重建议控制在 0.5–2.0，超过 2.0 很容易出形变和色块。',
      '负向提示词填到独立的 Negative prompt 框，不要混进正向框。',
    ]
    if (ir.mode === 'i2i') {
      tips.push('Denoising strength 0.4–0.6 是「保留构图、换风格」的甜区：低于 0.2 会糊，高于 0.6 基本等于重画。')
    }

    const warnings: string[] = []
    const lw = langWarning(ir, stableDiffusion)
    if (lw) warnings.push(lw)
    if (w && w > 2) warnings.push(`当前主体权重 ${w} 超过 2.0，SD 系在此区间容易崩坏，建议降到 1.2–1.5。`)

    return {
      prompt: positive,
      negative: neg,
      params: paramList.join(' · '),
      tips,
      warnings,
    }
  },
}

const flux: Platform = {
  id: 'flux',
  name: 'FLUX',
  vendor: 'Black Forest Labs',
  modes: ['t2i'],
  shape: 'natural',
  lang: 'en',
  desc: '自然语言描述，对提示词权重基本无感，几何与材质要写清楚',
  adapt(ir) {
    const body = joinTags(
      parts(ir.subject, ir.action, ir.environment, ir.style, ir.lighting, ir.camera, ir.color, ir.mood, ir.quality),
    )
    const warnings: string[] = []
    if (ir.emphasis && ir.emphasis !== 1) {
      warnings.push('FLUX 基本不响应 (term:1.3) 这类权重语法，强调请靠「把关键词写在前面 + 描述更具体」来实现。')
    }
    if (ir.negative) {
      warnings.push(
        'FLUX 没有可靠的负向提示词通道，这里把负面词改写成了「避免项」说明，实际效果有限，建议改用正向表述。',
      )
    }
    const lw = langWarning(ir, flux)
    if (lw) warnings.push(lw)

    const avoid = ir.negative ? ` Avoid: ${clean(ir.negative)}.` : ''
    return {
      prompt: `${body}.${avoid}`.trim(),
      params: ir.ratio ? `Aspect ratio: ${ir.ratio}` : undefined,
      tips: [
        'FLUX 吃自然语言，写完整句子比堆关键词有效。',
        '空间和材质要显式说明（例如「主体位于画面左侧，磨砂金属表面」），否则构图容易失控。',
        '一次只保留一个主导风格，混多种风格会漂移。',
      ],
      warnings,
    }
  },
}

const fluxKontext: Platform = {
  id: 'flux-kontext',
  name: 'FLUX Kontext',
  vendor: 'Black Forest Labs',
  modes: ['i2i'],
  shape: 'instruction',
  lang: 'en',
  desc: '指令式图生图，把「保持不变」写在最前面效果最稳',
  adapt(ir) {
    const keep = clean(ir.keepUnchanged) || 'the overall composition, subject identity and lighting'
    const change =
      clean(ir.editInstruction) || parts(ir.subject, ir.action, ir.environment, ir.style, ir.lighting).join(', ')
    const neg = ir.negative ? ` Do not introduce ${clean(ir.negative)}.` : ''

    const warnings: string[] = []
    if (ir.emphasis && ir.emphasis !== 1) warnings.push('Kontext 不支持权重语法，已忽略。')
    const lw = langWarning(ir, fluxKontext)
    if (lw) warnings.push(lw + '（Kontext 目前仅英文效果稳定）')

    return {
      prompt: `Keep ${keep} unchanged. ${change}.${neg}`.trim(),
      params: ir.imageUrl ? `参考图：${ir.imageUrl}` : undefined,
      tips: [
        '保留约束写在最前面，模型会优先保证这些不变。',
        '一次只提 1–2 个改动，多步改动拆成多轮执行更可控。',
        '指向具体对象时用位置描述（「左边的角色」「碗里的红苹果」），必要时在参考图上标号。',
      ],
      warnings,
    }
  },
}

const nanoBanana: Platform = {
  id: 'nano-banana',
  name: 'Nano Banana',
  vendor: 'Google Gemini Image',
  modes: ['t2i', 'i2i'],
  shape: 'natural',
  lang: 'both',
  desc: '叙述式段落，编辑时每轮都要重申「什么不能变」',
  adapt(ir) {
    const warnings: string[] = []
    if (ir.emphasis && ir.emphasis !== 1) warnings.push('不支持权重语法，已忽略；请用描述强度代替。')

    if (ir.mode === 'i2i') {
      const keep = clean(ir.keepUnchanged) || 'subject identity, pose and framing'
      const change = clean(ir.editInstruction) || parts(ir.subject, ir.action, ir.environment, ir.lighting).join(', ')
      return {
        prompt: `Edit the provided image: ${change}. Keep ${keep} exactly the same — do not change anything else.${ir.negative ? ` The result should look clean and professional, with no ${clean(ir.negative)}.` : ''}`,
        params: ir.imageUrl ? `参考图：${ir.imageUrl}` : undefined,
        tips: [
          '每轮只改一两处，改完再提下一个要求，比一次性列一堆更稳。',
          '每一轮都重申不变项（身份、构图、画幅），否则模型会顺手改掉。',
          '不要用「no blur / no distortion」这类否定清单，改成正向要求「sharp focus, clean lines」。',
        ],
        warnings,
      }
    }

    const body = [
      parts(ir.subject, ir.action).join(' '),
      clean(ir.environment),
      clean(ir.lighting),
      clean(ir.camera),
      parts(ir.style, ir.color, ir.mood).join(', '),
      clean(ir.quality),
    ]
      .filter(Boolean)
      .join('. ')
    const text = ir.textOnImage
      ? ` Render the exact text "${clean(ir.textOnImage)}" with correct spelling and high contrast.`
      : ''
    // M-073/F-32：T2I 不再静默丢弃负面词，与 i2i 一致改写为正向画面约束（README 承诺「负面词改为正向表述」）
    const neg = clean(ir.negative)
      ? ` The result should look clean and professional, with no ${clean(ir.negative)}.`
      : ''

    return {
      prompt: `${body}.${text}${neg}`.replace(/\.\./g, '.').trim(),
      params: ir.ratio ? `Aspect ratio: ${ir.ratio}` : undefined,
      tips: [
        '写成讲故事的段落，比关键词罗列有效；带上镜头、光圈、光线等摄影术语。',
        '复杂排版仍是弱项，图内文字尽量短。',
        '负面要求用正向表述代替否定清单。',
      ],
      warnings,
    }
  },
}

const gptImage: Platform = {
  id: 'gpt-image',
  name: 'GPT Image',
  vendor: 'OpenAI',
  modes: ['t2i', 'i2i'],
  shape: 'natural',
  lang: 'both',
  desc: '结构化自然语言，按重要性排约束，图内文字要给出精确字符串',
  adapt(ir) {
    const lines: string[] = []
    const goal =
      ir.mode === 'i2i'
        ? clean(ir.editInstruction) || `Rework the provided image into ${clean(ir.subject) || 'a new version'}`
        : `Create an image of ${clean(ir.subject) || 'the subject'}`
    lines.push(`Goal: ${goal}.`)
    const detail = parts(ir.action, ir.environment, ir.style, ir.lighting, ir.camera, ir.color, ir.mood, ir.quality)
    if (detail.length) lines.push(`Details: ${joinTags(detail)}.`)
    if (ir.textOnImage) {
      lines.push(
        `Exact text: "${clean(ir.textOnImage)}" — spelling must match exactly, high contrast, no decorative distortion.`,
      )
    }
    if (ir.mode === 'i2i') {
      lines.push(`Keep unchanged: ${clean(ir.keepUnchanged) || 'everything not mentioned above'}.`)
    }
    if (ir.negative) lines.push(`Avoid: ${clean(ir.negative)}.`)

    return {
      prompt: lines.join('\n'),
      params:
        ir.imageUrl && ir.mode === 'i2i'
          ? `参考图：${ir.imageUrl}`
          : ir.ratio
            ? `Aspect ratio: ${ir.ratio}`
            : undefined,
      tips: [
        '按重要性排序写约束，越靠前越被优先满足。',
        '图内文字给出精确字符串并说明字体、位置、对比度，这是它相对扩散模型的强项。',
        '编辑时明确写出「要保留什么」和「要改什么」两部分。',
      ],
      warnings: ir.emphasis && ir.emphasis !== 1 ? ['不支持权重语法，已忽略。'] : [],
    }
  },
}

const seedream: Platform = {
  id: 'seedream',
  name: 'Seedream / 即梦',
  vendor: '字节跳动',
  modes: ['t2i', 'i2i'],
  shape: 'natural',
  lang: 'zh',
  desc: '简洁精确，主体 + 动作 + 环境即可，支持多张参考图',
  adapt(ir) {
    const core = parts(ir.subject, ir.action, ir.environment).join('，')
    const extra = parts(ir.style, ir.lighting, ir.camera, ir.color, ir.mood, ir.quality).join('，')
    const head =
      ir.mode === 'i2i' ? (clean(ir.editInstruction) ? `参考图中：${clean(ir.editInstruction)}。` : '参考图中：') : ''
    const prompt = [head, core, extra].filter(Boolean).join('，').replace(/，，/g, '，')

    return {
      prompt,
      negative: ir.negative || undefined,
      params:
        ir.mode === 'i2i'
          ? `参考图：${ir.imageUrl || '（上传参考图）'}；Seedream 单次最多 10 张参考图`
          : ir.ratio
            ? `比例：${ir.ratio}`
            : undefined,
      tips: [
        '偏好简洁精确的描述，堆砌修饰词反而变差。',
        '多张参考图时，逐张说明各自的用途（如「图 1 提供风格，图 2 提供构图」）。',
        '重绘强度建议在平台的参考图强度里调，越低越像原图。',
      ],
      warnings: ir.emphasis && ir.emphasis !== 1 ? ['不支持权重语法，已忽略。'] : [],
    }
  },
}

const qwenImage: Platform = {
  id: 'qwen-image',
  name: 'Qwen-Image',
  vendor: '阿里通义',
  modes: ['t2i', 'i2i'],
  shape: 'natural',
  lang: 'both',
  desc: '中英文都支持，图内文字（尤其中文）渲染是强项',
  adapt(ir) {
    const body = parts(
      ir.subject,
      ir.action,
      ir.environment,
      ir.style,
      ir.lighting,
      ir.camera,
      ir.color,
      ir.mood,
      ir.quality,
    ).join('，')

    if (ir.mode === 'i2i') {
      const change = clean(ir.editInstruction) || body
      return {
        prompt: `${change}。${clean(ir.keepUnchanged) ? `保持${clean(ir.keepUnchanged)}不变。` : ''}`,
        params: ir.imageUrl ? `参考图：${ir.imageUrl}（Qwen-Image-Edit）` : '使用 Qwen-Image-Edit 模型',
        tips: [
          '编辑模型对文字修改特别准，改招牌、标语、字幕首选它。',
          '改文字时说明「保持原有字体风格与形变」，相似度更高。',
        ],
        warnings: ir.emphasis && ir.emphasis !== 1 ? ['不支持权重语法，已忽略。'] : [],
      }
    }

    const text = ir.textOnImage ? `画面中的文字为「${clean(ir.textOnImage)}」，需准确呈现。` : ''
    return {
      prompt: `${body}。${text}`.trim(),
      negative: ir.negative || undefined,
      params: ir.ratio ? `比例：${ir.ratio}` : undefined,
      tips: ['中文提示词可直接写，不必强行翻译成英文。', '需要图中出现中文时，直接把文案写进提示词并说明位置。'],
      warnings: ir.emphasis && ir.emphasis !== 1 ? ['不支持权重语法，已忽略。'] : [],
    }
  },
}

const ideogram: Platform = {
  id: 'ideogram',
  name: 'Ideogram',
  vendor: 'Ideogram',
  modes: ['t2i'],
  shape: 'natural',
  lang: 'en',
  desc: '文字渲染强，图内文案放进引号并说明排版',
  adapt(ir) {
    const body = joinTags(
      parts(ir.subject, ir.action, ir.environment, ir.style, ir.lighting, ir.camera, ir.color, ir.mood, ir.quality),
    )
    const text = ir.textOnImage
      ? ` The image includes the text "${clean(ir.textOnImage)}", spelled exactly, integrated into the composition.`
      : ''
    return {
      prompt: `${body}.${text}`.trim(),
      negative: ir.negative || undefined,
      params: ir.ratio ? `Aspect ratio: ${ir.ratio}` : undefined,
      tips: [
        '需要画面里出现文字时，把文案放进英文双引号，并说明字体、位置与颜色。',
        '海报、logo、封面这类排版任务，它是目前最稳的选择之一。',
      ],
      warnings: [langWarning(ir, ideogram)].filter(Boolean) as string[],
    }
  },
}

/* ---------------- 注册表 ---------------- */

export const PLATFORMS: Platform[] = [
  midjourney,
  stableDiffusion,
  flux,
  fluxKontext,
  nanoBanana,
  gptImage,
  seedream,
  qwenImage,
  ideogram,
]

export const PLATFORM_MAP: Record<string, Platform> = PLATFORMS.reduce(
  (acc, p) => ({ ...acc, [p.id]: p }),
  {} as Record<string, Platform>,
)

export function platformsFor(mode: GenMode): Platform[] {
  return PLATFORMS.filter((p) => p.modes.includes(mode))
}

export function adapt(platformId: string, ir: ImageIR): AdaptedOutput {
  const p = PLATFORM_MAP[platformId]
  if (!p) throw new Error(`未知平台：${platformId}`)
  return p.adapt({ ...ir, mode: p.modes.includes(ir.mode) ? ir.mode : p.modes[0] })
}

/** 一次编译到所有支持当前模式的平台，用于横向对比 */
export function adaptAll(ir: ImageIR): { platform: Platform; output: AdaptedOutput }[] {
  return platformsFor(ir.mode).map((platform) => ({
    platform,
    output: platform.adapt(ir),
  }))
}

export const RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9']

/** 示例：用来让用户一眼看懂这套表单该怎么填 */
export const SAMPLE_IR: ImageIR = {
  mode: 't2i',
  subject: 'a weathered old fisherman',
  action: 'lighting a pipe',
  environment: 'on a stormy harbor at dawn',
  style: 'oil painting',
  lighting: 'dramatic backlighting',
  camera: 'medium shot, 85mm lens',
  color: 'muted blues and grays',
  mood: 'melancholic',
  quality: 'highly detailed',
  negative: 'text, watermark, extra fingers',
  ratio: '3:2',
  emphasis: 1.3,
  strength: 0.5,
}
