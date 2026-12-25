import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decryptBundleJson, encryptBundleJson, isEncryptedBundle } from '../src/lib/bundle-crypto.ts'
import { toJsonBundle } from '../src/lib/exporters.ts'
import { contentHashOf } from '../src/lib/utils.ts'
import type { Prompt } from '../src/lib/types.ts'
import { useImportParse } from '../src/components/import/useImportParse.ts'
import { ExportDialog } from '../src/components/ExportDialog.tsx'

const PASS = '备份包口令-🔐-2026'
const NOW = 1_700_000_000_000

function makePrompt(): Prompt {
  return {
    id: 'pm_enc_1',
    title: '加密备份条目',
    content: '正文 {{topic}}',
    type: 'text',
    tags: ['标签甲'],
    groupId: null,
    sourceId: null,
    variables: [{ name: 'topic', label: '主题', value: '模型', required: true }],
    status: 'active',
    favorite: 1,
    pinned: 1,
    usageCount: 3,
    contentHash: contentHashOf('加密备份条目', '正文 {{topic}}'),
    createdAt: NOW,
    updatedAt: NOW,
  }
}

function makePlainBundle(): string {
  return toJsonBundle([makePrompt()], [], [])
}

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result ?? ''))
    r.onerror = () => reject(r.error ?? new Error('读取失败'))
    r.readAsText(blob, 'utf-8')
  })
}

beforeEach(async () => {
  const { db } = await import('../src/lib/db.ts')
  await db.open()
  await db.prompts.clear()
  await db.versions.clear()
  await db.projects.clear()
  await db.shots.clear()
})

describe('导入：加密备份包识别与解密预览（useImportParse）', () => {
  it('粘贴密文识别为加密备份包，不误走普通解析；错口令可重试，正确口令进入体检测览', async () => {
    const plain = makePlainBundle()
    const envelope = await encryptBundleJson(plain, PASS)
    const onParsed = vi.fn()
    const { result } = renderHook(() => useImportParse({ open: true, onParsed }))

    act(() => result.current.setRawText(envelope))
    await act(async () => {
      await result.current.doParseText()
    })
    expect(result.current.encrypted?.name).toBe('粘贴导入')
    expect(result.current.raws).toHaveLength(0)
    expect(result.current.bundle).toBeNull()
    expect(result.current.decryptError).toBe('')
    // 加密包绝不进入 parsePromptsDetailed / onParsed 普通流程
    expect(onParsed).not.toHaveBeenCalled()

    // 未填口令：提示错误但保留密文与输入
    await act(async () => {
      await result.current.decryptAndPreview()
    })
    expect(result.current.decryptError).toBe('请输入解密口令')
    expect(result.current.encrypted).not.toBeNull()

    // 错口令：统一错误文案，状态保留可重试
    act(() => result.current.setPassphrase('错误口令'))
    await act(async () => {
      await result.current.decryptAndPreview()
    })
    expect(result.current.decryptError).toBe('口令错误或备份包已损坏')
    expect(result.current.encrypted).not.toBeNull()
    expect(result.current.bundle).toBeNull()
    expect(result.current.passphrase).toBe('错误口令')

    // 正确口令：清空口令/密文，直接得到备份包体检预览
    act(() => result.current.setPassphrase(PASS))
    await act(async () => {
      await result.current.decryptAndPreview()
    })
    expect(result.current.decryptError).toBe('')
    expect(result.current.encrypted).toBeNull()
    expect(result.current.passphrase).toBe('')
    expect(result.current.bundle?.text).toBe(plain)
    expect(result.current.bundle?.preview.added).toBe(1)
    expect(onParsed).not.toHaveBeenCalled()
  })

  it('选择加密文件可识别；重置 / 切换来源 / 编辑文本会清空口令与加密状态', async () => {
    const envelope = await encryptBundleJson(makePlainBundle(), PASS)
    const onParsed = vi.fn()
    const { result } = renderHook(() => useImportParse({ open: true, onParsed }))

    const file = new File([envelope], 'prompt-forge-backup.json', { type: 'application/json' })
    await act(async () => {
      await result.current.doFile(file)
    })
    expect(result.current.encrypted?.name).toBe('prompt-forge-backup.json')
    expect(result.current.raws).toHaveLength(0)
    expect(result.current.bundle).toBeNull()

    // 切换来源清理口令与加密态
    act(() => result.current.setPassphrase(PASS))
    act(() => result.current.setMode('file'))
    expect(result.current.encrypted).toBeNull()
    expect(result.current.passphrase).toBe('')

    // 再粘贴识别后 resetParse 清理
    act(() => result.current.setMode('text'))
    act(() => result.current.setRawText(envelope))
    await act(async () => {
      await result.current.doParseText()
    })
    expect(result.current.encrypted).not.toBeNull()
    act(() => result.current.setPassphrase(PASS))
    act(() => result.current.resetParse())
    expect(result.current.encrypted).toBeNull()
    expect(result.current.passphrase).toBe('')
    expect(result.current.decryptError).toBe('')

    // 编辑粘贴内容使旧密文失效，清理加密态
    act(() => result.current.setRawText(envelope))
    await act(async () => {
      await result.current.doParseText()
    })
    expect(result.current.encrypted).not.toBeNull()
    act(() => result.current.setRawText('{"title":"改了"}'))
    expect(result.current.encrypted).toBeNull()
    expect(result.current.passphrase).toBe('')
  })

  it('明文备份包文件仍走原体检流程，不受加密逻辑影响', async () => {
    const plain = makePlainBundle()
    const onParsed = vi.fn()
    const { result } = renderHook(() => useImportParse({ open: true, onParsed }))

    const file = new File([plain], 'backup.json', { type: 'application/json' })
    await act(async () => {
      await result.current.doFile(file)
    })
    expect(result.current.encrypted).toBeNull()
    expect(result.current.bundle?.text).toBe(plain)
    expect(result.current.bundle?.preview.added).toBe(1)
    expect(onParsed).not.toHaveBeenCalled()
  })
})

