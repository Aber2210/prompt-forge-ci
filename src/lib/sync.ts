/**
 * 同步模块门面（barrel）：历史调用方统一从 './sync' 导入。
 * 实现按职责拆在 sync-config（配置/快照）、sync-parse（包校验归一）、
 * sync-apply（事务写入）、sync-run（主流程/备份/恢复/自动同步），本文件仅再导出。
 */
export { mergeBundles } from './merge.ts'
export type { MergeStats, SyncConflict } from './merge.ts'
export {
  buildBundle,
  clearWebdavCredentials,
  getDeviceId,
  getWebdavConfig,
  invalidateWebdavConfigCache,
  isConfigured,
  saveWebdavConfig,
} from './sync-config.ts'
export { parseSyncBundle, parseSyncBundleDetailed } from './sync-parse.ts'
export { applyBundle } from './sync-apply.ts'
export {
  listBackups,
  testWebdav,
  syncNow,
  UNSIGNED_RESTORE_CONFIRM,
  restoreBackup,
  loadConflicts,
  clearConflict,
  startAutoSync,
  stopAutoSync,
  autoSyncOnStart,
  type SyncReport,
  type RestoreBackupOptions,
} from './sync-run.ts'
