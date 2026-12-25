/** 图标 + 标题 + 说明 + 操作 的状态行，持久化与本地镜像区块共用。 */
export function Row({
  icon,
  title,
  desc,
  action,
}: {
  icon: React.ReactNode
  title: string
  desc: string
  action?: React.ReactNode
}) {
  return (
    <div className="flex items-start gap-2.5">
      <div className="mt-0.5 shrink-0">{icon}</div>
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px] font-medium">{title}</div>
        <div className="text-[11.5px] leading-relaxed text-fg-muted">{desc}</div>
      </div>
      {action}
    </div>
  )
}
