/**
 * 性能基准预算断言（A4）：用确定性构造数据 + 宽松预算守住关键路径不退化。
 *
 * 覆盖：
 *   a) filtered-list：10,000 条首次构建、50 次单条编辑增量更新、结果与整表重建一致
 *   b) SearchEngine：5,000 条文档全量建索引与若干次查询
 *   c) import-parsers：5,000 条 JSON（及小规模 CSV / YAML）解析
 *   d) http.decodePfFetchFrame：约 8MB 响应体帧解码
 *
 * 预算默认值按「共享 CI runner 抖动也不会误报」留足余量；
 * 可用环境变量 PF_PERF_SCALE（正数，默认 1）按倍数放大全部预算。
 * 全程只调用纯函数 / 主线程回退路径，不依赖浏览器 API，也不会触发 Tauri。
 *
 * 性能趋势：每次断言的实测/预算/通过状态同时聚合写入仓库根 perf-report.json
 * （写入失败只警告，不影响控制台输出、断言结果与退出码）。
 *
 * 基线比较：默认读取仓库根 perf-baseline.json（不存在则跳过基线比较，仅按绝对预算断言），
 * 仅当 PF_PERF_SCALE=1 时启用；逐项比较 `ms > 基线 × 3 + 150ms` 记为显著退化，
 * 任一退化即使绝对预算仍通过也以退出码 1 失败（阈值见下方 BASELINE_* 常量与 docs/PERF.md）。
 *   PF_PERF_BASELINE=<path>   指定基线文件（默认 perf-baseline.json，相对当前工作目录或绝对路径）
 *   PF_PERF_NO_BASELINE=1     禁用基线比较（仅保留绝对预算断言）
 *
 * 用法：
 *   node --experimental-strip-types scripts/check-perf.mjs
 *   PF_PERF_SCALE=2 node --experimental-strip-types scripts/check-perf.mjs
 *   PF_PERF_NO_BASELINE=1 node --experimental-strip-types scripts/check-perf.mjs
 *   node --experimental-strip-types scripts/run-checks.mjs --filter=perf
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/* ---------------- 性能趋势基线比较配置 ---------------- */
/** 默认基线文件（仓库根，相对于脚本上级目录）；不存在时跳过基线比较 */
const BASELINE_DEFAULT_FILE = 'perf-baseline.json'
/**
 * 显著退化阈值：实测 ms > 基线 × BASELINE_REGRESSION_FACTOR + BASELINE_REGRESSION_ABS_MS
 * 阈值刻意宽松：单次计时受机器负载/共享 CI runner 抖动影响，只用于抓数量级回退（约 3 倍以上）；
 * 绝对预算（budgetMs）仍是第一道门禁，两者任一不满足都计为失败。
 */
const BASELINE_REGRESSION_FACTOR = 3
const BASELINE_REGRESSION_ABS_MS = 150

import { updateFilteredList } from '../src/lib/filtered-list.ts'
import { SearchEngine } from '../src/lib/search.ts'
import { parsePromptsDetailedCore } from '../src/lib/import-parsers.ts'
import { decodePfFetchFrame } from '../src/lib/http.ts'
import { createChecker } from './_harness.mjs'

const checker = createChecker()
const { check: rawCheck, summary } = checker
const items = []
const roundMs = (v) => Math.round(v * 100) / 100
/** 记录断言并聚合趋势条目：仅计时断言带 metric（纯正确性断言 ms/budgetMs 为 null） */
const check = (name, ok, detail = '', metric = null) => {
  const result = rawCheck(name, ok, detail)
  items.push({
    name,
    ms: metric ? roundMs(metric.ms) : null,
    budgetMs: metric ? metric.budgetMs : null,
    ok: !!result,
  })
  return result
}

const rawScale = Number(process.env.PF_PERF_SCALE)
const SCALE = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1
/** 把基准预算按 PF_PERF_SCALE 放大（默认 1 倍） */
const budget = (ms) => Math.max(1, Math.round(ms * SCALE))
const now = () => performance.now()
const ms = (v) => `${v.toFixed(1)}ms`
const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length
const max = (arr) => arr.reduce((a, b) => Math.max(a, b), 0)

console.log(`\n性能基准预算断言（PF_PERF_SCALE=${SCALE}）\n`)

/* ---------------- 确定性数据构造 ---------------- */

