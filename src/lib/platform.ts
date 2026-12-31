/**
 * 运行环境判定。
 *
 * 同一份前端代码要同时跑在两种壳里：
 *   - 浏览器：数据在 IndexedDB，会被「清理浏览数据」清掉，需要四层固化兜底
 *   - Tauri 桌面端：数据统一存于 Rust `app_data_dir()`（Windows 优先 exe 同级便携 `data/`，
 *     只读不可写时回落 %LOCALAPPDATA%\com.promptforge.desktop；macOS/Linux 为平台标准目录），
 *     WebView、凭据库、下载与拼接共用同一根，属于应用自己的用户数据目录，清理 Chrome/Edge 浏览数据碰不到它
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

export interface DataDirInfo {
  path: string
  isPortable: boolean
  isFallback: boolean
  /** 是否允许应用内自动安装更新：Windows 裸绿色 exe 为 false，NSIS 安装版与非 Windows 桌面为 true（PM-12） */
  canAutoUpdate?: boolean
}

/** 桌面端查询当前实际数据目录（PM-30）；浏览器环境直接返回 null（不加载 Tauri IPC 模块）。 */
export async function getDataDirInfo(): Promise<DataDirInfo | null> {
  if (!IS_TAURI) return null
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const raw = await invoke<Partial<DataDirInfo>>('pf_data_dir_info')
    if (!raw || typeof raw.path !== 'string' || !raw.path) return null
    return {
      path: raw.path,
      isPortable: raw.isPortable === true,
      isFallback: raw.isFallback === true,
      canAutoUpdate: raw.canAutoUpdate !== false,
    }
  } catch {
    return null
  }
}
