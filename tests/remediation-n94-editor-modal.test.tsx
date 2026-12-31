import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/lib/db.ts'
import { updatePrompt } from '../src/lib/prompt-actions.ts'
import { saveRetention } from '../src/lib/maintenance.ts'
import { resolveBindings } from '../src/lib/shortcuts.ts'
import { useGlobalShortcuts } from '../src/hooks/useGlobalShortcuts.ts'
import { useUI } from '../src/store.ts'
import { Modal } from '../src/components/ui.tsx'
import { PromptEditor } from '../src/components/PromptEditor.tsx'
import type { Prompt } from '../src/lib/types.ts'

const ctl = vi.hoisted(() => ({
  beforeUpdate: null as null | (() => Promise<void>),
  beforeCreate: null as null | (() => Promise<void>),
}))

vi.mock('../src/lib/markdown.ts', () => ({ renderMarkdown: async (s: string) => `<p>${s}</p>` }))

vi.mock('../src/lib/actions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/actions.ts')>()
  return {
    ...actual,
    updatePrompt: async (...args: Parameters<typeof actual.updatePrompt>) => {
      if (ctl.beforeUpdate) await ctl.beforeUpdate()
      return actual.updatePrompt(...args)
    },
    createPrompt: async (...args: Parameters<typeof actual.createPrompt>) => {
      if (ctl.beforeCreate) await ctl.beforeCreate()
      return actual.createPrompt(...args)
    },
  }
})

