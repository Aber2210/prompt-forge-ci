import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { db } from '../src/lib/db.ts'
import type { Prompt, PromptVersion, Shot, Source, VideoProject } from '../src/lib/types.ts'
import { toJsonBundle } from '../src/lib/exporters.ts'
import { parseSyncBundleDetailed } from '../src/lib/sync-parse.ts'
import { previewBundle } from '../src/lib/backup-actions.ts'
import { applyBundle } from '../src/lib/sync-apply.ts'
import { takeSnapshot } from '../src/lib/persistence-snapshot.ts'
import { versionText } from '../src/lib/timeline.ts'
import { getLang, translate } from '../src/lib/i18n.ts'
import { useUI } from '../src/store.ts'
import { PromptEditor } from '../src/components/PromptEditor.tsx'
import { VersionHistory } from '../src/components/editor/VersionHistory.tsx'
import { ShotEditor } from '../src/components/studio/ShotEditor.tsx'

const actionCtl = vi.hoisted(() => ({
  beforeCreate: null as null | (() => Promise<void>),
  beforeUpdate: null as null | (() => Promise<void>),
  failCreate: false,
  failUpdate: false,
}))

const markdownCtl = vi.hoisted(() => ({ failNext: false }))
const persistCtl = vi.hoisted(() => ({ lastJson: null as string | null }))

vi.mock('../src/lib/actions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/actions.ts')>()
  return {
    ...actual,
    createPrompt: async (...args: Parameters<typeof actual.createPrompt>) => {
      if (actionCtl.beforeCreate) await actionCtl.beforeCreate()
      if (actionCtl.failCreate) throw new Error('quota create failed simulated')
      return actual.createPrompt(...args)
    },
    updatePrompt: async (...args: Parameters<typeof actual.updatePrompt>) => {
      if (actionCtl.beforeUpdate) await actionCtl.beforeUpdate()
      if (actionCtl.failUpdate) throw new Error('quota update failed simulated')
      return actual.updatePrompt(...args)
    },
  }
})

vi.mock('../src/lib/markdown.ts', () => ({
  renderMarkdown: async (src: string) => {
    if (markdownCtl.failNext) throw new Error('markdown chunk load failed simulated')
    return `<p>${src}</p>`
  },
}))

vi.mock('../src/lib/persistence-core.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/persistence-core.ts')>()
  return {
    ...actual,
    writeMirrorFile: async (json: string) => {
      persistCtl.lastJson = json
      return true
    },
  }
})

vi.mock('../src/components/ui.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ui.tsx')>()
  const { createElement } = await import('react')
  return {
    ...actual,
    DiffView: ({ a, b }: { a: string; b: string }) =>
      createElement('div', { 'data-testid': 'diff-view', 'data-a': a, 'data-b': b }),
  }
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const mkPrompt = (id: string, extra: Partial<Prompt> = {}): Prompt =>
  ({
    id,
    title: `标题-${id}`,
    content: `正文-${id}`,
    type: 'text',
    tags: [],
    variables: [],
    contentHash: `hash-${id}`,
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    groupId: null,
    sourceId: null,
    createdAt: 100,
    updatedAt: 100,
    ...extra,
  }) as Prompt

const mkShot = (id: string, projectId: string, extra: Partial<Shot> = {}): Shot => ({
  id,
  projectId,
  order: 1,
  durationSec: 3,
  camera: 'C1',
  action: 'walk',
  prompt: 'P1',
  status: 'draft',
  createdAt: 50,
  updatedAt: 50,
  ...extra,
})

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  actionCtl.beforeCreate = null
  actionCtl.beforeUpdate = null
  actionCtl.failCreate = false
  actionCtl.failUpdate = false
  markdownCtl.failNext = false
  persistCtl.lastJson = null
  useUI.setState({ toasts: [] })
})

afterEach(() => {
  actionCtl.beforeCreate = null
  actionCtl.beforeUpdate = null
  actionCtl.failCreate = false
  actionCtl.failUpdate = false
})

