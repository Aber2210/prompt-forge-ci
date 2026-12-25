/**
 * 同步主流程（syncNow / 冲突留档 / 备份轮转 / 备份恢复 / 自动同步）。
 * 从 sync.ts 拆出；外部调用方经 sync.ts 门面导入。
 */
import { getSetting, setSetting } from './db.ts'
import type { DavEntry, SyncBundle, SyncDirection, WebdavConfig } from './types.ts'
import {
  BACKUP_DIR,
  DATA_FILE,
  WebdavError,
  download,
  ensureDir,
  exists,
  propfind,
  remove,
  testConnection,
  upload,
} from './webdav.ts'
import { createKeyedSingleFlight } from './concurrency.ts'
import { toast, patchSync, getSyncStatus } from './uibridge.ts'
import { getLang, translate } from './i18n.ts'
import { mergeBundles, type MergeStats, type SyncConflict } from './merge.ts'
import { isSafeBackupName, checkBulkDeletionByIds } from './syncguard.ts'
import { signBundle, verifyBundle, signBundleWith, verifyBundleWith, hasAuthBlock } from './syncauth.ts'
import { HAS_SECRET_VAULT, vaultSyncBackend } from './secret-vault.ts'
import { parseExportedVersions } from './importdecision.ts'
import { buildBundle, deviceName, getDeviceId, getWebdavConfig, isConfigured, saveWebdavConfig } from './sync-config.ts'
import { parseSyncBundleDetailed } from './sync-parse.ts'
import { applyBundle } from './sync-apply.ts'
import { runExclusive } from './cross-tab.ts'

/* ---------------- 备份 ---------------- */

function backupName(ts = Date.now()): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `pf-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`
}

export async function listBackups(cfg: WebdavConfig): Promise<DavEntry[]> {
  try {
    const list = await propfind(cfg, BACKUP_DIR, 1)
    return list
      .filter((e) => !e.isCollection && e.displayName.endsWith('.json'))
      .sort((a, b) => (b.lastModified ?? 0) - (a.lastModified ?? 0))
  } catch (e) {
    if ((e as WebdavError).status === 404) return []
    throw e
  }
}

async function rotateBackup(cfg: WebdavConfig, currentText: string) {
  const path = `${BACKUP_DIR}/${backupName()}`
  await upload(cfg, path, currentText)

  // 轮转清理
  const all = await listBackups(cfg)
  const keep = Math.max(1, cfg.keepBackups || 10)
  for (const old of all.slice(keep)) {
    // displayName 来自服务端 PROPFIND，清理前必须做严格白名单校验：
    // 原正则 `[A-Za-z0-9._-]+` 会放行 `..`，拼成 `${BACKUP_DIR}/..` 后
    // 服务端会把它规范化成上级目录，一次 DELETE 就能递归删掉整个远端目录。
    if (!isSafeBackupName(old.displayName)) continue
    await remove(cfg, `${BACKUP_DIR}/${old.displayName}`)
  }
}

/* ---------------- 主流程 ---------------- */

export interface SyncReport {
  direction: SyncDirection
  stats: MergeStats
  remoteUpdatedAt?: number
  message: string
}

/** 数据文件相对 remoteDir 的路径 */
const dataPath = () => DATA_FILE

function setSync(patch: Partial<{ status: 'idle' | 'syncing' | 'ok' | 'error'; message: string; lastSyncAt: number }>) {
  patchSync(patch)
}

export async function testWebdav(cfg: WebdavConfig) {
  return testConnection(cfg)
}

/**
 * 同步签名上下文：
 * - Tauri + Windows：口令只在 Rust 凭据库，用 `vaultSyncBackend` 做 PBKDF2/HMAC；
 * - 浏览器 / 非 Windows：保持原有内存明文口令 + WebCrypto。
 */
type SyncAuthContext =
  { enabled: false } | { enabled: true; mode: 'vault' } | { enabled: true; mode: 'pass'; passphrase: string }

