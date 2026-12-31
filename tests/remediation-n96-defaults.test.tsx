import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExportDialog } from '../src/components/ExportDialog.tsx'
import StudioView from '../src/components/studio/StudioView.tsx'
import { parseSyncBundleDetailed } from '../src/lib/sync-parse.ts'
import { translate } from '../src/lib/i18n.ts'
import { useUI } from '../src/store.ts'
import type { Prompt } from '../src/lib/types.ts'

vi.mock('../src/components/studio/ProjectList.tsx', () => ({
  ProjectList: () => <div data-testid="mock-project-list">项目列表占位</div>,
}))
vi.mock('../src/components/studio/Workspace.tsx', () => ({
  Workspace: ({ id }: { id: string }) => <div data-testid="mock-workspace">画布占位 {id}</div>,
}))

const onePrompt: Prompt = {
  id: 'pm_n96',
  title: '测试条目',
  content: '正文内容',
  type: 'text',
  tags: [],
  variables: [],
  status: 'active',
  favorite: 0,
  pinned: 0,
  usageCount: 0,
  groupId: null,
  sourceId: null,
  contentHash: 'h_n96',
  createdAt: 1000,
  updatedAt: 1000,
}

async function readBlobText(b: Blob): Promise<string> {
  if (typeof b.text === 'function') return await b.text()
  return await new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = reject
    r.readAsText(b)
  })
}

