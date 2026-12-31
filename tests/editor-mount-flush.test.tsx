import { fireEvent, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/lib/db.ts'
import { getLang, translate } from '../src/lib/i18n.ts'
import { useUI } from '../src/store.ts'
import { PromptEditor } from '../src/components/PromptEditor.tsx'
import type { Prompt } from '../src/lib/types.ts'

const actionCtl = vi.hoisted(() => ({ beforeUpdate: null as null | (() => Promise<void>) }))

vi.mock('../src/lib/actions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/actions.ts')>()
  return {
    ...actual,
    updatePrompt: async (...args: Parameters<typeof actual.updatePrompt>) => {
      if (actionCtl.beforeUpdate) await actionCtl.beforeUpdate()
      return actual.updatePrompt(...args)
    },
  }
})

vi.mock('../src/lib/markdown.ts', () => ({
  renderMarkdown: async (src: string) => `<p>${src}</p>`,
}))

vi.mock('../src/lib/persistence-core.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/persistence-core.ts')>()
  return {
    ...actual,
    writeMirrorFile: async () => true,
  }
})

const mkPrompt = (id: string, extra: Partial<Prompt> = {}): Prompt =>
  ({
    id,
    title: `初始标题-${id}`,
    content: `初始正文-${id}`,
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

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  actionCtl.beforeUpdate = null
  useUI.setState({ toasts: [] })
})

describe('PromptEditor 组件挂载级草稿保存与防抖落库（供 check-editor.mjs 挂载断言调用）', () => {
  it('挂载既有提示词后修改标题：不手动保存，防抖计时到点后自动写入真实 IndexedDB', async () => {
    const p = mkPrompt('p_auto_flush', { title: '挂载前标题' })
    await db.prompts.put(p)

    render(<PromptEditor prompt={p} creating={false} groups={[]} tags={[]} sources={[]} onClose={() => {}} />)
    expect(translate(getLang(), 'editor.titlePlaceholder')).toBeTruthy()
    const titleInput = (await waitFor(() => {
      const el = document.querySelector('input')
      expect(el).toBeTruthy()
      return el as HTMLInputElement
    })) as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: '防抖自动落库标题' } })

    // 纯函数 flushPolicy 声明 1400ms 防抖；这里断言真实挂载组件确实按该策略调度并把最新草稿写进 DB
    await waitFor(
      async () => {
        const row = await db.prompts.get('p_auto_flush')
        expect(row?.title).toBe('防抖自动落库标题')
      },
      { timeout: 5000, interval: 100 },
    )
  })

  it('挂载既有提示词后修改正文并按 Ctrl+S：立即写入最新正文到 IndexedDB', async () => {
    const p = mkPrompt('p_ctrls', { title: '快捷键标题', content: '旧正文' })
    await db.prompts.put(p)

    render(<PromptEditor prompt={p} creating={false} groups={[]} tags={[]} sources={[]} onClose={() => {}} />)
    const contentInput = (await waitFor(() => {
      const el = document.querySelector('textarea')
      expect(el).toBeTruthy()
      return el as HTMLTextAreaElement
    })) as HTMLTextAreaElement
    fireEvent.change(contentInput, { target: { value: '组件内新正文 {{topic}}' } })
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    await waitFor(
      async () => {
        const row = await db.prompts.get('p_ctrls')
        expect(row?.content).toBe('组件内新正文 {{topic}}')
      },
      { timeout: 3000, interval: 50 },
    )
  })
})

describe('N90 聚焦 F-12/F-28 挂载组件在途写期间改稿并关闭/卸载不丢最新草稿', () => {
  it('首次 update 在途时继续输入 v2 并卸载：排空兜底把最新标题 v2 写入 DB（base 版本漏写在途尾部草稿）', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    let startedFirst!: () => void
    const firstStarted = new Promise<void>((r) => {
      startedFirst = r
    })
    let calls = 0
    actionCtl.beforeUpdate = async () => {
      calls++
      if (calls === 1) {
        startedFirst()
        await firstGate
      }
    }

    const p = mkPrompt('p_inflight_close', { title: 'before' })
    await db.prompts.put(p)
    const view = render(
      <PromptEditor prompt={p} creating={false} groups={[]} tags={[]} sources={[]} onClose={() => {}} />,
    )
    const titleInput = (await waitFor(() => {
      const el = document.querySelector('input')
      expect(el).toBeTruthy()
      return el as HTMLInputElement
    })) as HTMLInputElement

    fireEvent.change(titleInput, { target: { value: 'v1-first' } })
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })
    await firstStarted

    fireEvent.change(titleInput, { target: { value: 'v2-during-inflight' } })
    // 在途写未完成时直接卸载（如切换路由/关闭外层）：卸载兜底必须在在途结束后追加保存最新草稿
    view.unmount()
    releaseFirst()

    await waitFor(
      async () => {
        const row = await db.prompts.get('p_inflight_close')
        expect(row?.title).toBe('v2-during-inflight')
      },
      { timeout: 4000, interval: 50 },
    )
  })
})
