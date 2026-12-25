import { createElement } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LANG_KEY, setLang, translate } from '../src/lib/i18n.ts'
import { en, zh, type I18nKey } from '../src/lib/i18n-dict.ts'
import { PARAM_HINTS, PROMPT_TYPES, paramHint, promptTypeLabel } from '../src/lib/prompt-meta.ts'
import { typeLabel } from '../src/lib/search-query.ts'
import { STATUS_LABEL, batchStatusLabel, planBatchEdit, type BatchEditForm } from '../src/lib/batch.ts'
import { CAMERA_MOVES, cameraMoveLabel } from '../src/lib/video-platforms.ts'
import { PROVIDER_PRESETS, presetBridgeHint, presetDescription, presetTokenLabel } from '../src/lib/providerpresets.ts'
import { validateProviders } from '../src/lib/providers.ts'
import type { Prompt } from '../src/lib/types.ts'
import type { StudioProvider } from '../src/lib/generation.ts'
import { db } from '../src/lib/db.ts'
import { StatsView } from '../src/components/StatsView.tsx'
import { ProviderDialog } from '../src/components/studio/ProviderDialog.tsx'

afterEach(() => {
  setLang('zh')
  localStorage.removeItem(LANG_KEY)
  document.documentElement.lang = ''
})

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.settings.clear()
})

const PHASE6_PREFIXES = [
  'types.',
  'paramHints.',
  'camera.',
  'batchPreview.',
  'providerPresets.',
  'providerErrors.',
] as const
const PHASE6_KEY_COUNT = 65 as const

function phase6Keys(): I18nKey[] {
  const keys = Object.keys(zh) as I18nKey[]
  return keys.filter((k) => PHASE6_PREFIXES.some((p) => k.startsWith(p)))
}

const NOW = 1_700_000_000_000

function makePrompt(over: Partial<Prompt> = {}): Prompt {
  return {
    id: 'pm_i18n6',
    title: '示例条目',
    content: '正文内容',
    type: 'text',
    tags: [],
    groupId: null,
    sourceId: null,
    variables: [],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    contentHash: 'h',
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  }
}

function makeProvider(over: Partial<StudioProvider> = {}): StudioProvider {
  return {
    id: 'prov_1',
    name: '本地桥接',
    endpoint: 'http://127.0.0.1:8188/generate',
    timeoutMs: 120_000,
    capabilities: ['keyframe'],
    ...over,
  }
}

const EMPTY_BATCH_FORM: BatchEditForm = {
  status: { mode: 'keep' },
  favorite: { mode: 'keep' },
  pinned: { mode: 'keep' },
  type: { mode: 'keep' },
  model: { mode: 'keep' },
  groupId: { mode: 'keep' },
  tagsAdd: [],
  tagsRemove: [],
}

