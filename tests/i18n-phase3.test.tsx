import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { LANG_KEY, setLang, translate } from '../src/lib/i18n.ts'
import { en, zh, type I18nKey } from '../src/lib/i18n-dict.ts'
import { StatsView } from '../src/components/StatsView.tsx'
import { TagManagerDialog } from '../src/components/TagManagerDialog.tsx'
import { ParamsEditor } from '../src/components/editor/ParamsEditor.tsx'
import { AgentPipelineEditor } from '../src/components/PipelineEditor.tsx'
import type { Prompt, Tag } from '../src/lib/types.ts'

/** 每个用例后复位：存储由 tests/setup.ts 统一清空，这里保证语言回到默认中文、DOM lang 复原 */
afterEach(() => {
  setLang('zh')
  localStorage.removeItem(LANG_KEY)
  document.documentElement.lang = ''
})

const PHASE3_PREFIXES = ['batch.', 'editor.', 'list.', 'run.', 'stats.', 'dialogs.', 'ui.'] as const

function phase3Keys(): I18nKey[] {
  const keys = Object.keys(zh) as I18nKey[]
  return keys.filter((k) => PHASE3_PREFIXES.some((p) => k.startsWith(p)))
}

const NOW = 1_700_000_000_000

function makePrompt(): Prompt {
  return {
    id: 'pm_i18n3',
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
  }
}

function makeTag(id: string, name: string): Tag {
  return { id, name, color: '#6366f1', createdAt: NOW }
}

