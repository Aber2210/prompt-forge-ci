/**
 * 视频平台适配引擎
 *
 * 与图像适配同源的思路：用户维护一套平台无关的结构化描述（VideoIR），
 * 选平台后编译成该平台的方言。
 *
 * 视频比图像多出来的几个维度，正是各平台差异最大的地方：
 *   1. 时长 —— 不是自由值。Veo 3.1 只接受 4/6/8 秒，可灵只接受 5/10 秒，
 *      Sora 2 虽支持到 20 秒但官方建议控制在 8 秒内。必须吸附并告知。
 *   2. 运镜 —— 视频的核心。Runway 要求把运镜写在最前面；Sora 放进 Cinematography 块；
 *      Veo 单独一行 Camera；可灵则要编译成结构化的 camera_control JSON。
 *   3. 音频 —— Sora 2 与 Veo 3 支持原生音频（对白 / 音效），Runway 与 Midjourney 不支持，
 *      需降级并提醒，而不是假装写进去能生效。
 *   4. 首尾帧 —— 图生视频的入口各不相同，且可灵的 image+image_tail 与 camera_control 互斥。
 *   5. 负面词 —— Veo 明确要求「名词式排除」而非 no / do not 指令。
 */

import { clean, parts } from './platform-utils.ts'
import {
  langWarning,
  moveEn,
  moveOf,
  snapDuration,
  toNounStyle,
  type CameraMove,
  type VideoIR,
  type VideoMode,
  type VideoOutput,
  type VideoPlatform,
} from './video-platform-core.ts'
import { getLang, translate, type I18nKey } from './i18n.ts'

export { CAMERA_MOVES } from './video-platform-core.ts'
export type { CameraMove, VideoIR, VideoMode, VideoOutput, VideoPlatform } from './video-platform-core.ts'

/* ---------------- 各平台 ---------------- */

const sora2: VideoPlatform = {
  id: 'sora-2',
  name: 'Sora 2',
  vendor: 'OpenAI',
  modes: ['t2v', 'i2v'],
  lang: 'en',
  desc: '分镜块式写法（Scene / Cinematography / Action / Dialogue / Sound），原生音频',
  adapt(ir) {
    const d = snapDuration(ir.duration, [4, 8, 12, 16, 20], 8)
    const lines: string[] = []
    lines.push(`Scene: ${clean(ir.environment) || clean(ir.subject)}.`)
    const cine = parts(clean(ir.cameraAngle), moveEn(ir.cameraMove), clean(ir.lighting))
    if (cine.length) lines.push(`Cinematography: ${cine.join(', ')}.`)
    const act = parts(clean(ir.subject), clean(ir.action), clean(ir.sceneMotion))
    if (act.length) lines.push(`Action: ${act.join(', ')}.`)
    if (ir.mode === 'i2v') {
      lines.push(
        `Start from the provided reference frame — only what changes next: ${clean(ir.action) || 'subtle motion'}.`,
      )
    }
    if (ir.dialogue) lines.push(`Dialogue: ${clean(ir.dialogue)}`)
    if (ir.audio) lines.push(`Sound: ${clean(ir.audio)}`)
    const tail = parts(`${d.value} seconds`, ir.ratio, clean(ir.style), clean(ir.mood))
    lines.push(`Style: ${tail.join(', ')}.`)

    const warnings: string[] = []
    if (d.changed)
      warnings.push(`Sora 2 单次生成的时长档位是 4 / 8 / 12 / 16 / 20 秒，已把 ${ir.duration} 秒吸附到 ${d.value} 秒。`)
    if (d.value > 8) warnings.push('官方提示超过 8 秒的片段可靠性明显下降，长镜头建议分段生成再拼接。')
    if (ir.negative)
      warnings.push('Sora 2 没有独立的负向提示词字段，负面要求请改成正向描述（如「画面干净、无变形」）。')
    const lw = langWarning(ir, sora2)
    if (lw) warnings.push(lw)

    return {
      prompt: lines.join('\n'),
      params: ir.mode === 'i2v' && ir.imageUrl ? `input_reference: ${ir.imageUrl}` : undefined,
      tips: [
        '按 Scene / Cinematography / Action / Dialogue / Sound 分块写，不要挤成一整句。',
        '对白写在 Dialogue 块里，短句更容易对上口型与时长。',
        '要跨镜头保持一致角色，用 input_reference 锚定首帧。',
      ],
      warnings,
    }
  },
}

