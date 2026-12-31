/**
 * 拼接计划：按镜头顺序挑出片段，生成 ffmpeg concat 文件与可执行脚本。
 *
 * 只生成"怎么拼"，不执行 ffmpeg：
 *   - 浏览器内跑 ffmpeg.wasm 体积大、速度慢；
 *   - 桌面端应由 Tauri sidecar/系统 ffmpeg 执行。
 * 导出包因此交付一个自包含脚本，拿到包的人在本机执行即可。
 */

import type { ProjectAsset, Shot } from './types.ts'
import { fnv1a32 } from '../../shared/codec.mjs'

export interface AssemblyClip {
  index: number
  shotId: string
  path: string
  durationSec: number
}

export interface AssemblyMissing {
  index: number
  shotId: string
}

export interface AssemblyPlan {
  clips: AssemblyClip[]
  missing: AssemblyMissing[]
  totalSec: number
}

/**
 * 每个镜头取"最新的可用片段"（按 createdAt），避免一个镜头多版本被重复拼进去。
 * pathById 来自导出包：asset.id → 包内相对路径。
 */
export function buildAssemblyPlan(shots: Shot[], assets: ProjectAsset[], pathById: Map<string, string>): AssemblyPlan {
  const ordered = [...shots].sort((a, b) => a.order - b.order)
  const clips: AssemblyClip[] = []
  const missing: AssemblyMissing[] = []

  ordered.forEach((shot, i) => {
    const candidates = assets
      .filter((a) => a.shotId === shot.id && a.kind === 'clip' && pathById.has(a.id))
      .sort((a, b) => b.createdAt - a.createdAt)
    const chosen = candidates[0]
    if (!chosen) {
      missing.push({ index: i + 1, shotId: shot.id })
      return
    }
    clips.push({
      index: i + 1,
      shotId: shot.id,
      path: pathById.get(chosen.id)!,
      durationSec: shot.durationSec,
    })
  })

  return {
    clips,
    missing,
    totalSec: clips.reduce((n, c) => n + c.durationSec, 0),
  }
}

const escapeSingle = (p: string) => p.replace(/'/g, "'\\''")

/** 名称被白名单过滤后为空时，用短哈希保底，避免多个中文项目都输出 output.mp4 */
function shortHash(text: string): string {
  return fnv1a32(text).toString(36).slice(0, 6)
}

/**
 * 输出名白名单。
 *
 * 标题可能来自云端导入的提示词（studio.ts 直接把 p.title 当项目标题），
 * 只过滤文件系统非法字符不够：`$()`、反引号、`;`、`&`、`|` 在双引号 shell
 * 串里仍会被解释。这里直接只保留 `[A-Za-z0-9._-]`，再用单引号包裹双重兜底。
 */
export function safeOutputName(name: string): string {
  const base = String(name)
    .replace(/[^A-Za-z0-9._-]+/g, '')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 100)
  if (!base || base === '.' || base === '..') return `project-${shortHash(String(name))}.mp4`
  return /\.mp4$/i.test(base) ? base : `${base}.mp4`
}

/**
 * 生成 ffmpeg concat 列表。
 * ffmpeg concat demuxer 按「列表文件所在目录」解析其中的相对路径：
 * - 默认 relativePrefix='' 保持包根基准（供 `check-assembly` 等直接调用）；
 * - 打包到 `assembly/concat.txt` 时调用方传 `{ relativePrefix: '../' }`，条目 `../assets/...` 从 `assembly/` 回到包根 `assets/`。
 */
export function toConcatFile(plan: AssemblyPlan, opts?: { relativePrefix?: string }): string {
  const prefix = opts?.relativePrefix ?? ''
  return `${plan.clips.map((c) => `file '${escapeSingle(prefix + c.path)}'`).join('\n')}\n`
}

export function toShellScript(outputName: string): string {
  const out = safeOutputName(outputName)
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    'cd "$(dirname "$0")/.."',
    '',
    '# 需要本机安装 ffmpeg；片段编码不一致时重新编码为 H.264/AAC',
    'ffmpeg -y \\',
    '  -f concat -safe 0 -i assembly/concat.txt \\',
    '  -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest \\',
    `  '${escapeSingle(out)}'`,
    '',
  ].join('\n')
}
