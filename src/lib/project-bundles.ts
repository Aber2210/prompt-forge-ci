import type { ProjectBundle, Shot, VideoProject } from './types.ts'

/** 项目聚合为同步/导出包：镜头按项目分组并按 order 排序（buildBundle 与 ExportDialog 共用） */
export function buildProjectBundles(projects: VideoProject[], shots: Shot[]): ProjectBundle[] {
  const byProject = new Map<string, Shot[]>()
  for (const s of shots) {
    const list = byProject.get(s.projectId)
    if (list) list.push(s)
    else byProject.set(s.projectId, [s])
  }
  return projects.map((p) => ({
    project: p,
    shots: [...(byProject.get(p.id) ?? [])].sort((a, b) => a.order - b.order),
  }))
}
