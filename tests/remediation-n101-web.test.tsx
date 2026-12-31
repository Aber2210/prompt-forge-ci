import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_CSP, CHUNK_SIZE_WARNING_LIMIT, appManualChunks, createSwVersionPlugin } from '../vite.config.shared.ts'
import { buildAssemblyPlan, toConcatFile } from '../src/lib/assembly.ts'
import { assembleProjectOnDesktop } from '../src/lib/assembly-desktop.ts'
import { buildProjectPackage } from '../src/lib/projectpackage.ts'
import { db } from '../src/lib/db.ts'
import { useUI } from '../src/store.ts'

const h = vi.hoisted(() => ({ readProjectAsset: vi.fn() }))

vi.mock('../src/lib/assets.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, readProjectAsset: h.readProjectAsset }
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.projects.clear()
  await db.shots.clear()
  await db.assets.clear()
  h.readProjectAsset.mockReset()
  useUI.setState({ toasts: [] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('QA-16 meta CSP 去掉无效 frame-ancestors 且保留 worker-src self', () => {
  it('meta CSP 不含 frame-ancestors，仍含 worker-src self 与 object-src none', () => {
    const html = `<head><meta http-equiv="Content-Security-Policy" content="${APP_CSP}" /></head>`
    const m = html.match(/content="([^"]+)"/)
    expect(m).toBeTruthy()
    const csp = m![1]
    expect(csp).toContain("worker-src 'self'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).not.toContain('frame-ancestors')
  })
})

describe('PM-26 / QA-16 PWA sw.js 构建期 VERSION 注入与 sticky 更新提示 toast', () => {
  it('public/sw.js 使用 __PF_SW_VERSION__ 占位，createSwVersionPlugin 向 dist/sw.js 写入版本且不改源文件、两次版本字节不同', () => {
    const root = path.resolve(import.meta.dirname, '..')
    const srcPath = path.join(root, 'public/sw.js')
    const srcBefore = fs.readFileSync(srcPath, 'utf8')
    expect(srcBefore).toContain("'__PF_SW_VERSION__'")
    expect(typeof createSwVersionPlugin).toBe('function')

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-sw-plugin-'))
    try {
      const dist = path.join(tmp, 'dist')
      const runBuild = (ver: string): string => {
        fs.rmSync(dist, { recursive: true, force: true })
        fs.mkdirSync(dist, { recursive: true })
        fs.copyFileSync(srcPath, path.join(dist, 'sw.js'))
        process.env.PF_SW_BUILD_VERSION = ver
        try {
          const plugin = createSwVersionPlugin() as unknown as Record<string, unknown>
          ;(plugin['configResolved'] as ((c: unknown) => void) | undefined)?.({ root: tmp, build: { outDir: 'dist' } })
          ;(plugin['closeBundle'] as () => void)()
        } finally {
          delete process.env.PF_SW_BUILD_VERSION
        }
        return fs.readFileSync(path.join(dist, 'sw.js'), 'utf8')
      }
      const outA = runBuild('build-a-001')
      const outB = runBuild('build-b-002')
      expect(outA).not.toContain('__PF_SW_VERSION__')
      expect(outB).not.toContain('__PF_SW_VERSION__')
      expect(outA).toContain('build-a-001')
      expect(outB).toContain('build-b-002')
      expect(outA).not.toBe(outB)
      delete process.env.PF_SW_BUILD_VERSION
      const p1 = createSwVersionPlugin() as unknown as Record<string, unknown>
      const tmp2 = path.join(tmp, 'd2')
      fs.mkdirSync(tmp2, { recursive: true })
      fs.writeFileSync(path.join(tmp2, 'sw.js'), srcBefore)
      ;(p1['configResolved'] as ((c: unknown) => void) | undefined)?.({ root: tmp, build: { outDir: 'd2' } })
      ;(p1['closeBundle'] as () => void)()
      const defOut = fs.readFileSync(path.join(tmp2, 'sw.js'), 'utf8')
      expect(defOut).not.toContain('__PF_SW_VERSION__')
      expect(defOut).not.toContain("const VERSION = 'v1'")
      expect(fs.readFileSync(srcPath, 'utf8')).toBe(srcBefore)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('vite.config.ts 实际接入 APP_CSP、createSwVersionPlugin、appManualChunks 与 CHUNK_SIZE_WARNING_LIMIT', () => {
    const cfgText = fs.readFileSync(path.resolve(import.meta.dirname, '../vite.config.ts'), 'utf8')
    for (const token of ['APP_CSP', 'createSwVersionPlugin', 'appManualChunks', 'CHUNK_SIZE_WARNING_LIMIT']) {
      expect(cfgText).toContain(token)
    }
  })

  it('PWA 更新 toast 标记 sticky 后超过 6.5s/20s 仍常驻直到手动关闭，普通撤销 toast 保持 6.5s 自动消失', () => {
    vi.useFakeTimers()
    useUI.getState().toast('发现新版本，点击刷新更新', 'info', {
      label: '刷新',
      onClick: () => {},
      sticky: true,
    } as never)
    useUI.getState().toast('已删除', 'ok', { label: '撤销', onClick: () => {} })
    expect(useUI.getState().toasts).toHaveLength(2)

    vi.advanceTimersByTime(7000)
    const after7s = useUI.getState().toasts
    expect(after7s).toHaveLength(1)
    expect(after7s[0]?.message).toBe('发现新版本，点击刷新更新')

    vi.advanceTimersByTime(20_000)
    expect(useUI.getState().toasts).toHaveLength(1)

    const id = useUI.getState().toasts[0]!.id
    useUI.getState().dismissToast(id)
    expect(useUI.getState().toasts).toHaveLength(0)
  })
})

describe('QA-18 vite manualChunks 分包并收紧 chunkSizeWarningLimit', () => {
  it('chunkSizeWarningLimit <= 700 且 appManualChunks 拆分稳定 vendor、业务文件返回 undefined', () => {
    expect(CHUNK_SIZE_WARNING_LIMIT).toBeLessThanOrEqual(700)
    expect(typeof appManualChunks).toBe('function')
    expect(appManualChunks('/a/node_modules/react/index.js')).toBe('vendor-react')
    expect(appManualChunks('/a/node_modules/react-dom/cjs/react-dom.production.js')).toBe('vendor-react')
    expect(appManualChunks('/a/node_modules/dexie/dist/dexie.mjs')).toBe('vendor-dexie')
    expect(appManualChunks('/a/node_modules/minisearch/dist/umd/index.js')).toBe('vendor-search')
    expect(appManualChunks('/a/src/lib/utils.ts')).toBeUndefined()
  })
})

describe('PM-05 assembly/concat.txt 相对素材路径相对列表所在目录解析正确', () => {
  it('toConcatFile 默认输出保持原契约，传 relativePrefix ../ 时写 ../assets 且转义单引号', () => {
    const plan = buildAssemblyPlan(
      [{ id: 's1', projectId: 'p', order: 0, durationSec: 4 } as never],
      [{ id: 'a1', projectId: 'p', shotId: 's1', kind: 'clip', uri: 'opfs:/1', createdAt: 1 } as never],
      new Map([['a1', "assets/a'b.mp4"]]),
    )
    expect(toConcatFile(plan)).toBe("file 'assets/a'\\''b.mp4'\n")
    const withPrefix = (toConcatFile as unknown as (p: unknown, opts?: { relativePrefix?: string }) => string)(plan, {
      relativePrefix: '../',
    })
    expect(withPrefix).toBe("file '../assets/a'\\''b.mp4'\n")
  })

  it('项目包 ZIP 内 assembly/concat.txt 的每条路径按 assembly/ 目录解析后指向包内真实存在的资产条目', async () => {
    const pid = 'p_concat_n101'
    await db.projects.put({
      id: pid,
      title: 'Concat 项目',
      style: '',
      aspect: '16:9',
      durationSec: 4,
      fps: 24,
      model: '',
      tags: [],
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await db.shots.put({
      id: 's1',
      projectId: pid,
      order: 0,
      title: '镜头1',
      prompt: 'p',
      durationSec: 4,
      camera: '',
      action: '',
      dialogue: '',
      negative: '',
      status: 'draft',
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await db.assets.put({
      id: 'a1',
      projectId: pid,
      shotId: 's1',
      kind: 'clip',
      uri: `opfs:/assets/${pid}/a1.mp4`,
      mime: 'video/mp4',
      size: 8,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    h.readProjectAsset.mockResolvedValue(
      new File([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])], 'clip.mp4', { type: 'video/mp4' }),
    )

    const pkg = await buildProjectPackage(pid)
    const bytes = new Uint8Array(await pkg.blob.arrayBuffer())
    const names = new Map<string, Uint8Array>()
    let off = 0
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const dec = new TextDecoder()
    while (off + 30 <= bytes.length && dv.getUint32(off, true) === 0x04034b50) {
      const size = dv.getUint32(off + 18, true)
      const fnLen = dv.getUint16(off + 26, true)
      const extraLen = dv.getUint16(off + 28, true)
      const name = dec.decode(bytes.slice(off + 30, off + 30 + fnLen))
      const start = off + 30 + fnLen + extraLen
      names.set(name, bytes.slice(start, start + size))
      off = start + size
    }
    expect(names.has('assembly/concat.txt')).toBe(true)
    const concat = dec.decode(names.get('assembly/concat.txt'))
    const fileRefs = [...concat.matchAll(/file '([^']+)'/g)].map((m) => m[1])
    expect(fileRefs.length).toBeGreaterThan(0)
    for (const ref of fileRefs) {
      const resolved = path.posix.normalize(path.posix.join('assembly', ref))
      expect(names.has(resolved)).toBe(true)
    }
    expect(fileRefs[0]!.startsWith('../assets/')).toBe(true)
  })
})

describe('QA-11 桌面拼接按段惰性读取上传，不在内存 Map 预存全部片段', () => {
  it('upload 开始后仍逐段调用 readAsset（读取与上传交错），物化字节峰值并发为 1', async () => {
    const shots = [
      { id: 's1', projectId: 'p', order: 0, durationSec: 4 },
      { id: 's2', projectId: 'p', order: 1, durationSec: 4 },
      { id: 's3', projectId: 'p', order: 2, durationSec: 4 },
    ]
    const assets = shots.map((s, i) => ({
      id: `a${i + 1}`,
      projectId: 'p',
      shotId: s.id,
      kind: 'clip',
      uri: `opfs:/assets/p/clip_${i + 1}`,
      createdAt: 10 + i,
    }))
    let uploadStarted = false
    let lateReads = 0
    let outstandingBytes = 0
    let peakBytes = 0
    const events: string[] = []

    const res = await assembleProjectOnDesktop('p', {
      jobId: 'asm-stream01',
      deps: {
        loadProject: async () =>
          ({
            project: { id: 'p', title: '流式项目' },
            shots,
            assets,
          }) as never,
        readAsset: (async (uri: string) => {
          if (uploadStarted) lateReads++
          return {
            arrayBuffer: async () => {
              outstandingBytes++
              peakBytes = Math.max(peakBytes, outstandingBytes)
              events.push('m:' + uri)
              return new Uint8Array([1, 2, 3, 4]).buffer
            },
          } as unknown as File
        }) as never,
        invoke: (async (cmd: string) => {
          if (cmd === 'pf_assembly_upload') {
            uploadStarted = true
            events.push('up')
            await sleep(3)
            outstandingBytes--
          }
          if (cmd === 'pf_assembly_run') return { path: '/tmp/out.mp4', bytes: 12, elapsedMs: 5 }
          return undefined
        }) as never,
      },
    })
    expect(res.ok).toBe(true)
    expect(lateReads).toBe(2)
    expect(peakBytes).toBe(1)
    expect(events).toEqual([
      'm:opfs:/assets/p/clip_1',
      'up',
      'm:opfs:/assets/p/clip_2',
      'up',
      'm:opfs:/assets/p/clip_3',
      'up',
    ])
  })
})