describe('i18n 阶段 6 字典与纯函数', () => {
  it('阶段 6 各分组均有 zh/en 成对且非空', () => {
    const keys = phase6Keys()
    expect(keys.length).toBe(PHASE6_KEY_COUNT)
    for (const prefix of PHASE6_PREFIXES) {
      expect(
        keys.some((k) => k.startsWith(prefix)),
        prefix,
      ).toBe(true)
    }
    for (const key of keys) {
      expect(typeof zh[key], `zh:${key}`).toBe('string')
      expect(zh[key].trim().length, `zh:${key}`).toBeGreaterThan(0)
      expect(typeof en[key], `en:${key}`).toBe('string')
      expect(en[key].trim().length, `en:${key}`).toBeGreaterThan(0)
    }
  })

  it('关键中文文案与旧数据逐字一致，插值在 zh/en 下正常替换', () => {
    for (const tp of PROMPT_TYPES) {
      expect(zh[`types.${tp.value}` as I18nKey]).toBe(tp.label)
    }
    expect(zh['paramHints.image']).toBe('steps / cfg / size / seed')
    expect(zh['camera.static']).toBe('静止 / 固定机位')
    expect(zh['camera.zoom_in']).toBe('变焦推近 Zoom in')
    expect(zh['batchPreview.label.groupId']).toBe('分组')
    expect(zh['batchPreview.status.trashed']).toBe('回收站')
    expect(zh['batchPreview.detail.clear']).toBe('（清空）')
    expect(zh['batchPreview.detail.ungrouped']).toBe('未分组')
    expect(zh['providerPresets.comfyui.description']).toBe('本地跑图/视频工作流，需要桥接进程把工作流包装成本契约。')
    expect(zh['providerPresets.cloudImages.bridgeHint']).toBe(
      '原生 /images/generations 不是本契约；需运行 npm run bridge:cloud-images 并配置 PF_CLOUD_API_KEY / PF_TOKEN（仅支持关键帧，不支持片段）。',
    )
    expect(zh['providerErrors.endpointHttp']).toBe('服务「{name}」的端点必须是 http(s)')

    expect(translate('zh', 'providerErrors.tooMany', { max: 12 })).toBe('最多配置 12 个服务')
    expect(translate('en', 'providerErrors.tooMany', { max: 12 })).toBe('At most 12 services allowed')
    expect(translate('zh', 'providerErrors.placeholderEndpoint', { name: '本地桥接' })).toBe(
      '服务「本地桥接」仍是占位地址，请填写真实代理地址',
    )
    expect(translate('en', 'providerErrors.placeholderEndpoint', { name: 'Local Bridge' })).toBe(
      'Service "Local Bridge" still uses a placeholder address; enter your real proxy URL',
    )
  })

  it('Prompt 类型/参数提示/运镜/批量预览随语言切换，查询 typeLabel 保持中文兼容', () => {
    setLang('zh')
    for (const tp of PROMPT_TYPES) {
      expect(promptTypeLabel(tp.value)).toBe(tp.label)
      expect(promptTypeLabel(tp.value)).toBe(translate('zh', `types.${tp.value}` as I18nKey))
    }
    expect(paramHint('text')).toBeUndefined()
    expect(paramHint('chat')).toBeUndefined()
    expect(paramHint('image')).toBe(PARAM_HINTS.image)
    expect(paramHint('agent')).toBe(PARAM_HINTS.agent)

    for (const c of CAMERA_MOVES) expect(cameraMoveLabel(c.value)).toBe(c.label)
    expect(batchStatusLabel('archived')).toBe('归档')

    const form: BatchEditForm = {
      ...EMPTY_BATCH_FORM,
      status: { mode: 'set', value: 'archived' },
      favorite: { mode: 'set', value: 1 },
      pinned: { mode: 'set', value: 0 },
      type: { mode: 'set', value: 'image' },
      model: { mode: 'clear' },
      groupId: { mode: 'set', value: null },
      tagsAdd: ['a'],
    }
    const zhPreview = planBatchEdit(form, { typeLabel: promptTypeLabel })
    expect(zhPreview.ops.map((op) => (op.kind === 'field' ? [op.label, op.detail] : [op.kind]))).toEqual([
      ['状态', '归档'],
      ['收藏', '设为收藏'],
      ['置顶', '取消置顶'],
      ['类型', '图像'],
      ['模型', '（清空）'],
      ['分组', '未分组'],
      ['tagsAdd'],
    ])

    setLang('en')
    expect(promptTypeLabel('text')).toBe('Text')
    expect(promptTypeLabel('image')).toBe('Image')
    expect(promptTypeLabel('agent')).toBe('Agent')
    expect(paramHint('video')).toBe('duration / aspect / fps / motion')
    expect(cameraMoveLabel('static')).toBe('Static / locked-off')
    expect(cameraMoveLabel('dolly_in')).toBe('Dolly in')
    expect(cameraMoveLabel('zoom_in')).toBe('Zoom in')
    expect(batchStatusLabel('active')).toBe('Active')
    expect(batchStatusLabel('trashed')).toBe('Trash')
    const enPreview = planBatchEdit(
      { ...form, model: { mode: 'set', value: 'my-model-中文' } },
      { typeLabel: promptTypeLabel },
    )
    expect(enPreview.ops.map((op) => (op.kind === 'field' ? [op.label, op.detail] : [op.kind]))).toEqual([
      ['Status', 'Archived'],
      ['Favorite', 'Set favorite'],
      ['Pinned', 'Unpin'],
      ['Type', 'Image'],
      ['Model', 'my-model-中文'],
      ['Group', 'Ungrouped'],
      ['tagsAdd'],
    ])
    // 原始数据常量与查询解析保持中文兼容；仅界面展示走翻译函数
    expect(STATUS_LABEL.archived).toBe('归档')
    expect(typeLabel('image')).toBe('图像')
    expect(promptTypeLabel('image')).toBe('Image')
  })

  it('Provider 预设展示文案与 validateProviders 校验错误随语言切换', () => {
    setLang('zh')
    for (const preset of PROVIDER_PRESETS) {
      expect(presetDescription(preset.id)).toBe(preset.description)
      if (preset.bridgeHint) expect(presetBridgeHint(preset.id)).toBe(preset.bridgeHint)
      else expect(presetBridgeHint(preset.id)).toBeUndefined()
      if (preset.tokenLabel) expect(presetTokenLabel(preset.id)).toBe(preset.tokenLabel)
      else expect(presetTokenLabel(preset.id)).toBeUndefined()
    }
    expect(presetDescription('unknown')).toBe('')

    expect(validateProviders([])).toBe('至少配置一个生成服务')
    expect(validateProviders(Array.from({ length: 13 }, () => makeProvider()))).toBe('最多配置 12 个服务')
    expect(validateProviders([makeProvider({ id: '' })])).toBe('服务缺少 id')
    expect(validateProviders([makeProvider(), makeProvider()])).toBe('服务 id 重复')
    expect(validateProviders([makeProvider({ name: '  ' })])).toBe('服务名称不能为空')
    expect(validateProviders([makeProvider({ endpoint: 'ftp://127.0.0.1/generate' })])).toBe(
      '服务「本地桥接」的端点必须是 http(s)',
    )
    expect(validateProviders([makeProvider({ healthUrl: 'ftp://127.0.0.1/health' })])).toBe(
      '服务「本地桥接」的健康检查地址必须是 http(s)',
    )
    expect(validateProviders([makeProvider({ endpoint: 'https://your-proxy.example.com/generate' })])).toBe(
      '服务「本地桥接」仍是占位地址，请填写真实代理地址',
    )
    expect(validateProviders([makeProvider({ capabilities: [] })])).toBe('服务「本地桥接」至少要支持一种生成类型')
    expect(validateProviders([makeProvider()])).toBe('')

    setLang('en')
    expect(presetDescription('comfyui')).toBe(en['providerPresets.comfyui.description'])
    expect(presetBridgeHint('cloud')).toBe(en['providerPresets.cloud.bridgeHint'])
    expect(presetTokenLabel('cloud-images')).toBe(en['providerPresets.cloudImages.tokenLabel'])
    expect(presetTokenLabel('cloud-video')).toBe(en['providerPresets.cloudVideo.tokenLabel'])
    expect(presetDescription('cloud-video')).toBe(en['providerPresets.cloudVideo.description'])
    expect(presetBridgeHint('cloud-video')).toBe(en['providerPresets.cloudVideo.bridgeHint'])
    expect(presetDescription('custom')).toBe(en['providerPresets.custom.description'])
    expect(presetBridgeHint('custom')).toBeUndefined()

    expect(validateProviders([])).toBe('Configure at least one generation service')
    expect(validateProviders([makeProvider({ endpoint: 'ftp://127.0.0.1/generate' })])).toBe(
      'Service "本地桥接" endpoint must be an http(s) URL',
    )
    expect(validateProviders([makeProvider({ capabilities: [] })])).toBe(
      'Service "本地桥接" must support at least one generation type',
    )
    expect(validateProviders([makeProvider()])).toBe('')
  })
})

