/**
 * 桌面端安全凭据库客户端（B1：WebDAV 密码 / 请求头、Provider token、源 headers、同步口令）。
 *
 * 仅 Tauri + Windows 启用：Rust 侧 `secret_vault.rs` 用 DPAPI 加密落盘，条目与
 * 来源（scheme + host + port）绑定（同步口令为本地 `local` 绑定，不用于请求注入）；
 * 前端只保存「有无凭据」状态，不再读取明文。请求由 `pf_fetch` 按 authRefs 在
 * Rust 内解封并只为绑定来源注入请求头；同步口令签名/验签由 Rust 命令用
 * PBKDF2/HMAC-SHA256 完成（见 `createVaultSyncBackend`）。
 *
 * 浏览器 / 非 Windows 桌面保持原有 `secrets.ts` 行为（无系统密钥库，明文降级披露）。
 */
import { RUNTIME, type Runtime } from './platform.ts'
import { isPlainAtRest, markOpenFailure, parseSealed, PLAIN_PREFIX } from './secrets.ts'
import { validateCustomHeaders } from './headers.ts'

export const WEBDAV_PASSWORD_REF = 'webdav:password'
export const WEBDAV_HEADERS_REF = 'webdav:headers'
export const PASSPHRASE_REF = 'webdav:passphrase'
/** C2：OpenAI 兼容 Chat 规划的 API Key（mode=bearer，绑定 LLM baseUrl 来源；仅此处一个 LLM 条目） */
export const LLM_API_KEY_REF = 'llm:api-key'

/** `mode = passphrase` 的本地绑定标识（与 Rust LOCAL_ORIGIN 一致） */
export const LOCAL_ORIGIN = 'local'

export type VaultMode = 'basic' | 'bearer' | 'headers' | 'passphrase'

/** `pf_vault_*` 返回的条目状态（永不含凭据明文） */
export interface VaultStatus {
  id: string
  mode: VaultMode
  /** 规范化来源：`scheme://host:port`（默认端口已展开）；口令条目恒为 `local` */
  origin: string
  updatedAt: number
  /** 密文无法解密/校验失败（如数据目录来自其他设备） */
  broken: boolean
}

/** 平台判定输入（默认取 navigator；显式传入便于单测/脚本断言） */
export interface PlatformHints {
  /** `navigator.platform`，如 `Win32` / `MacIntel` / `Linux x86_64` */
  platform?: string
  /** `navigator.userAgent` */
  userAgent?: string
}

/**
 * 是否启用 Rust 安全凭据库：仅 Tauri + Windows。
 *
 * Rust 侧 `secret_vault.rs` 的密封原语依赖 Windows DPAPI，非 Windows 平台
 * `secrets.rs::dpapi::protect/unprotect` 恒返回「当前平台不支持凭据加密」。
 * 若在 macOS/Linux 的 Tauri 里误把 vault 当可用，凭据保存/读取会全部失败；
 * 因此这里显式收紧为「Tauri 且 Windows」，其余环境（浏览器、macOS/Linux 桌面）
 * 回退 `secrets.ts` 的 `sealForStorage`/`openFromStorage` 明文降级路径。
 *
 * 判定细节：`navigator.platform` 用 `/^win/i`（不能用 `includes('win')`，
 * 否则 `Darwin` 会误判为 Windows）；UA 用 `/windows/i`（`Darwin` 不含 windows）。
 */
export function supportsSecretVault(runtime: Runtime, hints: PlatformHints = {}): boolean {
  if (runtime !== 'tauri') return false
  const platform = hints.platform ?? ''
  const userAgent = hints.userAgent ?? ''
  return /^win/i.test(platform) || /windows/i.test(userAgent)
}

function currentPlatformHints(): PlatformHints {
  if (typeof navigator === 'undefined') return {}
  return { platform: navigator.platform ?? '', userAgent: navigator.userAgent ?? '' }
}

/** 当前环境是否启用 Rust 安全凭据库（仅 Tauri + Windows：DPAPI 仅 Windows 可用） */
export const HAS_SECRET_VAULT = supportsSecretVault(RUNTIME, currentPlatformHints())

