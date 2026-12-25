import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LANG_KEY, getLang, setLang, translate } from '../src/lib/i18n.ts'
import { en, zh, type I18nKey } from '../src/lib/i18n-dict.ts'
import { db } from '../src/lib/db.ts'
import { relativeTime } from '../src/lib/utils.ts'
import { groupTimeline } from '../src/lib/timeline.ts'
import { createProject, projectStatusLabel } from '../src/lib/studio.ts'
import { defaultPlan, newPlanStep, planStatusLabel, type NewStepKind } from '../src/lib/planmodel.ts'
import { batchStepLabel, planGenerationBatch } from '../src/lib/generationplan.ts'
import { duplicatePrompt, setStatus } from '../src/lib/prompt-actions.ts'
import { setUiBridge, type ToastKind, type ToastAction } from '../src/lib/uibridge.ts'

const PHASE5_PREFIXES = ['domain.', 'labels.', 'time.', 'timeline.'] as const
const PHASE5_KEY_COUNT = 55 as const

function phase5Keys(): I18nKey[] {
  const keys = Object.keys(zh) as I18nKey[]
  return keys.filter((k) => PHASE5_PREFIXES.some((p) => k.startsWith(p)))
}

const toasts: { message: string; kind?: ToastKind; action?: ToastAction }[] = []

function clearDbTables() {
  return Promise.all([db.prompts.clear(), db.projects.clear(), db.settings.clear()])
}

beforeEach(async () => {
  toasts.length = 0
  setUiBridge({
    toast: (message, kind, action) => {
      toasts.push({ message, kind, action })
    },
    requestReload: () => {},
    setAllPrompts: () => {},
    pushUndo: () => {},
    removeUndo: () => {},
    setShortcutBindings: () => {},
    patchSync: () => {},
    getSyncStatus: () => 'idle',
  })
  if (!db.isOpen()) await db.open()
  await clearDbTables()
})

afterEach(() => {
  vi.restoreAllMocks()
  setLang('zh')
  localStorage.removeItem(LANG_KEY)
  document.documentElement.lang = ''
})

