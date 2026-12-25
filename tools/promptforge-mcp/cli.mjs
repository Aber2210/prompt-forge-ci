/**
 * PromptForge MCP 本地只读 CLI（与 server.mjs 共用内存索引与渲染逻辑）。
 *
 * 用法：
 *   node tools/promptforge-mcp/cli.mjs search --data <备份包.json> [--query <q>] [--tag <t>] [--type <t>] [--group <g>] [--limit N] [--json]
 *   node tools/promptforge-mcp/cli.mjs get    --data <备份包.json> --id <id> [--json]
 *   node tools/promptforge-mcp/cli.mjs render --data <备份包.json> --id <id> [--set key=value ...] [--json]
 *
 * 无参数 / --help 输出帮助。只读：不写回备份包，不访问数据库或凭据。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadIndexFromFile } from './server.mjs'

const VALUE_FLAGS = new Set(['data', 'query', 'tag', 'type', 'group', 'limit', 'id', 'set'])

export const CLI_HELP = `promptforge-mcp CLI — 本地只读查看 PromptForge 备份包

用法：
  node tools/promptforge-mcp/cli.mjs search --data <备份包.json> [选项]
  node tools/promptforge-mcp/cli.mjs get    --data <备份包.json> --id <id> [--json]
  node tools/promptforge-mcp/cli.mjs render --data <备份包.json> --id <id> [--set key=value ...] [--json]

子命令：
  search   搜索提示词（默认输出表格；--json 输出 JSON）
           选项：--query <q> 关键词  --tag <t> 标签  --type <t> 类型
                 --group <g> 分组 id 或路径  --limit <N> 条数（默认 10，最大 50）
  get      按 id 查看完整提示词字段（含 groupPath）
  render   按 id 渲染 {{变量}} 占位符；未提供的变量保留占位符并列出 missing

通用选项：
  --data <path>   备份包路径（也可用环境变量 PF_DATA）
  --json          输出机器可读 JSON（search / get / render 均支持）
  -h, --help      显示帮助

示例：
  node tools/promptforge-mcp/cli.mjs search --data backup.json --query "赛博" --json
  node tools/promptforge-mcp/cli.mjs get --data backup.json --id p-1
  node tools/promptforge-mcp/cli.mjs render --data backup.json --id p-1 --set subject=赛博猫

说明：全部操作只读；{{> ref}} 组合引用不会被展开。`

class CliError extends Error {}

function parseFlags(argv) {
  const flags = { set: [] }
  const positionals = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') flags.json = true
    else if (arg === '--help' || arg === '-h') flags.help = true
    else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2)
      if (!VALUE_FLAGS.has(key)) throw new CliError(`未知选项：--${key}`)
      let value
      if (eq >= 0) value = arg.slice(eq + 1)
      else {
        value = argv[++i]
        if (value === undefined) throw new CliError(`选项 --${key} 缺少参数值`)
      }
      if (key === 'set') flags.set.push(value)
      else flags[key] = value
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new CliError(`未知选项：${arg}`)
    } else {
      positionals.push(arg)
    }
  }
  return { flags, positionals }
}

function resolveDataPath(flags) {
  const dataPath = flags.data || process.env.PF_DATA || ''
  if (!dataPath) throw new CliError('缺少 --data <备份包路径>（或设置环境变量 PF_DATA）')
  return dataPath
}

function parseSetValues(list) {
  const values = {}
  for (const item of list) {
    const eq = item.indexOf('=')
    if (eq <= 0) throw new CliError(`--set 需要 key=value 形式，收到：${item}`)
    const key = item.slice(0, eq).trim()
    if (!key) throw new CliError(`--set 的变量名不能为空：${item}`)
    values[key] = item.slice(eq + 1)
  }
  return values
}

function formatTime(ms) {
  if (!ms) return '-'
  try {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
  } catch {
    return String(ms)
  }
}

const cell = (value) => String(value ?? '').replace(/\s+/g, ' ')

function truncate(text, max) {
  const s = cell(text)
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function renderTable(results) {
  if (!results.length) return '未找到匹配的提示词\n'
  const headers = ['ID', '标题', '类型', '分组', '匹配分', '更新时间', '标签']
  const rows = results.map((r) => [
    truncate(r.id, 24),
    truncate(r.title, 32),
    truncate(r.type, 10),
    truncate(r.groupId ?? '-', 18),
    String(r.score ?? 0),
    formatTime(r.updatedAt),
    truncate((r.tags ?? []).join(','), 28),
  ])
  const widths = headers.map((h, i) => Math.max(displayWidth(h), ...rows.map((row) => displayWidth(row[i]))))
  const line = (cells) => cells.map((c, i) => c + ' '.repeat(Math.max(0, widths[i] - displayWidth(c)))).join('  ')
  const output = [line(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)]
  output.push('', `共 ${results.length} 条`)
  return `${output.join('\n')}\n`
}

/** 粗略显示宽度：CJK 字符按 2 列计，便于对齐表格。 */
function displayWidth(text) {
  let width = 0
  for (const ch of String(text)) {
    const code = ch.codePointAt(0) ?? 0
    width +=
      code >= 0x1100 &&
      (code <= 0x115f ||
        (code >= 0x2e80 && code <= 0xa4cf) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe30 && code <= 0xfe4f) ||
        (code >= 0xff00 && code <= 0xff60) ||
        (code >= 0xffe0 && code <= 0xffe6))
        ? 2
        : 1
  }
  return width
}