const veo31: VideoPlatform = {
  id: 'veo-31',
  name: 'Veo 3.1',
  vendor: 'Google DeepMind',
  modes: ['t2v', 'i2v'],
  lang: 'en',
  desc: '模块化清单（Subject / Action / Camera / …），时长只接受 4 / 6 / 8 秒',
  adapt(ir) {
    const d = snapDuration(ir.duration, [4, 6, 8], 6)
    const lines: string[] = []
    lines.push(`Subject: ${clean(ir.subject)}.`)
    if (ir.action) lines.push(`Action: ${clean(ir.action)}.`)
    const cam = parts(clean(ir.cameraAngle), moveEn(ir.cameraMove))
    if (cam.length) lines.push(`Camera: ${cam.join(', ')}.`)
    if (ir.environment)
      lines.push(`Environment: ${clean(ir.environment)}${ir.sceneMotion ? `, ${clean(ir.sceneMotion)}` : ''}.`)
    const moodParts = parts(clean(ir.lighting), clean(ir.mood))
    if (moodParts.length) lines.push(`Lighting and mood: ${moodParts.join(', ')}.`)
    if (ir.audio || ir.dialogue) lines.push(`Audio: ${parts(clean(ir.dialogue), clean(ir.audio)).join('. ')}.`)
    const nounNeg = toNounStyle(ir.negative)

    const warnings: string[] = []
    if (d.changed) warnings.push(`Veo 3.1 只支持 4 / 6 / 8 秒，已把 ${ir.duration} 秒吸附到 ${d.value} 秒。`)
    if (ir.negative && toNounStyle(ir.negative) !== clean(ir.negative)) {
      warnings.push('负面词已改写成 Veo 要求的「名词式排除」（去掉了 no / do not 这类指令词）。')
    }
    if (ir.mode === 'i2v' && ir.tailImageUrl && ir.cameraMove && ir.cameraMove !== 'static') {
      warnings.push('同时使用尾帧和明显运镜时，模型容易在两者之间取舍不定，建议先固定其中一个。')
    }
    const lw = langWarning(ir, veo31)
    if (lw) warnings.push(lw)

    return {
      prompt: lines.join('\n'),
      negative: nounNeg || undefined,
      params: [
        `Duration: ${d.value}s`,
        'Resolution: 1080p',
        'FPS: 24',
        ir.ratio ? `Aspect ratio: ${ir.ratio}` : null,
        ir.mode === 'i2v' ? `首帧: ${ir.imageUrl || '（上传首帧）'}` : null,
        ir.mode === 'i2v' && ir.tailImageUrl ? `尾帧: ${ir.tailImageUrl}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
      api: nounNeg ? JSON.stringify({ negativePrompt: nounNeg }, null, 2) : undefined,
      tips: [
        'Veo 吃结构化清单，逐项写比写成一段优美散文有效。',
        '负面词用名词列举（如 crowded background, harsh neon），不要写 no / do not。',
        '需要转场或揭示镜头时，用首尾帧工作流而不是塞进一个提示词。',
      ],
      warnings,
    }
  },
}

const runway: VideoPlatform = {
  id: 'runway-gen45',
  name: 'Runway Gen-4.5',
  vendor: 'Runway',
  modes: ['t2v', 'i2v'],
  lang: 'en',
  desc: '运动优先：先说运镜再说主体，用简单代词，2–10 秒',
  adapt(ir) {
    const d = snapDuration(ir.duration, [2, 3, 4, 5, 6, 7, 8, 9, 10], 5)
    // Runway 要求运镜写在最前面
    const head = moveOf(ir.cameraMove)
      ? moveEn(ir.cameraMove)
      : clean(ir.cameraAngle)
        ? `${clean(ir.cameraAngle)}, camera holds steady.`
        : 'Static shot. The camera holds steady.'
    const body = parts(clean(ir.subject), clean(ir.action))
    const rest = parts(clean(ir.sceneMotion), clean(ir.lighting), clean(ir.environment), clean(ir.style))
    const prompt = [
      head,
      body.length ? `${body.join(', ')}.` : '',
      rest.length ? `${rest.join(', ')}.` : '',
      `${d.value} seconds${ir.ratio ? `, ${ir.ratio}` : ''}${clean(ir.mood) ? `, ${clean(ir.mood)}` : ''}.`,
    ]
      .filter(Boolean)
      .join(' ')

    const warnings: string[] = []
    if (ir.duration && (ir.duration < 2 || ir.duration > 10)) {
      warnings.push(`Runway Gen-4.5 单段是 2–10 秒，已把 ${ir.duration} 秒吸附到 ${d.value} 秒。`)
    }
    if (ir.audio || ir.dialogue) {
      warnings.push('Runway Gen-4.5 不生成原生音频，对白与音效已从提示词中省略（可在后期或 Gen-4 的音频功能里另加）。')
    }
    if (ir.negative) {
      warnings.push('Runway 官方建议用正向表述代替否定清单，负面词未写入，请改写为「画面稳定、细节清晰」这类说法。')
    }
    if (ir.mode === 'i2v' && ir.cameraMove && ir.cameraMove !== 'static' && clean(ir.action)) {
      warnings.push('同时要求复杂运镜 + 复杂主体运动是 Gen-4 最容易翻车的组合，建议一次只强调一个。')
    }
    const lw = langWarning(ir, runway)
    if (lw) warnings.push(lw)

    return {
      prompt,
      params: ir.mode === 'i2v' ? `首帧图：${ir.imageUrl || '（上传）'}；输入图即第一帧，提示词只写运动` : undefined,
      tips: [
        '把运镜写在第一句，然后用简单代词描述主体在做什么。',
        '图生视频是它的强项：输入图承载场景信息，提示词只负责运动。',
        '不要同时给出复杂运镜和复杂主体动作，二选一效果更稳。',
      ],
      warnings,
    }
  },
}

const kling: VideoPlatform = {
  id: 'kling',
  name: '可灵 Kling',
  vendor: '快手',
  modes: ['t2v', 'i2v'],
  lang: 'both',
  desc: '运镜编译成结构化 camera_control；首尾帧与之互斥；时长只接受 5 / 10 秒',
  adapt(ir) {
    const d = snapDuration(ir.duration, [5, 10], 5)
    const cam = moveOf(ir.cameraMove)
    const body = parts(clean(ir.subject), clean(ir.action))
    const rest = parts(
      clean(ir.environment),
      clean(ir.sceneMotion),
      clean(ir.lighting),
      clean(ir.style),
      clean(ir.mood),
    )
    const prompt = [...body, ...rest, cam ? cam.en : ''].filter(Boolean).join('，')

    const kc = cam?.kling
    const api: Record<string, unknown> = {
      model_name: 'kling-v2-5-turbo',
      prompt,
      duration: d.value,
      aspect_ratio: ir.ratio ?? '16:9',
      mode: 'pro',
    }
    if (ir.negative) api.negative_prompt = clean(ir.negative)
    if (ir.audio || ir.dialogue) api.sound = 'on'
    if (ir.mode === 'i2v') {
      if (ir.imageUrl) api.image = ir.imageUrl
      if (ir.tailImageUrl) api.image_tail = ir.tailImageUrl
    }
    if (kc) api.camera_control = kc

    const warnings: string[] = []
    if (d.changed) warnings.push(`可灵的时长档位是 5 / 10 秒，已把 ${ir.duration} 秒吸附到 ${d.value} 秒。`)
    if (ir.mode === 'i2v' && ir.tailImageUrl && kc) {
      warnings.push(
        '可灵的「首尾帧」与「camera_control」互斥（image+image_tail、运动笔刷、camera_control 三选一），已同时输出两者，提交前请二选一。',
      )
    }
    if (ir.imageUrl && ir.tailImageUrl) {
      warnings.push('首尾帧生成仅 kling-v2-5-turbo 的 pro 模式与 v2-6 支持，普通模式会报错。')
    }
    if ((ir.audio || ir.dialogue) && !ir.tailImageUrl) {
      warnings.push('sound=on 仅 V2.6 及后续模型支持，旧版本会被忽略。')
    }

    return {
      prompt,
      params: [
        `时长 ${d.value}s`,
        `比例 ${ir.ratio ?? '16:9'}`,
        '模式 pro',
        ir.mode === 'i2v' ? '图生视频（image = 首帧）' : null,
      ]
        .filter(Boolean)
        .join(' · '),
      api: JSON.stringify(api, null, 2),
      tips: [
        '图生视频时提示词只写「相对静帧发生了什么变化」，不要复述画面内容，否则会和输入图打架。',
        '运动分三层写：主体运动、镜头运动、环境运动，比堆形容词有效。',
        '负面词用 negative_prompt 字段，常见的有：flicker, jitter, warping, morphing, watermark。',
      ],
      warnings,
    }
  },
}

const seedance: VideoPlatform = {
  id: 'seedance',
  name: '即梦 / Seedance',
  vendor: '字节跳动',
  modes: ['t2v', 'i2v'],
  lang: 'zh',
  desc: '点名运镜就能被跟随，物理真实感好，5–15 秒',
  adapt(ir) {
    const d = snapDuration(ir.duration, [5, 10, 15], 5)
    const cam = moveOf(ir.cameraMove)
    const prompt = parts(
      clean(ir.subject),
      clean(ir.action),
      clean(ir.environment),
      cam ? cam.en.replace(/,/g, '，') : '',
      clean(ir.sceneMotion),
      clean(ir.lighting),
      clean(ir.style),
      clean(ir.mood),
    ).join('，')

    const warnings: string[] = []
    if (d.changed) warnings.push(`即梦常用档位是 5 / 10 / 15 秒，已把 ${ir.duration} 秒吸附到 ${d.value} 秒。`)

    return {
      prompt,
      negative: ir.negative || undefined,
      params: [
        `时长 ${d.value}s`,
        ir.ratio ? `比例 ${ir.ratio}` : null,
        ir.mode === 'i2v' ? `首帧：${ir.imageUrl || '（上传）'}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
      tips: [
        '直接点名运镜（缓慢推进、环绕、拉远），它对运镜的跟随度是国产里最好的之一。',
        '动作与舞蹈类场景流畅度突出，适合快节奏短视频。',
        '中文提示词效果很好，不必强行翻译。',
      ],
      warnings,
    }
  },
}

const hailuo: VideoPlatform = {
  id: 'hailuo',
  name: '海螺 Hailuo',
  vendor: 'MiniMax',
  modes: ['t2v', 'i2v'],
  lang: 'zh',
  desc: '中文友好，主体 + 运动 + 镜头三段式',
  adapt(ir) {
    const cam = moveOf(ir.cameraMove)
    const prompt = parts(
      clean(ir.subject),
      clean(ir.action),
      cam ? cam.en.replace(/,/g, '，') : '',
      clean(ir.environment),
      clean(ir.lighting),
      clean(ir.style),
    ).join('，')

    const warnings: string[] = []
    if (ir.audio || ir.dialogue) warnings.push('海螺不生成原生音频，对白与音效已省略。')

    return {
      prompt,
      negative: ir.negative || undefined,
      params: [
        ir.duration ? `时长 ${ir.duration}s` : null,
        ir.ratio ? `比例 ${ir.ratio}` : null,
        ir.mode === 'i2v' ? `首帧：${ir.imageUrl || '（上传）'}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
      tips: ['按「主体 + 动作 + 镜头」三段写，一句话一个动作。', '一次只描述一个主要动作，复合动作会明显降低质量。'],
      warnings,
    }
  },
}

const wanxiang: VideoPlatform = {
  id: 'wan',
  name: '通义万相 / Wan',
  vendor: '阿里',
  modes: ['t2v', 'i2v'],
  lang: 'zh',
  desc: '中文提示词，开源可自部署',
  adapt(ir) {
    const cam = moveOf(ir.cameraMove)
    const prompt = parts(
      clean(ir.subject),
      clean(ir.action),
      clean(ir.environment),
      clean(ir.cameraAngle),
      cam ? cam.en.replace(/,/g, '，') : '',
      clean(ir.lighting),
      clean(ir.style),
    ).join('，')

    const warnings: string[] = []
    if (ir.audio || ir.dialogue) warnings.push('Wan 系列不生成音频，对白与音效已省略。')

    return {
      prompt,
      negative: ir.negative || undefined,
      params: [
        ir.duration ? `时长 ${ir.duration}s` : null,
        ir.ratio ? `比例 ${ir.ratio}` : null,
        ir.mode === 'i2v' ? `首帧：${ir.imageUrl || '（上传）'}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
      tips: ['中文直接写即可，模型对中文语义理解良好。', '开源版本可本地部署，适合需要批量跑或私有化的场景。'],
      warnings,
    }
  },
}

const mjVideo: VideoPlatform = {
  id: 'mj-video',
  name: 'Midjourney Video',
  vendor: 'Midjourney',
  modes: ['t2v', 'i2v'],
  lang: 'en',
  desc: '沿用图像语法，参数放末尾：--motion / --end / --loop',
  adapt(ir) {
    const cam = moveOf(ir.cameraMove)
    const body = parts(
      clean(ir.subject),
      clean(ir.action),
      clean(ir.environment),
      clean(ir.cameraAngle),
      cam ? cam.en : '',
      clean(ir.lighting),
      clean(ir.style),
      clean(ir.mood),
    ).join(', ')

    const flags: string[] = []
    if (ir.ratio) flags.push(`--ar ${ir.ratio}`)
    const ms = ir.motionStrength ?? 0.5
    flags.push(`--motion ${ms >= 0.66 ? 'high' : 'low'}`)
    if (ir.mode === 'i2v' && ir.tailImageUrl) flags.push(`--end ${ir.tailImageUrl}`)
    if (ir.duration && ir.duration > 8) flags.push('--loop')

    const head = ir.mode === 'i2v' && ir.imageUrl ? `${ir.imageUrl} ` : ''

    const warnings: string[] = []
    if (ir.audio || ir.dialogue) warnings.push('Midjourney Video 不生成音频，对白与音效已省略。')
    if (ir.duration && ir.duration > 8) {
      warnings.push('Midjourney 单段约 5 秒，需要更长请用 --loop 或多次延长，已为你加上 --loop。')
    }
    const lw = langWarning(ir, mjVideo)
    if (lw) warnings.push(lw)

    return {
      prompt: `${head}${body} ${flags.join(' ')}`.trim(),
      params: '--video 开启视频生成',
      tips: [
        '参数仍放在提示词末尾，--motion low/high 控制运动幅度。',
        '需要指定结束画面时用 --end 传一张尾帧图。',
        '视频是从图像工作流延伸的，先有一张满意的静帧再动起来效果最好。',
      ],
      warnings,
    }
  },
}

/* ---------------- 注册表 ---------------- */

export const VIDEO_PLATFORMS: VideoPlatform[] = [sora2, veo31, runway, kling, seedance, hailuo, wanxiang, mjVideo]

export const VIDEO_PLATFORM_MAP: Record<string, VideoPlatform> = VIDEO_PLATFORMS.reduce(
  (acc, p) => ({ ...acc, [p.id]: p }),
  {} as Record<string, VideoPlatform>,
)

export function videoPlatformsFor(mode: VideoMode): VideoPlatform[] {
  return VIDEO_PLATFORMS.filter((p) => p.modes.includes(mode))
}

export function adaptVideo(id: string, ir: VideoIR): VideoOutput {
  const p = VIDEO_PLATFORM_MAP[id]
  if (!p) throw new Error(`未知视频平台：${id}`)
  return p.adapt({ ...ir, mode: p.modes.includes(ir.mode) ? ir.mode : p.modes[0] })
}

export function adaptVideoAll(ir: VideoIR): { platform: VideoPlatform; output: VideoOutput }[] {
  return videoPlatformsFor(ir.mode).map((platform) => ({ platform, output: platform.adapt(ir) }))
}

export const VIDEO_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '2.39:1']

const CAMERA_MOVE_KEYS: Record<CameraMove, I18nKey> = {
  static: 'camera.static',
  dolly_in: 'camera.dolly_in',
  dolly_out: 'camera.dolly_out',
  pan_left: 'camera.pan_left',
  pan_right: 'camera.pan_right',
  tilt_up: 'camera.tilt_up',
  tilt_down: 'camera.tilt_down',
  crane_up: 'camera.crane_up',
  crane_down: 'camera.crane_down',
  orbit: 'camera.orbit',
  tracking: 'camera.tracking',
  handheld: 'camera.handheld',
  aerial: 'camera.aerial',
  zoom_in: 'camera.zoom_in',
}

/** 当前界面语言下的运镜展示标签（CAMERA_MOVES 数据与平台编译输出保持原样） */
export function cameraMoveLabel(value: CameraMove): string {
  return translate(getLang(), CAMERA_MOVE_KEYS[value] ?? CAMERA_MOVE_KEYS.static)
}

export const SAMPLE_VIDEO_IR: VideoIR = {
  mode: 't2v',
  subject: '一位穿黑色围裙的日本咖啡师',
  action: '压粉、扣上手柄、按下萃取键，咖啡呈两条琥珀色细流注入白杯',
  environment: '黎明前的小小东京咖啡吧，木质吧台，铜色咖啡机泛着光',
  lighting: '头顶暖色钨丝灯，街面渗进冷蓝光',
  cameraAngle: 'medium shot, 35mm',
  cameraMove: 'dolly_in',
  sceneMotion: '蒸汽缓缓升起',
  style: 'photorealistic',
  mood: '安静克制',
  audio: '机器低鸣，远处城市环境声',
  dialogue: '',
  negative: '画面闪烁, 变形, 水印',
  duration: 6,
  ratio: '16:9',
  motionStrength: 0.5,
}
