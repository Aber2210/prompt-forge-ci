/**
 * WebDAV 真实契约断言（走真实 HTTP，对 mock-webdav 跑 src/lib/webdav.ts）
 *
 * 覆盖：Basic Auth、normalizeConfig / buildUrl、testConnection、ensureDir（幂等）、
 * upload（新增 / If-Match 冲突 / 正确 If-Match 覆盖）、propfind / exists / parseMultiStatus
 * （集合与文件区分、displayName、深度 0/1）、download（中文/换行/emoji/大 JSON 往返）、remove。
 *
 * 用法：node --experimental-strip-types scripts/check-webdav-contract.mjs
 * 端口默认 18999（高位固定端口，避开 smoke 的 8899）；可用 PF_WEBDAV_CONTRACT_PORT 覆盖。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

import {
  WebdavError,
  normalizeConfig,
  buildUrl,
  propfind,
  exists,
  ensureDir,
  download,
  upload,
  remove,
  testConnection,
  parseMultiStatus,
  DATA_FILE,
  BACKUP_DIR,
} from '../src/lib/webdav.ts'
import { createChecker } from './_harness.mjs'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.PF_WEBDAV_CONTRACT_PORT || 18999)
const BASE = `http://127.0.0.1:${PORT}/dav/`
const USER = 'test'
const PASS = 'test'

// Node 22 没有全局 DOMParser（浏览器 / Tauri WebView 才有），而 webdav.ts 的 parseMultiStatus
// 依赖 Web 标准 DOMParser。用已安装的 jsdom 提供真实 DOMParser，不改产品代码的浏览器实现路径。
if (typeof globalThis.DOMParser === 'undefined') {
  globalThis.DOMParser = new JSDOM('').window.DOMParser
}

const { check, summary } = createChecker()
console.log('\nWebDAV 契约断言（真实 HTTP → mock-webdav）\n')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-webdav-contract-'))
let child = null
let mockLog = ''
let cleaned = false

function cleanup() {
  if (cleaned) return
  cleaned = true
  try {
    child?.kill()
  } catch {
    /* noop */
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch {
    /* noop */
  }
}
process.on('exit', cleanup)
process.on('SIGINT', () => {
  cleanup()
  process.exit(130)
})
process.on('SIGTERM', () => {
  cleanup()
  process.exit(143)
})