describe('M-037/F-27 PromptEditor 新建在途 Ctrl+S 切换不二次创建且保留后续输入', () => {
  it('create 在途窗口内继续输入并切换条目：最终只新增 1 行且含最新输入', async () => {
    const pB = mkPrompt('pB', { title: '既有条目 B' })
    await db.prompts.put(pB)
    const firstCreateStarted = deferred()
    const releaseCreate = deferred()
    let callIdx = 0
    actionCtl.beforeCreate = async () => {
      callIdx++
      if (callIdx === 1) {
        firstCreateStarted.resolve()
        await releaseCreate.promise
      }
    }

    const onClose = vi.fn()
    const view = render(<PromptEditor prompt={null} creating groups={[]} tags={[]} sources={[]} onClose={onClose} />)
    const titlePlaceholder = translate(getLang(), 'editor.titlePlaceholder')
    const titleInput = await screen.findByPlaceholderText(titlePlaceholder)
    fireEvent.change(titleInput, { target: { value: 'Draft v1' } })

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })
    await firstCreateStarted.promise

    // 在途 create 未完成时继续输入
    fireEvent.change(titleInput, { target: { value: 'Draft v2-latest' } })
    // 尚未等 create 完成即切换到另一条目
    view.rerender(<PromptEditor prompt={pB} creating={false} groups={[]} tags={[]} sources={[]} onClose={onClose} />)

    releaseCreate.resolve()
    await waitFor(
      async () => {
        const rows = await db.prompts.toArray()
        const created = rows.find((r) => r.id !== 'pB')
        expect(created?.title).toBe('Draft v2-latest')
      },
      { timeout: 3000 },
    )
    const all = await db.prompts.toArray()
    expect(all.filter((r) => r.id !== 'pB').length).toBe(1)
    expect(all.length).toBe(2)
  })
})