function syncAuthOf(cfg: WebdavConfig): SyncAuthContext {
  if (HAS_SECRET_VAULT) {
    return cfg.hasPassphrase ? { enabled: true, mode: 'vault' } : { enabled: false }
  }
  const pass = (cfg.passphrase ?? '').trim()
  return pass ? { enabled: true, mode: 'pass', passphrase: pass } : { enabled: false }
}

async function encodeBody(auth: SyncAuthContext, body: Record<string, unknown>): Promise<string> {
  if (!auth.enabled) return JSON.stringify(body)
  const signed =
    auth.mode === 'vault' ? await signBundleWith(body, vaultSyncBackend) : await signBundle(body, auth.passphrase)
  return JSON.stringify(signed)
}

/**
 * 下行验签：本机有口令 → 远端必须带有效签名；本机无口令 → 远端也不能是签名包。
 * 抽成模块级函数，让「从远端备份恢复」也能复用同一套规则，避免恢复路径绕过口令。
 */
async function assertRemoteAuth(raw: Record<string, unknown>, auth: SyncAuthContext): Promise<void> {
  if (auth.enabled) {
    if (!hasAuthBlock(raw)) {
      throw new WebdavError(
        0,
        '远端同步包未签名：本机已设置同步口令，拒绝合并。请先在旧设备升级并上传一次，或用「强制上传本地」覆盖远端。',
        'UNSIGNED_BUNDLE',
      )
    }
    const ok =
      auth.mode === 'vault' ? await verifyBundleWith(raw, vaultSyncBackend) : await verifyBundle(raw, auth.passphrase)
    if (!ok) {
      throw new WebdavError(
        0,
        '同步包签名校验失败：远端数据可能被篡改，或两端口令不一致。已停止同步。',
        'SIGNATURE_INVALID',
      )
    }
  } else if (hasAuthBlock(raw)) {
    throw new WebdavError(0, '远端同步包已启用签名：请在本机 WebDAV 设置里填写相同的同步口令后再同步。')
  }
}

/** 同一时刻只允许一个 syncNow 在跑：同方向并发复用 Promise；不同方向并发明确拒绝（不能静默降级为双向） */
const syncFlight = createKeyedSingleFlight<SyncReport>()

export function syncNow(direction: SyncDirection = 'bidirectional'): Promise<SyncReport> {
  return syncFlight.run(
    direction,
    () => syncNowRun(direction),
    () => new WebdavError(0, '正在进行其他方向的同步，请稍后重试'),
  )
}

