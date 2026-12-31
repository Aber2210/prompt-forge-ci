import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DESKTOP_SANDBOX_PREFIX,
  assertSafeDesktopSandbox,
  createDesktopSandbox,
  planDesktopSandboxPaths,
  removeDesktopSandbox,
  // @ts-expect-error 纯 JS 沙箱脚本无独立 .d.mts 声明
} from '../scripts/_desktop-sandbox.mjs'
// @ts-expect-error 纯 JS 启动器脚本无独立 .d.mts 声明
import { getFreePort, startVite } from '../scripts/_launch.mjs'

const cleanups: (() => void | Promise<unknown>)[] = []
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    try {
      await fn()
    } catch {
      /* best effort */
    }
  }
})

function readScript(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n')
}

describe('M-021 (P1) smoke-desktop 数据目录沙箱与纯路径安全断言', () => {
  it('PF_DESKTOP_EXE 指向正式安装目录时，在 OS 临时沙箱复制运行，清理沙箱绝不触碰源 data/ 与 secrets.json', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-fake-install-'))
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))
    const fakeExe = path.join(tmpRoot, 'prompt-forge.exe')
    fs.writeFileSync(fakeExe, 'MZ_FAKE_PORTABLE_EXE_BYTES')
    // 放一个同级 dll 验证浅层 dll 复制支持
    fs.writeFileSync(path.join(tmpRoot, 'WebView2Loader.dll'), 'FAKE_DLL')
    const realDataDir = path.join(tmpRoot, 'data')
    fs.mkdirSync(path.join(realDataDir, 'downloads'), { recursive: true })
    fs.writeFileSync(path.join(realDataDir, 'secrets.json'), '{"secret":"KEEP_ME_DPAPI"}')
    fs.writeFileSync(path.join(realDataDir, 'marker.txt'), 'ORIGINAL_USER_DATA_NEVER_DELETE')
    fs.writeFileSync(path.join(realDataDir, 'downloads', 'user-video.mp4'), 'USER_ASSET')

    const plan = planDesktopSandboxPaths(fakeExe, os.tmpdir(), 'unit-test-token')
    expect(plan.dataDir).not.toBe(realDataDir)
    expect(path.dirname(plan.dataDir)).toBe(plan.sandboxDir)
    expect(path.dirname(plan.sandboxDir)).toBe(path.resolve(os.tmpdir()))
    expect(path.basename(plan.sandboxDir).startsWith(DESKTOP_SANDBOX_PREFIX)).toBe(true)

    const handle = createDesktopSandbox(fakeExe)
    expect(handle.exePath).not.toBe(fakeExe)
    expect(fs.readFileSync(handle.exePath, 'utf8')).toBe('MZ_FAKE_PORTABLE_EXE_BYTES')
    expect(fs.existsSync(path.join(handle.sandboxDir, 'WebView2Loader.dll'))).toBe(true)
    // 沙箱内 data 是全新空 data（除脚本将写入的测试文件外无源 data 内容），绝不包含源 secrets.json
    expect(fs.existsSync(path.join(handle.dataDir, 'secrets.json'))).toBe(false)
    expect(fs.readFileSync(path.join(realDataDir, 'secrets.json'), 'utf8')).toContain('KEEP_ME_DPAPI')

    // 模拟测试写入与正常清理
    fs.writeFileSync(path.join(handle.dataDir, 'downloads', 'e2e-chunk-test.bin'), 'test')
    removeDesktopSandbox(handle)
    expect(fs.existsSync(handle.sandboxDir)).toBe(false)

    // 源正式目录及其数据分毫未动
    expect(fs.existsSync(fakeExe)).toBe(true)
    expect(fs.readFileSync(path.join(realDataDir, 'secrets.json'), 'utf8')).toBe('{"secret":"KEEP_ME_DPAPI"}')
    expect(fs.readFileSync(path.join(realDataDir, 'marker.txt'), 'utf8')).toBe('ORIGINAL_USER_DATA_NEVER_DELETE')
    expect(fs.readFileSync(path.join(realDataDir, 'downloads', 'user-video.mp4'), 'utf8')).toBe('USER_ASSET')
  })

  it('纯安全断言拒绝危险路径（源 data 目录、非 data 子目录、非 tmp 目录、源 exe 目录内、非 tmp 直接子级），不做任何删除', () => {
    const tmpBase = path.join(os.tmpdir(), 'pf-assert-probe-base')
    const srcExeDir = path.join(tmpBase, 'app-install-dir')
    const goodSandbox = path.join(tmpBase, `${DESKTOP_SANDBOX_PREFIX}abc123`)
    expect(() =>
      assertSafeDesktopSandbox({
        sandboxDir: goodSandbox,
        dataDir: path.join(goodSandbox, 'data'),
        srcExeDir,
        tmpBase,
      }),
    ).not.toThrow()

    // 1) 指向源 exe 同级真实 data 目录
    expect(() =>
      assertSafeDesktopSandbox({
        sandboxDir: path.join(srcExeDir, `${DESKTOP_SANDBOX_PREFIX}x`),
        dataDir: path.join(srcExeDir, 'data'),
        srcExeDir,
        tmpBase,
      }),
    ).toThrow()
    // 2) 沙箱 dataDir 被篡改为非 data 路径
    expect(() =>
      assertSafeDesktopSandbox({
        sandboxDir: goodSandbox,
        dataDir: tmpBase,
        srcExeDir,
        tmpBase,
      }),
    ).toThrow()
    // 3) sandboxDir 不在 tmpBase 直接子目录（如项目源码目录）
    expect(() =>
      assertSafeDesktopSandbox({
        sandboxDir: path.join(process.cwd(), `${DESKTOP_SANDBOX_PREFIX}x`),
        dataDir: path.join(process.cwd(), `${DESKTOP_SANDBOX_PREFIX}x`, 'data'),
        srcExeDir: path.join(process.cwd(), 'src-tauri'),
        tmpBase,
      }),
    ).toThrow()
    // 4) 前缀伪装（例如 C:\ 根目录 data）
    expect(() =>
      assertSafeDesktopSandbox({
        sandboxDir: goodSandbox,
        dataDir: goodSandbox,
        srcExeDir,
        tmpBase,
      }),
    ).toThrow()
    expect(fs.existsSync(tmpBase)).toBe(false) // 纯函数测试不产生任何目录副作用
  })

  it('smoke-desktop.mjs 源码不再对 dirname(EXE)/data 直接 rm，也不出现硬编码固定数据目录删除', () => {
    const s = readScript('scripts/smoke-desktop.mjs')
    expect(s).not.toContain("path.join(path.dirname(EXE), 'data')")
    expect(s).not.toContain('await fsp.rm(DATA_DIR')
    expect(s).toContain('createDesktopSandbox(SOURCE_EXE)')
    expect(s).toContain('assertSafeDesktopSandbox(')
  })
})

