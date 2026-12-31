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