const STATUSES = ['active', 'active', 'active', 'archived', 'trashed']
const TYPES = ['text', 'text', 'image', 'chat', 'code']
const TAGS = ['写作', '绘画', '编程', '翻译', '营销']
const NOUNS = ['猫', '雨', '星', '山', '海']

/** 字段齐全、status/tags/pinned/updatedAt/title 均有差异的确定性 Prompt 序列 */
function buildPrompts(count, prefix) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}_${String(i).padStart(5, '0')}`,
    title: `${i % 2 === 0 ? '提示词' : 'Prompt'} ${i} ${NOUNS[i % NOUNS.length]}`,
    content: `第 ${i} 条正文：${'内容填充 '.repeat(8)}unique-${i % 500}`,
    type: TYPES[i % TYPES.length],
    description: `描述 ${i}`,
    tags: i % 7 === 0 ? [] : [TAGS[i % TAGS.length], TAGS[(i * 3) % TAGS.length]],
    groupId: i % 5 === 0 ? null : `grp_${i % 12}`,
    sourceId: i % 3 === 0 ? null : `src_${i % 4}`,
    variables: i % 9 === 0 ? [{ name: 'name' }] : [],
    status: STATUSES[i % STATUSES.length],
    favorite: i % 11 === 0 ? 1 : 0,
    pinned: i % 97 === 0 ? 1 : 0,
    usageCount: i % 13,
    lastUsedAt: i % 17 === 0 ? 1_700_000_000_000 + i : undefined,
    rating: i % 6,
    contentHash: `hash_${prefix}_${i}`,
    createdAt: 1_700_000_000_000 - i * 1000,
    updatedAt: 1_700_000_000_000 + i * 1000,
  }))
}

/* ================================================================
 * a) filtered-list：10,000 条首次构建 + 50 次单条编辑增量
 * ================================================================ */
console.log('— filtered-list 过滤/排序派生列表 —')
{
  const N = 10_000
  const EDITS = 50
  const opts = {
    query: '',
    types: [],
    tags: [],
    groupIds: null,
    sourceId: null,
    status: 'active',
    favoriteOnly: false,
    sort: 'updated',
    sortDir: 'desc',
  }

  const base = buildPrompts(N, 'pm')
  const buildBudget = budget(3000)
  const tBuild = now()
  let cache = updateFilteredList(null, base, opts, 0)
  const buildMs = now() - tBuild
  const initialCount = cache.list.length

  check(
    '过滤列表 10,000 条首次构建耗时在预算内',
    buildMs <= buildBudget,
    `实测 ${ms(buildMs)} / 预算 ${buildBudget}ms，命中 ${initialCount} 条`,
    { ms: buildMs, budgetMs: buildBudget },
  )
  check('过滤列表首次构建筛掉非 active 条目', initialCount > 0 && initialCount < N, `命中 ${initialCount} / ${N} 条`)

  // 50 次单条编辑：每次只替换一个数组元素（标题 + updatedAt 变化），应走增量插入而非整表重排
  let current = base
  const stepTimes = []
  for (let i = 0; i < EDITS; i++) {
    const idx = (i * 137 + 3) % N
    const old = current[idx]
    const next = current.slice()
    next[idx] = { ...old, title: `已编辑标题 ${i} ${old.title}`, updatedAt: old.updatedAt + (i + 1) * 60_000 }
    const t = now()
    cache = updateFilteredList(cache, next, opts, 0)
    stepTimes.push(now() - t)
    current = next
  }
  const avgStepMs = avg(stepTimes)
  const maxStepMs = max(stepTimes)

  const avgBudget = budget(200)
  const maxStepBudget = budget(500)
  check(
    '过滤列表 50 次单条编辑平均耗时在单步预算内',
    avgStepMs <= avgBudget,
    `平均 ${ms(avgStepMs)} / 单步预算 ${avgBudget}ms（最慢 ${ms(maxStepMs)}，总 ${ms(avgStepMs * EDITS)}）`,
    { ms: avgStepMs, budgetMs: avgBudget },
  )
  check(
    '过滤列表单条编辑最慢一次耗时在预算内',
    maxStepMs <= maxStepBudget,
    `实测 ${ms(maxStepMs)} / 预算 ${maxStepBudget}ms`,
    { ms: maxStepMs, budgetMs: maxStepBudget },
  )

  // 一致性：增量结果必须与整表重建的 id 顺序完全一致
  const tRebuild = now()
  const fresh = updateFilteredList(null, current, opts, 0)
  const rebuildMs = now() - tRebuild
  const consistent = fresh.list.length === cache.list.length && fresh.list.every((p, i) => p.id === cache.list[i].id)
  const rebuildBudget = budget(3000)
  check('过滤列表增量结果与整表重建一致', consistent, `增量 ${cache.list.length} 条，重建 ${fresh.list.length} 条`)
  check(
    '过滤列表整表重建（一致性校验）耗时在预算内',
    rebuildMs <= rebuildBudget,
    `实测 ${ms(rebuildMs)} / 预算 ${rebuildBudget}ms`,
    { ms: rebuildMs, budgetMs: rebuildBudget },
  )
}

/* ================================================================
 * b) SearchEngine：5,000 条文档 setAll 建索引 + 若干次查询
 * ================================================================ */
console.log('\n— SearchEngine 全文索引与查询 —')
{
  const N = 5000
  const engine = new SearchEngine()
  const docs = buildPrompts(N, 'se').map((p, i) => ({
    ...p,
    id: `se_${i}`,
    title: `文档 ${i}`,
    content: [
      `搜索测试正文 ${i}`,
      i % 1000 === 7 ? 'zephyrtoken' : '',
      i % 500 === 3 ? 'quasarword' : '',
      `uniquetoken${i}`,
    ].join(' '),
  }))

  const searchBuildBudget = budget(5000)
  const tBuild = now()
  engine.setAll(docs)
  const ready = await (async () => {
    const deadline = Date.now() + 30_000
    while ((!engine.ready || engine.pending > 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 0))
    }
    return engine.ready && engine.pending === 0
  })()
  const buildMs = now() - tBuild

  check(
    '搜索索引 5,000 条文档全量构建完成',
    ready && engine.size === N,
    `size=${engine.size} pending=${engine.pending}`,
  )
  check(
    '搜索索引 5,000 条文档构建耗时在预算内',
    buildMs <= searchBuildBudget,
    `实测 ${ms(buildMs)} / 预算 ${searchBuildBudget}ms`,
    { ms: buildMs, budgetMs: searchBuildBudget },
  )

  const zephyrIds = docs.filter((_, i) => i % 1000 === 7).map((d) => d.id)
  const quasarIds = docs.filter((_, i) => i % 500 === 3).map((d) => d.id)
  const cases = [
    { q: 'zephyrtoken', combine: undefined, expectIds: zephyrIds },
    { q: 'quasarword', combine: undefined, expectIds: quasarIds },
    { q: 'uniquetoken4242', combine: undefined, expectIds: ['se_4242'] },
    { q: 'zephyrtoken quasarword', combine: 'OR', expectIds: [...zephyrIds, ...quasarIds] },
    { q: '文档 123', combine: undefined, expectIds: ['se_123'] },
    { q: '搜索测试正文 2500', combine: undefined, expectIds: ['se_2500'] },
  ]

  const queryTimes = []
  let allHit = true
  const misses = []
  for (const c of cases) {
    const t = now()
    const res = engine.searchScores(c.q, c.combine)
    queryTimes.push(now() - t)
    if (!res) {
      allHit = false
      misses.push(`${c.q}:null`)
      continue
    }
    for (const id of c.expectIds) {
      if (!res.has(id)) {
        allHit = false
        misses.push(`${c.q} 缺 ${id}`)
      }
    }
  }
  const totalQueryMs = queryTimes.reduce((a, b) => a + b, 0)
  const maxQueryMs = max(queryTimes)

  check(
    '搜索查询命中预期文档',
    allHit,
    `${cases.length} 次查询全部命中${misses.length ? `（未命中：${misses.slice(0, 3).join('；')}）` : ''}`,
  )
  const queryMaxBudget = budget(1000)
  const queryTotalBudget = budget(3000)
  check(
    '搜索单次查询最慢耗时在预算内',
    maxQueryMs <= queryMaxBudget,
    `共 ${cases.length} 次，最慢 ${ms(maxQueryMs)} / 单次预算 ${queryMaxBudget}ms，平均 ${ms(avg(queryTimes))}`,
    { ms: maxQueryMs, budgetMs: queryMaxBudget },
  )
  check(
    '搜索查询总耗时在预算内',
    totalQueryMs <= queryTotalBudget,
    `实测 ${ms(totalQueryMs)} / 预算 ${queryTotalBudget}ms`,
    { ms: totalQueryMs, budgetMs: queryTotalBudget },
  )
}

/* ================================================================
 * c) import-parsers：5,000 条 JSON（+ 小规模 CSV / YAML）
 * ================================================================ */
console.log('\n— import-parsers 导入解析 —')
{
  const N = 5000
  const rows = Array.from({ length: N }, (_, i) => ({
    title: `导入标题 ${i}`,
    content: `导入正文 ${i} ${'内容'.repeat(20)}`,
    tags: '标签A,标签B',
    type: i % 2 === 0 ? 'image' : 'text',
    description: `描述 ${i}`,
    author: `作者 ${i % 10}`,
    model: 'gpt-4o',
    rating: i % 6,
    usageCount: i % 7,
    createdAt: 1_700_000_000_000 + i,
  }))
  const jsonText = JSON.stringify(rows)

  const tJson = now()
  const jsonRes = await parsePromptsDetailedCore(jsonText, 'json')
  const jsonMs = now() - tJson

  const mappedTargets = new Set(jsonRes.mapping.map((m) => m.target))
  const jsonOk =
    jsonRes.prompts.length === N &&
    jsonRes.prompts[0]?.title === '导入标题 0' &&
    jsonRes.prompts[0]?.content.startsWith('导入正文 0') &&
    jsonRes.prompts[0]?.tags?.length === 2 &&
    jsonRes.prompts[N - 1]?.title === `导入标题 ${N - 1}` &&
    mappedTargets.has('title') &&
    mappedTargets.has('content') &&
    mappedTargets.has('tags')
  check(`JSON 解析 ${N} 条结果正确`, jsonOk, `条数=${jsonRes.prompts.length}，字段映射=${[...mappedTargets].join('/')}`)
  const jsonBudget = budget(3000)
  check(`JSON ${N} 条解析耗时在预算内`, jsonMs <= jsonBudget, `实测 ${ms(jsonMs)} / 预算 ${jsonBudget}ms`, {
    ms: jsonMs,
    budgetMs: jsonBudget,
  })

  // 可选：小规模 CSV（含带引号的多标签列）
  const csvRows = ['title,content,tags,type']
  for (let i = 0; i < 300; i++) {
    csvRows.push(`CSV标题${i},CSV正文${i},"标签A,标签B",${i % 2 === 0 ? 'text' : 'image'}`)
  }
  const tCsv = now()
  const csvRes = await parsePromptsDetailedCore(csvRows.join('\n'), 'csv')
  const csvMs = now() - tCsv
  const csvOk =
    csvRes.prompts.length === 300 &&
    csvRes.prompts[0]?.title === 'CSV标题0' &&
    csvRes.prompts[0]?.tags?.length === 2 &&
    csvRes.prompts[299]?.content === 'CSV正文299'
  check('CSV 300 条小规模解析结果正确', csvOk, `条数=${csvRes.prompts.length}`)
  const csvBudget = budget(3000)
  check('CSV 300 条解析耗时在预算内', csvMs <= csvBudget, `实测 ${ms(csvMs)} / 预算 ${csvBudget}ms`, {
    ms: csvMs,
    budgetMs: csvBudget,
  })

  // 可选：小规模 YAML 序列
  const yamlLines = []
  for (let i = 0; i < 200; i++) {
    yamlLines.push(
      `- title: YAML标题${i}`,
      `  content: YAML正文${i}`,
      `  tags: [标签A, 标签B]`,
      `  type: ${i % 2 === 0 ? 'text' : 'image'}`,
    )
  }
  const tYaml = now()
  const yamlRes = await parsePromptsDetailedCore(yamlLines.join('\n'), 'yaml')
  const yamlMs = now() - tYaml
  const yamlOk =
    yamlRes.prompts.length === 200 &&
    yamlRes.prompts[0]?.title === 'YAML标题0' &&
    yamlRes.prompts[0]?.tags?.length === 2 &&
    yamlRes.prompts[199]?.content === 'YAML正文199'
  check('YAML 200 条小规模解析结果正确', yamlOk, `条数=${yamlRes.prompts.length}`)
  const yamlBudget = budget(3000)
  check('YAML 200 条解析耗时在预算内', yamlMs <= yamlBudget, `实测 ${ms(yamlMs)} / 预算 ${yamlBudget}ms`, {
    ms: yamlMs,
    budgetMs: yamlBudget,
  })
}

/* ================================================================
 * d) http.decodePfFetchFrame：约 8MB 响应体帧解码
 * ================================================================ */
console.log('\n— http.decodePfFetchFrame 二进制帧解码 —')
{
  const BODY_BYTES = 8 * 1024 * 1024
  const meta = {
    status: 200,
    headers: [
      ['content-type', 'application/octet-stream'],
      ['x-perf-case', '8mb'],
    ],
    url: 'https://example.test/large-body',
  }
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta))
  const frame = new ArrayBuffer(4 + metaBytes.length + BODY_BYTES)
  new DataView(frame).setUint32(0, metaBytes.length, false)
  new Uint8Array(frame, 4, metaBytes.length).set(metaBytes)
  const rawBody = new Uint8Array(frame, 4 + metaBytes.length)
  rawBody.fill(0x5a)
  rawBody[0] = 0x00
  rawBody[rawBody.length - 1] = 0xff

  const tDecode = now()
  const decoded = decodePfFetchFrame(frame)
  const decodeMs = now() - tDecode
  const body = decoded.body

  const metaOk =
    decoded.meta.status === 200 &&
    decoded.meta.url === meta.url &&
    decoded.meta.headers.length === 2 &&
    decoded.meta.headers[0][0] === 'content-type' &&
    decoded.meta.headers[0][1] === 'application/octet-stream'
  const bodyOk =
    body !== null &&
    body.length === BODY_BYTES &&
    body.byteOffset === 4 + metaBytes.length &&
    body.buffer === frame &&
    body[0] === 0x00 &&
    body[1] === 0x5a &&
    body[Math.floor(BODY_BYTES / 2)] === 0x5a &&
    body[body.length - 1] === 0xff
  check('8MB 帧元数据解码正确', metaOk, `status=${decoded.meta.status} url=${decoded.meta.url}`)
  check('8MB 帧正文长度/首尾字节正确且零拷贝', bodyOk, `长度=${body?.length ?? 0} byteOffset=${body?.byteOffset ?? -1}`)
  const decodeBudget = budget(500)
  check('8MB 帧解码耗时在预算内', decodeMs <= decodeBudget, `实测 ${ms(decodeMs)} / 预算 ${decodeBudget}ms`, {
    ms: decodeMs,
    budgetMs: decodeBudget,
  })
}

/* ================================================================
 * 性能趋势基线对照（仅 scale=1 且基线文件有效时启用）
 * ================================================================ */
const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const envBaseline = (process.env.PF_PERF_BASELINE ?? '').trim()
const noBaseline = process.env.PF_PERF_NO_BASELINE === '1' || process.env.PF_PERF_NO_BASELINE === 'true'
const baselineAbsPath = envBaseline ? path.resolve(envBaseline) : path.resolve(REPO_ROOT, BASELINE_DEFAULT_FILE)
const baselineRelPath = path.relative(REPO_ROOT, baselineAbsPath)
const baselineDisplayPath =
  baselineRelPath && !baselineRelPath.startsWith('..') && !path.isAbsolute(baselineRelPath)
    ? baselineRelPath.split(path.sep).join('/')
    : baselineAbsPath
const baselineInfo = {
  path: baselineDisplayPath,
  enabled: false,
  skippedReason: null,
  threshold: { factor: BASELINE_REGRESSION_FACTOR, absMs: BASELINE_REGRESSION_ABS_MS },
  compared: 0,
  missing: [],
  regressed: [],
}

/** 读取并校验基线文件；结构非法时返回原因而非抛错（仅跳过基线比较，绝对预算仍生效） */
function loadBaseline(file) {
  if (!existsSync(file)) return { ok: false, reason: 'not-found' }
  try {
    const data = JSON.parse(readFileSync(file, 'utf-8'))
    const rawItems = data?.items
    if (!rawItems || typeof rawItems !== 'object' || Array.isArray(rawItems)) {
      return { ok: false, reason: 'invalid-format（缺少 items 对象）' }
    }
    const parsed = {}
    for (const [name, value] of Object.entries(rawItems)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) parsed[name] = value
    }
    if (Object.keys(parsed).length === 0) return { ok: false, reason: 'invalid-items（无有效基线数值）' }
    return { ok: true, items: parsed }
  } catch (e) {
    return { ok: false, reason: `parse-error（${e?.message ?? e}）` }
  }
}

let baselineItems = null
if (noBaseline) {
  baselineInfo.skippedReason = 'PF_PERF_NO_BASELINE 已禁用基线比较'
} else if (SCALE !== 1) {
  baselineInfo.skippedReason = `PF_PERF_SCALE=${SCALE}（基线仅在 scale=1 时比较，避免预算缩放误判）`
} else {
  const loaded = loadBaseline(baselineAbsPath)
  if (loaded.ok) {
    baselineItems = loaded.items
    baselineInfo.enabled = true
  } else if (loaded.reason === 'not-found') {
    baselineInfo.skippedReason = `基线文件不存在：${baselineDisplayPath}（仅按绝对预算断言）`
  } else {
    baselineInfo.skippedReason = `基线文件无效：${loaded.reason}（仅按绝对预算断言）`
  }
}

for (const item of items) {
  item.baselineMs = null
  item.ratio = null
  item.regressed = null
  if (!baselineItems || typeof item.ms !== 'number') continue
  const base = baselineItems[item.name]
  if (typeof base !== 'number') {
    baselineInfo.missing.push(item.name)
    continue
  }
  const thresholdMs = base * BASELINE_REGRESSION_FACTOR + BASELINE_REGRESSION_ABS_MS
  const ratio = roundMs(item.ms / Math.max(base, 1))
  const regressed = item.ms > thresholdMs
  item.baselineMs = base
  item.ratio = ratio
  item.regressed = regressed
  baselineInfo.compared++
  if (regressed) {
    baselineInfo.regressed.push({
      name: item.name,
      ms: item.ms,
      baselineMs: base,
      ratio,
      thresholdMs: roundMs(thresholdMs),
      budgetMs: item.budgetMs,
      budgetOk: item.ok,
    })
  }
}

/* 基线对照输出：正常时只打印汇总，退化时逐项列出；不改变原有 20 项断言的输出格式 */
if (baselineInfo.enabled) {
  console.log(
    `\n基线对照：${baselineDisplayPath}（${baselineInfo.compared} 项，阈值 基线×${BASELINE_REGRESSION_FACTOR}+${BASELINE_REGRESSION_ABS_MS}ms）`,
  )
  if (baselineInfo.missing.length) {
    console.log(
      `  注意：${baselineInfo.missing.length} 项计时项未在基线中，已跳过基线比较：${baselineInfo.missing.join('；')}`,
    )
  }
  if (baselineInfo.regressed.length === 0) {
    console.log('  无显著退化')
  } else {
    for (const r of baselineInfo.regressed) {
      console.log(
        ` FAIL  性能趋势基线退化：${r.name} — 实测 ${r.ms}ms > 阈值 ${r.thresholdMs}ms（基线 ${r.baselineMs}ms，ratio ${r.ratio}x，绝对预算 ${r.budgetMs}ms ${r.budgetOk ? '通过' : '超限'}）`,
      )
    }
  }
} else {
  console.log(`\n基线对照：已跳过（${baselineInfo.skippedReason}）`)
}

/* 性能趋势产物：写入仓库根 perf-report.json；失败只警告，不改变断言结果与退出码 */
const report = {
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  timestamp: new Date().toISOString(),
  PF_PERF_SCALE: SCALE,
  total: items.length,
  failed: items.filter((it) => !it.ok).length,
  items,
  baseline: baselineInfo,
}
try {
  const reportPath = path.resolve(REPO_ROOT, 'perf-report.json')
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
} catch (e) {
  console.warn(`性能报告写入失败（忽略，不影响断言）：${e?.message ?? e}`)
}

// 基线退化即失败：断言全过也以退出码 1 失败；两类失败同时存在时一并说明
if (baselineInfo.regressed.length > 0) {
  console.log(
    `\n${checker.total} 项，失败 ${checker.failed} 项（另有 ${baselineInfo.regressed.length} 项性能趋势基线退化）\n`,
  )
  process.exit(1)
}
summary()