describe('导出：JSON 备份包可选口令加密（ExportDialog）', () => {
  it('填写口令导出加密包，可用同一口令解密回原备份包；留空仍为明文导出', async () => {
    const blobs: Blob[] = []
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = vi.fn((b: Blob) => {
      blobs.push(b)
      return 'blob:mock'
    }) as unknown as typeof URL.createObjectURL
    URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL
    try {
      const onClose = vi.fn()
      const prompt = makePrompt()
      const { rerender } = render(
        <ExportDialog
          open
          onClose={onClose}
          scoped={[prompt]}
          all={[prompt]}
          groups={[]}
          sources={[]}
          scopeLabel="全部"
        />,
      )
      const pwd = screen.getByLabelText('加密口令（可选）') as HTMLInputElement
      expect(pwd.type).toBe('password')
      fireEvent.change(pwd, { target: { value: PASS } })
      fireEvent.click(screen.getByRole('button', { name: '导出' }))
      await waitFor(() => expect(blobs).toHaveLength(1), { timeout: 5000 })
      await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 5000 })

      const envelopeJson = await readBlob(blobs[0])
      const envelope = JSON.parse(envelopeJson) as unknown
      expect(isEncryptedBundle(envelope)).toBe(true)
      expect(envelopeJson).not.toContain('加密备份条目')
      const plain = await decryptBundleJson(envelopeJson, PASS)
      const parsed = JSON.parse(plain) as { format: string; prompts: { title: string }[] }
      expect(parsed.format).toBe('prompt-forge')
      expect(parsed.prompts[0]?.title).toBe('加密备份条目')

      // 留空口令 = 明文导出（原有流程）
      const onClose2 = vi.fn()
      rerender(
        <ExportDialog
          open={false}
          onClose={onClose2}
          scoped={[prompt]}
          all={[prompt]}
          groups={[]}
          sources={[]}
          scopeLabel="全部"
        />,
      )
      rerender(
        <ExportDialog
          open
          onClose={onClose2}
          scoped={[prompt]}
          all={[prompt]}
          groups={[]}
          sources={[]}
          scopeLabel="全部"
        />,
      )
      const pwd2 = screen.getByLabelText('加密口令（可选）') as HTMLInputElement
      expect(pwd2.value).toBe('')
      fireEvent.click(screen.getByRole('button', { name: '导出' }))
      await waitFor(() => expect(blobs).toHaveLength(2), { timeout: 5000 })
      const plainText = await readBlob(blobs[1])
      expect(JSON.parse(plainText).format).toBe('prompt-forge')
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })
})
