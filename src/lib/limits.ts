/**
 * 跨运行时的统一上限常量。
 * Rust 侧 src-tauri/src/main.rs 的 MAX_SYNC_BODY_BYTES 必须与本值一致（scripts/check-versions.mjs 校验）。
 */

/** 同步包/备份包下载与桌面端 HTTP 桥响应体的上限：64MB */
export const MAX_SYNC_BODY_BYTES = 64 * 1024 * 1024