function renderHuman(id, payload) {
  const lines = [`# ${payload.title || '(无标题)'}  [${payload.id}]`, '']
  lines.push('--- 正文 ---')
  lines.push(payload.content || '(空)')
  lines.push('')
  lines.push('--- 负向提示词 ---')
  lines.push(payload.negative || '(无)')
  lines.push('')
  lines.push('--- 消息 ---')
  if (payload.messages.length) {
    for (const m of payload.messages) lines.push(`[${m.role}] ${m.content}`)
  } else {
    lines.push('(无)')
  }
  lines.push('')
  lines.push('--- 未填变量 (missing) ---')
  lines.push(payload.missing.length ? payload.missing.join(', ') : '(无)')
  return `${lines.join('\n')}\n`
}

/**
 * 执行 CLI，返回退出码（0 成功 / 1 错误）。
 * io 默认 process.stdout / process.stderr，便于测试替换。
 */
export function runCli(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const writeOut = (text) => stdout.write(text)
  const writeErr = (text) => stderr.write(text)

  try {
    if (!argv.length) {
      writeOut(`${CLI_HELP}\n`)
      return 0
    }
    const command = argv[0]
    if (command === '--help' || command === '-h' || command === 'help') {
      writeOut(`${CLI_HELP}\n`)
      return 0
    }
    if (!['search', 'get', 'render'].includes(command)) {
      throw new CliError(`未知子命令：${command}（可用：search / get / render，或 --help）`)
    }
    const { flags, positionals } = parseFlags(argv.slice(1))
    if (flags.help) {
      writeOut(`${CLI_HELP}\n`)
      return 0
    }
    if (positionals.length) throw new CliError(`多余的参数：${positionals.join(' ')}`)

    if (command === 'search') {
      const dataPath = resolveDataPath(flags)
      const index = loadIndexFromFile(dataPath)
      const payload = index.search({
        query: flags.query ?? '',
        tag: flags.tag ?? '',
        type: flags.type ?? '',
        group: flags.group ?? '',
        limit: flags.limit,
      })
      if (flags.json) writeOut(`${JSON.stringify(payload, null, 2)}\n`)
      else writeOut(renderTable(payload.results))
      return 0
    }

    if (command === 'get') {
      if (!flags.id || !String(flags.id).trim()) throw new CliError('缺少 --id <提示词 id>')
      const dataPath = resolveDataPath(flags)
      const index = loadIndexFromFile(dataPath)
      const id = String(flags.id).trim()
      const prompt = index.get(id)
      if (!prompt) {
        writeErr(`错误：未找到 id 为 "${id}" 的提示词\n`)
        return 1
      }
      writeOut(`${JSON.stringify(prompt, null, 2)}\n`)
      return 0
    }

    // render
    if (!flags.id || !String(flags.id).trim()) throw new CliError('缺少 --id <提示词 id>')
    const values = parseSetValues(flags.set)
    const dataPath = resolveDataPath(flags)
    const index = loadIndexFromFile(dataPath)
    const id = String(flags.id).trim()
    const payload = index.render(id, values)
    if (!payload) {
      writeErr(`错误：未找到 id 为 "${id}" 的提示词\n`)
      return 1
    }
    if (flags.json) writeOut(`${JSON.stringify(payload, null, 2)}\n`)
    else writeOut(renderHuman(id, payload))
    return 0
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    writeErr(`错误：${message}\n`)
    return 1
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false
  const invoked = path.resolve(process.argv[1])
  const self = fileURLToPath(import.meta.url)
  return process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self
}

if (isDirectRun()) {
  process.exitCode = runCli(process.argv.slice(2))
}