/**
 * 把配置 URL 归一成与 Rust `SecretBinding::origin()` 一致的来源串：
 * `scheme://host:port`（小写、去尾点、默认端口补全；无协议按 https 处理，与 buildUrl 一致）。
 */
export function originOfUrl(raw: string): string | null {
  let s = (raw ?? '').trim()
  if (!s) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    if (!/^https?:\/\//i.test(s)) return null
  } else {
    s = `https://${s}`
  }
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    const host = u.hostname.toLowerCase().replace(/\.$/, '')
    if (!host) return null
    const port = u.port || (u.protocol === 'https:' ? '443' : '80')
    return `${u.protocol}//${host}:${port}`
  } catch {
    return null
  }
}

/** 凭据库状态是否与当前配置来源/类型匹配且可用 */
export function vaultStatusMatches(
  status: VaultStatus | null | undefined,
  origin: string | null,
  mode: VaultMode,
): boolean {
  return !!status && !status.broken && status.mode === mode && !!origin && status.origin === origin
}

/* ---------------- 凭据条目 id（Rust validate_id: [a-z0-9:_.-]{1,64}） ---------------- */

function fnv1a64Hex(input: string): string {
  let h = 0xcbf29ce484222325n
  for (const b of new TextEncoder().encode(input)) {
    h ^= BigInt(b)
    h = BigInt.asUintN(64, h * 0x100000001b3n)
  }
  return h.toString(16).padStart(16, '0')
}

/** Provider token 的 vault 条目 id：由 provider id 稳定派生（不与其它类型冲突） */
export function providerTokenRef(providerId: string): string {
  return `provider:token:${fnv1a64Hex(providerId)}`
}

/** 源订阅 headers 的 vault 条目 id：由 source id 稳定派生 */
export function sourceHeadersRef(sourceId: string): string {
  return `source:headers:${fnv1a64Hex(sourceId)}`
}

/* ---------------- 保存计划（纯函数，供脚本/测试断言） ---------------- */

export interface VaultFieldPlan {
  /** 需要写入 vault 的新明文；空串表示不写入 */
  setValue: string
  /** 需要删除的既有条目（换来源、显式清除或损坏后无法复用） */
  remove: boolean
  /** 保存后是否存在可用凭据 */
  has: boolean
}

export interface VaultSecretPlanInput {
  mode: VaultMode
  /** 凭据绑定来源；口令条目传 LOCAL_ORIGIN */
  origin: string | null
  input: string
  clear: boolean
  existing: VaultStatus | null
}

/**
 * 单个凭据条目的保存计划：
 * - 输入新值 → 覆盖写入；
 * - 留空且已有匹配来源/类型的条目 → 保持不动（不回显、不重写）；
 * - 显式清除 → 删除条目；
 * - 来源换了/条目损坏但未输入新值 → 删除旧绑定（凭据不能跟着换主机），fail-closed。
 */
export function planVaultSecretSave(args: VaultSecretPlanInput): VaultFieldPlan {
  const { input, clear, origin, existing, mode } = args
  if (clear) return { setValue: '', remove: !!existing, has: false }
  if (input) return { setValue: input, remove: false, has: true }
  if (!origin) return { setValue: '', remove: false, has: false }
  if (vaultStatusMatches(existing, origin, mode)) return { setValue: '', remove: false, has: true }
  return { setValue: '', remove: !!existing, has: false }
}

export interface WebdavVaultPlan {
  password: VaultFieldPlan
  headers: VaultFieldPlan
  passphrase: VaultFieldPlan
  /** 输入校验错误（存在时不得执行任何写操作） */
  error?: string
}

export interface WebdavVaultPlanInput {
  origin: string | null
  passwordInput: string
  headersInput: string
  passphraseInput?: string
  clearPassword: boolean
  clearHeaders: boolean
  clearPassphrase?: boolean
  existingPassword: VaultStatus | null
  existingHeaders: VaultStatus | null
  existingPassphrase?: VaultStatus | null
}

/** 校验自定义请求头 JSON：统一复用 headers.ts 的校验口径。返回错误文本或 null */
export function validateVaultHeadersInput(raw: string): string | null {
  return validateCustomHeaders(raw)
}