async function syncNowRun(direction: SyncDirection): Promise<SyncReport> {
  const cfg = await getWebdavConfig()
  if (!isConfigured(cfg)) throw new WebdavError(0, '还没有配置 WebDAV 服务器')

  setSync({ status: 'syncing', message: '正在同步…' })
  try {
    await ensureDir(cfg, '')
    const path = dataPath()
    const remoteEntry = await exists(cfg, path)
    const local = await buildBundle()

    // 同步口令（可选）：设置后上下行都要求签名，防止对网盘有写权限者伪造墓碑删库
    const auth = syncAuthOf(cfg)

    /** 统一的上传序列化：补设备/时间字段，设置了口令就签名 */
    const encode = async (b: SyncBundle): Promise<string> => {
      const body = { ...b, deviceId: await getDeviceId(), deviceName: deviceName(), updatedAt: Date.now() }
      return encodeBody(auth, body)
    }

    /** 大批量删除保护：按 id 集合覆盖五类实体，防止等量假条目抹平净删除 */
    let usedBulkDelete = false
    const assertNotBulkDelete = (before: SyncBundle, after: SyncBundle): void => {
      const checks: Array<[string, string[], string[]]> = [
        ['提示词', before.prompts.map((x) => x.id), after.prompts.map((x) => x.id)],
        ['分组', before.groups.map((x) => x.id), after.groups.map((x) => x.id)],
        ['标签', before.tags.map((x) => x.id), after.tags.map((x) => x.id)],
        ['源', before.sources.map((x) => x.id), after.sources.map((x) => x.id)],
        ['项目', (before.projects ?? []).map((x) => x.project.id), (after.projects ?? []).map((x) => x.project.id)],
      ]
      for (const [label, localIds, nextIds] of checks) {
        const d = checkBulkDeletionByIds(localIds, nextIds)
        if (d.blocked) {
          if (!cfg.allowBulkDelete) {
            throw new WebdavError(
              0,
              `本次同步将净删除 ${d.deleted} 条${label}（占 ${Math.round(d.ratio * 100)}%，阈值 ${d.threshold} 条），已暂停。` +
                '确认远端数据无误后，可在 WebDAV 设置里勾选「允许大批量删除」重试。',
            )
          }
          usedBulkDelete = true
        }
      }
    }

    /** 本次同步成功结束后，把一次性授权关掉；失败则保留，便于用户原样重试 */
    const done = async (report: SyncReport): Promise<SyncReport> => {
      if (usedBulkDelete) {
        cfg.allowBulkDelete = false
        try {
          await saveWebdavConfig({ allowBulkDelete: false })
        } catch {
          toast(translate(getLang(), 'domain.toast.bulkDeleteResetFailed'))
        }
      }
      return report
    }

    /** 成功收尾统一入口：写 lastSyncAt、更新状态、归还一次性批量删除授权 */
    const complete = async (message: string, report: SyncReport): Promise<SyncReport> => {
      await setSetting('webdav:lastSyncAt', Date.now())
      setSync({ status: 'ok', message, lastSyncAt: Date.now() })
      return done(report)
    }

    /* 首次上传：远端还没有数据文件 */
    if (!remoteEntry) {
      await upload(cfg, path, await encode(local))
      return complete(`已初始化远端（${local.prompts.length} 条）`, {
        direction,
        stats: { pulled: 0, pushed: local.prompts.length, deleted: 0, conflicts: 0, conflictItems: [] },
        message: '已初始化远端',
      })
    }

    /* 强制上传：用本地覆盖远端 */
    if (direction === 'push') {
      // push 是最容易丢远端数据的路径，必须先留轮转备份；失败要让用户看见
      if (cfg.rotateBackups) {
        try {
          const current = await download(cfg, path)
          await rotateBackup(cfg, current)
        } catch (e) {
          // 远端文件尚不存在时 download 会 404；这不是备份失败，不该误报
          if ((e as WebdavError).status !== 404) {
            toast(
              translate(getLang(), 'domain.toast.remoteBackupFailedContinue', {
                error: (e as Error).message || translate(getLang(), 'app.unknownError'),
              }),
            )
          }
        }
      }
      await upload(cfg, path, await encode(local), remoteEntry.etag)
      return complete('已用本地覆盖远端', {
        direction,
        stats: { pulled: 0, pushed: local.prompts.length, deleted: 0, conflicts: 0, conflictItems: [] },
        message: '已上传',
      })
    }

    /* 拉取远端并合并 */
    const remoteText = await download(cfg, path)
    const { bundle: remote, raw: remoteRaw } = parseSyncBundleDetailed(remoteText)
    await assertRemoteAuth(remoteRaw, auth)

    const { bundle, stats } = mergeBundles(local, remote)
    // 合并后的净删除超过阈值就暂停：正常同步不该一次删掉三成本地条目
    assertNotBulkDelete(local, bundle)

    // 冲突留档：存到 settings，面板打开时恢复、resolveConflict 后回写
    if (stats.conflictItems.length) await persistConflicts(stats.conflictItems)

    if (direction === 'pull') {
      await applyBundle(bundle, local.updatedAt)
      return complete(`已拉取：新增/更新 ${stats.pulled}，清理 ${stats.deleted}`, {
        direction,
        stats,
        remoteUpdatedAt: remote.updatedAt,
        message: '已拉取',
      })
    }

    /* 双向：写本地 → 轮转备份远端 → 推回（带 ETag 防覆盖） */
    await applyBundle(bundle, local.updatedAt)

    if (cfg.rotateBackups) {
      try {
        await rotateBackup(cfg, remoteText)
      } catch (e) {
        // 备份失败不阻断主流程，但必须让用户知道这次回滚保险没有生效
        toast(
          translate(getLang(), 'domain.toast.remoteBackupFailed', {
            error: (e as Error).message || translate(getLang(), 'app.unknownError'),
          }),
        )
      }
    }

    const payload = await encode(bundle)
    try {
      await upload(cfg, path, payload, remoteEntry.etag)
    } catch (e) {
      if ((e as WebdavError).status === 412) {
        // 远端在合并期间又被改动：重新拉一次再合并重试
        const again = await download(cfg, path)
        const { bundle: remote2, raw: raw2 } = parseSyncBundleDetailed(again)
        await assertRemoteAuth(raw2, auth)
        const merged2 = mergeBundles(bundle, remote2)
        assertNotBulkDelete(local, merged2.bundle)
        await applyBundle(merged2.bundle, local.updatedAt)
        // stats.conflictItems 已在首次合并后落盘（见上方 persistConflicts），
        // 这里只追加二次合并新产生的冲突，避免同一批冲突被重复留档
        const newConflicts = merged2.stats.conflictItems
        const allConflicts = [...stats.conflictItems, ...newConflicts]
        if (newConflicts.length) await persistConflicts(newConflicts)
        const entry2 = await exists(cfg, path)
        if (!entry2?.etag)
          throw new WebdavError(412, '远端并发修改且无法获取最新版本号，已放弃本次上传（本地合并结果已保存）')
        await upload(cfg, path, await encode(merged2.bundle), entry2.etag)
        return complete(`检测到并发修改，已二次合并（拉取 ${merged2.stats.pulled}）`, {
          direction,
          stats: {
            ...merged2.stats,
            conflicts: stats.conflicts + merged2.stats.conflicts,
            conflictItems: allConflicts,
          },
          message: '已合并并发修改',
        })
      }
      throw e
    }

    const msg = `同步完成：拉取 ${stats.pulled} · 上传 ${stats.pushed} · 清理 ${stats.deleted}${stats.conflicts ? ` · 同分冲突 ${stats.conflicts}` : ''}`
    return complete(msg, { direction, stats, remoteUpdatedAt: remote.updatedAt, message: msg })
  } catch (e) {
    const msg = (e as Error).message || '同步失败'
    setSync({ status: 'error', message: msg })
    throw e
  }
}

