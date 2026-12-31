import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import yaml from 'js-yaml'
import { zh, en } from '../src/lib/i18n-dict.ts'
import { setLang } from '../src/lib/i18n.ts'

const ROOT = path.resolve(import.meta.dirname, '..')

const h = vi.hoisted(() => ({
  isTauri: false,
  dataDirInfo: null as Record<string, unknown> | null,
  pluginCheckMock: vi.fn(),
}))

vi.mock('../src/lib/platform.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    get IS_TAURI() {
      return h.isTauri
    },
    get RUNTIME() {
      return h.isTauri ? 'tauri' : 'browser'
    },
    getDataDirInfo: async () => h.dataDirInfo,
  }
})

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: (...args: unknown[]) => h.pluginCheckMock(...args),
}))

import { SettingsDialog } from '../src/components/SettingsDialog.tsx'
import { checkForUpdates } from '../src/lib/updater.ts'

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v])

function loadReleaseDoc(): Record<string, unknown> {
  const raw = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8')
  return yaml.load(raw) as Record<string, unknown>
}

beforeEach(() => {
  h.isTauri = false
  h.dataDirInfo = null
  h.pluginCheckMock.mockReset()
  h.pluginCheckMock.mockResolvedValue(null)
  setLang('zh')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setLang('zh')
})

describe('QA-01 / QA-02 release.yml 前置质量门禁与 tag-version 一致性', () => {
  it('存在 quality-gate / rust-gate 前置门禁 job，release-tauri 与 publish-release 均 needs 它们', () => {
    const doc = loadReleaseDoc()
    const jobs = doc.jobs as Record<string, Record<string, unknown>>
    for (const name of ['quality-gate', 'rust-gate', 'release-tauri', 'publish-release']) {
      expect(jobs[name], `missing job ${name}`).toBeTruthy()
    }
    const relNeeds = asList(jobs['release-tauri']!.needs).map(String)
    expect(relNeeds).toContain('quality-gate')
    expect(relNeeds).toContain('rust-gate')
    const pubNeeds = asList(jobs['publish-release']!.needs).map(String)
    expect(pubNeeds).toContain('release-tauri')
    expect(pubNeeds).toContain('quality-gate')

    // quality-gate 步骤覆盖 typecheck/lint/format/check/测试
    const qSteps = jobs['quality-gate']!.steps as Record<string, unknown>[]
    const qRun = qSteps.map((s) => String(s.run || '')).join('\n')
    for (const cmd of ['typecheck', 'lint', 'format:check', 'npm run check']) {
      expect(qRun).toContain(cmd)
    }
    expect(qRun).toMatch(/test:coverage|vitest run/)
    // tag 步骤必须读取 package.json 版本并比对失败 exit 1
    const tagStep = qSteps.find((s) => s.id === 'tag') as Record<string, unknown> | undefined
    expect(tagStep).toBeTruthy()
    expect(String(tagStep!.run)).toContain('package.json')
    expect(String(tagStep!.run)).toContain('exit 1')
  })
})

