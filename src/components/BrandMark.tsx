import { useId } from 'react'

/**
 * 应用标识：靛蓝圆角方块 + 三条白色文本条。
 * 与 Tauri 应用图标（scripts/gen-icons.mjs）保持同一造型与配色，避免窗口图标与界面 Logo 不一致。
 */
export function BrandMark({ size = 16, className }: { size?: number; className?: string }) {
  const gid = 'pf-brand-' + useId().replace(/[^a-zA-Z0-9_-]/g, '')
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className={className}>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#818cf8" />
          <stop offset="1" stopColor="#4f46e5" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="7.04" fill={`url(#${gid})`} />
      <rect x="8" y="8.8" width="16" height="3.2" rx="1.6" fill="#ffffff" />
      <rect x="9.92" y="14.4" width="12.16" height="3.2" rx="1.6" fill="#ffffff" />
      <rect x="11.84" y="20" width="8.32" height="3.2" rx="1.6" fill="#ffffff" />
    </svg>
  )
}