describe('M-017 startVite 端口被占用或子进程退出时不假就绪', () => {
  it('端口已被普通 HTTP 200 服务占用时 startVite 拒绝就绪并抛错，不返回死句柄', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html>stale other service</html>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())))

    await expect(startVite({ port, tries: 4, interval: 50 })).rejects.toThrow(/占用|起不来/)
  })

  it('getFreePort 返回未监听的新端口', async () => {
    const p = await getFreePort()
    expect(Number.isInteger(p) && p > 0).toBe(true)
  })
})

describe('M-106 launchBrowser close() 删除随机临时 profile 目录（纯 Node 子进程跑真实 Edge CDP）', () => {
  it('启动浏览器创建 profileDir 后，await close() 会清理该临时目录不残留 13–19MB', () => {
    const script = `
      import fs from 'node:fs';
      import { getFreePort, launchBrowser } from './scripts/_launch.mjs';
      const debugPort = await getFreePort();
      const b = await launchBrowser({
        debugPort,
        profile: 'pfn89prof',
        delay: 200,
        tries: 80,
        interval: 250,
        timeoutMessage: 'N89 测试浏览器 CDP 连接失败',
      });
      const existedBeforeClose = fs.existsSync(b.profile);
      await b.close();
      const existsAfterClose = fs.existsSync(b.profile);
      console.log('N89_RESULT_JSON:' + JSON.stringify({ profile: b.profile, existedBeforeClose, existsAfterClose }));
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 45_000,
    })
    const m = /N89_RESULT_JSON:(\{.*\})/.exec(out)
    expect(m).not.toBeNull()
    const parsed = JSON.parse(m![1])
    expect(parsed.profile).toContain('pfn89prof-')
    expect(parsed.existedBeforeClose).toBe(true)
    expect(parsed.existsAfterClose).toBe(false)
  }, 60_000)
})

describe('M-105 / M-020 / M-019 脚本源码契约', () => {
  it('smoke-webdav CDP 就绪轮询预算放宽到 60s 级（与 Vite 预算一致）', () => {
    const s = readScript('scripts/smoke-webdav.mjs')
    const block = s.slice(s.indexOf('async function launch(port, tag)'))
    expect(block.slice(0, 500)).toContain('tries: 150')
    expect(block.slice(0, 500)).not.toContain('tries: 25,')
  })

  it('smoke-db 无固定 5203/5210/9370 端口、无启动固定 sleep(7000)、具备完整清理与看门狗', () => {
    const s = readScript('scripts/smoke-db.mjs')
    expect(s).not.toContain('const PORT = 5203')
    expect(s).not.toContain('const STUB_PORT = 5210')
    expect(s).not.toContain('debugPort: 9370')
    expect(s).not.toContain('await sleep(7000)')
    expect(s).not.toContain('setTimeout(r, 1200)')
    expect(s).not.toContain('setTimeout(r, 2500)')
    expect(s).toContain("process.on('uncaughtException'")
    expect(s).toContain("process.on('unhandledRejection'")
    expect(s).toContain('const watchdog = setTimeout(')
    expect(s).toContain('clearTimeout(watchdog)')
  })

  it('smoke-app 网络权限断言读取真实 capabilities/Cargo/main.rs，不再对硬编码全通配 URLPattern 假绿', () => {
    const s = readScript('scripts/smoke-app.mjs')
    expect(s).not.toContain("const SCOPE = ['*://*'")
    expect(s).not.toContain('URLPattern(')
    expect(s).toContain('capabilities')
    expect(s).toContain('default.json')
    expect(s).toContain('Cargo.toml')
  })
})