describe('QA-03 草稿构建 + latest.json 校验齐全后原子公开发布，默认 windows-linux', () => {
  it('tauri-action 矩阵 releaseDraft: true；publish-release 校验 latest.json 在前、--draft=false 在后', () => {
    const doc = loadReleaseDoc()
    const jobs = doc.jobs as Record<string, Record<string, unknown>>
    const relSteps = jobs['release-tauri']!.steps as Record<string, unknown>[]
    const action = relSteps.find((s) => String(s.uses || '').startsWith('tauri-apps/tauri-action@'))
    expect(action).toBeTruthy()
    const withBlock = action!.with as Record<string, unknown>
    expect(withBlock.releaseDraft).toBe(true)
    expect(withBlock.includeUpdaterJson).toBe(false)
    expect(withBlock.updaterJsonPreferNsis).toBe(true)
    expect(withBlock.uploadPlainBinary).toBe(false)

    const pubSteps = jobs['publish-release']!.steps as Record<string, unknown>[]
    const pubRun = pubSteps.map((s) => String(s.run || '')).join('\n')
    expect(pubRun).toContain('latest.json')
    expect(pubRun).toContain('--draft=false')
    expect(pubRun).toContain('--latest')
    expect(pubRun.indexOf('latest.json')).toBeLessThan(pubRun.indexOf('--draft=false'))
    // run 内不直接插值 GitHub secrets 表达式
    expect(pubRun).not.toContain('secrets.')
  })

  it('platforms 默认 windows-linux 且包含 windows-linux 选项；平台过滤在 step 级 if（job 级 if 不含 matrix 上下文）', () => {
    const doc = loadReleaseDoc()
    const on = (doc.on ?? doc['on']) as Record<string, unknown>
    const wd = on['workflow_dispatch'] as Record<string, unknown>
    const inputs = wd['inputs'] as Record<string, unknown>
    const platforms = inputs['platforms'] as Record<string, unknown>
    expect(platforms.default).toBe('windows-linux')
    expect(platforms.options).toContain('windows-linux')
    const jobs = doc.jobs as Record<string, Record<string, unknown>>
    const jobIf = String(jobs['release-tauri']!.if || '')
    expect(jobIf).toContain('needs.quality-gate.result')
    expect(jobIf).toContain('needs.rust-gate.result')
    // GitHub Actions job 级 if 在 matrix 上下文就绪前求值，写 matrix.target 会报 Unrecognized named-value: 'matrix'（0 job 启动即失败）
    expect(jobIf).not.toContain('matrix')
    const relStepIfs = (jobs['release-tauri']!.steps as Record<string, unknown>[]).map((s) => String(s.if || ''))
    expect(relStepIfs.length).toBeGreaterThan(5)
    expect(relStepIfs.every((c) => c.includes('windows-linux') && c.includes('matrix.target'))).toBe(true)
  })

  it('latest.json 不在 tauri-action 内多腿合并，而由 publish-release 在上传后、公开前统一生成', () => {
    const doc = loadReleaseDoc()
    const jobs = doc.jobs as Record<string, Record<string, unknown>>
    const pubSteps = jobs['publish-release']!.steps as Record<string, unknown>[]
    const bIdx = pubSteps.findIndex((s) => s.name === 'Build and upload updater latest.json')
    const vIdx = pubSteps.findIndex((s) => s.name === 'Verify latest.json completeness and publish atomically')
    expect(bIdx).toBeGreaterThanOrEqual(0)
    expect(vIdx).toBeGreaterThan(bIdx)
    const bRun = String(pubSteps[bIdx]!.run)
    expect(bRun).toContain('*.sig')
    expect(bRun).toContain('windows-x86_64')
    expect(bRun).toContain('linux-x86_64')
    expect(bRun).toContain('gh release upload')
    expect(bRun).toContain('--clobber')
    expect(bRun).not.toContain('browser_download_url')
    expect(bRun).not.toContain('secrets.')
  })

  it('tauri-action 不直传未签名裸 exe，便携 exe 由独立 signtool 签名步骤上传且位于证书清理前', () => {
    const doc = loadReleaseDoc()
    const jobs = doc.jobs as Record<string, Record<string, unknown>>
    const relSteps = jobs['release-tauri']!.steps as Record<string, unknown>[]
    const actionIdx = relSteps.findIndex((s) => String(s.uses || '').startsWith('tauri-apps/tauri-action@'))
    const cleanIdx = relSteps.findIndex((s) => String(s.name || '').startsWith('Cleanup Windows'))
    const portIdx = relSteps.findIndex((s) => s.name === 'Sign and upload signed portable Windows exe')
    expect(actionIdx).toBeGreaterThanOrEqual(0)
    expect(portIdx).toBeGreaterThan(actionIdx)
    expect(cleanIdx).toBeGreaterThan(portIdx)
    const p = relSteps[portIdx]!
    expect(String(p.if)).toContain('matrix.plain_binary')
    expect(String(p.if)).toContain('windows-linux')
    const run = String(p.run)
    expect(run).toContain('/sha1')
    expect(run).toContain('Get-AuthenticodeSignature')
    expect(run).toContain('gh release upload')
    expect(run).not.toContain('secrets.')
    expect(run).not.toContain('${{')
  })

  it('check-release.mjs 在新契约下通过 exit 0（先 RED：旧 release.yml 未带新门禁时 check 需同步）', () => {
    const out = execFileSync(process.execPath, ['scripts/check-release.mjs'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    expect(out).toMatch(/发布契约静态校验通过/)
  })
})

describe('PM-12 / EXT-4 公开 updater endpoint 指向公开分发仓而非私有 origin', () => {
  it('tauri.conf.json updater endpoint 指向 Aber2210/prompt-forge-ci 且格式正确', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8'))
    const endpoints = cfg.plugins.updater.endpoints as string[]
    expect(endpoints).toContain('https://github.com/Aber2210/prompt-forge-ci/releases/latest/download/latest.json')
    expect(endpoints.some((e) => e.includes('github.com/Aber2210/prompt-forge/'))).toBe(false)
  })
})

describe('PM-12 便携版（无 NSIS uninstall.exe）禁止应用内自动安装，NSIS 安装用户不受影响', () => {
  it('canUseInAppUpdater 纯函数按 canAutoUpdate 判定且支持回退', async () => {
    const mod = (await import('../src/lib/updater.ts')) as unknown as Record<string, unknown>
    const fn = mod['canUseInAppUpdater'] as
      ((info: Record<string, unknown> | null, isTauri?: boolean) => boolean) | undefined
    expect(typeof fn).toBe('function')
    expect(fn!(null, false)).toBe(false)
    expect(fn!({ canAutoUpdate: false }, true)).toBe(false)
    expect(fn!({ canAutoUpdate: true }, true)).toBe(true)
    expect(fn!(null, true)).toBe(true)
  })

  it('checkForUpdates 对 canAutoUpdate=false 直接返回可读手动下载提示且不调用插件 check()', async () => {
    h.isTauri = true
    h.dataDirInfo = { path: 'D:\\Tools\\PromptForge', isPortable: true, isFallback: false, canAutoUpdate: false }
    const res = await checkForUpdates()
    expect(res.status).toBe('error')
    expect(h.pluginCheckMock).not.toHaveBeenCalled()
    expect(zh['settings.update.manualOnlyNotice']).toBeTruthy()
    expect((res as { message: string }).message).toBe(zh['settings.update.manualOnlyNotice'])
  })

  it('UpdateSection 在 canAutoUpdate=false 时隐藏「检查更新」与自动安装按钮并显示手动升级提示；canAutoUpdate=true 时按钮正常显示', async () => {
    h.isTauri = true
    h.dataDirInfo = { path: 'D:\\Tools\\PF', isPortable: true, isFallback: false, canAutoUpdate: false }
    const first = render(
      createElement(SettingsDialog, {
        open: true,
        onClose: () => {},
        proxy: 'direct',
        setProxyMode: () => {},
        initialTab: 'general',
      }),
    )
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: zh['settings.update.check'] })).toBeNull()
    })
    const manualKey = 'settings.update.manualOnlyNotice' as keyof typeof zh
    expect(zh[manualKey]).toBeTruthy()
    expect(en[manualKey]).toBeTruthy()
    expect(document.body.textContent).toContain(zh[manualKey])
    first.unmount()

    h.dataDirInfo = {
      path: 'C:\\Users\\u\\AppData\\Local\\Programs\\PromptForge',
      isPortable: true,
      isFallback: false,
      canAutoUpdate: true,
    }
    render(
      createElement(SettingsDialog, {
        open: true,
        onClose: () => {},
        proxy: 'direct',
        setProxyMode: () => {},
        initialTab: 'general',
      }),
    )
    await waitFor(() => {
      expect(screen.getByRole('button', { name: zh['settings.update.check'] })).toBeTruthy()
    })
  })
})