describe('i18n 阶段 5 字典', () => {
  it('阶段 5 各分组均有 zh/en 成对且非空', () => {
    const keys = phase5Keys()
    expect(keys.length).toBe(PHASE5_KEY_COUNT)
    for (const prefix of PHASE5_PREFIXES) {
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

  it('关键中文文案与迁移前逐字一致（含标点/全角括号/空格/占位符）', () => {
    expect(zh['domain.toast.undo']).toBe('撤销')
    expect(zh['domain.toast.undone']).toBe('已撤销')
    expect(zh['domain.toast.rollbackDone']).toBe('已回滚到该版本')
    expect(zh['domain.toast.duplicated']).toBe('已创建副本')
    expect(zh['domain.toast.takeRemote']).toBe('已改用远端版')
    expect(zh['domain.toast.keepBoth']).toBe('已保留两版（远端版另存为新条目）')
    expect(zh['domain.toast.importDone']).toBe('导入完成：新增 {added}，更新 {updated}，跳过 {skipped}')
    expect(zh['domain.toast.importDoneRevived']).toBe('，复活 {count}')
    expect(zh['domain.toast.importDoneVersions']).toBe('，版本 {count}')
    expect(zh['domain.toast.importDoneProjects']).toBe('，项目 {count}')
    expect(zh['domain.toast.syncDone']).toBe('同步完成：新增 {added}，更新 {updated}，跳过 {skipped}')
    expect(zh['domain.toast.syncDoneConflicts']).toBe('，本地已改保留 {count}')
    expect(zh['domain.toast.bulkDeleteResetFailed']).toBe('批量删除开关未能自动关闭，请在 WebDAV 设置里手动取消')
    expect(zh['domain.toast.remoteBackupFailedContinue']).toBe('远端备份失败：{error}，已继续上传')
    expect(zh['domain.toast.remoteBackupFailed']).toBe('远端备份失败：{error}')
    expect(zh['domain.toast.restoredFromBackup']).toBe('已从备份 {name} 恢复')
    expect(zh['domain.toast.restoredWithVersions']).toBe('（含 {count} 条版本）')
    expect(zh['domain.toast.restoredUnsigned']).toBe('（未验签，风险自担）')
    expect(zh['domain.toast.syncConflicts']).toBe('同步发现 {count} 个冲突，点击顶栏的冲突角标查看')
    expect(zh['domain.toast.statusTrashed']).toBe('移入回收站 {count} 条')
    expect(zh['domain.toast.hashesRepaired']).toBe('已修复 {count} 条 contentHash')

    expect(zh['labels.projectStatus.draft']).toBe('草稿')
    expect(zh['labels.projectStatus.storyboard']).toBe('分镜')
    expect(zh['labels.projectStatus.generating']).toBe('生成中')
    expect(zh['labels.projectStatus.review']).toBe('审片')
    expect(zh['labels.projectStatus.done']).toBe('完成')
    expect(zh['labels.planStatus.idle']).toBe('未开始')
    expect(zh['labels.planStatus.running']).toBe('执行中')
    expect(zh['labels.planStatus.paused']).toBe('已暂停')
    expect(zh['labels.planStatus.done']).toBe('已完成')
    expect(zh['labels.planStep.keyframes']).toBe('生成关键帧')
    expect(zh['labels.planStep.reviewKeyframes']).toBe('审核关键帧')
    expect(zh['labels.planStep.clips']).toBe('生成片段')
    expect(zh['labels.planStep.reviewClips']).toBe('审核片段')
    expect(zh['labels.planStep.snapshot']).toBe('保存项目快照')
    expect(zh['labels.planStep.checkpoint']).toBe('检查点')
    expect(zh['labels.batch.step']).toBe('镜头 #{index} · {kind}')
    expect(zh['labels.batch.kind.keyframe']).toBe('关键帧')
    expect(zh['labels.batch.kind.clip']).toBe('片段')
    expect(zh['labels.batch.warningNoPrompt']).toBe('镜头 #{index} 没有提示词或画面描述，已跳过')

    expect(zh['time.justNow']).toBe('刚刚')
    expect(zh['time.minutesAgo']).toBe('{count} 分钟前')
    expect(zh['time.hoursAgo']).toBe('{count} 小时前')
    expect(zh['time.daysAgo']).toBe('{count} 天前')

    expect(zh['timeline.today']).toBe('今天')
    expect(zh['timeline.yesterday']).toBe('昨天')
    expect(zh['timeline.monthDay']).toBe('{month}月{day}日')
    expect(zh['timeline.yearMonthDay']).toBe('{year}年{month}月{day}日')
  })

  it('插值在 zh/en 下均正常替换，原始错误文本按字面保留', () => {
    expect(translate('zh', 'domain.toast.importDone', { added: 1, updated: 2, skipped: 3 })).toBe(
      '导入完成：新增 1，更新 2，跳过 3',
    )
    expect(translate('en', 'domain.toast.importDone', { added: 1, updated: 2, skipped: 3 })).toBe(
      'Import complete: 1 added, 2 updated, 3 skipped',
    )
    expect(translate('zh', 'domain.toast.importDoneRevived', { count: 2 })).toBe('，复活 2')
    expect(translate('en', 'domain.toast.importDoneRevived', { count: 2 })).toBe(', 2 revived')
    expect(
      translate('zh', 'domain.toast.syncDone', { added: 1, updated: 2, skipped: 3 }) +
        translate('zh', 'domain.toast.syncDoneConflicts', { count: 4 }),
    ).toBe('同步完成：新增 1，更新 2，跳过 3，本地已改保留 4')
    expect(translate('zh', 'domain.toast.remoteBackupFailed', { error: '网络断开 $& {x}' })).toBe(
      '远端备份失败：网络断开 $& {x}',
    )
    expect(translate('en', 'domain.toast.remoteBackupFailed', { error: 'Network down' })).toBe(
      'Remote backup failed: Network down',
    )
    expect(
      translate('zh', 'domain.toast.restoredFromBackup', { name: 'pf-1.json' }) +
        translate('zh', 'domain.toast.restoredWithVersions', { count: 2 }) +
        translate('zh', 'domain.toast.restoredUnsigned'),
    ).toBe('已从备份 pf-1.json 恢复（含 2 条版本）（未验签，风险自担）')
    expect(translate('en', 'domain.toast.restoredFromBackup', { name: 'pf-1.json' })).toBe(
      'Restored from backup pf-1.json',
    )
    expect(translate('zh', 'labels.batch.step', { index: 2, kind: '关键帧' })).toBe('镜头 #2 · 关键帧')
    expect(translate('en', 'labels.batch.step', { index: 2, kind: 'Keyframe' })).toBe('Shot #2 · Keyframe')
    expect(translate('zh', 'time.minutesAgo', { count: 5 })).toBe('5 分钟前')
    expect(translate('en', 'time.minutesAgo', { count: 5 })).toBe('5 min ago')
    expect(translate('zh', 'timeline.monthDay', { month: 10, day: 1, iso: '2026-10-01' })).toBe('10月1日')
    expect(translate('en', 'timeline.monthDay', { month: 10, day: 1, iso: '2026-10-01' })).toBe('2026-10-01')
  })
})

describe('阶段 5 函数型输出随语言切换', () => {
  it('relativeTime：默认中文逐字一致，英文自然简洁，边界不变', () => {
    const now = new Date(2026, 5, 15, 21).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const minute = 60_000
    const hour = 60 * minute
    const day = 24 * hour

    setLang('zh')
    expect(relativeTime(now - 10_000)).toBe('刚刚')
    expect(relativeTime(now - minute)).toBe('1 分钟前')
    expect(relativeTime(now - 5 * minute)).toBe('5 分钟前')
    expect(relativeTime(now - 2 * hour)).toBe('2 小时前')
    expect(relativeTime(now - 3 * day)).toBe('3 天前')

    setLang('en')
    expect(relativeTime(now - 10_000)).toBe('Just now')
    expect(relativeTime(now - minute)).toBe('1 min ago')
    expect(relativeTime(now - 5 * minute)).toBe('5 min ago')
    expect(relativeTime(now - 2 * hour)).toBe('2 hr ago')
    expect(relativeTime(now - 3 * day)).toBe('3 d ago')
  })

  it('timeline 日分组标签：zh 保持 今天/昨天/M月D日/YYYY年M月D日，en 用 Today/Yesterday/YYYY-MM-DD，分组 key 与顺序不变', () => {
    const local = (y: number, mo: number, d: number, h = 12) => new Date(y, mo - 1, d, h).getTime()
    const now = local(2026, 6, 15, 21)
    const events = [
      {
        id: 'e1',
        promptId: 'p1',
        promptTitle: '甲',
        title: '',
        version: 1,
        createdAt: local(2026, 6, 15, 9),
        preview: '',
        content: '',
      },
      {
        id: 'e2',
        promptId: 'p1',
        promptTitle: '甲',
        title: '',
        version: 2,
        createdAt: local(2026, 6, 14),
        preview: '',
        content: '',
      },
      {
        id: 'e3',
        promptId: 'p2',
        promptTitle: '乙',
        title: '',
        version: 1,
        createdAt: local(2026, 5, 1),
        preview: '',
        content: '',
      },
      {
        id: 'e4',
        promptId: 'p2',
        promptTitle: '乙',
        title: '',
        version: 2,
        createdAt: local(2025, 6, 15),
        preview: '',
        content: '',
      },
    ] as never

    setLang('zh')
    const zhDays = groupTimeline(events, now)
    expect(zhDays.map((d) => d.key)).toEqual(['2026-06-15', '2026-06-14', '2026-05-01', '2025-06-15'])
    expect(zhDays.map((d) => d.label)).toEqual(['今天', '昨天', '5月1日', '2025年6月15日'])

    setLang('en')
    const enDays = groupTimeline(events, now)
    expect(enDays.map((d) => d.key)).toEqual(['2026-06-15', '2026-06-14', '2026-05-01', '2025-06-15'])
    expect(enDays.map((d) => d.label)).toEqual(['Today', 'Yesterday', '2026-05-01', '2025-06-15'])
    expect(enDays.map((d) => d.events.length)).toEqual(zhDays.map((d) => d.events.length))
  })

  it('projectStatusLabel / planStatusLabel 返回对应语言', () => {
    setLang('zh')
    expect(projectStatusLabel('draft')).toBe('草稿')
    expect(projectStatusLabel('storyboard')).toBe('分镜')
    expect(projectStatusLabel('generating')).toBe('生成中')
    expect(projectStatusLabel('review')).toBe('审片')
    expect(projectStatusLabel('done')).toBe('完成')
    expect(planStatusLabel('idle')).toBe('未开始')
    expect(planStatusLabel('running')).toBe('执行中')
    expect(planStatusLabel('paused')).toBe('已暂停')
    expect(planStatusLabel('done')).toBe('已完成')

    setLang('en')
    expect(projectStatusLabel('draft')).toBe('Draft')
    expect(projectStatusLabel('storyboard')).toBe('Storyboard')
    expect(projectStatusLabel('generating')).toBe('Generating')
    expect(projectStatusLabel('review')).toBe('Review')
    expect(projectStatusLabel('done')).toBe('Done')
    expect(planStatusLabel('idle')).toBe('Not started')
    expect(planStatusLabel('running')).toBe('Running')
    expect(planStatusLabel('paused')).toBe('Paused')
    expect(planStatusLabel('done')).toBe('Completed')
  })

  it('defaultPlan / newPlanStep 步骤标题按当前语言生成且保持结构', () => {
    const kinds: NewStepKind[] = ['keyframes', 'clips', 'snapshot', 'checkpoint']

    setLang('zh')
    const zhPlan = defaultPlan('prj_1')
    expect(zhPlan.steps.map((s) => s.id)).toEqual([
      'keyframes',
      'review-keyframes',
      'clips',
      'review-clips',
      'snapshot',
    ])
    expect(zhPlan.steps.map((s) => s.title)).toEqual([
      '生成关键帧',
      '审核关键帧',
      '生成片段',
      '审核片段',
      '保存项目快照',
    ])
    const zhSteps = kinds.map((k) => newPlanStep(k))
    expect(zhSteps.map((s) => s.title)).toEqual(['生成关键帧', '生成片段', '保存项目快照', '检查点'])
    expect(zhSteps.map((s) => s.skill ?? 'checkpoint')).toEqual([
      'keyframes.generate',
      'clips.generate',
      'project.snapshot',
      'checkpoint',
    ])

    setLang('en')
    const enPlan = defaultPlan('prj_1')
    expect(enPlan.steps.map((s) => s.id)).toEqual([
      'keyframes',
      'review-keyframes',
      'clips',
      'review-clips',
      'snapshot',
    ])
    expect(enPlan.steps.map((s) => s.title)).toEqual([
      'Generate keyframes',
      'Review keyframes',
      'Generate clips',
      'Review clips',
      'Save project snapshot',
    ])
    const enSteps = kinds.map((k) => newPlanStep(k))
    expect(enSteps.map((s) => s.title)).toEqual([
      'Generate keyframes',
      'Generate clips',
      'Save project snapshot',
      'Checkpoint',
    ])
    expect(enSteps.map((s) => s.skill ?? 'checkpoint')).toEqual(zhSteps.map((s) => s.skill ?? 'checkpoint'))
  })

  it('batchStepLabel 与 planGenerationBatch warnings 随语言切换', () => {
    const shots = [
      { id: 's1', order: 0, prompt: '', action: '' },
      { id: 's2', order: 1, prompt: '一个镜头', action: '' },
    ] as never
    const opts = { keyframes: 'missing', clips: 'missing', pauseAfterKeyframes: false } as const

    setLang('zh')
    expect(batchStepLabel({ shotId: 's2', index: 1, kind: 'keyframe' })).toBe('镜头 #1 · 关键帧')
    expect(batchStepLabel({ shotId: 's2', index: 2, kind: 'clip' })).toBe('镜头 #2 · 片段')
    expect(planGenerationBatch(shots, [], opts).warnings).toEqual(['镜头 #1 没有提示词或画面描述，已跳过'])

    setLang('en')
    expect(batchStepLabel({ shotId: 's2', index: 1, kind: 'keyframe' })).toBe('Shot #1 · Keyframe')
    expect(batchStepLabel({ shotId: 's2', index: 2, kind: 'clip' })).toBe('Shot #2 · Clip')
    expect(planGenerationBatch(shots, [], opts).warnings).toEqual([
      'Shot #1 has no prompt or scene description; skipped',
    ])
  })

  it('createProject 默认标题按当前语言写入（历史值不回溯）', async () => {
    setLang('zh')
    expect((await createProject()).title).toBe('未命名项目')

    setLang('en')
    expect((await createProject()).title).toBe('Untitled project')
    expect((await createProject({ title: '  ' })).title).toBe('Untitled project')
    expect((await createProject({ title: '我的项目' })).title).toBe('我的项目')
  })
})

describe('阶段 5 领域 toast 中英双语', () => {
  it('duplicatePrompt 的真实 toast 调用随当前语言输出', async () => {
    await db.prompts.put({
      id: 'p1',
      title: 'A',
      content: 'x',
      tags: [],
      type: 'text',
      status: 'active',
      favorite: 0,
      pinned: 0,
      createdAt: 1,
      updatedAt: 1,
    } as never)

    setLang('en')
    expect(getLang()).toBe('en')
    await duplicatePrompt('p1')
    expect(toasts.at(-1)?.message).toBe('Duplicate created')

    setLang('zh')
    await duplicatePrompt('p1')
    expect(toasts.at(-1)?.message).toBe('已创建副本')
  })

  it('setStatus 的撤销 toast 消息与按钮标签随当前语言输出', async () => {
    await db.prompts.bulkPut([
      {
        id: 's1',
        title: 'A',
        content: 'x',
        tags: [],
        type: 'text',
        status: 'active',
        favorite: 0,
        pinned: 0,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 's2',
        title: 'B',
        content: 'y',
        tags: [],
        type: 'text',
        status: 'active',
        favorite: 0,
        pinned: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ] as never)

    setLang('en')
    await setStatus(['s1', 's2'], 'trashed')
    expect(toasts.at(-1)?.message).toBe('Moved 2 items to Trash')
    expect(toasts.at(-1)?.action?.label).toBe('Undo')

    setLang('zh')
    await setStatus(['s1', 's2'], 'archived')
    expect(toasts.at(-1)?.message).toBe('归档 2 条')
    expect(toasts.at(-1)?.action?.label).toBe('撤销')
  })
})