/**
 * WebDAV 凭据保存计划（纯函数，供 Tauri vault 分支与脚本断言共用）：
 * 密码/自定义头绑定 WebDAV 来源；同步口令保存在本地口令条目（不绑定主机）。
 */
export function planWebdavVaultSave(args: WebdavVaultPlanInput): WebdavVaultPlan {
  const password = planVaultSecretSave({
    mode: 'basic',
    origin: args.origin,
    input: args.passwordInput,
    clear: args.clearPassword,
    existing: args.existingPassword,
  })
  const headers = planVaultSecretSave({
    mode: 'headers',
    origin: args.origin,
    input: args.headersInput,
    clear: args.clearHeaders,
    existing: args.existingHeaders,
  })
  const passphrase = planVaultSecretSave({
    mode: 'passphrase',
    origin: LOCAL_ORIGIN,
    input: args.passphraseInput ?? '',
    clear: args.clearPassphrase === true,
    existing: args.existingPassphrase ?? null,
  })
  let error: string | undefined
  if (!args.origin && (args.passwordInput || args.headersInput)) {
    error = '请先填写合法的 WebDAV 服务器地址（http/https）再保存凭据'
  } else if (args.headersInput) {
    error = validateVaultHeadersInput(args.headersInput) ?? undefined
  }
  return { password, headers, passphrase, error }
}

/* ---------------- Tauri 后端 ---------------- */

interface VaultBackend {
  set: (id: string, value: string, mode: VaultMode, origin: string) => Promise<VaultStatus>
  importLegacy: (id: string, cipherHex: string, mode: VaultMode, origin: string) => Promise<VaultStatus>
  remove: (id: string) => Promise<void>
  status: (id: string) => Promise<VaultStatus | null>
  clear: () => Promise<void>
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(cmd, args)
}

const tauriBackend: VaultBackend = {
  set: (id, value, mode, origin) => tauriInvoke('pf_vault_set', { id, value, mode, origin }),
  importLegacy: (id, cipherHex, mode, origin) => tauriInvoke('pf_vault_import_legacy', { id, cipherHex, mode, origin }),
  remove: (id) => tauriInvoke('pf_vault_delete', { id }),
  status: (id) => tauriInvoke('pf_vault_status', { id }),
  clear: () => tauriInvoke('pf_vault_clear'),
}

export interface VaultOps {
  set: (id: string, value: string, mode: VaultMode, origin: string) => Promise<VaultStatus>
  importLegacy: (id: string, cipherHex: string, mode: VaultMode, origin: string) => Promise<VaultStatus>
  remove: (id: string) => Promise<void>
  status: (id: string) => Promise<VaultStatus | null>
  clear: () => Promise<void>
}

/** 可注入后端（脚本/测试断言用假实现；生产用 tauriBackend） */
export function createVaultOps(backend: VaultBackend): VaultOps {
  return {
    set: (id, value, mode, origin) => backend.set(id, value, mode, origin),
    importLegacy: (id, cipherHex, mode, origin) => backend.importLegacy(id, cipherHex, mode, origin),
    remove: (id) => backend.remove(id),
    status: (id) => backend.status(id),
    clear: () => backend.clear(),
  }
}

/** 生产后端单例（仅在 HAS_SECRET_VAULT 下实际调用，其余环境无操作） */
export const vaultOps: VaultOps = createVaultOps(tauriBackend)

/** 清空凭据库（清空全部数据时调用）；非 vault 环境无操作 */
export async function vaultClear(): Promise<void> {
  if (!HAS_SECRET_VAULT) return
  await vaultOps.clear()
}

/* ---------------- 旧存储迁移 ---------------- */

export interface VaultMigrationResult {
  /** 旧存储字段可以安全清空 */
  clearStored: boolean
  status: VaultStatus | null
  /** 迁移失败（确认被拒 / 解密失败 / 非法值）：调用方必须 fail-closed，不能回退明文 */
  failed: boolean
}

