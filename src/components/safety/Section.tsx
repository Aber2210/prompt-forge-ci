/** 安全面板分区外壳（标题 + 提示 + 内容），各子区块共用。 */
export function Section({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="text-[13px] font-medium">{title}</div>
      <div className="mb-2 text-[11px] text-fg-subtle">{hint}</div>
      {children}
    </div>
  )
}
