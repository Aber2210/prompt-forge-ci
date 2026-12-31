/**
 * 领域动作门面（barrel）：历史调用方统一从 './actions' 导入。
 * 实现按职责拆在 actions-core / prompt-actions / prompt-batch-actions /
 * organize-actions / import-actions / backup-actions，本文件仅做再导出。
 */
export { mutatePrompt, pushUndoToast, undoEvent, addTombstones } from './actions-core.ts'
export {
  createPrompt,
  updatePrompt,
  saveVersionSnapshot,
  restoreVersion,
  setStatus,
  deleteForever,
  countSamplePrompts,
  removeSamplePrompts,
  duplicatePrompt,
  toggleFlag,
  recordUsage,
  repairPromptHashes,
} from './prompt-actions.ts'
export {
  batchPatch,
  applyBatchEdit,
  addTagToPrompts,
  movePromptToGroup,
  resolveConflict,
  resolveSyncConflict,
  listRunPresets,
  saveRunPreset,
  deleteRunPreset,
  loadShortcutBindings,
  saveShortcutBindings,
  resetShortcutBindings,
  type ConflictChoice,
  type RunPreset,
} from './prompt-batch-actions.ts'
export {
  createGroup,
  loadGroupCache,
  renameGroup,
  reorderGroup,
  deleteGroup,
  ensureTags,
  renameTag,
  deleteTag,
  addSource,
  updateSource,
  deleteSource,
  type GroupCache,
} from './organize-actions.ts'
export {
  importRawPrompts,
  syncSource,
  startSourceAutoSync,
  stopSourceAutoSync,
  runSourceAutoSyncTick,
  shouldRunSourceAutoSync,
  getSourcePolicySettings,
  saveSourcePolicySettings,
  renderSourceSyncMessage,
  type ImportOptions,
  type ImportResult,
  type SourcePolicySettings,
} from './import-actions.ts'
export { importBundle, previewBundle, clearAllData, setProxy, saveNetAllowPrivate } from './backup-actions.ts'
export { classifyImport, type ImportClass } from './importdecision.ts'
