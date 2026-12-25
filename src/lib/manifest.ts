/**
 * 项目 manifest：把一部片子的计划导出给外部生成/剪辑工具。
 *
 * 这是 PromptForge 与模型运行时之间最小的契约：
 *   - 不绑定厂商：只描述"第几镜、多长、拍什么、提示词是什么、参数是什么"；
 *   - 资产用 uri 引用，导出后仍指向同一份文件（opfs 引用需外部工具能读，或改用导出包）；
 *   - 同时给 CSV，方便人工核对与表格软件打开。
 */

import type { ProjectAsset, Shot, VideoProject } from './types.ts'

export interface ManifestAsset {
  /** 资产 id：导出包用它把 uri 重写为包内相对路径 */
  id: string
  kind: ProjectAsset['kind']
  uri: string
  mime?: string
  name?: string
}

export interface ManifestShot {
  index: number
  id: string
  durationSec: number
  camera: string
  action: string
  dialogue?: string
  prompt: string
  negative?: string
  status: Shot['status']
  /** 若镜头引用库内提示词，记录其标题，便于回溯 */
  promptRef?: string
  assets: ManifestAsset[]
}

export interface ProjectManifest {
  format: 'prompt-forge-project'
  version: 1
  exportedAt: string
  project: {
    id: string
    title: string
    logline: string
    targetDurationSec: number
    aspect: string
    style: string
    anchors?: VideoProject['anchors']
    assembly?: VideoProject['assembly']
    budget?: number
    status: VideoProject['status']
  }
  shots: ManifestShot[]
  /** 项目级资产（参考图/音乐等没有绑定镜头的） */
  assets: ManifestAsset[]
  warnings: string[]
}

const assetOf = (a: ProjectAsset): ManifestAsset => ({
  id: a.id,
  kind: a.kind,
  uri: a.uri,
  mime: a.mime,
  name: typeof a.meta?.name === 'string' ? a.meta.name : undefined,
})

export function buildProjectManifest(
  project: VideoProject,
  shots: Shot[],
  assets: ProjectAsset[],
  promptTitleById?: Map<string, string>,
): ProjectManifest {
  const ordered = [...shots].sort((a, b) => a.order - b.order)
  const byShot = new Map<string, ProjectAsset[]>()
  const projectAssets: ProjectAsset[] = []
  for (const a of assets) {
    if (!a.shotId) {
      projectAssets.push(a)
      continue
    }
    const list = byShot.get(a.shotId) ?? []
    list.push(a)
    byShot.set(a.shotId, list)
  }

  const manifestShots: ManifestShot[] = ordered.map((s, i) => ({
    index: i + 1,
    id: s.id,
    durationSec: s.durationSec,
    camera: s.camera,
    action: s.action,
    dialogue: s.dialogue,
    prompt: s.prompt,
    negative: s.negative,
    status: s.status,
    promptRef: s.promptId ? promptTitleById?.get(s.promptId) : undefined,
    assets: (byShot.get(s.id) ?? []).map(assetOf),
  }))

  const warnings: string[] = []
  for (const s of manifestShots) {
    if (!s.prompt.trim()) warnings.push(`镜头 #${s.index} 没有生成提示词`)
    if ((s.status === 'clip' || s.status === 'approved') && !s.assets.some((a) => a.kind === 'clip')) {
      warnings.push(`镜头 #${s.index} 标记为${s.status === 'approved' ? '已通过' : '片段'}，但没有片段资产`)
    }
  }
  const total = ordered.reduce((n, s) => n + (Number(s.durationSec) || 0), 0)
  if (ordered.length && total > project.targetDurationSec) {
    warnings.push(`分镜总时长 ${total}s 超过目标 ${project.targetDurationSec}s`)
  }

  return {
    format: 'prompt-forge-project',
    version: 1,
    exportedAt: new Date().toISOString(),
    project: {
      id: project.id,
      title: project.title,
      logline: project.logline,
      targetDurationSec: project.targetDurationSec,
      aspect: project.aspect,
      style: project.style,
      anchors: project.anchors,
      assembly: project.assembly,
      budget: project.budget,
      status: project.status,
    },
    shots: manifestShots,
    assets: projectAssets.map(assetOf),
    warnings,
  }
}

/** CSV 公式注入防御：与导出器同口径 */
function cell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

const STATUS_LABEL: Record<Shot['status'], string> = {
  draft: '草稿',
  keyframe: '关键帧',
  clip: '片段',
  approved: '已通过',
}

export function manifestToCsv(m: ProjectManifest): string {
  const head = [
    '镜号',
    '时长(秒)',
    '机位',
    '画面/动作',
    '台词',
    '提示词',
    '负向',
    '状态',
    '提示词引用',
    '关键帧',
    '片段',
  ]
  const rows = m.shots.map((s) => [
    s.index,
    s.durationSec,
    s.camera,
    s.action,
    s.dialogue ?? '',
    s.prompt,
    s.negative ?? '',
    STATUS_LABEL[s.status],
    s.promptRef ?? '',
    s.assets
      .filter((a) => a.kind === 'keyframe')
      .map((a) => a.uri)
      .join(' '),
    s.assets
      .filter((a) => a.kind === 'clip')
      .map((a) => a.uri)
      .join(' '),
  ])
  return [head, ...rows].map((r) => r.map(cell).join(',')).join('\n')
}

export function manifestFileName(project: VideoProject, ext: string): string {
  const safe =
    project.title
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'project'
  const date = new Date().toISOString().slice(0, 10)
  return `${safe}-manifest-${date}.${ext}`
}
