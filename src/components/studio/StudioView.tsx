/**
 * Studio：视频项目工作区。
 *
 * 形态与提示词库不同——这里是"阶段画布"而不是列表：
 * Brief → 锚点 → 分镜 → 关键帧 → 片段 → 装配。
 * 固定阶段（不是自由节点图），保证流程可执行、可校验。
 *
 * P1 只做计划与分镜编辑，不触发生成；关键帧/片段阶段显示真实状态。
 */
import { useUI } from '../../store.ts'
import { useI18n } from '../../hooks/useI18n.ts'
import { ProjectList } from './ProjectList.tsx'
import { Workspace } from './Workspace.tsx'

export default function StudioView() {
  const projectId = useUI((s) => s.view.projectId)
  const { t } = useI18n()
  return (
    <div className="flex h-full flex-col">
      <div
        role="note"
        className="shrink-0 border-b border-warn/40 bg-warn/10 px-4 py-2 text-[12px] leading-relaxed text-fg-muted"
      >
        {t('beta.studioBanner')}
      </div>
      <div className="relative min-h-0 flex-1">
        {projectId ? <Workspace key={projectId} id={projectId} /> : <ProjectList />}
      </div>
    </div>
  )
}
