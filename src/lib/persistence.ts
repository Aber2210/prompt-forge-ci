/**
 * 数据固化层门面（barrel）：历史调用方统一从 './persistence' 导入。
 * 实现按职责拆在 persistence-core（设置 / 配额 / 文件镜像句柄）与
 * persistence-snapshot（OPFS 轮转、快照生成/恢复、自动快照与状态）。
 */
export {
  DEFAULT_SAFETY,
  fsAccessSupported,
  getSafetySettings,
  getSnapshotFileName,
  getStorageInfo,
  persistSupported,
  pickSnapshotFile,
  clearSnapshotFile,
  readMirrorFile,
  requestPersistence,
  requestSnapshotPermission,
  saveSafetySettings,
  snapshotPermission,
} from './persistence-core.ts'
export type { SafetySettings, SafetyStatus, SnapTarget } from './persistence-core.ts'
export {
  countSnapshotLocalPromptDeletions,
  formatBytes,
  getSafetyStatus,
  listOpfsSnapshots,
  readOpfsSnapshot,
  restoreSnapshot,
  restartAutoSnapshot,
  startAutoSnapshot,
  stopAutoSnapshot,
  takeSnapshot,
} from './persistence-snapshot.ts'
export type { OpfsSnapshot, SnapshotResult } from './persistence-snapshot.ts'