describe('i18n 阶段 3 字典', () => {
  it('阶段 3 各分组均有 zh/en 成对且非空', () => {
    const keys = phase3Keys()
    expect(keys.length).toBeGreaterThanOrEqual(250)
    for (const prefix of PHASE3_PREFIXES) {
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

  it('关键中文文案与迁移前逐字一致（含标点/空格/全角括号）', () => {
    expect(zh['batch.addTagPrompt']).toBe('输入要追加的标签（多个用逗号分隔）')
    expect(zh['batch.title']).toBe('批量编辑（{count} 条）')
    expect(zh['batch.previewEmpty']).toBe('未选择任何修改——每项都是「不修改」时不会写库。')
    expect(zh['editor.drawerLabel']).toBe('编辑提示词')
    expect(zh['editor.contentPlaceholder']).toBe('在这里写提示词正文…  使用 {{变量}} 占位')
    expect(zh['editor.detectedVarsFilledHint']).toBe('（已填写，复制时用「变量」标签页的渲染结果）')
    expect(zh['editor.videoProjectDesc']).toContain('单镜提示词正文。 已有多镜结构')
    expect(zh['run.missing']).toBe('必填未填：{names}')
    expect(zh['stats.usageSummary']).toBe('总使用 {total} 次 · {used}/{count} 条用过 · 平均 {avg} 次')
    expect(zh['list.allLoaded']).toBe('— 已加载全部 {count} 条 —')
    expect(zh['dialogs.timeline.stats']).toBe('{events} 个版本事件 · {prompts} 条提示词 · {days} 天')
    expect(zh['dialogs.tags.mergeConfirm']).toBe(
      '「{clean}」已存在。将「{old}」合并到「{clean}」？{count} 条条目受影响。',
    )
    expect(zh['ui.deleteForeverConfirm']).toBe('彻底删除该提示词？此操作不可恢复。')
    expect(zh['ui.diff.lines']).toBe(' 行')
    expect(zh['ui.stars']).toBe('{count} 星')
  })

  it('插值在 zh/en 下均正常替换（含重复占位符与 {{变量}} 原样输出）', () => {
    expect(translate('zh', 'dialogs.tags.mergeConfirm', { clean: '写作', old: '草稿', count: 3 })).toBe(
      '「写作」已存在。将「草稿」合并到「写作」？3 条条目受影响。',
    )
    expect(translate('en', 'dialogs.tags.mergeConfirm', { clean: 'Writing', old: 'Draft', count: 3 })).toBe(
      '"Writing" already exists. Merge "Draft" into "Writing"? 3 items will be affected.',
    )
    expect(translate('zh', 'stats.archivedTrash', { archived: 1, trashed: 2 })).toBe('1 归档 · 2 回收站')
    expect(translate('zh', 'editor.contentPlaceholder')).toBe('在这里写提示词正文…  使用 {{变量}} 占位')
    expect(translate('en', 'ui.stars', { count: 4 })).toBe('4 stars')
  })
})

describe('阶段 3 组件中英文切换', () => {
  it('StatsView：统计看板与分组/来源空态文案随语言切换', () => {
    render(<StatsView prompts={[makePrompt()]} groups={[]} sources={[]} />)
    expect(screen.getByText('统计看板')).toBeTruthy()
    expect(screen.getByText('总字符')).toBeTruthy()
    expect(screen.getByText('类型分布')).toBeTruthy()
    expect(screen.getByText('分组 Top')).toBeTruthy()
    expect(screen.getByText('0 归档 · 0 回收站')).toBeTruthy()
    expect(screen.getByText('未分组')).toBeTruthy()
    expect(screen.getByText('本地创建')).toBeTruthy()
    expect(screen.getAllByText('还没有使用记录')).toHaveLength(2)
    expect(screen.getByText('暂无数据')).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Stats dashboard')).toBeTruthy()
    expect(screen.getByText('Total characters')).toBeTruthy()
    expect(screen.getByText('Type distribution')).toBeTruthy()
    expect(screen.getByText('Top groups')).toBeTruthy()
    expect(screen.getByText('0 archived · 0 in trash')).toBeTruthy()
    expect(screen.getByText('Ungrouped')).toBeTruthy()
    expect(screen.getByText('Created locally')).toBeTruthy()
    expect(screen.getAllByText('No usage records yet')).toHaveLength(2)
    expect(screen.getByText('No data')).toBeTruthy()

    act(() => {
      setLang('zh')
    })
    expect(screen.getByText('统计看板')).toBeTruthy()
  })

  it('TagManagerDialog：标题/筛选/孤儿清理/空态与 Modal 关闭按钮随语言切换', () => {
    render(
      <TagManagerDialog
        open
        onClose={() => {}}
        tags={[makeTag('tg1', '写作'), makeTag('tg2', '旧标签')]}
        prompts={[]}
      />,
    )
    expect(screen.getByText('标签管理')).toBeTruthy()
    expect(screen.getByPlaceholderText('筛选标签…')).toBeTruthy()
    expect(screen.getByRole('button', { name: '清理孤儿（2）' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '关闭' })).toBeTruthy()
    expect(screen.getAllByText('未使用')).toHaveLength(2)
    expect(screen.getByText('重命名到已存在的标签名时会自动合并；删除标签只移除标签本身，不影响条目。')).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Tag manager')).toBeTruthy()
    expect(screen.getByPlaceholderText('Filter tags…')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Clean orphans (2)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    expect(screen.getAllByText('Unused')).toHaveLength(2)
    expect(
      screen.getByText(
        'Renaming to an existing tag name merges automatically; deleting a tag only removes the tag itself and does not affect prompts.',
      ),
    ).toBeTruthy()
  })

  it('ParamsEditor：生成参数标题/提示/占位符/按钮随语言切换', () => {
    render(<ParamsEditor value={{ steps: '30' }} onChange={() => {}} hint="steps" />)
    expect(screen.getByText('生成参数')).toBeTruthy()
    expect(document.body.textContent).toContain('常用：steps（自由增减，不做校验）')
    expect(screen.getByPlaceholderText('参数名')).toBeTruthy()
    expect(screen.getByPlaceholderText('值')).toBeTruthy()
    expect(screen.getByTitle('删除该参数')).toBeTruthy()
    expect(screen.getByRole('button', { name: '添加参数' })).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Generation parameters')).toBeTruthy()
    expect(document.body.textContent).toContain('Common: steps (add or remove freely, no validation)')
    expect(screen.getByPlaceholderText('Parameter name')).toBeTruthy()
    expect(screen.getByPlaceholderText('Value')).toBeTruthy()
    expect(screen.getByTitle('Delete this parameter')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add parameter' })).toBeTruthy()
  })

  it('AgentPipelineEditor：智能体编排标签/占位符/按钮随语言切换', () => {
    render(<AgentPipelineEditor onChange={() => {}} />)
    expect(screen.getByText('智能体编排')).toBeTruthy()
    expect(screen.getByText('角色')).toBeTruthy()
    expect(screen.getByText('目标')).toBeTruthy()
    expect(screen.getByText('可用工具（逗号分隔）')).toBeTruthy()
    expect(screen.getByText('步骤')).toBeTruthy()
    expect(screen.getByText('护栏与边界')).toBeTruthy()
    expect(screen.getByPlaceholderText('例如：视频分镜师 / 代码审查员')).toBeTruthy()
    expect(screen.getByRole('button', { name: '添加步骤' })).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Agent pipeline')).toBeTruthy()
    expect(screen.getByText('Role')).toBeTruthy()
    expect(screen.getByText('Objective')).toBeTruthy()
    expect(screen.getByText('Available tools (comma-separated)')).toBeTruthy()
    expect(screen.getByText('Steps')).toBeTruthy()
    expect(screen.getByText('Guardrails & boundaries')).toBeTruthy()
    expect(screen.getByPlaceholderText('e.g. Video storyboard artist / Code reviewer')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add step' })).toBeTruthy()
  })
})
