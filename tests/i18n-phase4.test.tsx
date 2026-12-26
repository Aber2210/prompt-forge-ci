import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LANG_KEY, setLang, translate } from '../src/lib/i18n.ts'
import { en, zh, type I18nKey } from '../src/lib/i18n-dict.ts'
import { db } from '../src/lib/db.ts'
import { useUI } from '../src/store.ts'
import { StudioOutputNotes } from '../src/components/StudioOutputNotes.tsx'
import { StudioOutputPanel } from '../src/components/StudioPanels.tsx'
import { ProviderDialog } from '../src/components/studio/ProviderDialog.tsx'
import { ProjectList } from '../src/components/studio/ProjectList.tsx'

/** 每个用例后复位：存储由 tests/setup.ts 统一清空，这里保证语言回到默认中文、DOM lang 复原 */
afterEach(() => {
  setLang('zh')
  localStorage.removeItem(LANG_KEY)
  document.documentElement.lang = ''
})

beforeEach(async () => {
  useUI.setState({ view: { kind: 'all' } })
  if (!db.isOpen()) await db.open()
  await db.settings.clear()
  await db.projects.clear()
  await db.shots.clear()
})

const PHASE4_PREFIXES = ['studioNotes.', 'studioPanels.', 'platformStudio.', 'videoStudio.', 'studio.'] as const

function phase4Keys(): I18nKey[] {
  const keys = Object.keys(zh) as I18nKey[]
  return keys.filter((k) => PHASE4_PREFIXES.some((p) => k.startsWith(p)))
}