beforeEach(() => {
  useUI.setState({ view: { kind: 'all' } as never, toasts: [] } as never)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('N96 Wave 3 默认项与披露收敛 + QA-09 版本守卫', () => {
  it('QA-09: parseSyncBundleDetailed 拒绝越界/非整数包 version，兼容合法 v1/v2/v3 与省略 version 的旧最小包', () => {
    for (const bad of [0, -1, 4, 99, 1.5, '2', 'v2', null]) {
      const payload = { format: 'prompt-forge', version: bad, prompts: [], groups: [], tags: [], sources: [] }
      expect(() => parseSyncBundleDetailed(JSON.stringify(payload)), `version=${String(bad)} 应拒绝`).toThrow()
    }
    for (const good of [undefined, 1, 2, 3]) {
      const payload: Record<string, unknown> = {
        format: 'prompt-forge',
        prompts: [],
        groups: [],
        tags: [],
        sources: [],
      }
      if (good !== undefined) payload.version = good
      const parsed = parseSyncBundleDetailed(JSON.stringify(payload))
      expect(parsed.bundle.version).toBe(2)
    }
  })

  it('G0-SCOPE: ExportDialog 默认勾选含版本历史，且选 CSV/Markdown 时显示「非完整备份」有损提示', async () => {
    const blobs: Blob[] = []
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = vi.fn((b: Blob) => {
      blobs.push(b)
      return 'blob:mock-n96'
    }) as unknown as typeof URL.createObjectURL
    URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL

    try {
      render(
        <ExportDialog
          open
          onClose={() => undefined}
          scoped={[onePrompt]}
          all={[onePrompt]}
          groups={[]}
          sources={[]}
          scopeLabel="全部"
        />,
      )

      // 默认应勾选「包含版本历史」（自绘 Checkbox 用 aria-checked 暴露状态）
      const cb = screen.getByRole('checkbox')
      expect(cb.getAttribute('aria-checked')).toBe('true')

      fireEvent.click(screen.getByRole('button', { name: '导出' }))
      await waitFor(() => expect(blobs.length).toBe(1), { timeout: 5000 })
      const parsed = JSON.parse(await readBlobText(blobs[0])) as Record<string, unknown>
      expect(parsed.format).toBe('prompt-forge')
      expect(Object.prototype.hasOwnProperty.call(parsed, 'versions')).toBe(true)
      expect(Array.isArray(parsed.versions)).toBe(true)
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }

    // 切到 CSV：默认列有损提示（第 1 个 select 是范围，第 2 个是导出格式）
    const select = document.querySelectorAll('select')[1] as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'csv' } })
    expect(screen.getByRole('note').textContent).toContain('非完整备份')

    // 切到 Markdown：有损回导提示
    fireEvent.change(select, { target: { value: 'markdown' } })
    expect(screen.getByRole('note').textContent).toContain('非完整备份')
  })

  it('G0-SCOPE: StudioView 顶部常驻实验性参考实现横幅（列表与画布两个状态都显示）', () => {
    useUI.setState({ view: { kind: 'studio', projectId: null } as never } as never)
    const first = render(<StudioView />)
    expect(screen.getByRole('note').textContent).toContain('实验')
    expect(screen.getByTestId('mock-project-list')).toBeTruthy()

    first.rerender(<StudioView />)
    useUI.setState({ view: { kind: 'studio', projectId: 'prj_1' } as never } as never)
    first.rerender(<StudioView />)
    expect(screen.getByRole('note')).toBeTruthy()
    expect(screen.getByTestId('mock-workspace')).toBeTruthy()
  })

  it('LR-12: beta.studioBanner 完整披露 AI 分镜规划外发 Brief/锚点/镜头摘要及变量/预算/同步边界', () => {
    const zh = translate('zh', 'beta.studioBanner')
    const en = translate('en', 'beta.studioBanner')
    expect(zh).toContain('LLM')
    expect(zh).toContain('Brief')
    expect(zh).toContain('锚点')
    expect(zh).toContain('发往')
    expect(zh).toContain('变量')
    expect(zh).toContain('$')
    expect(en).toContain('LLM')
    expect(en.toLowerCase()).toContain('brief')
    expect(en.toLowerCase()).toContain('anchor')
    expect(en.toLowerCase()).toContain('llm service')
  })

  it('LR-06: 快照恢复确认弹窗 dry-run 显示将永久删除的本地提示词精确条数 N', async () => {
    const { db } = await import('../src/lib/db.ts')
    const { useRestoreSnapshot } = await import('../src/components/safety/useRestoreSnapshot.ts')
    await db.open()
    const mk = (id: string): Prompt => ({ ...onePrompt, id, title: '标题_' + id, contentHash: 'h_' + id })
    const localKeep = mk('pm_n110_keep')
    const localDel1 = mk('pm_n110_del1')
    const localDel2 = mk('pm_n110_del2')
    await db.prompts.bulkPut([localKeep, localDel1, localDel2])

    const snapshotJson = JSON.stringify({
      format: 'prompt-forge-sync',
      version: 2,
      deviceId: 'dev_n110',
      deviceName: '快照设备',
      updatedAt: 1_700_000_000_000,
      prompts: [{ ...localKeep, updatedAt: 1_000 }],
      groups: [],
      tags: [],
      sources: [],
      tombstones: [],
    })

    function Harness() {
      const { restore, node } = useRestoreSnapshot({
        onBusyChange: () => undefined,
        onMsg: () => undefined,
        onRefresh: () => undefined,
      })
      return (
        <div>
          <button onClick={() => restore(snapshotJson, '本地文件')}>开始恢复预览</button>
          {node}
        </div>
      )
    }

    const view = render(<Harness />)
    try {
      fireEvent.click(screen.getByRole('button', { name: '开始恢复预览' }))
      const msgEl = await screen.findByText(
        (content, el) =>
          !!el &&
          el.tagName === 'DIV' &&
          content.startsWith('用「') &&
          content.includes('本地文件') &&
          content.includes('OPFS'),
        {},
      )
      expect(msgEl.textContent).toContain('2 条')
      expect(msgEl.textContent).not.toContain('3 条')
      expect(msgEl.textContent).toContain('墓碑')
      fireEvent.click(screen.getByRole('button', { name: /取消|Cancel/ }))
      // 未点确定不应执行恢复，本地 3 条提示词仍在
      expect(await db.prompts.count()).toBe(3)
    } finally {
      view.unmount()
      await db.prompts.bulkDelete(['pm_n110_keep', 'pm_n110_del1', 'pm_n110_del2'])
    }
  })

  it('G0-SCOPE: 快照恢复确认文案明确披露删快照后新增、回滚墓碑与不恢复 OPFS/版本/运行记录', () => {
    const zh = translate('zh', 'safety.restore.confirm', { label: '本地文件' })
    const en = translate('en', 'safety.restore.confirm', { label: 'mirror.json' })
    expect(zh).toContain('本地文件')
    expect(zh).toContain('墓碑')
    expect(zh).toContain('OPFS')
    expect(zh).toContain('版本')
    expect(en).toContain('tombstones')
    expect(en).toContain('OPFS')
  })
})
