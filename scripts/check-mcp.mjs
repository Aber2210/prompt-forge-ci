/**
 * 外部 Agent 接入（C1）：本地只读 MCP server / CLI 断言（不开浏览器）。
 *
 * 覆盖：
 *   - 备份包解析容错（v2 导出包 / 裸数组 / 旧字段最小对象 / 非法 JSON 报错）；
 *   - render 占位符替换（支持 {{ name }} 空格、未提供保留占位符并列入 missing、不展开 {{> ref}}）；
 *   - 真实 spawn `tools/promptforge-mcp/server.mjs --data <fixture>`：
 *     initialize / notifications/initialized / ping / tools/list / tools/call（search/get/render）、
 *     未知工具、未知方法、坏 JSON、缺失/不存在 id、跨 chunk 分块缓冲；
 *   - CLI：search（--json 与表格）、get、render（--set）、缺失 --data 非 0 退出、无参数帮助；
 *   - server 启动失败（缺失文件 / 非法 JSON）非 0 退出且 stdout 为空。
 *
 * 用法：node --experimental-strip-types scripts/check-mcp.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  parseBackup,
  renderTemplateText,
  createRpcHandler,
  DEFAULT_PROTOCOL_VERSION,
} from '../tools/promptforge-mcp/server.mjs'
import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PKG_VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
const SERVER = path.join(ROOT, 'tools', 'promptforge-mcp', 'server.mjs')
const CLI = path.join(ROOT, 'tools', 'promptforge-mcp', 'cli.mjs')
const TIMEOUT_MS = 15000

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const FIXTURE = {
  format: 'prompt-forge',
  version: 2,
  exportedAt: '2026-01-01T00:00:00.000Z',
  count: 3,
  groups: [
    { id: 'g-art', name: '艺术', parentId: null },
    { id: 'g-cyber', name: '艺术/赛博朋克', parentId: 'g-art' },
  ],
  sources: [{ id: 's1', name: '本地示例', url: '' }],
  prompts: [
    {
      id: 'p-cat',
      title: '赛博朋克猫咪头像',
      content: 'cinematic portrait of {{subject}} in {{ style }} style, neon lights',
      negative: 'blurry, low quality, {{avoid}}',
      type: 'image',
      description: '生成赛博朋克风格头像',
      tags: ['midjourney', 'art'],
      groupId: 'g-cyber',
      status: 'active',
      favorite: true,
      rating: 5,
      usageCount: 12,
      variables: [
        { name: 'subject', label: '主体', required: true },
        { name: 'style', label: '风格', value: 'cyberpunk' },
        { name: 'avoid', label: '排除项' },
      ],
      createdAt: 1700000000000,
      updatedAt: 1700000300000,
    },
    {
      id: 'p-review',
      title: '代码审查助手',
      content: '你是一名资深 {{language}} 工程师，请审查下面的代码：\n{{code}}',
      type: 'chat',
      description: '按严重程度输出审查意见',
      tags: ['coding', 'review'],
      groupId: 'g-art',
      status: 'active',
      favorite: false,
      rating: 4,
      usageCount: 7,
      messages: [
        { role: 'system', content: '请用中文回答' },
        { role: 'user', content: '审查 {{language}} 代码：{{code}}' },
      ],
      createdAt: 1700000000000,
      updatedAt: 1700000200000,
    },
    {
      id: 'p-archived',
      title: '归档的写作提示',
      content: '写一篇关于 {{topic}} 的文章',
      type: 'text',
      tags: ['writing'],
      groupId: null,
      status: 'archived',
      favorite: false,
      usageCount: 0,
      createdAt: 1700000000000,
      updatedAt: 1700000100000,
    },
  ],
}

const REQUEST_LINES = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'check-mcp', version: '0.0.1' } },
  },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  { jsonrpc: '2.0', id: 3, method: 'ping' },
  { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_prompts', arguments: { query: '赛博' } } },
  {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'search_prompts', arguments: { tag: '#midjourney', limit: 1 } },
  },
  {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'search_prompts', arguments: { query: '不存在的关键词zzz' } },
  },
  { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search_prompts', arguments: {} } },
  { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'get_prompt', arguments: { id: 'p-cat' } } },
  { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_prompt', arguments: {} } },
  {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'get_prompt', arguments: { id: 'no-such-id' } },
  },
  {
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'render_prompt', arguments: { id: 'p-cat', values: { subject: '一只赛博猫' } } },
  },
  {
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: {
      name: 'render_prompt',
      arguments: { id: 'p-review', values: { language: 'TypeScript', code: 'const a = 1', unused: 'x' } },
    },
  },
  { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } },
  { jsonrpc: '2.0', id: 14, method: 'no/such/method' },
  '{bad json',
  {
    jsonrpc: '2.0',
    id: 15,
    method: 'tools/call',
    params: { name: 'render_prompt', arguments: { id: 'p-archived', values: { topic: 'AI 编程' } } },
  },
  {
    jsonrpc: '2.0',
    id: 16,
    method: 'tools/call',
    params: { name: 'search_prompts', arguments: { query: '代码审查', limit: 100 } },
  },
]

/** 启动 server 子进程；返回 { response(id) 解析后的响应, ... }。 */
function runServer(fixturePath, chunks, { args } = {}) {
  return new Promise((resolve) => {
    const spawnArgs = args ?? [SERVER, '--data', fixturePath]
    const child = spawn(process.execPath, spawnArgs, { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] })
    const lines = []
    let pending = ''
    let stderr = ''
    let stdout = ''
    let timedOut = false
    let closed = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {
        // 进程可能已退出
      }
    }, TIMEOUT_MS)

    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      pending += chunk
      let idx
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx)
        pending = pending.slice(idx + 1)
        if (line.trim()) lines.push(line)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })

    let spawnError = null
    child.on('error', (err) => {
      spawnError = err
    })
    child.on('close', (code, signal) => {
      closed = true
      clearTimeout(timer)
      if (pending.trim()) lines.push(pending)
      const byId = new Map()
      const nullId = []
      const badLines = []
      for (const line of lines) {
        try {
          const obj = JSON.parse(line)
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            badLines.push(line)
            continue
          }
          if (obj.id === null || obj.id === undefined) nullId.push(obj)
          else byId.set(String(obj.id), obj)
        } catch {
          badLines.push(line)
        }
      }
      resolve({ code, signal, lines, stdout, stderr, byId, nullId, badLines, timedOut, spawnError })
    })

    ;(async () => {
      try {
        for (const chunk of chunks) {
          if (closed || timedOut) return
          child.stdin.write(chunk)
          await delay(15)
        }
        if (!closed) child.stdin.end()
      } catch {
        try {
          child.kill()
        } catch {
          // 忽略
        }
      }
    })()
  })
}

