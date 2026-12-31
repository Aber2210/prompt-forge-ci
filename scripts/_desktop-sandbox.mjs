/**
 * 桌面真机 smoke 数据目录沙箱（P1 M-021）：
 * Rust 端 `portable_data_dir()` 固定取 current_exe 同级 `data/`。若直接运行 `PF_DESKTOP_EXE` 指向的
 * 原位置 exe，任何对 `dirname(EXE)/data` 的清理都会波及已安装版 / U 盘正式版的真实提示词、导出与凭据库 secrets.json。
 *
 * 解决方式：把源 exe（及同级必要 .dll）复制到 OS 临时目录下新建的空沙箱目录运行，
 * 沙箱内 `data/` 从空目录全新创建（启动前无需删除任何既有目录），结束只删整个沙箱目录。
 * 所有删除操作前都先经 `assertSafeDesktopSandbox` 纯路径断言把关，绝不删源 exe 目录附近数据。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DESKTOP_SANDBOX_PREFIX = 'pf-desktop-smoke-'

/** 纯路径规划（不做任何文件系统写/删操作） */
export function planDesktopSandboxPaths(sourceExe, tmpBase = os.tmpdir(), token = `${process.pid}-${Date.now()}`) {
  const srcExe = path.resolve(sourceExe)
  const srcExeDir = path.dirname(srcExe)
  const sandboxDir = path.join(path.resolve(tmpBase), `${DESKTOP_SANDBOX_PREFIX}${token}`)
  const sandboxExe = path.join(sandboxDir, path.basename(srcExe))
  const dataDir = path.join(sandboxDir, 'data')
  return { srcExe, srcExeDir, sandboxDir, sandboxExe, dataDir }
}

/**
 * 纯安全断言（不执行任何 fs 操作），返回 true 或抛错：
 *  1. dataDir 必须严格等于 sandboxDir 下的 `data`；
 *  2. sandboxDir 必须是 tmpBase 的直接子目录且以专用前缀命名；
 *  3. sandboxDir 绝不能等于源 exe 目录或位于源 exe 目录之内。
 */
export function assertSafeDesktopSandbox(input) {
  const { sandboxDir, dataDir, srcExeDir, tmpBase = os.tmpdir() } = input || {}
  if (!sandboxDir || !dataDir || !srcExeDir) {
    throw new Error('桌面冒烟沙箱参数缺失，拒绝执行目录写入/删除')
  }
  const sb = path.resolve(sandboxDir)
  const dt = path.resolve(dataDir)
  const tmp = path.resolve(tmpBase)
  const src = path.resolve(srcExeDir)

  if (path.dirname(sb) !== tmp || !path.basename(sb).startsWith(DESKTOP_SANDBOX_PREFIX)) {
    throw new Error(`拒绝非专用临时沙箱目录（必须是 tmpBase 直接子目录且带 ${DESKTOP_SANDBOX_PREFIX} 前缀）：${sb}`)
  }
  if (dt !== path.join(sb, 'data') || path.basename(dt) !== 'data') {
    throw new Error(`拒绝沙箱内非 data/ 路径：${dt}`)
  }
  const rel = path.relative(src, sb)
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error(`沙箱目录不得位于源 exe 所在目录内（防止触碰正式数据）：${sb} 位于 ${src} 内`)
  }
  return true
}

/** 创建全新空沙箱并把 exe（及同级 *.dll）复制进去；返回句柄供运行与后续清理使用 */
export function createDesktopSandbox(sourceExe, tmpBase = os.tmpdir()) {
  const srcExe = path.resolve(sourceExe)
  const srcExeDir = path.dirname(srcExe)
  if (!fs.existsSync(srcExe) || !fs.statSync(srcExe).isFile()) {
    throw new Error(`源可执行文件不存在或不是文件：${srcExe}`)
  }
  const tmpResolved = path.resolve(tmpBase)
  fs.mkdirSync(tmpResolved, { recursive: true })
  const sandboxDir = fs.mkdtempSync(path.join(tmpResolved, DESKTOP_SANDBOX_PREFIX))
  const sandboxExe = path.join(sandboxDir, path.basename(srcExe))
  const dataDir = path.join(sandboxDir, 'data')

  // 任何写入前先过纯安全断言
  const handle = { sandboxDir, dataDir, exePath: sandboxExe, srcExe, srcExeDir, tmpBase: tmpResolved }
  assertSafeDesktopSandbox(handle)

  fs.copyFileSync(srcExe, sandboxExe)
  // 仅复制同级 .dll 文件（浅层文件，不碰任何子目录，绝不复制或链接源 data/）
  for (const entry of fs.readdirSync(srcExeDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.dll')) {
      fs.copyFileSync(path.join(srcExeDir, entry.name), path.join(sandboxDir, entry.name))
    }
  }
  fs.mkdirSync(path.join(dataDir, 'downloads'), { recursive: true })
  return handle
}

/** 安全删除整个沙箱目录（先断言；只删 sandboxDir 本身，绝不单独删源 data/） */
export function removeDesktopSandbox(handle) {
  assertSafeDesktopSandbox(handle)
  fs.rmSync(path.resolve(handle.sandboxDir), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  })
}
