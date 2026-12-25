import { createElement } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ASSEMBLY_CANCELED_ERROR,
  assembleProjectOnDesktop,
  buildUploadPlan,
  cancelAssembly,
  isValidClipName,
  isValidJobId,
  newAssemblyJobId,
  normalizeOutputName,
  probeFfmpeg,
  safeOutputFileName,
  toUploadMetaHeader,
  type AssemblyDesktopDeps,
  type AssemblyProjectData,
} from '../src/lib/assembly-desktop.ts'
import { db } from '../src/lib/db.ts'
import { setLang } from '../src/lib/i18n.ts'
import { AssemblyDesktopPanel } from '../src/components/studio/AssemblyDesktopPanel.tsx'
import type { ProjectAsset, Shot, VideoProject } from '../src/lib/types.ts'

const { invokeMock, readAssetMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  readAssetMock: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))

vi.mock('../src/lib/assets.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/assets.ts')>()
  return { ...actual, readProjectAsset: readAssetMock }
})

const NOW = 1_700_000_000_000

function makeShot(over: Partial<Shot> = {}): Shot {
  return {
    id: 's1',
    projectId: 'p1',
    order: 0,
    durationSec: 5,
    camera: '',
    action: '',
    prompt: '',
    status: 'draft',
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  }
}

function makeClip(over: Partial<ProjectAsset> = {}): ProjectAsset {
  return {
    id: 'a1',
    projectId: 'p1',
    shotId: 's1',
    kind: 'clip',
    uri: 'opfs:/assets/p1/a1.mp4',
    createdAt: NOW,
    ...over,
  }
}

function makeProject(over: Partial<VideoProject> = {}): VideoProject {
  return {
    id: 'p1',
    title: '测试项目',
    logline: '',
    targetDurationSec: 10,
    aspect: '16:9',
    style: '',
    status: 'draft',
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  }
}

function decodeMetaHeader(header: string): unknown {
  const bin = atob(header)
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
  return JSON.parse(new TextDecoder().decode(bytes))
}

function blobOf(...bytes: number[]): Blob {
  return new Blob([new Uint8Array(bytes)])
}

function depsFor(data: AssemblyProjectData, blobs: Record<string, Blob | null>): AssemblyDesktopDeps {
  return {
    loadProject: async () => data,
    readAsset: async (uri) => blobs[uri] ?? null,
  }
}

function progressRecorder() {
  const events: { stage: string; current: number; total: number }[] = []
  return { events, onProgress: (p: { stage: string; current: number; total: number }) => events.push(p) }
}

beforeEach(() => {
  invokeMock.mockReset()
  readAssetMock.mockReset()
})

