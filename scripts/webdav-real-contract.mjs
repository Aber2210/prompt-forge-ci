/**
 * 真实 WebDAV 服务契约测试（面向 Nextcloud 等真实 WebDAV 实现）
 *
 * 与 scripts/check-webdav-contract.mjs 的区别：
 *   - 后者自起本地 mock-webdav，是普通 npm run check 的门禁；
 *   - 本脚本不启动任何服务，直接对 PF_WEBDAV_REAL_URL 指向的真实 WebDAV 根目录跑
 *     src/lib/webdav.ts 的契约断言（CI 的 webdav-real job 用 Nextcloud 容器提供目标）。
 *   故意不以 check- 开头，避免被 run-checks.mjs 自动发现而在无 Nextcloud 的普通门禁里运行。
 *
 * 环境变量：
 *   PF_WEBDAV_REAL_URL   完整 WebDAV 根地址（如 https://host/remote.php/dav/files/<user>）
 *                        未设置时打印跳过并 exit 0，便于本地/普通环境安全执行
 *   PF_WEBDAV_REAL_USER  Basic Auth 用户名
 *   PF_WEBDAV_REAL_PASS  Basic Auth 密码
 *   凭据只从环境变量读取，绝不写入源码或日志；失败诊断统一脱敏。
 *
 * 用法：node --experimental-strip-types scripts/webdav-real-contract.mjs
 *
 * 契约范围：testConnection → ensureDir（多级逐建 + 幂等）→ upload（新文件 + ETag）
 * → exists（大小 / displayName / ETag）→ 错误 If-Match → 覆盖上传 → download 往返
 * → propfind 列出文件与目录 → remove 文件/集合 → 清理唯一测试目录。
 *
 * If-Match 预期：按 RFC 7232，携带错误 ETag 的 PUT 应返回 412 Precondition Failed 且不覆盖。
 * Nextcloud（SabreDAV）预期走 412 分支；若某些通用 WebDAV 实现忽略 If-Match 条件头直接
 * 覆盖成功，则进入「明确兼容」分支：断言服务端确实按忽略处理并覆盖了内容、再恢复原内容，
 * 并在结果行中标注兼容分支（后续改用无条件覆盖，避免误伤）。
 */
import { randomUUID } from 'node:crypto'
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
  DATA_FILE,
} from '../src/lib/webdav.ts'
import { createChecker } from './_harness.mjs'

const REAL_URL = (process.env.PF_WEBDAV_REAL_URL ?? '').trim()
const REAL_USER = process.env.PF_WEBDAV_REAL_USER ?? ''
const REAL_PASS = process.env.PF_WEBDAV_REAL_PASS ?? ''

if (!REAL_URL) {
  console.log('跳过 WebDAV 真实服务契约测试：未设置 PF_WEBDAV_REAL_URL')
  process.exit(0)
}

// Node 22 没有全局 DOMParser（浏览器 / Tauri WebView 才有），webdav.ts 的 parseMultiStatus 依赖它。
// 与 check-webdav-contract.mjs 相同：用仓库已安装的 jsdom 提供真实 DOMParser，不改产品代码。
if (typeof globalThis.DOMParser === 'undefined') {
  globalThis.DOMParser = new JSDOM('').window.DOMParser
}

const { check, summary } = createChecker()

/* ---------------- 脱敏工具：诊断里不出现密码 / Authorization / URL 用户信息 ---------------- */

function safeUrl(raw) {
  try {
    const u = new URL(raw)
    u.username = ''
    u.password = ''
    return u.toString()
  } catch {
    return '<invalid-url>'
  }
}

const TARGET = safeUrl(REAL_URL)
const BASIC_B64 = Buffer.from(`${REAL_USER}:${REAL_PASS}`, 'utf8').toString('base64')

function redact(text) {
  let s = String(text ?? '')
  if (REAL_PASS) s = s.split(REAL_PASS).join('***')
  if (BASIC_B64.length >= 8) s = s.split(BASIC_B64).join('***')
  s = s.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic ***')
  s = s.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1***@')
  return s
}

