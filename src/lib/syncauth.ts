/**
 * 同步包签名（纯逻辑 + WebCrypto，Node 可直接断言）
 *
 * 要解决的问题：WebDAV 目录是用户配置的远端存储，对它有写权限的人（网盘服务商、
 * 共享目录的其他用户、被劫持的服务器）可以替换同步包。合并算法按墓碑时间戳判胜负，
 * 一份伪造包只要带上 `deletedAt = 当前时间` 的墓碑，就能让所有设备删掉指定条目。
 *
 * 方案：用户设置「同步口令」后，同步包附带 HMAC-SHA256 签名。
 *   - 密钥 = PBKDF2(口令, salt)，salt 随包传输（公开值）；
 *   - 签名覆盖「除 auth 以外的全部字段」的规范化 JSON（键序无关）；
 *   - 验签失败或远端包缺签名时拒绝合并，而不是降级为「当成没签名」。
 *
 * 边界：口令本身不随包传输，也不上传；忘记口令只能重新配对（用本地覆盖远端）。
 * 实现：浏览器 / 非 Windows 走 WebCrypto；Tauri + Windows 的同步口令保存在 Rust
 * 安全凭据库，由注入的 `SyncAuthBackend`（见 secret-vault.ts 的 vaultSyncBackend）
 * 在 Rust 内做同样的 PBKDF2/HMAC-SHA256，口令明文不出 Rust。
 */

import type { SyncAuth } from './types.ts'
import { canonicalJson } from './canon.ts'

/** PBKDF2 迭代次数：桌面/移动端约 50–150ms，足以把离线爆破成本抬高 */
const PBKDF2_ITERATIONS = 120_000
const SALT_BYTES = 16

const enc = new TextEncoder()

export function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text)
  // 显式用 ArrayBuffer 承载：TS 5.7 起 Uint8Array 默认是 ArrayBufferLike，
  // 不能直接当 BufferSource 传给 WebCrypto（SharedArrayBuffer 不在接受范围内）
  const buf = new ArrayBuffer(bin.length)
  const out = new Uint8Array(buf)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** 签名载荷：除 auth 外的规范化 JSON。收发两端都按同一规则重算，键序差异不影响结果 */
export function signedPayload(bundle: Record<string, unknown>): string {
  const { auth: _auth, ...rest } = bundle
  return canonicalJson(rest)
}

async function deriveKey(passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  )
}

/** 签名后端：WebCrypto（浏览器/Node）或 Rust 凭据库（Tauri + Windows） */
export interface SyncAuthBackend {
  /** 对载荷 UTF-8 字节签名，返回标准 base64 的 32 字节 HMAC-SHA256 */
  signPayload: (payload: string, saltB64: string) => Promise<string>
  /** 常量时间验签：载荷、盐（base64）、签名（base64），任何异常均视为失败 */
  verifyPayload: (payload: string, saltB64: string, sigB64: string) => Promise<boolean>
}

/** WebCrypto 后端（PBKDF2-SHA256 120k 次 + HMAC-SHA256） */
export function createWebCryptoBackend(passphrase: string): SyncAuthBackend {
  return {
    async signPayload(payload, saltB64) {
      const key = await deriveKey(passphrase, fromBase64(saltB64))
      const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload))
      return toBase64(new Uint8Array(sig))
    },
    async verifyPayload(payload, saltB64, sigB64) {
      try {
        const key = await deriveKey(passphrase, fromBase64(saltB64))
        return await crypto.subtle.verify('HMAC', key, fromBase64(sigB64), enc.encode(payload))
      } catch {
        return false
      }
    },
  }
}

export interface SignBundleOptions {
  /** 固定盐（仅测试/向量断言使用；生产不传则每次随机 16 字节） */
  salt?: Uint8Array
}

/** 用指定后端给同步包加签名。bundle 不应已带 auth（有也会被覆盖） */
export async function signBundleWith<T extends Record<string, unknown>>(
  bundle: T,
  backend: SyncAuthBackend,
  opts: SignBundleOptions = {},
): Promise<T & { auth: SyncAuth }> {
  const salt = opts.salt ? new Uint8Array(opts.salt) : crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  const saltB64 = toBase64(salt)
  const sig = await backend.signPayload(signedPayload(bundle), saltB64)
  return {
    ...bundle,
    auth: {
      v: 1,
      alg: 'HMAC-SHA256',
      salt: saltB64,
      sig,
    },
  }
}

/** 用指定后端校验同步包签名。任何异常（坏 base64 / 缺字段 / 口令不符 / 后端错误）都返回 false */
export async function verifyBundleWith(bundle: unknown, backend: SyncAuthBackend): Promise<boolean> {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return false
  const b = bundle as Record<string, unknown>
  const raw = b.auth
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const auth = raw as Partial<SyncAuth>
  if (auth.v !== 1 || auth.alg !== 'HMAC-SHA256') return false
  if (typeof auth.salt !== 'string' || typeof auth.sig !== 'string') return false
  if (!auth.salt || !auth.sig) return false
  try {
    return await backend.verifyPayload(signedPayload(b), auth.salt, auth.sig)
  } catch {
    return false
  }
}

/** 给同步包加签名（WebCrypto / 明文口令路径）。bundle 不应已带 auth（有也会被覆盖） */
export async function signBundle<T extends Record<string, unknown>>(
  bundle: T,
  passphrase: string,
): Promise<T & { auth: SyncAuth }> {
  return signBundleWith(bundle, createWebCryptoBackend(passphrase))
}

/** 校验同步包签名（WebCrypto / 明文口令路径）。任何异常都返回 false */
export async function verifyBundle(bundle: unknown, passphrase: string): Promise<boolean> {
  return verifyBundleWith(bundle, createWebCryptoBackend(passphrase))
}

/** 包是否带签名块（只做形状判断，不代表签名有效） */
export function hasAuthBlock(bundle: unknown): boolean {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return false
  const auth = (bundle as Record<string, unknown>).auth
  return !!auth && typeof auth === 'object' && !Array.isArray(auth)
}
