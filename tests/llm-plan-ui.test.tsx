import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { db } from '../src/lib/db.ts'
import { clearLlmSessionKey } from '../src/lib/llm-key-session.ts'
import { LlmPlanDialog } from '../src/components/studio/LlmPlanDialog.tsx'
import type { HttpInit } from '../src/lib/http.ts'

const PROJECT_ID = 'prj_llm_ui'

const plan = {
  shots: [
    {
      title: '镜头A',
      durationSec: 5,
      camera: '中景',
      action: '主角走入雨夜',
      prompt: '霓虹雨夜街道，中景推近',
      negative: '模糊',
    },
  ],
  planSteps: [{ title: '审核关键帧', kind: 'checkpoint' }],
}

function chatResponse(): Response {
  return new Response(
    JSON.stringify({
      model: 'gpt-4o-mini',
      choices: [{ message: { role: 'assistant', content: `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`` } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

let originalFetch: typeof globalThis.fetch

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.settings.clear()
  await db.projects.clear()
  await db.shots.clear()
  await db.plans.clear()
  clearLlmSessionKey()
  await db.projects.put({
    id: PROJECT_ID,
    title: '雨夜归途',
    logline: '找回怀表',
    targetDurationSec: 30,
    aspect: '16:9',
    style: 'noir',
    status: 'storyboard',
    createdAt: 1,
    updatedAt: 1,
  })
  originalFetch = globalThis.fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

async function openDialog(onClose: () => void) {
  render(<LlmPlanDialog open onClose={onClose} projectId={PROJECT_ID} />)
  const baseInput = screen.getByPlaceholderText('https://api.openai.com/v1') as HTMLInputElement
  await waitFor(() => expect(baseInput.value).toBe('https://api.openai.com/v1'))
  return baseInput
}

describe('LlmPlanDialog：AI 生成分镜计划 UI 闭环', () => {
  it('浏览器路径：填写 Key → 生成 → 预览 → 确认写入项目；Key 不落库', async () => {
    const calls: { url: string; init?: HttpInit }[] = []
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: HttpInit) => {
      calls.push({ url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init })
      return chatResponse()
    }) as unknown as typeof globalThis.fetch

    const onClose = vi.fn()
    await openDialog(onClose)
    // 浏览器/非 Windows 路径的明确披露
    expect(screen.getByText(/仅保留在当前页面会话内存/)).toBeTruthy()

    const keyInput = screen.getByPlaceholderText('sk-…（仅保留在当前会话内存，不落盘）') as HTMLInputElement
    fireEvent.change(keyInput, { target: { value: 'sk-ui-secret' } })
    fireEvent.change(screen.getByPlaceholderText(/三镜完成起承转合/), { target: { value: '突出雨夜霓虹' } })

    fireEvent.click(screen.getByRole('button', { name: /生成分镜计划/ }))
    await screen.findByText('镜头A')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions')
    expect(calls[0].init?.method).toBe('POST')
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe('Bearer sk-ui-secret')
    expect(String(calls[0].init?.body)).toContain('突出雨夜霓虹')

    // 预览显示镜头与计划步骤；确认前不写库、不落 Key
    expect(screen.getByText(/审核关键帧/)).toBeTruthy()
    expect(await db.shots.where('projectId').equals(PROJECT_ID).count()).toBe(0)
    expect(JSON.stringify(await db.settings.toArray())).not.toContain('sk-ui-secret')

    fireEvent.click(screen.getByRole('button', { name: /确认写入项目（1 镜）/ }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    const shots = await db.shots.where('projectId').equals(PROJECT_ID).sortBy('order')
    expect(shots).toHaveLength(1)
    expect(shots[0]).toMatchObject({
      order: 0,
      durationSec: 5,
      camera: '中景',
      action: '主角走入雨夜',
      prompt: '霓虹雨夜街道，中景推近',
      negative: '模糊',
      status: 'draft',
    })
    expect(JSON.stringify(await db.settings.toArray())).not.toContain('sk-ui-secret')
  })

  it('生成中可取消：中止请求、不出现预览、按钮恢复', async () => {
    let sawSignal: AbortSignal | undefined
    globalThis.fetch = vi.fn((_input: string | URL | Request, init?: HttpInit) => {
      sawSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal
        const fail = () => reject(new DOMException('The operation was aborted.', 'AbortError'))
        if (sig?.aborted) return fail()
        sig?.addEventListener('abort', fail, { once: true })
      })
    }) as unknown as typeof globalThis.fetch

    const onClose = vi.fn()
    await openDialog(onClose)
    fireEvent.click(screen.getByRole('button', { name: /生成分镜计划/ }))
    const cancel = await screen.findByRole('button', { name: '取消生成' })
    await waitFor(() => expect(sawSignal).toBeTruthy())
    fireEvent.click(cancel)
    await waitFor(() => expect(sawSignal?.aborted).toBe(true))
    // 取消后回到可生成状态，不出现预览/确认写入
    await screen.findByRole('button', { name: /生成分镜计划/ })
    expect(screen.queryByRole('button', { name: /确认写入项目/ })).toBeNull()
    expect(await db.shots.where('projectId').equals(PROJECT_ID).count()).toBe(0)
    expect(onClose).not.toHaveBeenCalled()
  })
})