describe('i18n 阶段 4 字典', () => {
  it('阶段 4 各分组均有 zh/en 成对且非空', () => {
    const keys = phase4Keys()
    expect(keys.length).toBe(402) // 阶段 4 396 + C2 桌面流式下载 6（studio.shot.asset.download*）
    for (const prefix of PHASE4_PREFIXES) {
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

  it('关键中文文案与迁移前逐字一致（含标点/空格/全角括号/换行折叠）', () => {
    expect(zh['studioNotes.warningsTitle']).toBe('需要留意')
    expect(zh['studioNotes.tipsTitle']).toBe('{platform} 使用要点')
    expect(zh['studioPanels.output.api']).toBe('API 参数（可直接用在请求体里）')
    expect(zh['studioPanels.toolbar.compareAll']).toBe('对比全部')
    expect(zh['platformStudio.platformOption']).toBe('{name}（{shape}）')
    expect(zh['platformStudio.hint.strength']).toBe(
      '越小越像原图。SD 系会换算成 denoising strength，Midjourney 换算成 --iw。',
    )
    expect(zh['videoStudio.hint.duration']).toBe('各平台档位不同（Veo 4/6/8、可灵 5/10），不合法会自动吸附并提醒。')
    expect(zh['videoStudio.placeholder.tailImageUrl']).toBe('https://…（可选）')
    expect(zh['studio.project.desc']).toBe(
      '长视频按镜头拆解：先定故事与一致性锚点，再逐镜写提示词、出关键帧与片段，最后装配。 这里只保存计划与状态，生成交给外部模型。',
    )
    expect(zh['studio.provider.desktopWarnBeforeCode']).toBe('本地 ComfyUI 预设仅源码/开发模式可用：请在源码目录运行 ')
    expect(zh['studio.plan.editWarn']).toBe('修改结构会重置进度；已生成的资产保留。')
    expect(zh['studio.llm.key.sessionNew']).toBe('sk-…（仅保留在当前会话内存，不落盘）')
    expect(zh['studio.llm.note.session']).toContain('仅保留在当前页面会话内存')
    expect(zh['studio.shot.promptPlaceholder']).toBe('该镜头的提示词，可含 {{变量}}')
    expect(zh['studio.batch.planPrefix']).toBe('计划：关键帧 ')
    expect(zh['studio.workspace.budget']).toBe('预算（$，空 = 不限）')
    expect(zh['studio.workspace.unfilledVisual']).toBe('（未填写画面）')
    expect(zh['studio.versions.empty']).toBe(
      '还没有版本。编辑项目或分镜时会自动记录（30 秒内合并），也可以点右上角手动保存。',
    )
    expect(zh['studio.adapter.importedToast']).toBe('已载入到「主体」字段，可再拆分到其他槽位')
  })

  it('插值在 zh/en 下均正常替换（含全角括号与 {{变量}} 原样输出）', () => {
    expect(translate('zh', 'studioNotes.tipsTitle', { platform: 'Midjourney' })).toBe('Midjourney 使用要点')
    expect(translate('en', 'studioNotes.tipsTitle', { platform: 'Midjourney' })).toBe('Tips for Midjourney')
    expect(translate('zh', 'platformStudio.platformOption', { name: 'Midjourney', shape: '标签串' })).toBe(
      'Midjourney（标签串）',
    )
    expect(translate('en', 'platformStudio.platformOption', { name: 'Midjourney', shape: 'Tag string' })).toBe(
      'Midjourney (Tag string)',
    )
    expect(translate('zh', 'studio.project.shotCount', { count: 3 })).toBe('3 镜')
    expect(translate('en', 'studio.project.shotCount', { count: 3 })).toBe('3 shots')
    expect(translate('zh', 'studio.workspace.summary', { shots: 2, total: 10, target: 30 })).toBe(
      '2 镜 · 10s / 目标 30s',
    )
    expect(translate('en', 'studio.workspace.summary', { shots: 2, total: 10, target: 30 })).toBe(
      '2 shots · 10s / target 30s',
    )
    expect(translate('zh', 'studio.plan.resultSummary', { ok: 2, failed: 1, skipped: 0 })).toBe(
      '成功 2 · 失败 1 · 跳过 0',
    )
    expect(translate('zh', 'studio.llm.generatedToast', { shots: 2, warnings: '（1 条提示）' })).toBe(
      '已生成 2 个分镜候选（1 条提示），请预览后确认写入',
    )
    expect(translate('zh', 'studio.shot.promptPlaceholder')).toBe('该镜头的提示词，可含 {{变量}}')
  })
})

describe('阶段 4 组件中英文切换', () => {
  it('StudioOutputNotes：警告标题与平台使用要点随语言切换', () => {
    render(<StudioOutputNotes platformName="Midjourney" warnings={['缺少 --ar']} tips={['保持描述简洁']} />)
    expect(screen.getByText('需要留意')).toBeTruthy()
    expect(screen.getByText('Midjourney 使用要点')).toBeTruthy()
    expect(screen.getByText('· 缺少 --ar')).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Things to note')).toBeTruthy()
    expect(screen.getByText('Tips for Midjourney')).toBeTruthy()

    act(() => {
      setLang('zh')
    })
    expect(screen.getByText('需要留意')).toBeTruthy()
  })

  it('StudioOutputPanel：输出卡片标题/语言徽标/存入按钮随语言切换', () => {
    render(
      <StudioOutputPanel
        platform={{ name: 'Midjourney', lang: 'en', desc: 'V6' }}
        badges={['标签串']}
        output={{
          prompt: '一只猫',
          negative: '模糊',
          params: '--ar 16:9',
          api: '{"a":1}',
          warnings: [],
          tips: ['提示'],
        }}
        copied={null}
        onCopy={() => {}}
        onSave={() => {}}
      />,
    )
    expect(screen.getByText('存入提示词库')).toBeTruthy()
    expect(screen.getByText('提示词')).toBeTruthy()
    expect(screen.getByText('负向提示词')).toBeTruthy()
    expect(screen.getByText('生成参数')).toBeTruthy()
    expect(screen.getByText('API 参数（可直接用在请求体里）')).toBeTruthy()
    expect(screen.getByText('英文优先')).toBeTruthy()
    expect(screen.getByText('Midjourney 使用要点')).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Save to prompt library')).toBeTruthy()
    expect(screen.getByText('Prompt')).toBeTruthy()
    expect(screen.getByText('Negative prompt')).toBeTruthy()
    expect(screen.getByText('Generation parameters')).toBeTruthy()
    expect(screen.getByText('API parameters (ready for the request body)')).toBeTruthy()
    expect(screen.getByText('English-first')).toBeTruthy()
    expect(screen.getByText('Tips for Midjourney')).toBeTruthy()
  })

  it('ProviderDialog：标题/空态/预设入口/底部说明随语言切换', async () => {
    render(<ProviderDialog open onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText('生成服务')).toBeTruthy())
    expect(screen.getByText('还没有服务。添加一个支持关键帧/片段的 HTTP 端点即可开始。')).toBeTruthy()
    expect(screen.getByText('从预设添加…')).toBeTruthy()
    expect(screen.getByText('自定义')).toBeTruthy()
    expect(screen.getByText(/列表顺序即优先级/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Generation services')).toBeTruthy()
    expect(
      screen.getByText('No services yet. Add an HTTP endpoint that supports keyframes/clips to get started.'),
    ).toBeTruthy()
    expect(screen.getByText('Add from preset…')).toBeTruthy()
    expect(screen.getByText('Custom')).toBeTruthy()
    expect(screen.getByText(/List order is priority/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('ProjectList：视频工作室标题/描述/空态/新建与删除入口随语言切换', async () => {
    render(<ProjectList />)
    await waitFor(() => expect(screen.getByText('视频工作室')).toBeTruthy())
    expect(screen.getByText('新建项目')).toBeTruthy()
    expect(screen.getByText('生成服务')).toBeTruthy()
    expect(screen.getByText('还没有视频项目')).toBeTruthy()
    expect(screen.getByText('新建第一个项目')).toBeTruthy()
    expect(
      screen.getByText(
        '长视频按镜头拆解：先定故事与一致性锚点，再逐镜写提示词、出关键帧与片段，最后装配。 这里只保存计划与状态，生成交给外部模型。',
      ),
    ).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Video studio')).toBeTruthy()
    expect(screen.getByText('New project')).toBeTruthy()
    expect(screen.getByText('Generation services')).toBeTruthy()
    expect(screen.getByText('No video projects yet')).toBeTruthy()
    expect(screen.getByText('Create your first project')).toBeTruthy()
    expect(
      screen.getByText(
        'Break long videos down shot by shot: define the story and consistency anchors first, then write prompts and generate keyframes and clips for each shot, and assemble at the end. Only plans and state are kept here; generation is handled by external models.',
      ),
    ).toBeTruthy()
  })
})