describe('阶段 6 组件中英文切换', () => {
  it('StatsView：类型分布标签随语言切换即时更新', () => {
    render(
      createElement(StatsView, {
        prompts: [
          makePrompt({ id: 'p1', title: '甲', type: 'text' }),
          makePrompt({ id: 'p2', title: '乙', type: 'image' }),
        ],
        groups: [],
        sources: [],
      }),
    )
    expect(screen.getAllByText('文本').length).toBeGreaterThan(0)
    expect(screen.getAllByText('图像').length).toBeGreaterThan(0)

    act(() => {
      setLang('en')
    })
    expect(screen.getAllByText('Text').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Image').length).toBeGreaterThan(0)
    expect(screen.queryByText('文本')).toBeNull()

    act(() => {
      setLang('zh')
    })
    expect(screen.getAllByText('文本').length).toBeGreaterThan(0)
  })

  it('ProviderDialog：预设说明 / 桥接提示 / 令牌占位符随语言切换即时更新', async () => {
    await db.settings.put({
      key: 'studio:providers',
      value: {
        version: 1,
        providers: [
          {
            id: 'prov_comfy',
            name: 'ComfyUI（本地）',
            endpoint: 'http://127.0.0.1:8189/promptforge/generate',
            healthUrl: 'http://127.0.0.1:8189/health',
            timeoutMs: 120_000,
            capabilities: ['keyframe', 'clip'],
            preset: 'comfyui',
          },
        ],
      },
    })
    render(createElement(ProviderDialog, { open: true, onClose: () => {} }))
    await waitFor(() => expect(screen.getByText(zh['providerPresets.comfyui.description'])).toBeTruthy())
    expect(screen.getByText(zh['providerPresets.comfyui.bridgeHint'])).toBeTruthy()
    expect(screen.getByPlaceholderText(zh['providerPresets.comfyui.tokenLabel'])).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText(en['providerPresets.comfyui.description'])).toBeTruthy()
    expect(screen.getByText(en['providerPresets.comfyui.bridgeHint'])).toBeTruthy()
    expect(screen.getByPlaceholderText(en['providerPresets.comfyui.tokenLabel'])).toBeTruthy()

    act(() => {
      setLang('zh')
    })
    expect(screen.getByText(zh['providerPresets.comfyui.description'])).toBeTruthy()
  })
})