function errOf(e) {
  if (e instanceof WebdavError) {
    return redact(`WebdavError(${e.status}${e.code ? `/${e.code}` : ''}): ${e.message}`)
  }
  return redact(e?.message ?? String(e))
}

/* ---------------- 测试目录：唯一命名，只操作该子目录，避免并发/污染已有数据 ---------------- */

const TEST_DIR = `pf-contract-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
const cfg = normalizeConfig({
  url: REAL_URL,
  remoteDir: TEST_DIR,
  username: REAL_USER,
  password: REAL_PASS,
  mode: 'direct',
})
// 清理保护：只删 cfg.remoteDir 指向的本次唯一测试目录（buildUrl(cfg, '')），绝不触碰其它路径
if (!TEST_DIR.startsWith('pf-contract-')) {
  console.error('内部错误：测试目录命名异常，拒绝继续')
  process.exit(1)
}

console.log('\n真实 WebDAV 契约测试（Nextcloud / 通用 WebDAV）')
console.log(`目标：${TARGET}`)
console.log(`测试目录：${TEST_DIR}`)
console.log(`凭据：${REAL_USER ? '已从环境变量提供' : '缺失'}（不在日志中输出）\n`)

let dirTouched = false

async function cleanupTestDir() {
  if (!dirTouched) return null
  let lastErr = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await remove(cfg, '')
      if ((await exists(cfg, '')) === null) return null
      lastErr = new Error(`清理后测试目录仍存在（第 ${attempt} 次尝试）`)
    } catch (e) {
      lastErr = e
      // 鉴权/网络类错误重试无意义，直接结束并上报
      if (e instanceof WebdavError && (e.status === 0 || e.status === 401 || e.status === 403)) break
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  return lastErr
}

try {
  check(
    '环境变量 PF_WEBDAV_REAL_USER / PF_WEBDAV_REAL_PASS 已设置',
    REAL_USER.length > 0 && REAL_PASS.length > 0,
    `user=${REAL_USER ? 'set' : 'missing'} pass=${REAL_PASS ? 'set' : 'missing'}`,
  )
  if (!REAL_USER || !REAL_PASS) {
    throw new Error('缺少真实 WebDAV 凭据环境变量')
  }

  /* ---------------- testConnection：创建唯一测试目录、列目录、探测写入并清理 ---------------- */
  {
    dirTouched = true
    let conn = null
    let connErr = null
    try {
      conn = await testConnection(cfg)
    } catch (e) {
      connErr = e
    }
    check(
      'testConnection 通过（MKCOL 创建测试目录、PROPFIND 列目录、探测文件写入并清理）',
      !!conn && conn.ok === true && conn.dir === buildUrl(cfg) && conn.entries === 0,
      connErr ? errOf(connErr) : `ok=${conn?.ok} entries=${conn?.entries} dirMatch=${conn?.dir === buildUrl(cfg)}`,
    )
    if (!conn) throw connErr ?? new Error('testConnection 未返回结果')
  }

  /* ---------------- 测试目录存在且为集合 ---------------- */
  {
    const root = await exists(cfg, '')
    check(
      'exists("") 返回测试目录集合（Depth 0 PROPFIND）',
      !!root && root.isCollection === true && root.displayName === TEST_DIR,
      JSON.stringify({ name: root?.displayName, dir: root?.isCollection }),
    )
  }

  /* ---------------- ensureDir：多级逐建 + 重复调用幂等 ---------------- */
  {
    let dirErr = null
    let nested1 = null
    let nested2 = null
    try {
      await ensureDir(cfg, 'nested/level2')
      await ensureDir(cfg, 'nested/level2')
      nested1 = await exists(cfg, 'nested')
      nested2 = await exists(cfg, 'nested/level2')
    } catch (e) {
      dirErr = e
    }
    check(
      'ensureDir 逐级创建多级目录且重复调用幂等',
      !dirErr && nested1?.isCollection === true && nested2?.isCollection === true,
      dirErr ? errOf(dirErr) : `nested=${nested1?.isCollection} level2=${nested2?.isCollection}`,
    )
  }

  /* ---------------- upload 新文件 + ETag + exists 元信息 ---------------- */
  const payload1 = JSON.stringify({
    format: 'prompt-forge-sync',
    exportedAt: '2026-12-24T00:00:00.000Z',
    note: '真实 WebDAV 契约：中文 / emoji 😀🚀🎉 / 换行\n第二行\r\n制表符\t"引号" \\ 反斜杠 <tag> & 符号',
    prompts: Array.from({ length: 12 }, (_, i) => ({
      id: `pm_real_${i}`,
      title: `中文标题 ${i} 🚀`,
      content: `第一行\n第二行\n第三行 with emoji 😀 与 JSON 特殊字符 <>&"`,
      tags: ['标签一', 'real-dav'],
    })),
  })
  let etag1 = ''
  {
    const up1 = await upload(cfg, DATA_FILE, payload1)
    etag1 = up1.etag || ''
    check(
      'upload 新文件成功并返回非空 ETag',
      typeof up1.etag === 'string' && etag1.length > 0,
      `etag=${etag1 || '<empty>'}`,
    )

    const size1 = Buffer.byteLength(payload1, 'utf8')
    const entry1 = await exists(cfg, DATA_FILE)
    check(
      'exists 返回上传文件元信息（非集合 / displayName / 字节大小 / ETag 一致）',
      !!entry1 &&
        entry1.isCollection === false &&
        entry1.displayName === DATA_FILE &&
        entry1.size === size1 &&
        etag1.length > 0 &&
        entry1.etag === etag1,
      JSON.stringify({
        dir: entry1?.isCollection,
        name: entry1?.displayName,
        size: entry1?.size,
        expectSize: size1,
        etag: entry1?.etag,
        expectEtag: etag1,
      }),
    )
  }

  /* ---------------- 错误 If-Match：期望 412；不支持条件请求的服务走明确兼容分支 ---------------- */
  const bogusEtag = 'deadbeefdeadbeefdeadbeefdeadbeef'
  const payloadConflict = JSON.stringify({ ...JSON.parse(payload1), note: '不应落盘的冲突内容' })
  let ifMatchSupported = false
  {
    let conflictErr = null
    let conflictRes = null
    try {
      conflictRes = await upload(cfg, DATA_FILE, payloadConflict, bogusEtag)
    } catch (e) {
      conflictErr = e
    }

    if (conflictErr) {
      if (conflictErr instanceof WebdavError && conflictErr.status === 412) {
        ifMatchSupported = true
        check('错误 If-Match 被服务端拒绝（412 Precondition Failed）', true, `bogusEtag=${bogusEtag}`)
        const afterConflict = await download(cfg, DATA_FILE)
        const entryAfter = await exists(cfg, DATA_FILE)
        check(
          '错误 If-Match 失败后远端内容与 ETag 未被改写',
          afterConflict === payload1 &&
            entryAfter?.etag === etag1 &&
            entryAfter?.size === Buffer.byteLength(payload1, 'utf8'),
          `contentSame=${afterConflict === payload1} etagSame=${entryAfter?.etag === etag1}`,
        )
      } else {
        // 412 之外的失败（如 500/400/405）不能算契约兼容，直接记失败并保留诊断
        check('错误 If-Match 被服务端拒绝（期望 412）', false, errOf(conflictErr))
      }
    } else {
      // 兼容分支：服务端忽略 If-Match 条件头并直接写入。确认它确实按无条件 PUT 处理（内容已被覆盖），
      // 再恢复原内容与刷新 ETag，后续断言不受污染；结果行明确标注“兼容分支”。
      const overwritten = await download(cfg, DATA_FILE)
      check(
        '错误 If-Match：服务端忽略条件头（兼容分支，PUT 被接受并覆盖）',
        overwritten === payloadConflict && !!conflictRes,
        `overwritten=${overwritten === payloadConflict} etag=${conflictRes?.etag || '<empty>'}`,
      )
      const restored = await upload(cfg, DATA_FILE, payload1)
      etag1 = restored.etag || ''
    }
  }

  /* ---------------- 再次上传覆盖成功 ---------------- */
  const payload2 = JSON.stringify({
    ...JSON.parse(payload1),
    revision: 'r2-' + 'x'.repeat(32),
    note: '覆盖更新后的内容\n第二行 😀',
  })
  let etag2 = ''
  {
    // 支持 If-Match 时用正确 ETag 走条件覆盖（更贴近同步写入路径）；兼容分支退回无条件 PUT
    const up2 = ifMatchSupported
      ? await upload(cfg, DATA_FILE, payload2, etag1)
      : await upload(cfg, DATA_FILE, payload2)
    etag2 = up2.etag || ''
    check(
      ifMatchSupported
        ? '携带正确 If-Match 覆盖上传成功且 ETag 变化'
        : '再次上传覆盖成功且 ETag 变化（服务端不支持 If-Match，无条件 PUT）',
      etag2.length > 0 && etag2 !== etag1,
      `before=${etag1} after=${etag2}`,
    )
  }

  /* ---------------- download 往返一致（中文 / emoji / 换行） ---------------- */
  {
    const got = await download(cfg, DATA_FILE)
    let parsedOk = false
    try {
      const parsed = JSON.parse(got)
      const expected = JSON.parse(payload2)
      parsedOk =
        parsed.note === expected.note &&
        Array.isArray(parsed.prompts) &&
        parsed.prompts.length === 12 &&
        parsed.prompts[0]?.content === expected.prompts[0].content
    } catch {
      parsedOk = false
    }
    check(
      'download 原样读回中文 / emoji / 换行 JSON（字节级一致且可解析）',
      got === payload2 && parsedOk,
      `sent=${Buffer.byteLength(payload2, 'utf8')}B got=${Buffer.byteLength(got, 'utf8')}B equal=${got === payload2}`,
    )

    const entry2 = await exists(cfg, DATA_FILE)
    check(
      '覆盖后 exists 大小与 ETag 为新版本',
      !!entry2 && entry2.size === Buffer.byteLength(payload2, 'utf8') && entry2.etag === etag2,
      JSON.stringify({
        size: entry2?.size,
        expectSize: Buffer.byteLength(payload2, 'utf8'),
        etag: entry2?.etag,
        expectEtag: etag2,
      }),
    )
  }

  /* ---------------- propfind 列出文件与目录 ---------------- */
  {
    const list = await propfind(cfg, '', 1)
    const fileEntry = list.find((e) => e.displayName === DATA_FILE)
    const nestedEntry = list.find((e) => e.displayName === 'nested')
    const rootEntry = list.find((e) => e.isCollection === true && e.displayName === TEST_DIR)
    check(
      'propfind Depth 1 列出测试目录、nested 集合与数据文件并正确区分类型',
      !!rootEntry &&
        nestedEntry?.isCollection === true &&
        fileEntry?.isCollection === false &&
        fileEntry?.size === Buffer.byteLength(payload2, 'utf8'),
      `entries=${list.length} names=${list.map((e) => `${e.displayName}:${e.isCollection ? 'dir' : 'file'}`).join(',')}`,
    )

    const depth0 = await propfind(cfg, 'nested/level2', 0)
    check(
      'propfind Depth 0 只返回目标集合自身',
      depth0.length === 1 && depth0[0]?.displayName === 'level2' && depth0[0]?.isCollection === true,
      `entries=${depth0.length} first=${depth0[0]?.displayName}:${depth0[0]?.isCollection}`,
    )
  }

  /* ---------------- remove：文件 / 集合删除 + 404 语义 + 幂等 ---------------- */
  {
    await remove(cfg, DATA_FILE)
    check('remove 删除文件后 exists 返回 null', (await exists(cfg, DATA_FILE)) === null)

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
    check('remove 幂等（文件已不存在不抛错）', secondRemoveErr === null, secondRemoveErr ? errOf(secondRemoveErr) : '')

    await remove(cfg, 'nested')
    check('remove 递归删除集合后 exists 返回 null', (await exists(cfg, 'nested')) === null)
  }
} catch (e) {
  check('真实 WebDAV 契约测试未异常中断', false, errOf(e))
}

/* ---------------- 尽力清理：无论成功或失败都删除本次唯一测试目录，避免残留测试文件 ---------------- */
{
  const cleanupErr = await cleanupTestDir()
  check('清理测试目录（不残留测试文件）', cleanupErr === null, cleanupErr ? errOf(cleanupErr) : TEST_DIR)
}

summary()