describe('N112 版本 0.1.1 与跨清单/MCP 版本一致性', () => {
  it('package.json / package-lock / Cargo.toml / Cargo.lock / tauri.conf 全部统一为 0.1.1', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const root = process.cwd()
    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
    const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'))
    const tauriConf = JSON.parse(await fs.readFile(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'))
    const cargo = await fs.readFile(path.join(root, 'src-tauri/Cargo.toml'), 'utf8')
    const cargoLock = await fs.readFile(path.join(root, 'src-tauri/Cargo.lock'), 'utf8')
    expect(pkg.version).toBe('0.1.1')
    expect(lock.version).toBe('0.1.1')
    expect(lock.packages[''].version).toBe('0.1.1')
    expect(tauriConf.version).toBe('0.1.1')
    expect(cargo).toMatch(/\[package\][\s\S]*?^version = "0\.1\.1"/m)
    expect(cargoLock).toMatch(/name = "prompt-forge"\r?\nversion = "0\.1\.1"/)
  })

  it('MCP SERVER_INFO.version 与 package.json 版本一致且当前为 0.1.1', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const { pathToFileURL } = await import('node:url')
    const pkg = JSON.parse(await fs.readFile(path.join(process.cwd(), 'package.json'), 'utf8'))
    const href = pathToFileURL(path.join(process.cwd(), 'tools/promptforge-mcp/server.mjs')).href
    const mod = await import(/* @vite-ignore */ href)
    expect(mod.SERVER_INFO.version).toBe(pkg.version)
    expect(pkg.version).toBe('0.1.1')
  })
})
