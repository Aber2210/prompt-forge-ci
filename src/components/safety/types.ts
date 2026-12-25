/** 面板级忙碌态：快照 / 恢复 / 持久化互斥，避免并发操作 */
export type SafetyBusy = '' | 'snap' | 'restore' | 'persist'

/** 面板底部统一结果/告警提示 */
export interface SafetyMessage {
  ok: boolean
  text: string
}