const migrationFlights = new Map<string, Promise<VaultMigrationResult>>()
const migrationChains = new Map<string, Promise<void>>()
const migrationSeqs = new Map<string, number>()
const latestMigrationSeq = new Map<string, number>()

/**
 * 把 IndexedDB 里旧的凭据值迁入 Rust 安全凭据库：
 * - `enc:v1:<hex>`：密文交给 Rust 内部解封重封（可能需要原生确认，明文不出 Rust）；
 * - `plain:v1:<pw>` / 更早无前缀明文：交给 Rust 加密入库后擦除旧存储。
 * 失败时 fail-closed：不把旧值作为明文返回/使用，保留旧存储等待重试或用户重输。
 * 同一凭据槽位（id+mode+origin）严格串行写入、相同 storedValue 并发共享同一 Promise 避免重复确认弹窗；
 * 仅当前槽位最后一次请求返回 clearStored=true，避免旧值后写覆盖新值或误擦并发新写入。
 */
export function migrateVaultCredential(
  id: string,
  storedValue: string,
  mode: VaultMode,
  origin: string | null,
  ops: VaultOps = vaultOps,
): Promise<VaultMigrationResult> {
  if (!origin) return Promise.resolve({ clearStored: false, status: null, failed: false })
  const slotKey = JSON.stringify([id, mode, origin])
  const flightKey = JSON.stringify([id, mode, origin, storedValue])
  const existingFlight = migrationFlights.get(flightKey)
  if (existingFlight) return existingFlight
  const seq = (migrationSeqs.get(slotKey) ?? 0) + 1
  migrationSeqs.set(slotKey, seq)
  latestMigrationSeq.set(slotKey, seq)
  const prev = migrationChains.get(slotKey) ?? Promise.resolve()
  const flight = prev
    .catch(() => undefined)
    .then(async (): Promise<VaultMigrationResult> => {
      const { sealed, payload } = parseSealed(storedValue)
      const isLatest = () => latestMigrationSeq.get(slotKey) === seq
      try {
        if (sealed) {
          const status = await ops.importLegacy(id, payload, mode, origin)
          return { clearStored: isLatest(), status, failed: false }
        }
        const plain = isPlainAtRest(storedValue) ? storedValue.slice(PLAIN_PREFIX.length) : payload
        if (!plain) return { clearStored: isLatest(), status: null, failed: false }
        const status = await ops.set(id, plain, mode, origin)
        return { clearStored: isLatest(), status, failed: false }
      } catch {
        markOpenFailure()
        return { clearStored: false, status: null, failed: true }
      }
    })
  const tail: Promise<void> = flight.then(
    () => undefined,
    () => undefined,
  )
  migrationFlights.set(flightKey, flight)
  migrationChains.set(slotKey, tail)
  void tail.finally(() => {
    if (migrationChains.get(slotKey) === tail) {
      migrationChains.delete(slotKey)
      latestMigrationSeq.delete(slotKey)
    }
    if (migrationFlights.get(flightKey) === flight) migrationFlights.delete(flightKey)
  })
  return flight
}

/* ---------------- 同步口令签名后端（Rust HMAC/PBKDF2） ---------------- */

/** 与 `syncauth.ts` 的 `SyncAuthBackend` 结构兼容 */
export interface VaultSyncBackend {
  signPayload: (payload: string, saltB64: string) => Promise<string>
  verifyPayload: (payload: string, saltB64: string, sigB64: string) => Promise<boolean>
}

type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>

/** 创建走 Rust 命令的同步签名后端（salt 为 base64；口令明文只在 vault 内解封） */
export function createVaultSyncBackend(id: string = PASSPHRASE_REF, invoke: InvokeFn = tauriInvoke): VaultSyncBackend {
  return {
    signPayload: (payload, saltB64) => invoke<string>('pf_vault_hmac_sha256', { id, saltB64, payload }),
    verifyPayload: (payload, saltB64, sigB64) =>
      invoke<boolean>('pf_vault_verify_hmac', { id, saltB64, payload, sigB64 }),
  }
}

/** 生产同步签名后端（同步口令存于 `PASSPHRASE_REF`） */
export const vaultSyncBackend: VaultSyncBackend = createVaultSyncBackend()