describe('M-040/F-12 卸载兜底在途保存期间的新输入不丢失', () => {
  it('save 在途时继续输入并直接卸载（非 requestClose）：最终落库最新内容', async () => {
    const pA = mkPrompt('pA', { title: 'T0' })
    await db.prompts.put(pA)
    const started = deferred()
    const release = deferred()
    let calls = 0
    actionCtl.beforeUpdate = async () => {
      calls++
      if (calls === 1) {
        started.resolve()
        await release.promise
      }
    }
    const onClose = vi.fn()
    const view = render(
      <PromptEditor prompt={pA} creating={false} groups={[]} tags={[]} sources={[]} onClose={onClose} />,
    )
    const titleInput = await screen.findByPlaceholderText(translate(getLang(), 'editor.titlePlaceholder'))
    fireEvent.change(titleInput, { target: { value: 'First edit' } })
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })
    await started.promise

    fireEvent.change(titleInput, { target: { value: 'Second edit during inflight save' } })
    view.unmount()

    release.resolve()
    await waitFor(
      async () => {
        expect((await db.prompts.get('pA'))?.title).toBe('Second edit during inflight save')
      },
      { timeout: 3000 },
    )
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('M-038/M-039 PromptEditor Promise 拒绝处理、错误提示与关闭/回收站安全', () => {
  it('M-038: renderMarkdown 拒绝时 previewLoading 复位、显示错误且不进 unhandledrejection', async () => {
    const p = mkPrompt('pm1', { content: '# Hello' })
    await db.prompts.put(p)
    markdownCtl.failNext = true
    render(<PromptEditor prompt={p} creating={false} groups={[]} tags={[]} sources={[]} onClose={vi.fn()} />)
    const btn = await screen.findByTitle(translate(getLang(), 'editor.markdownPreview'))
    fireEvent.click(btn)

    await waitFor(() => {
      expect(screen.getByText('markdown chunk load failed simulated')).toBeTruthy()
    })
    expect(screen.queryByText(translate(getLang(), 'editor.rendering'))).toBeNull()
  })

  it('M-039: save 失败 toast 报错且 requestClose 不关闭编辑器、无未处理拒绝', async () => {
    const p = mkPrompt('pm2', { title: 'Original' })
    await db.prompts.put(p)
    const onClose = vi.fn()
    render(<PromptEditor prompt={p} creating={false} groups={[]} tags={[]} sources={[]} onClose={onClose} />)
    const titleInput = await screen.findByPlaceholderText(translate(getLang(), 'editor.titlePlaceholder'))
    actionCtl.failUpdate = true
    fireEvent.change(titleInput, { target: { value: 'Changed will fail' } })

    // 点保存按钮
    const saveButtons = screen
      .getAllByRole('button')
      .filter((b) => b.textContent?.trim() === translate(getLang(), 'ui.save'))
    fireEvent.click(saveButtons[0])
    await waitFor(() => {
      expect(
        useUI.getState().toasts.some((t) => t.kind === 'error' && t.message.includes('quota update failed simulated')),
      ).toBe(true)
    })

    // requestClose 在保存失败时不应关闭抽屉丢失现场
    fireEvent.click(screen.getByLabelText(translate(getLang(), 'ui.close')))
    await new Promise((r) => setTimeout(r, 50))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('M-039: 移入回收站流程 save 失败时不改 status、不关闭并给出错误反馈', async () => {
    const p = mkPrompt('pm3', { title: 'BeforeTrash', status: 'active' })
    await db.prompts.put(p)
    const onClose = vi.fn()
    render(<PromptEditor prompt={p} creating={false} groups={[]} tags={[]} sources={[]} onClose={onClose} />)
    const titleInput = await screen.findByPlaceholderText(translate(getLang(), 'editor.titlePlaceholder'))
    actionCtl.failUpdate = true
    fireEvent.change(titleInput, { target: { value: 'Edit before trash' } })

    fireEvent.click(screen.getByTitle(translate(getLang(), 'ui.delete')))
    // useConfirm 弹窗确认（最后一个 dialog 的最后一个按钮为确认按钮）
    const dialogs = document.body.querySelectorAll('[role="dialog"]')
    const confirmDlg = dialogs[dialogs.length - 1]
    const okBtn = confirmDlg.querySelectorAll('button')
    fireEvent.click(okBtn[okBtn.length - 1])

    await waitFor(() => {
      expect(useUI.getState().toasts.some((t) => t.kind === 'error')).toBe(true)
    })
    await new Promise((r) => setTimeout(r, 50))
    expect((await db.prompts.get('pm3'))?.status).toBe('active')
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('M-044 VersionHistory 与当前对比使用统一 versionText 口径', () => {
  it('单行 DiffView 比较 content+negative+messages 完整文本而非仅 content', async () => {
    const current = mkPrompt('pv1', {
      content: '',
      negative: 'current-neg',
      messages: [{ role: 'user', content: 'current-msg' }],
    })
    await db.prompts.put(current)
    const vRow: PromptVersion = {
      id: 'v1',
      promptId: 'pv1',
      version: 1,
      title: 'V1',
      content: '',
      negative: 'v1-neg',
      messages: [{ role: 'user', content: 'v1-msg' }],
      createdAt: 100,
    }
    await db.versions.put(vRow)

    render(<VersionHistory promptId="pv1" current={current} />)
    const btn = await screen.findByText(translate(getLang(), 'editor.version.compareCurrent'))
    fireEvent.click(btn)
    const dv = await screen.findByTestId('diff-view')
    expect(dv.getAttribute('data-a')).toBe(versionText(vRow))
    expect(dv.getAttribute('data-b')).toBe(versionText(current))
    expect(dv.getAttribute('data-a')).toContain('v1-neg')
  })
})

describe('M-050/F-13 与 M-051/F-20 导出备份 lastSyncAt / lastUsedAt 往返', () => {
  it('toJsonBundle 导出 lastSyncAt 与数值 lastUsedAt，previewBundle 不误判 updated，还原保留源基线', async () => {
    const sRow: Source = {
      id: 'src_base',
      name: '订阅源',
      url: 'https://example.com/feed.json',
      format: 'auto',
      kind: 'remote',
      enabled: 1,
      groupId: null,
      itemCount: 3,
      lastSyncAt: 1700000123456,
      createdAt: 100,
      updatedAt: 200,
    }
    const pRow = mkPrompt('pm_rt', { lastUsedAt: 1700000200000, sourceId: sRow.id, contentHash: undefined })
    // 用正常解析后的行落库，保证 contentHash 与 parseSyncBundle 重算一致
    const seedBundle = toJsonBundle([pRow], [], [sRow], [], [])
    await applyBundle(parseSyncBundleDetailed(seedBundle).bundle, 0, true)
    const storedPrompts = await db.prompts.toArray()
    const storedSources = await db.sources.toArray()

    const json = toJsonBundle(storedPrompts, [], storedSources, [], [])
    const parsed = parseSyncBundleDetailed(json).bundle
    expect(parsed.sources[0]?.lastSyncAt).toBe(1700000123456)
    expect(parsed.prompts[0]?.lastUsedAt).toBe(1700000200000)

    const preview = await previewBundle(json)
    expect(preview.updated).toBe(0)
    expect(preview.skipped).toBe(1)

    // 模拟还原到新库：lastSyncAt 不丢（importRawPrompts 的 isLocallyEdited 基线得以保留）
    await db.transaction('rw', db.tables, async () => {
      for (const t of db.tables) await t.clear()
    })
    await applyBundle(parsed, 0, true)
    expect((await db.sources.get('src_base'))?.lastSyncAt).toBe(1700000123456)
  })
})

describe('M-072/F-21 快照指纹覆盖 Studio 与非最大 updatedAt 写入', () => {
  it('shots/projects 变化或同 count 同 max 的 contentHash 变化都能触发新快照，不变时仍跳过', async () => {
    await db.prompts.bulkPut([
      mkPrompt('fp_old', { content: 'short', contentHash: 'h100', updatedAt: 100 }),
      mkPrompt('fp_max', { content: 'other', contentHash: 'h200', updatedAt: 200 }),
    ])
    const proj = {
      id: 'prj_fp',
      title: 'Studio',
      logline: '',
      targetDurationSec: 10,
      aspect: '16:9',
      style: '',
      status: 'draft',
      createdAt: 10,
      updatedAt: 10,
    } as unknown as VideoProject
    await db.projects.put(proj)
    await db.shots.put(mkShot('sh_fp', 'prj_fp'))

    const r1 = await takeSnapshot(false)
    expect(r1.ok).toBe(true)
    expect(r1.skipped).toBeFalsy()

    const r2 = await takeSnapshot(false)
    expect(r2.ok).toBe(true)
    expect(r2.skipped).toBe(true)

    // 1) Studio shot 改动（不动 updatedAt 也不超 prompt max updatedAt）：旧指纹完全感知不到
    await db.shots.update('sh_fp', { prompt: 'SHOT CHANGED EXTERNALLY' })
    const r3 = await takeSnapshot(false)
    expect(r3.ok).toBe(true)
    expect(r3.skipped).toBeFalsy()

    // 2) 同 count、未刷新 max(updatedAt) 的非最大行写入（如保留原时间戳的导入/合并）：旧指纹同样漏判
    await db.prompts.update('fp_old', { content: 'short-but-edited-body', contentHash: 'h100-edited' })
    const r4 = await takeSnapshot(false)
    expect(r4.ok).toBe(true)
    expect(r4.skipped).toBeFalsy()

    // 3) 未再变化 → 重新跳过
    const r5 = await takeSnapshot(false)
    expect(r5.skipped).toBe(true)
  })
})

describe('M-108 ShotEditor 外部更新后保存不用陈旧 draft 覆盖未编辑字段', () => {
  it('用户只改 camera，外部更新 prompt/status 后保存：新 prompt/status 保留且 camera 为用户值', async () => {
    const shot = mkShot('sh1', 'prj1', { prompt: 'P1', status: 'draft', camera: 'C1', updatedAt: 50 })
    await db.shots.put(shot)
    const onClose = vi.fn()
    const view = render(
      <ShotEditor
        shot={shot}
        shots={[shot]}
        projectId="prj1"
        assets={[]}
        onClose={onClose}
        onMove={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    const cameraInput = screen.getByPlaceholderText(translate(getLang(), 'studio.shot.cameraPlaceholder'))
    fireEvent.change(cameraInput, { target: { value: 'C2-user-edit' } })

    // 外部生成/其他窗口更新了同一 shot 的 prompt 与 status（同一 shot.id，prop 引用变化）
    const externalShot: Shot = { ...shot, prompt: 'P2-external', status: 'clip', updatedAt: 200 }
    // 真实场景 shot prop 来自 useLiveQuery，外部更新先落 DB 再触发 prop 更新
    await db.shots.put(externalShot)
    view.rerender(
      <ShotEditor
        shot={externalShot}
        shots={[externalShot]}
        projectId="prj1"
        assets={[]}
        onClose={onClose}
        onMove={vi.fn()}
        onDelete={vi.fn()}
      />,
    )

    // 非脏字段 prompt 在草稿 UI 中也同步为外部新值，脏字段 camera 保持本地输入
    await waitFor(() => {
      const ta = screen.getByPlaceholderText(
        translate(getLang(), 'studio.shot.promptPlaceholder'),
      ) as HTMLTextAreaElement
      expect(ta.value).toBe('P2-external')
    })
    expect((cameraInput as HTMLInputElement).value).toBe('C2-user-edit')

    const saveBtn = screen
      .getAllByRole('button')
      .filter((b) => b.textContent?.trim() === translate(getLang(), 'ui.save'))[0]
    fireEvent.click(saveBtn)

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    const saved = await db.shots.get('sh1')
    expect(saved?.camera).toBe('C2-user-edit')
    expect(saved?.prompt).toBe('P2-external')
    expect(saved?.status).toBe('clip')
  })
})

/* === N90 focused re-review assertions === */
describe('N90 聚焦 F-20 旧版 ISO 字符串 lastUsedAt 备份还原兼容', () => {
  it('parseSyncBundleDetailed 把 ISO lastUsedAt 归一为毫秒 number，非法字符串忽略为 undefined 且 applyBundle 落库', async () => {
    const iso = '2023-11-14T22:23:33.444Z'
    const pGood = mkPrompt('pm_iso_good', { lastUsedAt: 1700000613444 })
    const rawObj = JSON.parse(toJsonBundle([pGood], [], []))
    rawObj.prompts[0].lastUsedAt = iso
    rawObj.prompts.push({ ...rawObj.prompts[0], id: 'pm_iso_bad', lastUsedAt: 'not-a-date' })
    const parsed = parseSyncBundleDetailed(JSON.stringify(rawObj)).bundle
    expect(parsed.prompts[0]?.lastUsedAt).toBe(Date.parse(iso))
    expect(parsed.prompts[1]?.lastUsedAt).toBeUndefined()

    await applyBundle(parsed, 0, true)
    expect((await db.prompts.get('pm_iso_good'))?.lastUsedAt).toBe(Date.parse(iso))
  })
})
