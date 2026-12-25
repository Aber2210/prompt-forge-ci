/**
 * 运行环境判定。
 *
 * 同一份前端代码要同时跑在两种壳里：
 *   - 浏览器：数据在 IndexedDB，会被「清理浏览数据」清掉，需要四层固化兜底
 *   - Tauri 桌面端：WebView2 的 IndexedDB 默认落在 exe 同级 `data/` 目录（由
 *     portable_data_dir 重定向，不可写时才回退 %APPDATA%\com.promptforge.desktop\），
 *     属于应用自己的用户数据目录，清理 Chrome/Edge 的浏览数据碰不到它
 *
 * 威胁模型不同，界面上给的说明也应该不同，所以这里集中判定一次，各处复用。
 */

interface TauriWindow {
  __TAURI_INTERNALS__?: unknown
  __TAURI__?: unknown
}

function detect(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as unknown as TauriWindow
  return Boolean(w.__TAURI_INTERNALS__ ?? w.__TAURI__)
}

export const IS_TAURI = detect()

export type Runtime = 'tauri' | 'browser'

export const RUNTIME: Runtime = IS_TAURI ? 'tauri' : 'browser'