async function waitForServer(timeoutMs = 8000) {
  const started = Date.now()
  let lastErr = ''
  while (Date.now() - started < timeoutMs) {
    if (child && child.exitCode !== null) {
      throw new Error(`mock-webdav 提前退出（code=${child.exitCode}）：${mockLog.slice(-500)}`)
    }
    try {
      const res = await fetch(BASE, { method: 'OPTIONS', signal: AbortSignal.timeout(500) })
      if (res.ok) return
      lastErr = `OPTIONS ${res.status}`
    } catch (e) {
      lastErr = String(e?.message || e)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`mock-webdav 未就绪（${timeoutMs}ms）：${lastErr} ${mockLog.slice(-500)}`)
}

const errOf = (e) => (e instanceof WebdavError ? `WebdavError(${e.status}): ${e.message}` : String(e?.message || e))

let cfg = null

/* ---------------- 启动 mock server ---------------- */
try {
  child = spawn(process.execPath, [path.join(PROJECT_ROOT, 'scripts/mock-webdav.mjs')], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      ROOT: tmpRoot,
      PF_DAV_USER: USER,
      PF_DAV_PASS: PASS,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => {
    mockLog += d
  })
  child.stderr.on('data', (d) => {
    mockLog += d
  })
  child.on('error', (e) => {
    mockLog += String(e)
  })
  await waitForServer()
  check('mock-webdav 就绪（真实 HTTP 端口监听）', child.exitCode === null, `port=${PORT}`)

  /* ---------------- 配置 / 地址拼接 ---------------- */
  cfg = normalizeConfig({
    url: BASE,
    remoteDir: '/PromptForge/',
    username: USER,
    password: PASS,
    mode: 'direct',
  })
  check(
    'normalizeConfig 保留字段，buildUrl 归一 remoteDir 首尾斜杠',
    cfg.url === BASE && cfg.remoteDir === '/PromptForge/' && buildUrl(cfg) === `${BASE}PromptForge/`,
    buildUrl(cfg),
  )
  check(
    'buildUrl 拼接相对路径',
    buildUrl(cfg, DATA_FILE) === `${BASE}PromptForge/${DATA_FILE}`,
    buildUrl(cfg, DATA_FILE),
  )

  /* ---------------- Basic Auth 反向验证 ---------------- */
  {
    const badCfg = normalizeConfig({ ...cfg, password: 'wrong-password' })
    let authErr = null
    try {
      await propfind(badCfg, '', 1)
    } catch (e) {
      authErr = e
    }
    check(
      '错误凭据被真实 HTTP 端点拒绝（401 → WebdavError）',
      authErr instanceof WebdavError && authErr.status === 401,
      authErr ? errOf(authErr) : 'no error',
    )
  }

  /* ---------------- testConnection：远端目录不存在时创建 ---------------- */
  {
    let conn = null
    let connErr = null
    try {
      conn = await testConnection(cfg)
    } catch (e) {
      connErr = e
    }
    check(
      'testConnection 通过（远端目录不存在时自动创建，空目录剔除自项后 0 项）',
      !!conn && conn.ok === true && conn.dir === buildUrl(cfg) && conn.entries === 0,
      connErr ? errOf(connErr) : JSON.stringify(conn),
    )
    const dirPath = path.join(tmpRoot, 'PromptForge')
    check(
      'testConnection 真实落盘创建目录且清理探测文件',
      fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory() && fs.readdirSync(dirPath).length === 0,
      `${dirPath} exists=${fs.existsSync(dirPath)}`,
    )
  }

  /* ---------------- ensureDir：多级创建 + 幂等 ---------------- */
  {
    await ensureDir(cfg, 'nested/deep')
    await ensureDir(cfg, 'nested/deep')
    const deep = path.join(tmpRoot, 'PromptForge', 'nested', 'deep')
    check('ensureDir 逐级创建目录且重复调用幂等', fs.existsSync(deep) && fs.statSync(deep).isDirectory(), deep)
  }

  /* ---------------- propfind depth 1：集合 / displayName ---------------- */
  {
    const list = await propfind(cfg, '', 1)
    const rootEntry = list.find((e) => e.href === buildUrl(cfg).replace(/\/$/, ''))
    const nestedEntry = list.find((e) => e.displayName === 'nested')
    check(
      'propfind depth 1 区分集合（根与 nested 均为 collection 且 displayName 正确）',
      list.length === 2 &&
        rootEntry?.isCollection === true &&
        nestedEntry?.isCollection === true &&
        nestedEntry?.href === buildUrl(cfg, 'nested'),
      JSON.stringify(list),
    )
    const depth0 = await propfind(cfg, 'nested/deep', 0)
    check(
      'propfind depth 0 只返回目标自身',
      depth0.length === 1 && depth0[0].displayName === 'deep' && depth0[0].isCollection === true,
      JSON.stringify(depth0),
    )
  }

  /* ---------------- upload 新文件 + exists + download 大文本往返 ---------------- */
  const payload = JSON.stringify({
    format: 'prompt-forge-sync',
    exportedAt: '2026-12-24T00:00:00.000Z',
    prompts: Array.from({ length: 800 }, (_, i) => ({
      id: `pm_${i}`,
      title: `中文标题 ${i} 🚀 "引号" \\ 反斜杠`,
      content: `第一行\n第二行\r\n第三行\t制表符 ${'长文本内容'.repeat(24)}`,
      tags: ['标签一', 'tag-2'],
      messages: [{ role: 'user', content: `消息 ${i}\n换行` }],
    })),
    note: '特殊字符 <>&" 与 emoji 😀🎉',
  })
  let etag1 = ''
  {
    const up1 = await upload(cfg, DATA_FILE, payload)
    etag1 = up1.etag || ''
    check('upload 新文件返回非空 ETag', typeof up1.etag === 'string' && up1.etag.length > 0, JSON.stringify(up1))

    const entry = await exists(cfg, DATA_FILE)
    check(
      'exists 返回新文件元信息（非集合 / displayName / 字节大小 / ETag 一致）',
      !!entry &&
        entry.isCollection === false &&
        entry.displayName === DATA_FILE &&
        entry.size === Buffer.byteLength(payload, 'utf8') &&
        entry.etag === etag1,
      JSON.stringify(entry),
    )

    const list = await propfind(cfg, '', 1)
    const fileEntry = list.find((e) => e.displayName === DATA_FILE)
    check(
      'propfind depth 1 混合列表正确区分文件与集合',
      fileEntry?.isCollection === false &&
        list.find((e) => e.displayName === 'nested')?.isCollection === true &&
        list.find((e) => e.displayName === 'backups') === undefined,
      JSON.stringify(list.map((e) => ({ name: e.displayName, dir: e.isCollection }))),
    )

    const got = await download(cfg, DATA_FILE)
    let parsedOk = false
    try {
      parsedOk = JSON.parse(got).prompts.length === 800 && JSON.parse(got).note === JSON.parse(payload).note
    } catch {
      parsedOk = false
    }
    check(
      'download 原样读回中文 / 换行 / emoji / 大 JSON（字节级一致）',
      got === payload && parsedOk,
      `sent=${Buffer.byteLength(payload, 'utf8')}B got=${Buffer.byteLength(got, 'utf8')}B equal=${got === payload}`,
    )

    check('exists 不存在路径返回 null（404 被吞）', (await exists(cfg, 'no-such-file.json')) === null)
  }

  /* ---------------- If-Match 冲突 / 正确覆盖 ---------------- */
  {
    let conflictErr = null
    try {
      await upload(cfg, DATA_FILE, 'tampered', 'deadbeefdeadbeefdeadbeefdeadbeef')
    } catch (e) {
      conflictErr = e
    }
    check(
      '错误 If-Match 触发 412 冲突（WebdavError）',
      conflictErr instanceof WebdavError && conflictErr.status === 412,
      conflictErr ? errOf(conflictErr) : 'no error',
    )
    check('冲突失败未覆盖远端内容', (await download(cfg, DATA_FILE)) === payload)

    // If-Match 指向不存在的资源同样应 412，且不应创建文件
    let missingErr = null
    try {
      await upload(cfg, 'missing-target.json', 'x', 'some-etag')
    } catch (e) {
      missingErr = e
    }
    check(
      'If-Match 作用于不存在的文件 → 412 且不创建',
      missingErr instanceof WebdavError &&
        missingErr.status === 412 &&
        (await exists(cfg, 'missing-target.json')) === null,
      missingErr ? errOf(missingErr) : 'no error',
    )

    const payload2 = JSON.stringify({
      ...JSON.parse(payload),
      revision: 'r2-' + 'x'.repeat(64),
      note: '覆盖更新后的内容\n第二行 😀',
    })
    const up2 = await upload(cfg, DATA_FILE, payload2, etag1)
    const etag2 = up2.etag || ''
    check(
      '携带正确 If-Match 覆盖更新成功且 ETag 变化',
      etag2.length > 0 && etag2 !== etag1,
      `etag1=${etag1} etag2=${etag2}`,
    )
    const entry2 = await exists(cfg, DATA_FILE)
    check(
      '覆盖后 download 内容 / 大小 / ETag 均为新版本',
      (await download(cfg, DATA_FILE)) === payload2 &&
        entry2?.etag === etag2 &&
        entry2?.size === Buffer.byteLength(payload2, 'utf8'),
      JSON.stringify({ etag: entry2?.etag, size: entry2?.size }),
    )
  }

  /* ---------------- 中文路径 / 嵌套目录 / BACKUP_DIR ---------------- */
  {
    const cnPath = '资料/中文 文件名.json'
    await upload(cfg, cnPath, '{"ok":true,"说明":"中文路径往返"}')
    const cnEntry = await exists(cfg, cnPath)
    check(
      '中文 / 含空格路径上传后可 exists 并读回',
      cnEntry?.displayName === '中文 文件名.json' &&
        cnEntry.isCollection === false &&
        (await download(cfg, cnPath)) === '{"ok":true,"说明":"中文路径往返"}',
      JSON.stringify(cnEntry),
    )

    await upload(cfg, `${BACKUP_DIR}/backup-1.json`, '{"backup":1}')
    const backups = await propfind(cfg, BACKUP_DIR, 1)
    const b1 = backups.find((e) => e.displayName === 'backup-1.json')
    check(
      'BACKUP_DIR 子目录自动创建且文件可列出（区分集合与文件）',
      backups.length === 2 && backups[0]?.isCollection === true && b1?.isCollection === false,
      JSON.stringify(backups.map((e) => ({ name: e.displayName, dir: e.isCollection }))),
    )
  }

  /* ---------------- parseMultiStatus 直接断言 ---------------- */
  {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/PromptForge/</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>PromptForge</D:displayname>
        <D:resourcetype><D:collection/></D:resourcetype>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/PromptForge/%E4%B8%AD%E6%96%87.json</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>中文.json</D:displayname>
        <D:getcontentlength>42</D:getcontentlength>
        <D:getlastmodified>Wed, 24 Dec 2026 00:00:00 GMT</D:getlastmodified>
        <D:getetag>W/"abc123"</D:getetag>
        <D:resourcetype/>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`
    const list = parseMultiStatus(xml, `${BASE}PromptForge/`)
    const dir = list[0]
    const file = list[1]
    check(
      'parseMultiStatus 区分集合 / 文件并正确取 displayName / size / etag',
      list.length === 2 &&
        dir?.isCollection === true &&
        dir?.displayName === 'PromptForge' &&
        file?.isCollection === false &&
        file?.displayName === '中文.json' &&
        file?.size === 42 &&
        file?.etag === 'abc123' &&
        decodeURIComponent(file?.href || '').endsWith('/dav/PromptForge/中文.json'),
      JSON.stringify(list),
    )
    let badList = null
    let badErr = null
    try {
      badList = parseMultiStatus('<not-valid-xml', `${BASE}PromptForge/`)
    } catch (e) {
      badErr = e
    }
    check(
      'parseMultiStatus 损坏 XML 返回空数组且不抛错',
      badErr === null && Array.isArray(badList) && badList.length === 0,
      badErr ? String(badErr) : JSON.stringify(badList),
    )
  }

  /* ---------------- remove ---------------- */
  {
    await remove(cfg, DATA_FILE)
    check('remove 后 exists 返回 null', (await exists(cfg, DATA_FILE)) === null)
    let goneErr = null
    try {
      await download(cfg, DATA_FILE)
    } catch (e) {
      goneErr = e
    }
    check(
      'remove 后 download 抛 404 WebdavError',
      goneErr instanceof WebdavError && goneErr.status === 404,
      goneErr ? errOf(goneErr) : 'no error',
    )
    let secondRemoveErr = null
    try {
      await remove(cfg, DATA_FILE)
    } catch (e) {
      secondRemoveErr = e
    }
    check('remove 幂等（远端已不存在不抛错）', secondRemoveErr === null, secondRemoveErr ? errOf(secondRemoveErr) : '')
    check(
      'remove 真实删除磁盘文件',
      !fs.existsSync(path.join(tmpRoot, 'PromptForge', DATA_FILE)),
      path.join(tmpRoot, 'PromptForge', DATA_FILE),
    )
  }
} catch (e) {
  check('WebDAV 契约测试未异常中断', false, errOf(e))
} finally {
  cleanup()
}

summary()
