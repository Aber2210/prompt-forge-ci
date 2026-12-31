/**
 * 桌面端自动更新（Tauri updater 插件封装）。
 *
 * - 仅在 Tauri 桌面端可用；浏览器里直接返回可读错误，不抛异常。
 * - 插件按需动态 import，避免把更新逻辑打进首屏主包。
 * - 更新源与公钥配置在 src-tauri/tauri.conf.json 的 plugins.updater；
 *   当前指向 GitHub Releases 的 latest.json，由 .github/workflows/release.yml 生成。
 */
import { IS_TAURI, getDataDirInfo, type DataDirInfo } from './platform.ts'
import { getLang, translate } from './i18n.ts'
import type { DownloadEvent, Update } from '@tauri-apps/plugin-updater'

/** 更新安装阶段的进度快照（供设置页展示） */
export type UpdateProgress = {
  phase: 'downloading' | 'installing' | 'done'
  downloadedBytes: number
  /** 服务端未提供 Content-Length 时为 null */
  totalBytes: number | null
  /** 总大小未知时为 null */
  percent: number | null
}

/** 安装结果：失败时返回可读错误而不是抛异常，避免调用方出现未捕获拒绝 */
export type InstallResult = { ok: true } | { ok: false; message: string }

/** 可安装的更新（对插件 Update 的最小封装） */
export type UpdateInfo = {
  version: string
  currentVersion: string
  /** 发布说明（插件 Update.body），没有时为空串 */
  notes: string
  /** 发布时间（RFC 3339），没有时为 null */
  date: string | null
  install: (onProgress?: (progress: UpdateProgress) => void) => Promise<InstallResult>
}

/** 检查更新的结果：发现更新 / 已是最新 / 可读错误 */
export type UpdateCheckResult =
  { status: 'update'; update: UpdateInfo } | { status: 'latest' } | { status: 'error'; message: string }

function describeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '未知错误'
  const lower = raw.toLowerCase()
  const looksLikeNetwork =
    lower.includes('error sending request') ||
    lower.includes('dns') ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('network') ||
    lower.includes('failed to fetch')
  if (looksLikeNetwork) {
    return `无法连接更新源，请检查网络后重试（需能访问 GitHub Releases）：${raw}`
  }
  return raw || '未知错误'
}

async function installUpdate(update: Update, onProgress?: (progress: UpdateProgress) => void): Promise<InstallResult> {
  let downloadedBytes = 0
  let totalBytes: number | null = null
  const emit = (phase: UpdateProgress['phase']) => {
    if (!onProgress) return
    const percent =
      phase === 'done'
        ? 100
        : totalBytes && totalBytes > 0
          ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
          : null
    onProgress({ phase, downloadedBytes, totalBytes, percent })
  }
  try {
    await update.downloadAndInstall((event: DownloadEvent) => {
      if (event.event === 'Started') {
        totalBytes = event.data.contentLength ?? null
        downloadedBytes = 0
        emit('downloading')
      } else if (event.event === 'Progress') {
        downloadedBytes += event.data.chunkLength
        emit('downloading')
      } else {
        // Finished 表示下载完成，进入安装阶段（Windows 下安装会启动 NSIS 安装器并退出当前进程）
        emit('installing')
      }
    })
    emit('done')
    return { ok: true }
  } catch (err) {
    // 句柄释放统一由 checkForUpdates 包装的 closeOnce 负责，避免重复 close
    return { ok: false, message: describeError(err) }
  }
}

/** 上一次 checkForUpdates 返回后仍未关闭的 Update 句柄释放函数；下次检查到新结果或 latest 时先释放它 */
let lastPendingClose: (() => Promise<void>) | null = null

/** 是否允许应用内自动更新（纯判定，供 updater 与设置页共用，PM-12 / LR-40） */
export function canUseInAppUpdater(info: DataDirInfo | null | undefined, isTauri: boolean = IS_TAURI): boolean {
  if (!isTauri) return false
  if (!info) return true
  return info.canAutoUpdate !== false
}

/**
 * 检查是否有新版本。
 *
 * @param onProgress 可选：默认安装进度回调（也可在 update.install(onProgress) 时单独传入）
 */
export async function checkForUpdates(onProgress?: (progress: UpdateProgress) => void): Promise<UpdateCheckResult> {
  if (!IS_TAURI) {
    return { status: 'error', message: '自动更新仅支持桌面端应用' }
  }
  const info = await getDataDirInfo()
  if (!canUseInAppUpdater(info, true)) {
    return { status: 'error', message: translate(getLang(), 'settings.update.manualOnlyNotice') }
  }
  try {
    // 动态 import：仅在用户点击「检查更新」时加载插件代码
    const { check } = await import('@tauri-apps/plugin-updater')
    const update = await check()
    // 新检查结果（新 Update 或已最新）确定后，先关闭上一次遗留未安装的 Update 句柄（M-094）
    if (lastPendingClose) {
      const prevClose = lastPendingClose
      lastPendingClose = null
      await prevClose()
    }
    if (!update) return { status: 'latest' }

    let closed = false
    let closePromise: Promise<void> | null = null
    const closeOnce = (): Promise<void> => {
      if (!closePromise) {
        closed = true
        closePromise = Promise.resolve()
          .then(() => update.close())
          .then(
            () => undefined,
            () => undefined,
          )
      }
      return closePromise
    }
    const closeTracked = async () => {
      await closeOnce()
      if (lastPendingClose === closeTracked) lastPendingClose = null
    }
    lastPendingClose = closeTracked

    let inFlightInstall: Promise<InstallResult> | null = null
    return {
      status: 'update',
      update: {
        version: update.version,
        currentVersion: update.currentVersion,
        notes: update.body ?? '',
        date: update.date ?? null,
        install: (onEvent): Promise<InstallResult> => {
          // 并发重复点击 install 复用同一 Promise，绝不并发触发两次 downloadAndInstall（M-094）
          if (inFlightInstall) return inFlightInstall
          if (closed) {
            return Promise.resolve({ ok: false, message: '该更新句柄已释放，请重新检查更新' })
          }
          inFlightInstall = installUpdate(update, onEvent ?? onProgress)
            .then(async (result) => {
              await closeTracked()
              return result
            })
            .finally(() => {
              inFlightInstall = null
            })
          return inFlightInstall
        },
      },
    }
  } catch (err) {
    return { status: 'error', message: describeError(err) }
  }
}