/** 恢复未签名旧备份的一次性确认短语；不是持久开关，调用方必须显式传入 */
export const UNSIGNED_RESTORE_CONFIRM = 'RESTORE-UNSIGNED'

export interface RestoreBackupOptions {
  /** 仅当备份没有 auth 块时生效；有签名但校验失败的备份不得走此路径 */
  allowUnsigned?: boolean
  /** 必须精确等于 UNSIGNED_RESTORE_CONFIRM，防止误调用 */
  confirm?: string
}

/** 从远端某个历史备份恢复 */
export async function restoreBackup(cfg: WebdavConfig, name: string, opts: RestoreBackupOptions = {}) {
  // 备份文件名来自服务端 PROPFIND 的 displayName，先挡掉路径穿越（`.`/`..`/非 .json）
  if (!isSafeBackupName(name)) throw new WebdavError(0, '备份文件名不合法')
  const text = await download(cfg, `${BACKUP_DIR}/${name}`)
  const { bundle, raw } = parseSyncBundleDetailed(text)
  const auth = syncAuthOf(cfg)
  // 备份文件同样来自远端，可能被替换：设置口令时必须与正常同步同一套验签。
  // 唯一例外：用户对「没有签名块的旧备份」显式选择风险自担；带签名但校验失败的包绝不降级。
  let skippedAuth = false
  if (opts.allowUnsigned && !hasAuthBlock(raw)) {
    if (opts.confirm !== UNSIGNED_RESTORE_CONFIRM) {
      throw new WebdavError(0, '恢复未签名备份需要明确确认（确认短语不匹配）')
    }
    skippedAuth = true
  } else {
    await assertRemoteAuth(raw, auth)
  }
  // 整库还原（含版本历史，同一事务）：raw 明确带 versions 字段才动版本表，旧包保持现有历史
  const versionsToRestore = Object.prototype.hasOwnProperty.call(raw, 'versions')
    ? parseExportedVersions(raw.versions, new Set(bundle.prompts.map((p) => p.id)))
    : undefined
  await applyBundle(bundle, 0, true, versionsToRestore)
  const versions = versionsToRestore?.length ?? 0
  const lang = getLang()
  toast(
    translate(lang, 'domain.toast.restoredFromBackup', { name }) +
      (versions ? translate(lang, 'domain.toast.restoredWithVersions', { count: versions }) : '') +
      (skippedAuth ? translate(lang, 'domain.toast.restoredUnsigned') : ''),
  )
}

