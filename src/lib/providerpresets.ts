/**
 * Provider 预设：把"空白端点"变成可选模板。
 *
 * 重要：预设只填配置，不代表服务已就绪。
 * ComfyUI 与云厂商的原生 API 都不是本项目的生成契约，必须各自有桥接/代理；
 * `requiresBridge` 与 `bridgeHint` 会直接显示在配置界面上，避免误解为开箱即用。
 */

import type { GenerationKind, StudioProvider } from './generation.ts'
import { getLang, translate, type I18nKey } from './i18n.ts'

export interface ProviderPreset {
  id: string
  name: string
  description: string
  endpoint: string
  healthUrl?: string
  capabilities: GenerationKind[]
  requiresBridge: boolean
  bridgeHint?: string
  tokenLabel?: string
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'comfyui',
    name: 'ComfyUI（本地）',
    description: '本地跑图/视频工作流，需要桥接进程把工作流包装成本契约。',
    endpoint: 'http://127.0.0.1:8189/promptforge/generate',
    healthUrl: 'http://127.0.0.1:8189/health',
    capabilities: ['keyframe', 'clip'],
    requiresBridge: true,
    bridgeHint: '原生 /prompt 接口不是本契约；需启用 promptforge-comfyui 桥接，并允许 CORS 与 idempotency-key 头。',
    tokenLabel: '桥接令牌（桥接启动日志中的值，必填）',
  },
  {
    id: 'cloud',
    name: '云厂商（Kling / Runway / Veo）',
    description: '通过自建代理调用，厂商密钥留在服务端。',
    endpoint: 'https://your-proxy.example.com/generate',
    capabilities: ['keyframe', 'clip'],
    requiresBridge: true,
    bridgeHint: '浏览器不能直连厂商；需部署代理并填代理地址，由代理负责鉴权、提交与轮询。',
    tokenLabel: '代理访问令牌',
  },
  {
    id: 'cloud-images',
    name: '云端图像代理（OpenAI 兼容）',
    description: '经本地代理调用 OpenAI 兼容 /images/generations 生成关键帧；上游密钥只保存在代理进程环境变量。',
    endpoint: 'http://127.0.0.1:8190/promptforge/generate',
    healthUrl: 'http://127.0.0.1:8190/health',
    capabilities: ['keyframe'],
    requiresBridge: true,
    bridgeHint:
      '原生 /images/generations 不是本契约；需运行 npm run bridge:cloud-images 并配置 PF_CLOUD_API_KEY / PF_TOKEN（仅支持关键帧，不支持片段）。',
    tokenLabel: '桥接令牌（PF_TOKEN，启动日志中的值，必填）',
  },
  {
    id: 'cloud-video',
    name: '云端视频代理（OpenAI 兼容）',
    description: '经本地代理调用 OpenAI 兼容 /videos 异步生成片段；上游密钥只保存在代理进程环境变量。',
    endpoint: 'http://127.0.0.1:8191/promptforge/generate',
    healthUrl: 'http://127.0.0.1:8191/health',
    capabilities: ['clip'],
    requiresBridge: true,
    bridgeHint:
      '原生 /videos 不是本契约；需运行 npm run bridge:cloud-video 并配置 PF_CLOUD_VIDEO_API_KEY / PF_TOKEN（仅支持片段，不支持关键帧）。',
    tokenLabel: '桥接令牌（PF_TOKEN，启动日志中的值，必填）',
  },
  {
    id: 'custom',
    name: '自定义 HTTP',
    description: '任何实现生成契约的服务。',
    endpoint: '',
    capabilities: ['keyframe', 'clip'],
    requiresBridge: false,
  },
]

export function presetById(id?: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id)
}

const PRESET_TEXT_KEYS: Record<string, { description: I18nKey; bridgeHint?: I18nKey; tokenLabel?: I18nKey }> = {
  comfyui: {
    description: 'providerPresets.comfyui.description',
    bridgeHint: 'providerPresets.comfyui.bridgeHint',
    tokenLabel: 'providerPresets.comfyui.tokenLabel',
  },
  cloud: {
    description: 'providerPresets.cloud.description',
    bridgeHint: 'providerPresets.cloud.bridgeHint',
    tokenLabel: 'providerPresets.cloud.tokenLabel',
  },
  'cloud-images': {
    description: 'providerPresets.cloudImages.description',
    bridgeHint: 'providerPresets.cloudImages.bridgeHint',
    tokenLabel: 'providerPresets.cloudImages.tokenLabel',
  },
  'cloud-video': {
    description: 'providerPresets.cloudVideo.description',
    bridgeHint: 'providerPresets.cloudVideo.bridgeHint',
    tokenLabel: 'providerPresets.cloudVideo.tokenLabel',
  },
  custom: { description: 'providerPresets.custom.description' },
}

const presetText = (id: string | undefined, field: 'description' | 'bridgeHint' | 'tokenLabel') => {
  const key = id ? PRESET_TEXT_KEYS[id]?.[field] : undefined
  if (key) return translate(getLang(), key)
  return presetById(id)?.[field]
}

/** 当前界面语言下的预设说明（PROVIDER_PRESETS.description 保留原始中文数据） */
export function presetDescription(id?: string): string {
  return presetText(id, 'description') ?? ''
}

/** 当前界面语言下的桥接提示；无桥接提示/未知预设返回 undefined */
export function presetBridgeHint(id?: string): string | undefined {
  return presetText(id, 'bridgeHint')
}

/** 当前界面语言下的令牌字段标签；无标签/未知预设返回 undefined */
export function presetTokenLabel(id?: string): string | undefined {
  return presetText(id, 'tokenLabel')
}

export function providerFromPreset(id: string): StudioProvider {
  const preset = presetById(id) ?? PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1]
  return {
    id: `prov_${crypto.randomUUID().slice(0, 8)}`,
    name: preset.name,
    endpoint: preset.endpoint,
    healthUrl: preset.healthUrl,
    timeoutMs: 120_000,
    capabilities: [...preset.capabilities],
    preset: preset.id,
  }
}