const mkPrompt = (id: string, extra: Partial<Prompt> = {}): Prompt => ({
  id,
  title: 'T_' + id,
  content: 'C_' + id,
  type: 'text',
  tags: [],
  variables: [],
  status: 'active',
  favorite: 0,
  pinned: 0,
  usageCount: 0,
  groupId: null,
  sourceId: null,
  contentHash: 'h_' + id,
  createdAt: 1000,
  updatedAt: 1000,
  ...extra,
})

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  ctl.beforeUpdate = null
  ctl.beforeCreate = null
  useUI.setState({
    toasts: [],
    dialog: null,
    selected: new Set(),
    undoStack: [],
    editingId: null,
    shortcutBindings: resolveBindings({}),
  } as Partial<ReturnType<typeof useUI.getState>>)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('N94 Wave 2a：编辑器、版本快照与弹层隔离', () => {
  it('DEV-01: requestClose 在途保存期间继续输入的内容必须在关闭前落库（不丢稿）', async () => {
    const gate = deferred()
    const started = deferred()
    let calls = 0
    ctl.beforeUpdate = async () => {
      calls++
      if (calls === 1) {
        started.resolve()
        await gate.promise
      }
    }
    const pe = mkPrompt('pe_close', { title: '初始标题' })
    await db.prompts.put(pe)

    function Host(): ReactNode {
      const [open, setOpen] = useState(true)
      return open ? (
        <PromptEditor prompt={pe} creating={false} groups={[]} tags={[]} sources={[]} onClose={() => setOpen(false)} />
      ) : null
    }
    render(<Host />)
    const titleInput = (await waitFor(() => {
      const el = document.querySelector('input')
      if (!el) throw new Error('no title input')
      return el as HTMLInputElement
    })) as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: 'v1-save-start' } })

    const closeBtn = document.querySelector('button[title="关闭"]') as HTMLButtonElement
    expect(closeBtn).toBeTruthy()
    fireEvent.click(closeBtn)
    await started.promise

    // 保存尚未完成时用户又输入了 v2
    const inp2 = document.querySelector('input') as HTMLInputElement
    fireEvent.change(inp2, { target: { value: 'v2-typed-during-close-save' } })
    gate.resolve()

    await waitFor(
      () => {
        if (document.querySelector('input')) throw new Error('drawer still mounted')
      },
      { timeout: 4000 },
    )
    await new Promise((r) => setTimeout(r, 150))
    const finalRow = await db.prompts.get('pe_close')
    expect(finalRow?.title).toBe('v2-typed-during-close-save')
  }, 15_000)

  it('DEV-02: 新建草稿 Ctrl+S 首次 create 在途时点「丢弃」，不得把草稿写进数据库', async () => {
    const gate = deferred()
    const started = deferred()
    let calls = 0
    ctl.beforeCreate = async () => {
      calls++
      if (calls === 1) {
        started.resolve()
        await gate.promise
      }
    }

    function Host(): ReactNode {
      const [open, setOpen] = useState(true)
      return open ? (
        <PromptEditor prompt={null} creating={true} groups={[]} tags={[]} sources={[]} onClose={() => setOpen(false)} />
      ) : null
    }
    render(<Host />)
    const titleInput = (await waitFor(() => {
      const el = document.querySelector('input')
      if (!el) throw new Error('no title input')
      return el as HTMLInputElement
    })) as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: 'should-be-discarded-draft' } })

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    await started.promise

    const closeBtn = document.querySelector('button[title="关闭"]') as HTMLButtonElement
    fireEvent.click(closeBtn)

    const discardBtn = (await waitFor(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim() === '丢弃')
      if (!b) throw new Error('discard button not found')
      return b as HTMLButtonElement
    })) as HTMLButtonElement
    fireEvent.click(discardBtn)

    await waitFor(() => {
      if (document.querySelector('.pf-drawer')) throw new Error('editor drawer still mounted')
    })
    gate.resolve()
    await new Promise((r) => setTimeout(r, 300))

    const rows = await db.prompts.toArray()
    expect(rows.map((r) => r.title)).not.toContain('should-be-discarded-draft')
    expect(rows.length).toBe(0)
  }, 15_000)

  it('DEV-07: 合并窗口内连续编辑保留窗口起点的原始版本正文', async () => {
    let nowV = 1_700_000_100_000
    vi.spyOn(Date, 'now').mockImplementation(() => nowV)
    await saveRetention({ versionMergeSec: 60 })
    const pv = mkPrompt('pv_merge', { content: 'ORIGINAL' })
    await db.prompts.put(pv)

    nowV += 1000
    await updatePrompt('pv_merge', { content: 'EDIT_1' })
    nowV += 1000
    await updatePrompt('pv_merge', { content: 'EDIT_2' })

    const vers = await db.versions.where('promptId').equals('pv_merge').toArray()
    expect(vers.length).toBe(1)
    expect(vers.map((v) => v.content)).toContain('ORIGINAL')
  })

  it('PM-03a: 设置弹窗或 Modal 打开时按 Delete 不得把背景选中条目移入回收站', async () => {
    await db.prompts.put(mkPrompt('pk', { title: '背景选中项', status: 'active' }))
    useUI.setState({ dialog: 'settings', selected: new Set(['pk']) } as never)
    renderHook(() => useGlobalShortcuts())
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 100))
    })
    expect((await db.prompts.get('pk'))?.status).toBe('active')
  })

  it('PM-03b: 叠放的 Modal 按一次 Escape 只关闭最上层，不连锁关闭下层', async () => {
    const onOuter = vi.fn()
    const onInner = vi.fn()
    const first = render(
      <Modal open onClose={onOuter} title="外层弹窗">
        外层
      </Modal>,
    )
    // 外层先挂载，随后第二层（如确认弹窗）挂载到栈顶
    first.rerender(
      <>
        <Modal open onClose={onOuter} title="外层弹窗">
          外层
        </Modal>
        <Modal open onClose={onInner} title="内层确认">
          内层
        </Modal>
      </>,
    )
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onInner).toHaveBeenCalledTimes(1)
    expect(onOuter).toHaveBeenCalledTimes(0)

    // 内层卸载后，外层恢复响应 Escape
    first.rerender(
      <Modal open onClose={onOuter} title="外层弹窗">
        外层
      </Modal>,
    )
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onOuter).toHaveBeenCalledTimes(1)
  })
})