/* ---------------- 自动同步 ---------------- */

let timer: ReturnType<typeof setInterval> | null = null

/** 冲突留档到 settings（面板打开时恢复、resolveConflict 后回写） */
async function persistConflicts(items: SyncConflict[]) {
  const key = 'sync:conflicts'
  const existing = await getSetting<SyncConflict[]>(key, [])
  const merged = [...existing, ...items].slice(0, 50) // 上限 50 条
  await setSetting(key, merged)
}

/** 读取留档的冲突列表 */
export async function loadConflicts(): Promise<SyncConflict[]> {
  return getSetting<SyncConflict[]>('sync:conflicts', [])
}

/** 冲突解决后回写留档 */
export async function clearConflict(conflictId: string) {
  const items = await getSetting<SyncConflict[]>('sync:conflicts', [])
  await setSetting(
    'sync:conflicts',
    items.filter((c) => c.id !== conflictId),
  )
}

export function startAutoSync() {
  stopAutoSync()
  timer = setInterval(() => {
    // 跨标签页互斥：只有拿到锁的标签页执行自动同步，拿不到直接跳过（手动 syncNow 不受影响）
    void runExclusive('pf:auto-sync', async () => {
      const cfg = await getWebdavConfig()
      if (!isConfigured(cfg) || !cfg.auto) return
      const last = await getSetting<number>('webdav:lastSyncAt', 0)
      if (Date.now() - last < Math.max(1, cfg.intervalMin) * 60_000) return
      if (getSyncStatus() === 'syncing') return
      try {
        const report = await syncNow('bidirectional')
        // 自动同步冲突上浮：toast 指向顶栏的冲突角标（不是云图标——点云图标只会再同步一次）
        if (report.stats.conflicts > 0) {
          toast(translate(getLang(), 'domain.toast.syncConflicts', { count: report.stats.conflicts }), 'info')
        }
      } catch {
        /* 状态里已有错误信息 */
      }
    })
  }, 60_000)
}

export function stopAutoSync() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

/** 启动时：若开启自动同步且已超过间隔，则静默同步一次 */
export async function autoSyncOnStart() {
  const cfg = await getWebdavConfig()
  if (!isConfigured(cfg) || !cfg.auto) return
  const last = await getSetting<number>('webdav:lastSyncAt', 0)
  if (Date.now() - last < Math.max(1, cfg.intervalMin) * 60_000) {
    setSync({ status: 'ok', message: `上次同步 ${new Date(last).toLocaleString('zh-CN')}`, lastSyncAt: last })
    return
  }
  try {
    await syncNow('bidirectional')
  } catch {
    /* 已记录 */
  }
}
