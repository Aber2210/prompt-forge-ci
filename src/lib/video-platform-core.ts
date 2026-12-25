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

import { hasCJK, parts } from './platform-utils.ts'

export type VideoMode = 't2v' | 'i2v'

/** 预定义运镜，可映射到可灵的 camera_control 结构化参数 */
export type CameraMove =
  | 'static'
  | 'dolly_in'
  | 'dolly_out'
  | 'pan_left'
  | 'pan_right'
  | 'tilt_up'
  | 'tilt_down'
  | 'crane_up'
  | 'crane_down'
  | 'orbit'
  | 'tracking'
  | 'handheld'
  | 'aerial'
  | 'zoom_in'

interface KlingCamera {
  type?: 'simple' | 'down_back' | 'forward_up' | 'right_turn_forward' | 'left_turn_forward'
  config?: Partial<Record<'horizontal' | 'vertical' | 'pan' | 'tilt' | 'roll' | 'zoom', number>>
}

export const CAMERA_MOVES: { value: CameraMove; label: string; en: string; kling?: KlingCamera }[] = [
  { value: 'static', label: '静止 / 固定机位', en: 'locked-off static camera, no camera movement' },
  { value: 'dolly_in', label: '推进 Dolly in', en: 'slow dolly in', kling: { type: 'simple', config: { zoom: -5 } } },
  { value: 'dolly_out', label: '拉远 Dolly out', en: 'slow dolly out', kling: { type: 'simple', config: { zoom: 5 } } },
  {
    value: 'pan_left',
    label: '左摇 Pan left',
    en: 'slow pan to the left',
    kling: { type: 'simple', config: { pan: -5 } },
  },
  {
    value: 'pan_right',
    label: '右摇 Pan right',
    en: 'slow pan to the right',
    kling: { type: 'simple', config: { pan: 5 } },
  },
  { value: 'tilt_up', label: '上仰 Tilt up', en: 'tilt up', kling: { type: 'simple', config: { tilt: 5 } } },
  { value: 'tilt_down', label: '下俯 Tilt down', en: 'tilt down', kling: { type: 'simple', config: { tilt: -5 } } },
  { value: 'crane_up', label: '升镜 Crane up', en: 'crane up', kling: { type: 'simple', config: { vertical: 5 } } },
  {
    value: 'crane_down',
    label: '降镜 Crane down',
    en: 'crane down',
    kling: { type: 'simple', config: { vertical: -5 } },
  },
  {
    value: 'orbit',
    label: '环绕 Orbit',
    en: 'slow orbit around the subject',
    kling: { type: 'simple', config: { horizontal: 6 } },
  },
  {
    value: 'tracking',
    label: '跟踪 Tracking',
    en: 'tracking shot moving with the subject',
    kling: { type: 'simple', config: { horizontal: 5 } },
  },
  { value: 'handheld', label: '手持 Handheld', en: 'handheld with subtle micro-shake' },
  { value: 'aerial', label: '航拍推进 Aerial', en: 'aerial drone shot pushing forward', kling: { type: 'forward_up' } },
  { value: 'zoom_in', label: '变焦推近 Zoom in', en: 'slow zoom in', kling: { type: 'simple', config: { zoom: -6 } } },
]

const CAMERA_MAP = new Map(CAMERA_MOVES.map((c) => [c.value, c]))

export interface VideoIR {
  mode: VideoMode

  subject: string
  /** 主体动作：一次只写一个主要动作 */
  action?: string
  environment?: string
  style?: string
  lighting?: string
  /** 景别 / 机位，如 close-up、wide shot */
  cameraAngle?: string
  /** 运镜：视频最关键的字段 */
  cameraMove?: CameraMove
  /** 环境自身的运动，如 雨丝、落叶、水波 */
  sceneMotion?: string
  mood?: string
  /** 音效 / 环境音 */
  audio?: string
  /** 对白，如 Founder: It finally made it. */
  dialogue?: string
  negative?: string

  /** 时长（秒），会被吸附到各平台合法值 */
  duration?: number
  ratio?: string

  /* 图生视频 */
  /** 首帧 */
  imageUrl?: string
  /** 尾帧（Veo、可灵 pro 支持） */
  tailImageUrl?: string
  /** 运动强度 0–1 */
  motionStrength?: number
  keepUnchanged?: string
}

export interface VideoOutput {
  prompt: string
  /** 负向提示词（仅部分平台有独立字段） */
  negative?: string
  /** 需要在界面/接口上另设的参数 */
  params?: string
  /** 可直接用于 API 调用的结构化参数（仅部分平台） */
  api?: string
  tips: string[]
  warnings: string[]
}

export interface VideoPlatform {
  id: string
  name: string
  vendor: string
  modes: VideoMode[]
  lang: 'en' | 'zh' | 'both'
  desc: string
  adapt: (ir: VideoIR) => VideoOutput
}

/* ---------------- 工具 ---------------- */

export function langWarning(ir: VideoIR, p: Pick<VideoPlatform, 'lang' | 'name'>): string | null {
  if (p.lang !== 'en') return null
  const all = [ir.subject, ir.action, ir.environment, ir.style, ir.lighting, ir.negative, ir.dialogue]
    .filter(Boolean)
    .join(' ')
  return hasCJK(all) ? `${p.name} 对英文提示词的遵循度更好，当前含中文，建议先译一版。` : null
}

/** 把时长吸附到平台允许的离散值；返回值与请求值不同时给出说明 */
export function snapDuration(
  want: number | undefined,
  allowed: number[],
  fallback: number,
): { value: number; changed: boolean } {
  const w = typeof want === 'number' && want > 0 ? want : fallback
  const best = allowed.reduce((a, b) => (Math.abs(b - w) < Math.abs(a - w) ? b : a))
  return { value: best, changed: best !== w }
}

/** Veo 要求负面词用「名词式排除」，不要 no / do not 这类指令式写法 */
export function toNounStyle(neg?: string): string {
  return parts(neg)
    .flatMap((s) => s.split(/[,，]/))
    .map((s) => s.trim().replace(/^(no|not|don'?t|do not|avoid|without)\s+/i, ''))
    .filter(Boolean)
    .join(', ')
}

export const moveOf = (m?: CameraMove) => (m ? CAMERA_MAP.get(m) : undefined)
export const moveEn = (m?: CameraMove) => moveOf(m)?.en ?? ''
