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

import { hasCJK } from './platform-utils.ts'

export type GenMode = 't2i' | 'i2i'
export type OutputShape = 'tags' | 'natural' | 'instruction'

/** 平台无关的中间描述 */
export interface ImageIR {
  mode: GenMode

  /* 通用语义槽位，全部可选，留空即不参与编译 */
  subject: string
  action?: string
  environment?: string
  style?: string
  lighting?: string
  camera?: string
  color?: string
  mood?: string
  quality?: string
  /** 图中需要出现的精确文字（海报、招牌、UI 文案） */
  textOnImage?: string
  negative?: string

  /** 宽高比，如 16:9 */
  ratio?: string
  /** 主体强调强度 0.5–2.0，1 为不加权重 */
  emphasis?: number

  /* 图生图 */
  /** 参考图 URL 或占位说明 */
  imageUrl?: string
  /** 重绘强度 0–1：越小越接近原图 */
  strength?: number
  /** 编辑指令：想把原图改成什么样 */
  editInstruction?: string
  /** 必须保持不变的部分 */
  keepUnchanged?: string
}

export interface AdaptedOutput {
  /** 主提示词（粘贴到平台的输入框） */
  prompt: string
  /** 负向提示词（仅部分平台有独立字段） */
  negative?: string
  /** 需要在界面上另外设置的参数，纯文本说明 */
  params?: string
  /** 该平台的使用要点 */
  tips: string[]
  /** 本次转换中降级处理或需要留意的地方 */
  warnings: string[]
}

export interface Platform {
  id: string
  name: string
  vendor: string
  modes: GenMode[]
  shape: OutputShape
  /** 该平台提示词最有效的语言 */
  lang: 'en' | 'zh' | 'both'
  desc: string
  adapt: (ir: ImageIR) => AdaptedOutput
}

/* ---------------- 小工具 ---------------- */

export const joinTags = (xs: string[]) => xs.join(', ')

/** 英文优先的平台遇到中文输入时给出提醒 */
export function langWarning(ir: ImageIR, p: Pick<Platform, 'lang' | 'name'>): string | null {
  if (p.lang === 'both' || p.lang === 'zh') return null
  const all = [
    ir.subject,
    ir.action,
    ir.environment,
    ir.style,
    ir.lighting,
    ir.camera,
    ir.color,
    ir.mood,
    ir.quality,
    ir.negative,
    ir.editInstruction,
  ]
    .filter(Boolean)
    .join(' ')
  return hasCJK(all) ? `${p.name} 对英文提示词的遵循度明显更好，当前含中文，建议先译一版再粘贴。` : null
}

/** 0–1 的重绘强度映射到 Midjourney 的 --iw（官方区间 0–3，常用 0.5–2） */
export const toImageWeight = (strength?: number) => {
  const s = typeof strength === 'number' ? Math.min(1, Math.max(0, strength)) : 0.5
  return Math.round((0.5 + s * 1.5) * 10) / 10
}

/** 0–1 的重绘强度映射到 SD 系的 denoising strength（0.4–0.6 是重绘保构图的甜区） */
export const toDenoise = (strength?: number) => {
  const s = typeof strength === 'number' ? Math.min(1, Math.max(0, strength)) : 0.5
  return Math.round((0.25 + s * 0.5) * 100) / 100
}

/** SDXL 常用分辨率（保持总像素在 1MP 左右，避免出双头双身） */
export const SDXL_SIZES: Record<string, string> = {
  '1:1': '1024x1024',
  '16:9': '1344x768',
  '9:16': '768x1344',
  '4:3': '1152x896',
  '3:4': '896x1152',
  '3:2': '1216x832',
  '2:3': '832x1216',
  '21:9': '1536x640',
  '9:21': '640x1536',
}

export const UNIVERSAL_NEGATIVE =
  'lowres, bad anatomy, bad hands, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, jpeg artifacts, signature, watermark, username, blurry'
