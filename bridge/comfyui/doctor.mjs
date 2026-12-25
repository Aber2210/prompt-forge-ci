/**
 * ComfyUI 联调诊断：检查 ComfyUI 是否可达、workflow 文件是否存在、
 * 节点类型/checkpoint 是否与本机安装匹配。
 *
 * 用法：
 *   node bridge/comfyui/doctor.mjs
 *   node bridge/comfyui/doctor.mjs --url http://127.0.0.1:8188
 *   node bridge/comfyui/doctor.mjs --json
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { availableCheckpoints, validateWorkflow } from './lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export async function runDoctor(options = {}) {
  const comfyUrl = options.comfyUrl || 'http://127.0.0.1:8188'
  const workflowDir = options.workflowDir || path.join(HERE, 'workflows')
  const result = {
    ok: false,
    comfy: false,
    comfyUrl,
    workflowDir,
    nodes: 0,
    checkpoints: [],
    files: [],
    errors: [],
    warnings: [],
  }

  let info = null
  try {
    const stats = await fetch(`${comfyUrl}/system_stats`, { signal: AbortSignal.timeout(3000) })
    result.comfy = stats.ok
    if (stats.ok) {
      const res = await fetch(`${comfyUrl}/object_info`, { signal: AbortSignal.timeout(15_000) })
      if (res.ok) info = await res.json()
      else result.warnings.push(`/object_info 返回 ${res.status}，无法校验节点与模型`)
    }
  } catch {
    result.comfy = false
  }

  if (!info) {
    result.warnings.push('ComfyUI 不可达，只做本地结构校验；启动后重新运行可检查节点与模型')
  } else {
    result.nodes = Object.keys(info).length
    result.checkpoints = availableCheckpoints(info)
  }

  for (const kind of ['keyframe', 'clip']) {
    const file = path.join(workflowDir, `${kind}.json`)
    let text
    try {
      text = await fs.readFile(file, 'utf8')
    } catch {
      result.errors.push(`缺少 ${kind}.json（从 ${kind}.example.json 复制并填写模型名）`)
      continue
    }
    let workflow
    try {
      workflow = JSON.parse(text)
    } catch {
      result.errors.push(`${kind}.json 不是合法 JSON`)
      continue
    }
    const v = validateWorkflow(workflow, info, kind)
    result.files.push({ kind, file, errors: v.errors.length, warnings: v.warnings.length })
    result.errors.push(...v.errors.map((e) => `${kind}.json：${e}`))
    result.warnings.push(...v.warnings.map((e) => `${kind}.json：${e}`))
  }

  result.ok = result.errors.length === 0
  return result
}

function print(result) {
  console.log(`\nComfyUI 诊断`)
  console.log(`  地址：${result.comfyUrl}`)
  console.log(`  可达：${result.comfy ? '是' : '否'}`)
  if (result.nodes) console.log(`  节点类型：${result.nodes}`)
  if (result.checkpoints.length) {
    console.log(`  可用 checkpoint（${result.checkpoints.length}）：`)
    for (const c of result.checkpoints.slice(0, 20)) console.log(`    - ${c}`)
    if (result.checkpoints.length > 20) console.log(`    … 还有 ${result.checkpoints.length - 20} 个`)
  }
  console.log(`  workflow 目录：${result.workflowDir}`)
  for (const f of result.files) {
    console.log(`    ${f.kind}.json：错误 ${f.errors}，警告 ${f.warnings}`)
  }
  for (const w of result.warnings) console.log(`  ! ${w}`)
  for (const e of result.errors) console.log(`  ✗ ${e}`)
  console.log(result.ok ? '\n预检通过。\n' : '\n预检未通过，请先修正上面的错误。\n')
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const args = process.argv.slice(2)
  const urlIdx = args.indexOf('--url')
  const dirIdx = args.indexOf('--dir')
  const result = await runDoctor({
    comfyUrl: urlIdx >= 0 ? args[urlIdx + 1] : undefined,
    workflowDir: dirIdx >= 0 ? args[dirIdx + 1] : undefined,
  })
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2))
  else print(result)
  process.exitCode = result.ok ? 0 : 1
}