afterEach(() => {
  cleanup()
  setLang('zh')
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('assembly-desktop 纯逻辑', () => {
  it('job / 片段名校验与 Rust 白名单一致', () => {
    for (const ok of ['asm-abc12345', 'abcdefgh', 'job-2026-12-25-0001']) {
      expect(isValidJobId(ok), ok).toBe(true)
    }
    for (const bad of ['', 'short', 'ASM-ABC12345', 'asm_abc12345', 'asm/abc12345', '任务标识123456', 'a'.repeat(41)]) {
      expect(isValidJobId(bad), bad).toBe(false)
    }
    for (const ok of ['shot-001.mp4', 'a', 'A_b-c.1.final', 'a'.repeat(80)]) {
      expect(isValidClipName(ok), ok).toBe(true)
    }
    for (const bad of ['', '.hidden', '..', 'a..mp4', '../a.mp4', 'a/b.mp4', 'a b.mp4', 'a'.repeat(81)]) {
      expect(isValidClipName(bad), bad).toBe(false)
    }
  })

  it('输出名归一/清洗始终得到合法单段文件名', () => {
    expect(normalizeOutputName('final')).toBe('final.mp4')
    expect(normalizeOutputName('  final-1  ')).toBe('final-1.mp4')
    expect(normalizeOutputName('-.-my-film-.mp4')).toBe('my-film-.mp4')
    expect(normalizeOutputName('FINAL.MP4')).toBe('FINAL.MP4')
    expect(normalizeOutputName('a..b')).toBe('a..b.mp4')
    expect(normalizeOutputName('a'.repeat(150))).toBe(`${'a'.repeat(100)}.mp4`)
    for (const bad of ['', '   ', '.', '..', '-.-', '../evil.mp4', 'a/b.mp4', 'a b.mp4', '$().mp4']) {
      expect(normalizeOutputName(bad), bad).toBeNull()
    }

    const samples = ['final', '我的项目', '../evil name$.mp4', 'a/b\\c.mp4', '  spaced title  ', '', 'a'.repeat(300)]
    for (const raw of samples) {
      const safe = safeOutputFileName(raw)
      expect(normalizeOutputName(safe), `${raw} → ${safe}`).toBe(safe)
    }
    expect(safeOutputFileName('我的项目')).toMatch(/^project-[a-z0-9]+\.mp4$/)
    expect(safeOutputFileName('../evil name$.mp4')).toBe('evilname.mp4')
  })

  it('上传元数据头为 base64(JSON({job,name}))，非法输入抛错', () => {
    const header = toUploadMetaHeader({ job: 'asm-abc12345', name: 'shot-001.mp4' })
    expect(decodeMetaHeader(header)).toEqual({ job: 'asm-abc12345', name: 'shot-001.mp4' })
    expect(() => toUploadMetaHeader({ job: 'BAD', name: 'shot-001.mp4' })).toThrow()
    expect(() => toUploadMetaHeader({ job: 'asm-abc12345', name: '../x.mp4' })).toThrow()
  })

  it('job id 生成匹配 [a-z0-9-]{8,40}', () => {
    for (const now of [0, 1, NOW, NOW + 123456789]) {
      const id = newAssemblyJobId(now)
      expect(isValidJobId(id), id).toBe(true)
      expect(id.startsWith('asm-')).toBe(true)
    }
  })

  it('buildUploadPlan 按镜序取最新可读片段，缺失镜头单列并生成可排序文件名', () => {
    const shots = [makeShot({ id: 's3', order: 2 }), makeShot({ id: 's1', order: 0 }), makeShot({ id: 's2', order: 1 })]
    const assets = [
      makeClip({ id: 'a1', shotId: 's1', uri: 'opfs:/assets/p1/a1.mp4', createdAt: 1 }),
      makeClip({ id: 'a2', shotId: 's1', uri: 'opfs:/assets/p1/a2.mp4', createdAt: 2 }),
      makeClip({ id: 'b1', shotId: 's2', uri: 'opfs:/assets/p1/b1.mp4', createdAt: 3 }),
      makeClip({ id: 'c1', shotId: 's3', uri: 'opfs:/assets/p1/c1.mp4', createdAt: 1 }),
      makeClip({ id: 'k1', shotId: 's1', kind: 'keyframe', uri: 'opfs:/assets/p1/k1.png', createdAt: 99 }),
    ]
    const plan = buildUploadPlan(shots, assets, ['a1', 'a2', 'c1'])
    expect(plan.clips.map((c) => [c.index, c.shotId, c.assetId, c.name])).toEqual([
      [1, 's1', 'a2', 'shot-001.mp4'],
      [3, 's3', 'c1', 'shot-003.mp4'],
    ])
    expect(plan.missing).toEqual([{ index: 2, shotId: 's2' }])
    expect(plan.total).toBe(2)

    // 最新片段不可读时回退到更旧的可读片段（与 projectpackage 的“最新可用”一致）
    const fallback = buildUploadPlan(shots, assets, ['a1'])
    expect(fallback.clips.map((c) => c.assetId)).toEqual(['a1'])
    expect(fallback.total).toBe(1)
    expect(fallback.missing.map((m) => m.shotId)).toEqual(['s2', 's3'])

    // 4 位宽序号（≥1000 镜时仍可字典序排序）
    const many = Array.from({ length: 1000 }, (_, i) => makeShot({ id: `m${i}`, order: i }))
    const manyAssets = many.map((s, i) => makeClip({ id: `ma${i}`, shotId: s.id, uri: `opfs:/assets/p1/ma${i}.mp4` }))
    const manyPlan = buildUploadPlan(
      many,
      manyAssets,
      manyAssets.map((a) => a.id),
    )
    expect(manyPlan.clips[0].name).toBe('shot-0001.mp4')
    expect(manyPlan.clips[999].name).toBe('shot-1000.mp4')
    expect([...manyPlan.clips.map((c) => c.name)].sort()).toEqual(manyPlan.clips.map((c) => c.name))
  })
})

describe('assembly-desktop 编排', () => {
  it('probeFfmpeg 返回可用信息；调用失败返回结构化不可用', async () => {
    invokeMock.mockResolvedValueOnce({
      available: true,
      path: '/usr/bin/ffmpeg',
      version: 'ffmpeg version 7.0',
    })
    expect(await probeFfmpeg()).toEqual({
      available: true,
      path: '/usr/bin/ffmpeg',
      version: 'ffmpeg version 7.0',
    })
    expect(invokeMock.mock.calls[0][0]).toBe('pf_ffmpeg_probe')

    invokeMock.mockRejectedValueOnce('无法定位应用数据目录')
    const failed = await probeFfmpeg()
    expect(failed.available).toBe(false)
    expect(failed.reason).toBe('无法定位应用数据目录')
  })

  it('成功流程：逐个上传（raw 字节 + 元数据头）后 run，保留 missing 与进度', async () => {
    const shots = [makeShot({ id: 's1', order: 0 }), makeShot({ id: 's2', order: 1 }), makeShot({ id: 's3', order: 2 })]
    const assets = [
      makeClip({ id: 'a1', shotId: 's1', uri: 'opfs:/assets/p1/a1.mp4', createdAt: 1 }),
      makeClip({ id: 'b1', shotId: 's2', uri: 'https://example.com/b1.mp4', createdAt: 2 }),
      makeClip({ id: 'c1', shotId: 's3', uri: 'opfs:/assets/p1/c1.mp4', createdAt: 1 }),
    ]
    const data: AssemblyProjectData = { project: makeProject(), shots, assets }
    const blobs = {
      'opfs:/assets/p1/a1.mp4': blobOf(1, 2, 3),
      'opfs:/assets/p1/c1.mp4': blobOf(4, 5),
    }
    const calls: { cmd: string; args: unknown; options?: { headers?: Record<string, string> } }[] = []
    invokeMock.mockImplementation(
      async (cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => {
        calls.push({ cmd, args, options })
        if (cmd === 'pf_assembly_run') {
          return { path: '/data/exports/final.mp4', bytes: 2048, elapsedMs: 1234 }
        }
        return undefined
      },
    )
    const rec = progressRecorder()
    const res = await assembleProjectOnDesktop('p1', {
      jobId: 'asm-testjob01',
      outputName: 'final',
      onProgress: rec.onProgress,
      deps: depsFor(data, blobs),
    })

    expect(res).toEqual({
      ok: true,
      result: { path: '/data/exports/final.mp4', bytes: 2048, elapsedMs: 1234 },
      missing: [{ index: 2, shotId: 's2' }],
    })
    const uploads = calls.filter((c) => c.cmd === 'pf_assembly_upload')
    expect(uploads).toHaveLength(2)
    expect(Array.from(uploads[0].args as Uint8Array)).toEqual([1, 2, 3])
    expect(Array.from(uploads[1].args as Uint8Array)).toEqual([4, 5])
    expect(uploads[0].args instanceof Uint8Array).toBe(true)
    expect(decodeMetaHeader(uploads[0].options?.headers?.['x-pf-assembly-meta'] ?? '')).toEqual({
      job: 'asm-testjob01',
      name: 'shot-001.mp4',
    })
    expect(decodeMetaHeader(uploads[1].options?.headers?.['x-pf-assembly-meta'] ?? '')).toEqual({
      job: 'asm-testjob01',
      name: 'shot-003.mp4',
    })
    const runCalls = calls.filter((c) => c.cmd === 'pf_assembly_run')
    expect(runCalls).toHaveLength(1)
    expect(runCalls[0].args).toEqual({ job: 'asm-testjob01', outputName: 'final.mp4' })
    expect(calls.some((c) => c.cmd === 'pf_assembly_cancel')).toBe(false)

    expect(rec.events).toEqual([
      { stage: 'preparing', current: 0, total: 0 },
      { stage: 'uploading', current: 0, total: 2 },
      { stage: 'uploading', current: 1, total: 2 },
      { stage: 'uploading', current: 2, total: 2 },
      { stage: 'running', current: 2, total: 2 },
      { stage: 'done', current: 2, total: 2 },
    ])
  })

  it('最新片段不可读时回退到更旧的可读片段（读取 null 跳过）', async () => {
    const shots = [makeShot({ id: 's1', order: 0 })]
    const assets = [
      makeClip({ id: 'old', shotId: 's1', uri: 'opfs:/assets/p1/old.mp4', createdAt: 1 }),
      makeClip({ id: 'new', shotId: 's1', uri: 'opfs:/assets/p1/new.mp4', createdAt: 2 }),
    ]
    const data: AssemblyProjectData = { project: makeProject(), shots, assets }
    invokeMock.mockResolvedValue(undefined)
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'pf_assembly_run') return { path: '/x.mp4', bytes: 1, elapsedMs: 1 }
      return undefined
    })
    const res = await assembleProjectOnDesktop('p1', {
      jobId: 'asm-fallback1',
      outputName: 'x',
      deps: depsFor(data, { 'opfs:/assets/p1/old.mp4': blobOf(7, 7) }),
    })
    expect(res.ok).toBe(true)
    const upload = invokeMock.mock.calls.find((c) => c[0] === 'pf_assembly_upload')
    expect(Array.from(upload?.[1] as Uint8Array)).toEqual([7, 7])
  })

  it('没有可上传片段时返回明确中文错误且不上传/不运行', async () => {
    const shots = [makeShot({ id: 's1', order: 0 })]
    const assets = [
      makeClip({ id: 'ext', shotId: 's1', uri: 'https://example.com/ext.mp4', createdAt: 2 }),
      makeClip({ id: 'gone', shotId: 's1', uri: 'opfs:/assets/p1/gone.mp4', createdAt: 1 }),
    ]
    const res = await assembleProjectOnDesktop('p1', {
      jobId: 'asm-noclips01',
      deps: depsFor({ project: makeProject(), shots, assets }, {}),
    })
    expect(res).toEqual({ ok: false, error: '没有可拼接的片段：请先为镜头生成或添加可读取的片段' })
    expect(invokeMock).not.toHaveBeenCalled()

    const missingProject = await assembleProjectOnDesktop('missing', { deps: depsFor({ shots, assets }, {}) })
    expect(missingProject).toEqual({ ok: false, error: '项目不存在' })
  })

  it('上传失败：中止后续上传、调用 cancel 清理并保留 Rust 错误文本', async () => {
    const shots = [makeShot({ id: 's1', order: 0 }), makeShot({ id: 's2', order: 1 })]
    const assets = [
      makeClip({ id: 'a1', shotId: 's1', uri: 'opfs:/assets/p1/a1.mp4' }),
      makeClip({ id: 'a2', shotId: 's2', uri: 'opfs:/assets/p1/a2.mp4' }),
    ]
    const calls: string[] = []
    invokeMock.mockImplementation(async (cmd: string) => {
      calls.push(cmd)
      if (cmd === 'pf_assembly_upload') throw '片段超过 512MB 上限'
      if (cmd === 'pf_assembly_cancel') return false
      throw new Error(`不应调用 ${cmd}`)
    })
    const res = await assembleProjectOnDesktop('p1', {
      jobId: 'asm-uploadfail',
      outputName: 'out',
      deps: depsFor(
        { project: makeProject(), shots, assets },
        { 'opfs:/assets/p1/a1.mp4': blobOf(1), 'opfs:/assets/p1/a2.mp4': blobOf(2) },
      ),
    })
    expect(res).toEqual({ ok: false, error: '片段超过 512MB 上限' })
    expect(calls.filter((c) => c === 'pf_assembly_upload')).toHaveLength(1)
    expect(calls).toContain('pf_assembly_cancel')
    expect(calls).not.toContain('pf_assembly_run')
  })

  it('AbortSignal 取消：上传中停止后续上传并调用 cancel', async () => {
    const shots = [makeShot({ id: 's1', order: 0 }), makeShot({ id: 's2', order: 1 })]
    const assets = [
      makeClip({ id: 'a1', shotId: 's1', uri: 'opfs:/assets/p1/a1.mp4' }),
      makeClip({ id: 'a2', shotId: 's2', uri: 'opfs:/assets/p1/a2.mp4' }),
    ]
    const controller = new AbortController()
    const calls: string[] = []
    invokeMock.mockImplementation(async (cmd: string) => {
      calls.push(cmd)
      if (cmd === 'pf_assembly_upload') {
        controller.abort()
        return undefined
      }
      if (cmd === 'pf_assembly_cancel') return false
      throw new Error(`不应调用 ${cmd}`)
    })
    const res = await assembleProjectOnDesktop('p1', {
      jobId: 'asm-abortup01',
      outputName: 'out',
      signal: controller.signal,
      deps: depsFor(
        { project: makeProject(), shots, assets },
        { 'opfs:/assets/p1/a1.mp4': blobOf(1), 'opfs:/assets/p1/a2.mp4': blobOf(2) },
      ),
    })
    expect(res).toEqual({ ok: false, error: ASSEMBLY_CANCELED_ERROR, canceled: true })
    expect(calls.filter((c) => c === 'pf_assembly_upload')).toHaveLength(1)
    expect(calls).toContain('pf_assembly_cancel')
    expect(calls).not.toContain('pf_assembly_run')
  })

  it('运行中 AbortSignal 取消：cancel 终止 ffmpeg，run 的“已取消”映射为取消结果', async () => {
    const shots = [makeShot({ id: 's1', order: 0 })]
    const assets = [makeClip({ id: 'a1', shotId: 's1', uri: 'opfs:/assets/p1/a1.mp4' })]
    const controller = new AbortController()
    const calls: string[] = []
    invokeMock.mockImplementation(async (cmd: string) => {
      calls.push(cmd)
      if (cmd === 'pf_assembly_upload') return undefined
      if (cmd === 'pf_assembly_run') {
        controller.abort()
        throw '已取消'
      }
      if (cmd === 'pf_assembly_cancel') return true
      throw new Error(`不应调用 ${cmd}`)
    })
    const res = await assembleProjectOnDesktop('p1', {
      jobId: 'asm-abortrun1',
      outputName: 'out',
      signal: controller.signal,
      deps: depsFor({ project: makeProject(), shots, assets }, { 'opfs:/assets/p1/a1.mp4': blobOf(1) }),
    })
    expect(res).toEqual({ ok: false, error: ASSEMBLY_CANCELED_ERROR, canceled: true })
    expect(calls).toContain('pf_assembly_cancel')
    expect(calls).toContain('pf_assembly_run')
  })

  it('预取消信号：立即返回取消，不触发任何 IPC', async () => {
    const controller = new AbortController()
    controller.abort()
    const res = await assembleProjectOnDesktop('p1', {
      jobId: 'asm-preabort1',
      signal: controller.signal,
      deps: depsFor({ project: makeProject(), shots: [], assets: [] }, {}),
    })
    expect(res).toEqual({ ok: false, error: ASSEMBLY_CANCELED_ERROR, canceled: true })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('cancelAssembly 导出命令调用 pf_assembly_cancel 并返回布尔值', async () => {
    invokeMock.mockResolvedValueOnce(true)
    expect(await cancelAssembly('asm-cancel0001')).toBe(true)
    expect(invokeMock.mock.calls[0][0]).toBe('pf_assembly_cancel')
    expect(invokeMock.mock.calls[0][1]).toEqual({ job: 'asm-cancel0001' })
  })
})

describe('AssemblyDesktopPanel UI', () => {
  beforeEach(async () => {
    if (!db.isOpen()) await db.open()
    await db.projects.clear()
    await db.shots.clear()
    await db.assets.clear()
  })

  it('浏览器壳（desktopAvailable=false）不渲染桌面拼接区域', () => {
    const { container } = render(
      createElement(AssemblyDesktopPanel, {
        projectId: 'p1',
        projectTitle: '测试项目',
        desktopAvailable: false,
      }),
    )
    expect(container.textContent).toBe('')
  })

  it('检查 ffmpeg 不可用时显示可读原因', async () => {
    invokeMock.mockRejectedValueOnce('未找到 ffmpeg：请安装并加入 PATH')
    render(
      createElement(AssemblyDesktopPanel, {
        projectId: 'p1',
        projectTitle: '测试项目',
        desktopAvailable: true,
      }),
    )
    await act(async () => {
      screen.getByRole('button', { name: '检查 ffmpeg' }).click()
    })
    await waitFor(() => {
      expect(screen.getByText('未找到 ffmpeg：请安装并加入 PATH')).toBeTruthy()
    })
    expect(screen.getByText('ffmpeg 不可用')).toBeTruthy()
  })

  it('执行拼接：探测 → 上传 → run → 展示输出路径/大小，且不写库', async () => {
    await db.projects.put(makeProject({ id: 'p-ui', title: 'UI 项目' }))
    await db.shots.put(makeShot({ id: 's1', projectId: 'p-ui', order: 0 }))
    await db.assets.put(makeClip({ id: 'a1', projectId: 'p-ui', shotId: 's1', uri: 'opfs:/assets/p-ui/a1.mp4' }))
    const before = await db.projects.get('p-ui')
    readAssetMock.mockResolvedValue(blobOf(1, 2, 3))
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'pf_ffmpeg_probe') {
        return { available: true, path: '/usr/bin/ffmpeg', version: 'ffmpeg version 7.0' }
      }
      if (cmd === 'pf_assembly_upload') {
        expect(args instanceof Uint8Array).toBe(true)
        return undefined
      }
      if (cmd === 'pf_assembly_run') {
        return { path: 'D:\\data\\exports\\UI.mp4', bytes: 2048, elapsedMs: 1234 }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    render(
      createElement(AssemblyDesktopPanel, {
        projectId: 'p-ui',
        projectTitle: 'UI 项目',
        desktopAvailable: true,
      }),
    )
    await act(async () => {
      screen.getByRole('button', { name: '执行拼接' }).click()
    })
    await waitFor(() => {
      expect(screen.getByText(/D:\\data\\exports\\UI\.mp4/)).toBeTruthy()
    })
    expect(screen.getByText(/耗时：1\.2 秒/)).toBeTruthy()
    const runCall = invokeMock.mock.calls.find((c) => c[0] === 'pf_assembly_run')
    expect(runCall?.[1]).toEqual({
      job: expect.stringMatching(/^asm-[a-z0-9-]+$/),
      outputName: 'UI.mp4',
    })
    // 成功后不修改数据库/项目
    expect(await db.projects.get('p-ui')).toEqual(before)
  })
})
