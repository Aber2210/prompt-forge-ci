import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const REPO = path.resolve(__dirname, '..')

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => (port ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function rmRetry(dir: string) {
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      await sleep(150)
    }
  }
}

describe('N93 Wave 1 门禁与测试夹具修复', () => {
  const tempRoots: string[] = []
  afterAll(async () => {
    for (const d of tempRoots.splice(0)) await rmRetry(d)
  })

  it('QA-13: mock-webdav ETag 在 statSync mtimeMs 延迟刷新抖动下仍稳定，正确 If-Match 不 412', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-n93-dav-'))
    tempRoots.push(tmp)
    const rootDir = path.join(tmp, 'dav')
    const preloadPath = path.join(tmp, 'mtime-drift-preload.mjs')
    // 模拟 Windows NTFS：writeFileSync 后连续 statSync 读到的 mtimeMs 不断变化（文件内容并未变）
    fs.writeFileSync(
      preloadPath,
      `import fs from 'node:fs'
const orig = fs.statSync.bind(fs)
let seq = 0
fs.statSync = (...args) => {
  const st = orig(...args)
  const extra = st.isDirectory() ? 0 : ((seq++ % 5) * 3.7)
  return new Proxy(st, {
    get(target, prop) {
      if (prop === 'mtimeMs') return target.mtimeMs + extra
      if (prop === 'mtime') return new Date(target.mtime.getTime() + extra)
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
}
`,
      'utf-8',
    )

    const port = await getFreePort()
    // 随机 Basic 凭据：若端口被其它服务抢占或串到别的 mock，会直接 401 而非误测到外来数据
    const davUser = 'pfu_' + Math.random().toString(36).slice(2, 10)
    const davPass = 'pfp_' + Math.random().toString(36).slice(2, 10)
    const scriptPath = process.env.PF_MOCK_DAV_SCRIPT || path.join(REPO, 'scripts/mock-webdav.mjs')
    const child = spawn(process.execPath, ['--import', pathToFileURL(preloadPath).href, scriptPath], {
      cwd: REPO,
      env: {
        ...process.env,
        PORT: String(port),
        ROOT: rootDir,
        PF_DAV_USER: davUser,
        PF_DAV_PASS: davPass,
        NO_CORS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const base = '/dav'
    const auth = { Authorization: 'Basic ' + Buffer.from(`${davUser}:${davPass}`).toString('base64') }

    // 每个请求独立 socket（agent:false + Connection: close），不用 keep-alive 连接池，杜绝并行测试下池化串包
    const reqRaw = (
      method: string,
      pathAndQuery: string,
      headers: Record<string, string> = {},
      body?: string,
    ): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> =>
      new Promise((resolve, reject) => {
        const buf = body !== undefined ? Buffer.from(body, 'utf-8') : undefined
        const r = http.request(
          {
            host: '127.0.0.1',
            port,
            method,
            path: pathAndQuery,
            agent: false,
            headers: { Connection: 'close', ...(buf ? { 'Content-Length': String(buf.length) } : {}), ...headers },
            timeout: 10_000,
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => {
              resolve({
                status: res.statusCode || 0,
                headers: res.headers,
                text: Buffer.concat(chunks).toString('utf-8'),
              })
            })
            res.on('error', reject)
          },
        )
        r.on('timeout', () => r.destroy(new Error('request timeout')))
        r.on('error', reject)
        r.end(buf)
      })

    try {
      let ready = false
      for (let i = 0; i < 100; i++) {
        if (child.exitCode !== null) throw new Error(`mock-webdav 提前退出 code=${child.exitCode}`)
        try {
          const r = await reqRaw('PROPFIND', `${base}/`, { ...auth, Depth: '0' })
          if (r.status === 207) {
            ready = true
            break
          }
        } catch {
          // 尚未监听
        }
        await sleep(100)
      }
      expect(ready).toBe(true)

      let prevEtag = ''
      let body = 'v1-' + 'a'.repeat(500)
      for (let round = 0; round < 5; round++) {
        const headers: Record<string, string> = { ...auth, 'Content-Type': 'application/json' }
        if (prevEtag) headers['If-Match'] = prevEtag
        const putRes = await reqRaw('PUT', `${base}/prompt-forge.json`, headers, body)
        expect(putRes.status, `round ${round} PUT with correct If-Match must not 412`).toBe(201)
        const putEtag = String(putRes.headers.etag || '').replace(/"/g, '')
        expect(putEtag.length).toBeGreaterThan(0)
        if (prevEtag) expect(putEtag).not.toBe(prevEtag)

        // 紧接着多次 PROPFIND 与 GET：ETag 与内容必须与最近一次 PUT 完全一致
        for (let k = 0; k < 3; k++) {
          if (child.exitCode !== null) throw new Error(`mock-webdav 在测试中途退出 code=${child.exitCode}`)
          const pf = await reqRaw('PROPFIND', `${base}/`, { ...auth, Depth: '1' })
          expect(pf.text).toContain(`"${putEtag}"`)

          const get = await reqRaw('GET', `${base}/prompt-forge.json`, auth)
          expect(String(get.headers.etag || '').replace(/"/g, '')).toBe(putEtag)
          expect(get.text).toBe(body)
        }
        prevEtag = putEtag
        body = `v${round + 2}-` + 'b'.repeat(600 + round * 37)
      }

      // 错误 If-Match 仍须返回 412（ETag 变稳定不代表放弃条件请求语义）
      const bad = await reqRaw(
        'PUT',
        `${base}/prompt-forge.json`,
        { ...auth, 'If-Match': '"deadbeef-deadbeef-deadbeef-deadbeef"' },
        'should-fail',
      )
      expect(bad.status).toBe(412)
    } finally {
      if (child.exitCode === null) {
        if (process.platform === 'win32') {
          try {
            execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
          } catch {
            child.kill('SIGKILL')
          }
        } else {
          child.kill('SIGKILL')
        }
      }
    }
  }, 30_000)

  it('M-TOOL-01: runOne 超时终止挂起脚本及其孙进程，正常脚本仍按退出码判定', async () => {
    const runnerUrl = pathToFileURL(path.join(REPO, 'scripts/run-checks.mjs')).href
    const childScript = `
      import fs from 'node:fs'
      import os from 'node:os'
      import path from 'node:path'
      import { pathToFileURL } from 'node:url'
      import { runOne } from ${JSON.stringify(runnerUrl)}

      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-n93-timeout-'))
      const survivorFile = path.join(tmp, 'grandchild-survived.txt')
      const grandchildSrc = "setTimeout(() => require('node:fs').writeFileSync(" + JSON.stringify(survivorFile) + ", 'alive'), 1200); setTimeout(() => {}, 5000);"
      const hangSrc = "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', " + JSON.stringify(grandchildSrc) + "], { stdio: 'ignore' }); setInterval(() => {}, 1000);"
      const hangFile = path.join(tmp, 'hang.cjs')
      const okFile = path.join(tmp, 'ok.cjs')
      fs.writeFileSync(hangFile, hangSrc)
      fs.writeFileSync(okFile, 'process.exit(0)')

      const rHang = await runOne('hang.cjs', { scriptPath: hangFile, timeoutMs: 600 })
      // 等足够久，若孙进程未被一起杀掉它会写出 survivorFile
      await new Promise((r) => setTimeout(r, 1500))
      const survivor = fs.existsSync(survivorFile)
      const rOk = await runOne('ok.cjs', { scriptPath: okFile, timeoutMs: 5000 })
      fs.rmSync(tmp, { recursive: true, force: true })
      console.log(JSON.stringify({ rHang: { ok: rHang.ok, timedOut: rHang.timedOut, ms: rHang.ms }, rOk: { ok: rOk.ok, timedOut: rOk.timedOut }, survivor }))
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: REPO,
      encoding: 'utf-8',
      timeout: 20_000,
    })
    const lastLine = out.trim().split('\n').filter(Boolean).pop() || '{}'
    const parsed = JSON.parse(lastLine)
    expect(parsed.rHang.ok).toBe(false)
    expect(parsed.rHang.timedOut).toBe(true)
    expect(parsed.rHang.ms).toBeLessThan(5000)
    expect(parsed.survivor).toBe(false)
    expect(parsed.rOk).toEqual({ ok: true, timedOut: false })
  }, 30_000)
})