/** 从 tools/call 的 content[0].text 中解析 JSON 负载。 */
function payloadOf(resp) {
  try {
    const text = resp?.result?.content?.[0]?.text
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

function runCliProcess(argv, { dropEnv = [] } = {}) {
  const env = { ...process.env }
  for (const key of dropEnv) delete env[key]
  const r = spawnSync(process.execPath, [CLI, ...argv], { cwd: ROOT, encoding: 'utf8', timeout: TIMEOUT_MS, env })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error }
}

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pf-mcp-check-'))
const fixturePath = path.join(tmpDir, 'backup.json')

try {
  writeFileSync(fixturePath, JSON.stringify(FIXTURE, null, 2), 'utf8')

  console.log('\nC1 外部 Agent 接入：本地只读 MCP server / CLI\n')

  /* ---------- 纯函数：备份包解析容错 ---------- */
  {
    const v2 = parseBackup(JSON.stringify(FIXTURE))
    check(
      'parseBackup 解析 v2 导出包：3 条提示词 + 2 个分组',
      v2.prompts.length === 3 && v2.groups.length === 2 && v2.prompts[0].id === 'p-cat',
    )
    const arr = parseBackup([{ id: 'a', title: 'A', content: 'hi {{x}}', tags: 'x, y' }])
    check(
      'parseBackup 兼容裸数组形式与字符串 tags',
      arr.prompts.length === 1 && arr.prompts[0].id === 'a' && arr.prompts[0].tags.length === 2,
    )
    const minimal = parseBackup({ prompts: [{ title: '无 id', content: 'c' }] })
    check(
      'parseBackup 兼容旧字段/最小对象：缺 id 自动补全、缺省字段有默认值',
      minimal.prompts.length === 1 &&
        minimal.prompts[0].id === 'prompt-0' &&
        minimal.prompts[0].type === 'text' &&
        Array.isArray(minimal.prompts[0].tags) &&
        minimal.prompts[0].rating === null,
    )
    let threw = false
    try {
      parseBackup('{not json')
    } catch {
      threw = true
    }
    check('parseBackup 非法 JSON 抛错', threw)
    let formatRejected = false
    try {
      parseBackup({ format: 'prompt-forge-sync', prompts: [] })
    } catch {
      formatRejected = true
    }
    check('parseBackup 拒绝非 prompt-forge 导出包（如同步包）', formatRejected)
    // F-43（M-102）：format 存在但不是字符串 prompt-forge（123/null/true/{}）一律拒绝
    for (const badFormat of [123, null, true, { v: 1 }]) {
      let rejected = false
      try {
        parseBackup({ format: badFormat, prompts: [] })
      } catch {
        rejected = true
      }
      check(`parseBackup 拒绝非字符串 format（${JSON.stringify(badFormat)}）`, rejected)
    }
  }

  /* ---------- 纯函数：占位符渲染 ---------- */
  {
    const r1 = renderTemplateText('hello {{ name }} and {{other}} and {{> ref}}', { name: 'World' })
    check(
      'renderTemplateText 支持 {{ name }} 空格、保留未提供占位符、不展开 {{> ref}}',
      r1.text === 'hello World and {{other}} and {{> ref}}' && r1.missing.length === 1 && r1.missing[0] === 'other',
      r1.text,
    )
    const r2 = renderTemplateText('{{a}} {{b}}', { a: '$& $1', b: 0 })
    check(
      'renderTemplateText 按字面量替换（$& 不解释）且 0 视为已提供',
      r2.text === '$& $1 0' && r2.missing.length === 0,
    )
    const r3 = renderTemplateText('{{blank}}', { blank: '   ' })
    check('renderTemplateText 空白值视为未提供并保留占位符', r3.text === '{{blank}}' && r3.missing[0] === 'blank')
  }

  /* ---------- 真实 spawn：MCP stdio 协议 ---------- */
  const rawText = REQUEST_LINES.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'
  // 故意按 97 字符切片，跨行/跨请求分块写入，验证服务端缓冲拼行
  const chunks = []
  for (let i = 0; i < rawText.length; i += 97) chunks.push(rawText.slice(i, i + 97))

  const srv = await runServer(fixturePath, chunks)
  const byId = srv.byId

  check(
    'server 启动并正常处理分块输入后随 stdin EOF 退出（0）',
    srv.spawnError === null && !srv.timedOut && srv.code === 0,
    `code=${srv.code} timedOut=${srv.timedOut} stderr=${srv.stderr.trim().slice(0, 120)}`,
  )
  check(
    'stdout 每行均为 JSON（无日志污染）：17 条响应 = 16 个带 id 响应 + 1 个 bad JSON 解析错误',
    srv.badLines.length === 0 && srv.lines.length === 17 && byId.size === 16 && srv.nullId.length === 1,
    `lines=${srv.lines.length} byId=${byId.size} nullId=${srv.nullId.length} bad=${srv.badLines.length}`,
  )
  check(
    '所有响应均为 JSON-RPC 2.0 且带 jsonrpc 字段',
    srv.lines.every((line) => {
      try {
        return JSON.parse(line).jsonrpc === '2.0'
      } catch {
        return false
      }
    }),
  )
  check(
    'notifications/initialized 无响应（16 个带 id 请求各一条，没有多余响应）',
    srv.lines.length === 17 && srv.byId.size === 16,
  )

  // initialize
  const init = byId.get('1')?.result
  check(
    'initialize 回显请求 protocolVersion 并返回 capabilities.tools 与 serverInfo',
    init?.protocolVersion === '2025-03-26' &&
      init?.capabilities?.tools !== undefined &&
      init?.serverInfo?.name === 'promptforge-mcp' &&
      init?.serverInfo?.version === PKG_VERSION,
    JSON.stringify(init?.serverInfo),
  )
  {
    // 默认协议版本（请求未带 protocolVersion）
    const sess = await runServer(fixturePath, [
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
    ])
    check(
      'initialize 未带 protocolVersion 时回退默认 2025-06-18',
      sess.byId.get('1')?.result?.protocolVersion === '2025-06-18',
      String(sess.byId.get('1')?.result?.protocolVersion),
    )
  }

  // ping
  check('ping 返回空对象 {}', JSON.stringify(byId.get('3')?.result) === '{}')

  // tools/list
  const tools = byId.get('2')?.result?.tools ?? []
  const toolNames = tools.map((t) => t.name)
  check(
    'tools/list 返回至少 3 个工具（search_prompts / get_prompt / render_prompt）',
    tools.length >= 3 && ['search_prompts', 'get_prompt', 'render_prompt'].every((n) => toolNames.includes(n)),
    toolNames.join(', '),
  )
  check(
    '每个工具都带 JSON Schema inputSchema 且必填项正确',
    tools.every((t) => t.inputSchema?.type === 'object' && t.inputSchema?.properties) &&
      tools.find((t) => t.name === 'get_prompt')?.inputSchema?.required?.includes('id') === true &&
      tools.find((t) => t.name === 'render_prompt')?.inputSchema?.required?.includes('id') === true &&
      tools.find((t) => t.name === 'search_prompts')?.inputSchema?.properties?.limit?.maximum === 50,
  )

  // search: query 命中
  const sHit = byId.get('4')?.result
  const sHitData = payloadOf(byId.get('4'))
  const firstHit = sHitData?.results?.[0]
  check(
    'search_prompts(query=赛博) 命中 p-cat 且带摘要字段',
    sHit?.isError !== true &&
      firstHit?.id === 'p-cat' &&
      firstHit?.title === '赛博朋克猫咪头像' &&
      firstHit?.type === 'image' &&
      Array.isArray(firstHit?.tags) &&
      firstHit?.groupId === 'g-cyber' &&
      firstHit?.updatedAt === 1700000300000 &&
      typeof firstHit?.score === 'number' &&
      typeof firstHit?.preview === 'string' &&
      firstHit.preview.length > 0,
    JSON.stringify(firstHit)?.slice(0, 160),
  )
  check(
    '搜索摘要不返回全文 content 且 preview 有长度上限',
    firstHit && !Object.prototype.hasOwnProperty.call(firstHit, 'content') && firstHit.preview.length <= 160,
    `previewLen=${firstHit?.preview?.length}`,
  )

  // search: tag 过滤 + limit
  const sTag = payloadOf(byId.get('5'))
  check(
    'search_prompts(tag=#midjourney, limit=1) 按标签过滤并遵守 limit',
    sTag?.count === 1 && sTag?.results?.length === 1 && sTag.results[0].id === 'p-cat' && sTag.results[0].score === 0,
  )

  // search: 无命中
  const sMiss = payloadOf(byId.get('6'))
  check('search_prompts 无命中返回空 results', sMiss?.count === 0 && sMiss?.results?.length === 0)

  // search: 空查询按 updatedAt 倒序
  const sEmpty = payloadOf(byId.get('7'))
  const order = (sEmpty?.results ?? []).map((r) => r.id)
  check(
    'search_prompts 空查询按 updatedAt 倒序',
    order.length === 3 && order[0] === 'p-cat' && order[1] === 'p-review' && order[2] === 'p-archived',
    order.join(' > '),
  )

  // get_prompt
  const gCat = payloadOf(byId.get('8'))
  check(
    'get_prompt(p-cat) 返回完整字段 + groupPath（艺术/赛博朋克）',
    gCat?.id === 'p-cat' &&
      typeof gCat?.content === 'string' &&
      gCat.content.includes('{{subject}}') &&
      gCat?.negative?.includes('{{avoid}}') &&
      Array.isArray(gCat?.variables) &&
      gCat?.groupPath === '艺术/赛博朋克' &&
      gCat?.favorite === true &&
      gCat?.usageCount === 12,
    String(gCat?.groupPath),
  )
  check(
    'get_prompt 缺 id / 不存在的 id 均返回 isError:true',
    byId.get('9')?.result?.isError === true &&
      byId.get('10')?.result?.isError === true &&
      byId.get('9')?.error === undefined &&
      typeof payloadOf(byId.get('10'))?.error === 'string',
  )

  // render_prompt
  const rPart = payloadOf(byId.get('11'))
  check(
    'render_prompt 部分变量：替换 {{subject}}，保留 {{ style }}，missing 含 style/avoid 不含 subject',
    rPart?.content === 'cinematic portrait of 一只赛博猫 in {{ style }} style, neon lights' &&
      rPart?.negative === 'blurry, low quality, {{avoid}}' &&
      Array.isArray(rPart?.missing) &&
      rPart.missing.includes('style') &&
      rPart.missing.includes('avoid') &&
      !rPart.missing.includes('subject'),
    JSON.stringify(rPart?.missing),
  )
  const rFull = payloadOf(byId.get('12'))
  check(
    'render_prompt 全量变量：正文与 messages 均替换且 missing 为空',
    rFull?.content?.includes('资深 TypeScript 工程师') &&
      rFull?.content?.includes('const a = 1') &&
      rFull?.messages?.length === 2 &&
      rFull.messages[1].content === '审查 TypeScript 代码：const a = 1' &&
      rFull?.missing?.length === 0,
    JSON.stringify(rFull?.messages),
  )
  const rArchived = payloadOf(byId.get('15'))
  check(
    'render_prompt 其它 id 正常渲染',
    rArchived?.content === '写一篇关于 AI 编程 的文章' && rArchived?.missing?.length === 0,
  )

  // 未知工具 / 未知方法 / 解析错误
  check('未知工具返回 JSON-RPC error -32602', byId.get('13')?.error?.code === -32602)
  check('未知方法返回 JSON-RPC error -32601', byId.get('14')?.error?.code === -32601)
  check(
    '坏 JSON 行返回 -32700 且 id 为 null',
    srv.nullId.length === 1 && srv.nullId[0]?.error?.code === -32700 && srv.nullId[0]?.id === null,
  )
  check(
    'limit 超过上限按 50 截断且搜索仍命中 p-review',
    payloadOf(byId.get('16'))?.results?.[0]?.id === 'p-review',
    JSON.stringify(payloadOf(byId.get('16'))?.results?.[0]?.id),
  )

  /* ---------- 真实 spawn：启动失败路径 ---------- */
  {
    const missing = await runServer(path.join(tmpDir, 'no-such-backup.json'), [])
    check(
      '备份文件不存在：server 非 0 退出、stderr 报错、stdout 为空',
      missing.code !== 0 && missing.stderr.trim().length > 0 && missing.stdout.trim() === '' && !missing.timedOut,
      `code=${missing.code} stderr=${missing.stderr.trim().slice(0, 80)}`,
    )
    const badPath = path.join(tmpDir, 'bad.json')
    writeFileSync(badPath, '{ not valid json', 'utf8')
    const bad = await runServer(badPath, [])
    check(
      '备份文件 JSON 非法：server 非 0 退出、stderr 报错、stdout 为空',
      bad.code !== 0 && bad.stderr.trim().length > 0 && bad.stdout.trim() === '' && !bad.timedOut,
      `code=${bad.code} stderr=${bad.stderr.trim().slice(0, 80)}`,
    )
  }

  /* ---------- CLI ---------- */
  {
    const help = runCliProcess([])
    check(
      'CLI 无参数输出帮助并退出 0',
      help.status === 0 && help.stdout.includes('promptforge-mcp') && help.stdout.includes('search'),
    )

    const searchJson = runCliProcess(['search', '--data', fixturePath, '--query', '赛博', '--json'])
    let parsedSearch = null
    try {
      parsedSearch = JSON.parse(searchJson.stdout)
    } catch {
      parsedSearch = null
    }
    check(
      'CLI search --json 输出可解析 JSON 且命中 p-cat',
      searchJson.status === 0 && parsedSearch?.results?.[0]?.id === 'p-cat' && parsedSearch?.count === 1,
      `status=${searchJson.status} stderr=${searchJson.stderr.trim().slice(0, 100)}`,
    )

    const searchTable = runCliProcess(['search', '--data', fixturePath, '--query', '赛博'])
    check(
      'CLI search 默认表格输出含标题',
      searchTable.status === 0 &&
        searchTable.stdout.includes('赛博朋克猫咪头像') &&
        searchTable.stdout.includes('共 1 条'),
    )

    const getOut = runCliProcess(['get', '--data', fixturePath, '--id', 'p-cat'])
    let parsedGet = null
    try {
      parsedGet = JSON.parse(getOut.stdout)
    } catch {
      parsedGet = null
    }
    check(
      'CLI get 输出完整字段与 groupPath',
      getOut.status === 0 && parsedGet?.id === 'p-cat' && parsedGet?.groupPath === '艺术/赛博朋克',
      `status=${getOut.status} stderr=${getOut.stderr.trim().slice(0, 100)}`,
    )

    const renderOne = runCliProcess(['render', '--data', fixturePath, '--id', 'p-cat', '--set', 'subject=猫', '--json'])
    let parsedRender = null
    try {
      parsedRender = JSON.parse(renderOne.stdout)
    } catch {
      parsedRender = null
    }
    check(
      'CLI render --set subject=猫--json 替换并提供 missing',
      renderOne.status === 0 &&
        parsedRender?.content?.includes('猫 in {{ style }} style') &&
        parsedRender?.missing?.includes('style') &&
        parsedRender?.missing?.includes('avoid'),
      `status=${renderOne.status} stderr=${renderOne.stderr.trim().slice(0, 100)}`,
    )

    const renderAll = runCliProcess([
      'render',
      '--data',
      fixturePath,
      '--id',
      'p-cat',
      '--set',
      'subject=猫',
      '--set=style=像素风',
      '--set',
      'avoid=模糊',
      '--json',
    ])
    let parsedAll = null
    try {
      parsedAll = JSON.parse(renderAll.stdout)
    } catch {
      parsedAll = null
    }
    check(
      'CLI render 多个 --set（含 key=value 形式）全部替换且 missing 为空',
      renderAll.status === 0 &&
        parsedAll?.content?.includes('猫 in 像素风 style') &&
        parsedAll?.negative === 'blurry, low quality, 模糊' &&
        parsedAll?.missing?.length === 0,
      `status=${renderAll.status} stderr=${renderAll.stderr.trim().slice(0, 100)}`,
    )

    const renderHuman = runCliProcess(['render', '--data', fixturePath, '--id', 'p-cat', '--set', 'subject=猫'])
    check(
      'CLI render 默认人类可读输出含渲染正文与未填变量',
      renderHuman.status === 0 &&
        renderHuman.stdout.includes('cinematic portrait of 猫 in {{ style }} style') &&
        renderHuman.stdout.includes('未填变量'),
    )

    const noData = runCliProcess(['search', '--query', '赛博'], { dropEnv: ['PF_DATA'] })
    check(
      'CLI 缺失 --data：退出码非 0、stderr 有明确中文错误、stdout 为空',
      noData.status === 1 &&
        noData.stderr.includes('缺少 --data') &&
        noData.stderr.includes('错误') &&
        noData.stdout === '',
      `status=${noData.status} stderr=${noData.stderr.trim()}`,
    )

    const missingId = runCliProcess(['get', '--data', fixturePath])
    check(
      'CLI get 缺失 --id：退出码非 0 且 stderr 提示 --id',
      missingId.status === 1 && missingId.stderr.includes('--id'),
    )

    const unknownCmd = runCliProcess(['frobnicate'])
    check(
      'CLI 未知子命令：退出码非 0 且 stderr 有提示',
      unknownCmd.status === 1 && unknownCmd.stderr.includes('未知子命令'),
    )

    const badSet = runCliProcess(['render', '--data', fixturePath, '--id', 'p-cat', '--set', 'noequals'])
    check(
      'CLI render 非法 --set：退出码非 0 且提示 key=value',
      badSet.status === 1 && badSet.stderr.includes('key=value'),
    )

    const notFound = runCliProcess(['get', '--data', fixturePath, '--id', 'missing-id'])
    check('CLI get 不存在的 id：退出码 1 且 stderr 提示', notFound.status === 1 && notFound.stderr.includes('未找到'))
  }
} catch (err) {
  check('check-mcp 执行过程未抛出未捕获异常', false, err instanceof Error ? (err.stack ?? err.message) : String(err))
} finally {
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    // 清理失败不影响断言结果
  }
}

// M-103：initialize 协议版本协商（直接调 createRpcHandler 纯同步断言）
try {
  const handler = createRpcHandler({})
  const callInit = (params) => handler({ jsonrpc: '2.0', id: 99, method: 'initialize', params })
  const bogus = callInit({ protocolVersion: 'bogus-2099-01-01' })
  check(
    'initialize 对不支持 protocolVersion 不原样回显，回服务端支持的版本',
    bogus?.result?.protocolVersion === DEFAULT_PROTOCOL_VERSION,
    JSON.stringify(bogus?.result ?? bogus?.error),
  )
  const supported = callInit({ protocolVersion: '2025-03-26' })
  check(
    'initialize 对支持的 protocolVersion 原样协商回显',
    supported?.result?.protocolVersion === '2025-03-26',
    JSON.stringify(supported?.result),
  )
  const nonStr = callInit({ protocolVersion: 123 })
  check(
    'initialize 对非字符串 protocolVersion 返回 -32602',
    nonStr?.error?.code === -32602,
    JSON.stringify(nonStr?.error ?? nonStr?.result),
  )
} catch (e) {
  check('M-103 协议版本协商断言执行未抛异常', false, String(e))
}

summary()
