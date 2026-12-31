/**
 * 项目包导出：manifest + 全部可读资产 + README，打成一个 ZIP。
 *
 * 只打包 OPFS 资产；`fsref:` 与外部 URL 标记为缺失并在 README/manifest.warnings 中列出。
 * manifest 里的 uri 会重写为包内相对路径，拿到包的人不需要理解 opfs 协议。
 */

import { db } from './db.ts'
import { buildProjectManifest } from './manifest.ts'
import { readProjectAsset } from './assets.ts'
import { buildAssemblyPlan, toConcatFile, toShellScript, type AssemblyPlan } from './assembly.ts'
import { createZipAsync, sanitizeAssetId, type ZipSourceEntry } from './zip.ts'
import type { ProjectAsset, Shot, VideoProject } from './types.ts'

export interface ProjectPackageResult {
  blob: Blob
  fileName: string
  entries: number
  missing: string[]
}

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
}

function extensionOf(asset: ProjectAsset, fileName?: string): string {
  const source = fileName || (typeof asset.meta?.name === 'string' ? asset.meta.name : '') || asset.uri
  const m = source.match(/\.([a-z0-9]{1,6})$/i)
  if (m) return m[1].toLowerCase()
  return MIME_EXT[asset.mime ?? ''] ?? 'bin'
}

function slugTitle(title: string): string {
  const s = title
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return s || 'project'
}

function assetLabel(asset: ProjectAsset, shotIndex?: number): string {
  const where = shotIndex ? `镜头 #${shotIndex}` : '项目级'
  return `${where} · ${asset.kind} · ${asset.id}`
}

function readmeOf(
  project: VideoProject,
  shots: Shot[],
  files: string[],
  missing: string[],
  assembly: AssemblyPlan,
): string {
  const ordered = [...shots].sort((a, b) => a.order - b.order)
  const total = ordered.reduce((n, s) => n + s.durationSec, 0)
  const lines = [
    `# ${project.title}`,
    '',
    project.logline || '（未填写一句话故事）',
    '',
    `- 镜头数：${ordered.length}`,
    `- 目标时长：${project.targetDurationSec}s（分镜合计 ${total}s）`,
    `- 画幅：${project.aspect}`,
    `- 风格：${project.style || '未指定'}`,
    `- 导出时间：${new Date().toISOString()}`,
    '',
    '## 文件',
    '',
    ...files.map((f) => `- \`${f}\``),
    '',
    '## 说明',
    '',
    '`manifest.json` 中的 `assets[].uri` 已改写为包内相对路径，可直接交给剪辑/生成工具。',
    '资产按 `assets/shot-XX-类型-资产id.扩展名` 命名，镜头序号与 manifest 的 `index` 一致。',
  ]
  if (assembly.clips.length) {
    lines.push(
      '',
      '## 拼接',
      '',
      '本机安装 ffmpeg 后执行：',
      '',
      '```sh',
      'sh assembly/assemble.sh',
      '```',
      '',
      `脚本按镜头顺序拼接 ${assembly.clips.length} 个片段，输出 H.264/AAC MP4。`,
    )
    if (assembly.missing.length) {
      lines.push(`缺少 ${assembly.missing.length} 个镜头的片段，脚本只包含可用片段。`)
    }
  }
  if (missing.length) {
    lines.push(
      '',
      '## 缺失资产',
      '',
      '以下引用未能打包（文件不在 OPFS 或为外部地址）：',
      ...missing.map((m) => `- ${m}`),
    )
  }
  return `${lines.join('\n')}\n`
}

export async function buildProjectPackage(projectId: string): Promise<ProjectPackageResult> {
  const [project, shots, assets] = await Promise.all([
    db.projects.get(projectId),
    db.shots.where('projectId').equals(projectId).sortBy('order'),
    db.assets.where('projectId').equals(projectId).toArray(),
  ])
  if (!project) throw new Error('项目不存在')

  const ordered = [...shots].sort((a, b) => a.order - b.order)
  const indexByShot = new Map(ordered.map((s, i) => [s.id, i + 1]))
  const manifest = buildProjectManifest(project, ordered, assets)

  const entries: ZipSourceEntry[] = []
  const used = new Set<string>()
  const pathById = new Map<string, string>()
  const missing: string[] = []
  const files: string[] = []

  for (const asset of assets) {
    const label = assetLabel(asset, asset.shotId ? indexByShot.get(asset.shotId) : undefined)
    if (!asset.uri.startsWith('opfs:/')) {
      missing.push(`${label}（非 OPFS 引用）`)
      continue
    }
    const file = await readProjectAsset(asset.uri)
    if (!file) {
      missing.push(`${label}（文件不存在）`)
      continue
    }
    const idx = asset.shotId ? indexByShot.get(asset.shotId) : undefined
    const base = idx ? `shot-${String(idx).padStart(2, '0')}-${asset.kind}` : `project-${asset.kind}`
    const safeId = sanitizeAssetId(asset.id)
    let path = `assets/${base}-${safeId}.${extensionOf(asset, file.name)}`
    let n = 2
    while (used.has(path)) {
      path = `assets/${base}-${safeId}-${n}.${extensionOf(asset, file.name)}`
      n++
    }
    used.add(path)
    pathById.set(asset.id, path)
    files.push(path)
    // 直接保存 OPFS File/Blob 引用，由 createZipAsync 逐条读取算 CRC 后释放，避免全量驻留内存
    entries.push({ name: path, data: file })
  }

  // 把 manifest 的 uri 改为包内路径；没有打包成功的保留原 uri，并在 warnings 里说明
  for (const s of manifest.shots) {
    for (const a of s.assets) {
      const p = pathById.get(a.id)
      if (p) a.uri = p
    }
  }
  for (const a of manifest.assets) {
    const p = pathById.get(a.id)
    if (p) a.uri = p
  }
  const enc = new TextEncoder()
  const assembly = buildAssemblyPlan(ordered, assets, pathById)
  if (assembly.clips.length) {
    entries.push(
      // concat.txt 位于 assembly/ 子目录：ffmpeg concat 按列表文件目录解析，用 ../assets/... 指向包根 assets/
      { name: 'assembly/concat.txt', data: enc.encode(toConcatFile(assembly, { relativePrefix: '../' })) },
      { name: 'assembly/assemble.sh', data: enc.encode(toShellScript(`${slugTitle(project.title)}.mp4`)) },
    )
    files.push('assembly/concat.txt', 'assembly/assemble.sh')
  }
  if (assembly.missing.length) {
    manifest.warnings.push(`${assembly.missing.length} 个镜头缺少片段，拼接脚本只包含可用片段`)
  }
  if (missing.length) {
    manifest.warnings.push(`有 ${missing.length} 个资产未打包，详见 README.md`)
  }

  const readme = readmeOf(project, ordered, files, missing, assembly)
  entries.unshift(
    { name: 'README.md', data: enc.encode(readme) },
    { name: 'manifest.json', data: enc.encode(JSON.stringify(manifest, null, 2)) },
  )

  return {
    blob: await createZipAsync(entries),
    fileName: `${slugTitle(project.title)}-package.zip`,
    entries: entries.length,
    missing,
  }
}
