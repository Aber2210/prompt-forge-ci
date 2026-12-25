/**
 * 凭据存储密封格式（旧数据兼容 + 浏览器/非 Windows 降级路径）。
 *
 * 桌面端（Tauri + Windows）：WebDAV 密码/请求头、Provider token、源订阅 headers、
 * 同步口令全部由 Rust 安全凭据库（secret-vault.ts / secret_vault.rs）保存，前端不再
 * 读取明文、也不再调用任何 DPAPI 解密命令。
 *
 * 本模块只保留「IndexedDB 存储值格式」与降级语义：
 *   - `enc:v1:<hex>`：旧版桌面端 DPAPI 加密命令生成的密文（仅供迁移进凭据库）；
 *     没有解密能力时返回空串并登记失败（不再有任何 Tauri 解密路径）。
 *   - `plain:v1:`：浏览器 / 非 Windows 桌面（macOS/Linux Tauri，DPAPI 不可用、
 *     `HAS_SECRET_VAULT=false`）等没有系统密钥库时的明文标记；可正常读写还原，
 *     桌面端同时登记 `takeSealFailure()` 供面板提示「凭据未加密保存」。
 *   - 无前缀：更早的旧明文，原样兼容。
 *
 * 可测性与 resolveFetch 同思路：protect/unprotect 作为可选参数注入，
 * 脚本断言可直接验证边界行为。
 */
import { IS_TAURI } from './platform.ts'

/** 密文前缀。存储层凭此判断要不要解密；也顺带标记加密版本，将来换算法可迁移。 */
export const ENC_PREFIX = 'enc:v1:'

/** 明文落盘标记（浏览器端无密钥库、或历史降级时使用） */
export const PLAIN_PREFIX = 'plain:v1:'

export type ProtectFn = (plain: string) => Promise<string>
export type UnprotectFn = (cipherHex: string) => Promise<string>

/* ---------------- 纯函数（供脚本断言） ---------------- */

export function parseSealed(v: string): { sealed: boolean; payload: string } {
  return v.startsWith(ENC_PREFIX)
    ? { sealed: true, payload: v.slice(ENC_PREFIX.length) }
    : { sealed: false, payload: v }
}

export function sealValue(cipherHex: string): string {
  return ENC_PREFIX + cipherHex
}

/* ---------------- 解密失败登记（一次性提示） ---------------- */

let openFailed = false

/** 取走并清掉「解密失败」标记。调用方提示一次后即复位，避免自动同步反复弹。 */
export function takeOpenFailure(): boolean {
  const f = openFailed
  openFailed = false
  return f
}

/** 登记一次凭据不可用（如旧密文迁移被拒绝/解密失败），供面板一次性提示 */
export function markOpenFailure(): void {
  openFailed = true
}

/** 降级明文的一次性标记（供面板提示「凭据未加密保存」） */
let sealFailed = false
export function takeSealFailure(): boolean {
  const f = sealFailed
  sealFailed = false
  return f
}

/** 存储值是否为明文落盘标记（plain:v1:） */
export function isPlainAtRest(stored: string): boolean {
  return stored.startsWith(PLAIN_PREFIX)
}

/* ---------------- 存储边界 ---------------- */

/**
 * 把一段明文打包成落盘值。
 * 不传加密器（浏览器 / 非 Windows 桌面 / 没有 vault 的路径）时以 `plain:v1:` 前缀
 * 标记落盘——非 Windows Tauri 的凭据读写仍可正常往返，同时登记 `sealFailed`，
 * 面板据此提示「凭据未加密保存」。传了加密器但调用异常同样降级为标记明文并登记。
 */
export async function sealForStorage(plain: string, protect: ProtectFn | null = null): Promise<string> {
  if (!plain) return ''
  if (!protect) {
    // 非 Windows 桌面 / 无加密能力：保持原有降级并登记（面板提示「凭据未加密保存」）
    if (IS_TAURI) sealFailed = true
    return PLAIN_PREFIX + plain
  }
  try {
    return sealValue(await protect(plain))
  } catch {
    sealFailed = true
    return PLAIN_PREFIX + plain
  }
}

/**
 * 从存储值还原明文（仅浏览器 / 非 Windows 降级路径使用）。
 * `plain:v1:` 前缀剥前缀返回明文；`enc:v1:` 需要注入解密器——生产路径不存在
 * 任何 Tauri 解密实现，因此桌面端旧密文由凭据库迁移处理（见 secret-vault.ts）。
 * 无前缀（加密功能上线前的旧数据）原样返回兼容。
 */
export async function openFromStorage(stored: string, unprotect: UnprotectFn | null = null): Promise<string> {
  if (isPlainAtRest(stored)) return stored.slice(PLAIN_PREFIX.length)
  const { sealed, payload } = parseSealed(stored)
  if (!sealed) return payload
  if (!unprotect) {
    openFailed = true
    return ''
  }
  try {
    return await unprotect(payload)
  } catch {
    openFailed = true
    return ''
  }
}
