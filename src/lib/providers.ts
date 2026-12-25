/**
 * 多 provider 配置与路由。
 *
 * 顺序即优先级：
 *   - 步骤显式指定 providerId → 该服务优先，其余同能力服务作为回退；
 *   - 未指定 → 配置列表里第一个支持该能力的服务；
 *   - 只有 retryable 失败才回退；4xx/内容拒绝直接失败，避免"换个服务再被拒一次"。
 *
 * 凭据边界（B1）：
 *   - Tauri + Windows：token 存在 Rust 安全凭据库（绑定 endpoint 来源，mode=bearer），
 *     IndexedDB 只保留不含 token 的 provider 配置；加载时只给出 `hasToken` 状态，绝不回显明文。
 *   - 浏览器 / 非 Windows：保持原有 `sealForStorage` / `openFromStorage` 路径。
 */

import { getSetting, setSetting } from './db.ts'
import { getLang, translate } from './i18n.ts'
import { parseProviderConfig, type GenerationKind, type StudioProvider } from './generation.ts'
import { markOpenFailure, openFromStorage, sealForStorage } from './secrets.ts'
import {
  HAS_SECRET_VAULT,
  migrateVaultCredential,
  originOfUrl,
  planVaultSecretSave,
  providerTokenRef,
  vaultOps,
  vaultStatusMatches,
  type VaultOps,
  type VaultStatus,
} from './secret-vault.ts'

export interface ProviderStore {
  version: 1
  providers: StudioProvider[]
}

const STORE_KEY = 'studio:providers'
const LEGACY_KEY = 'studio:provider'
const MAX_PROVIDERS = 12

export function parseProviderStore(value: unknown): ProviderStore | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = (value as Record<string, unknown>).providers
  if (!Array.isArray(raw)) return null
  const seen = new Set<string>()
  const providers: StudioProvider[] = []
  for (const item of raw.slice(0, MAX_PROVIDERS)) {
    const p = parseProviderConfig(item)
    if (!p) continue
    // id 冲突时追加序号，避免路由表出现两个同 id 服务
    if (seen.has(p.id)) p.id = `${p.id}_${providers.length + 1}`
    seen.add(p.id)
    providers.push(p)
  }
  return providers.length ? { version: 1, providers } : null
}

/** 读取边界：token 可能是 DPAPI 密文（TH）或 plain:v1: 明文标记，解析前先还原成明文 */
async function openProviderTokens(raw: unknown): Promise<unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const r = raw as Record<string, unknown>
  if (!Array.isArray(r.providers)) return raw
  const providers = await Promise.all(
    r.providers.map(async (item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      const p = item as Record<string, unknown>
      if (typeof p.token !== 'string' || !p.token) return item
      return { ...p, token: await openFromStorage(p.token) }
    }),
  )
  return { ...r, providers }
}

async function openLegacyToken(raw: unknown): Promise<unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const p = raw as Record<string, unknown>
  if (typeof p.token !== 'string' || !p.token) return raw
  return { ...p, token: await openFromStorage(p.token) }
}

/* ---------------- Tauri 凭据库分支（可注入后端用于断言） ---------------- */

export interface ProviderVaultDeps {
  useVault: boolean
  ops: VaultOps
}

const defaultProviderDeps: ProviderVaultDeps = { useVault: HAS_SECRET_VAULT, ops: vaultOps }

async function readVaultStatus(ops: VaultOps, id: string): Promise<VaultStatus | null> {
  try {
    return await ops.status(id)
  } catch {
    return null
  }
}

/** 把旧存储里的 provider token 迁入 vault：成功则从原对象删除 token 字段（明文不出 Rust） */
async function migrateProviderTokens(rawList: unknown[], ops: VaultOps): Promise<{ dirty: boolean; list: unknown[] }> {
  let dirty = false
  const list = rawList.map((item) =>
    item && typeof item === 'object' && !Array.isArray(item) ? { ...(item as Record<string, unknown>) } : item,
  )
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const p = item as Record<string, unknown>
    if (typeof p.token !== 'string' || !p.token) continue
    const id = typeof p.id === 'string' && p.id ? p.id : 'default'
    const endpoint = typeof p.endpoint === 'string' ? p.endpoint : ''
    const origin = originOfUrl(endpoint)
    // 端点非法的 provider 会被 parseProviderConfig 丢弃：不迁移也不回显（明文/密文都不进前端）
    if (!origin) continue
    const r = await migrateVaultCredential(providerTokenRef(id), p.token, 'bearer', origin, ops)
    if (r.clearStored) {
      delete p.token
      dirty = true
    }
  }
  return { dirty, list }
}

async function attachTokenFlags(providers: StudioProvider[], ops: VaultOps): Promise<StudioProvider[]> {
  return Promise.all(
    providers.map(async (p) => {
      const origin = originOfUrl(p.endpoint)
      const status = await readVaultStatus(ops, providerTokenRef(p.id))
      if (status?.broken) markOpenFailure()
      const hasToken = vaultStatusMatches(status, origin, 'bearer')
      const { token: _token, ...rest } = p
      return { ...rest, hasToken }
    }),
  )
}

/** 加载 provider 配置（可注入 deps 用于脚本/单测断言 Tauri vault 分支） */
export async function loadProviderStoreWith(deps: ProviderVaultDeps = defaultProviderDeps): Promise<ProviderStore> {
  if (!deps.useVault) {
    const parsed = parseProviderStore(await openProviderTokens(await getSetting<unknown>(STORE_KEY, null)))
    if (parsed) return parsed
    // 兼容旧版单条配置：读出来升级为一个 provider
    const legacy = parseProviderConfig(await openLegacyToken(await getSetting<unknown>(LEGACY_KEY, null)))
    return {
      version: 1,
      providers: legacy ? [{ ...legacy, id: 'default' }] : [],
    }
  }

  const rawStore = await getSetting<unknown>(STORE_KEY, null)
  const parsed = parseProviderStore(rawStore)
  if (parsed) {
    const rawList =
      rawStore &&
      typeof rawStore === 'object' &&
      !Array.isArray(rawStore) &&
      Array.isArray((rawStore as Record<string, unknown>).providers)
        ? ((rawStore as Record<string, unknown>).providers as unknown[])
        : []
    const cleaned = await migrateProviderTokens(rawList, deps.ops)
    if (cleaned.dirty) {
      await setSetting(STORE_KEY, { ...(rawStore as Record<string, unknown>), version: 1, providers: cleaned.list })
    }
    const effective = cleaned.dirty
      ? (parseProviderStore({ version: 1, providers: cleaned.list })?.providers ?? [])
      : parsed.providers
    return { version: 1, providers: await attachTokenFlags(effective, deps.ops) }
  }

  const rawLegacy = await getSetting<unknown>(LEGACY_KEY, null)
  if (!rawLegacy || typeof rawLegacy !== 'object' || Array.isArray(rawLegacy)) return { version: 1, providers: [] }
  // 旧版单条配置最终 id 固定为 default：迁移时按同一 id 生成引用
  const migrated = await migrateProviderTokens([{ ...(rawLegacy as Record<string, unknown>), id: 'default' }], deps.ops)
  if (migrated.dirty) await setSetting(LEGACY_KEY, migrated.list[0] ?? null)
  const legacy = parseProviderConfig(migrated.list[0])
  if (!legacy) return { version: 1, providers: [] }
  return { version: 1, providers: await attachTokenFlags([{ ...legacy, id: 'default' }], deps.ops) }
}

/** 保存 provider 配置（可注入 deps 用于脚本/单测断言 Tauri vault 分支） */
export async function saveProviderStoreWith(
  store: ProviderStore,
  deps: ProviderVaultDeps = defaultProviderDeps,
): Promise<void> {
  if (!deps.useVault) {
    const providers = await Promise.all(
      store.providers.map(async (p) => {
        const { hasToken: _hasToken, clearToken: _clearToken, token, ...rest } = p
        return token ? { ...rest, token: await sealForStorage(token) } : rest
      }),
    )
    await setSetting(STORE_KEY, { version: 1, providers })
    return
  }

  // 清理已被删除 provider 的 vault 条目，避免遗留孤儿凭据
  const prev = parseProviderStore(await getSetting<unknown>(STORE_KEY, null))
  const nextIds = new Set(store.providers.map((p) => p.id))
  for (const old of prev?.providers ?? []) {
    if (!nextIds.has(old.id)) {
      await deps.ops.remove(providerTokenRef(old.id)).catch(() => {})
    }
  }

  const saved: StudioProvider[] = []
  for (const p of store.providers) {
    const { hasToken: _hasToken, clearToken, token, ...rest } = p
    const input = (token ?? '').trim()
    const origin = originOfUrl(rest.endpoint)
    if (input && !origin) {
      throw new Error(`服务「${rest.name}」的端点必须是合法的 http(s) 地址才能保存令牌`)
    }
    const id = providerTokenRef(rest.id)
    const existing = await readVaultStatus(deps.ops, id)
    const plan = planVaultSecretSave({ mode: 'bearer', origin, input, clear: clearToken === true, existing })
    if (plan.setValue) await deps.ops.set(id, plan.setValue, 'bearer', origin!)
    else if (plan.remove) await deps.ops.remove(id)
    saved.push(rest)
  }
  await setSetting(STORE_KEY, { version: 1, providers: saved })
}

export async function loadProviderStore(): Promise<ProviderStore> {
  return loadProviderStoreWith()
}

export async function saveProviderStore(store: ProviderStore): Promise<void> {
  return saveProviderStoreWith(store)
}

export function providerSupports(p: StudioProvider, kind: GenerationKind): boolean {
  return p.capabilities.includes(kind)
}

/** 返回按优先级排列的候选；显式指定优先，但其后仍保留同能力服务作为回退 */
export function resolveProviders(store: ProviderStore, kind: GenerationKind, explicitId?: string): StudioProvider[] {
  const capable = store.providers.filter((p) => providerSupports(p, kind))
  if (!explicitId) return capable
  const explicit = capable.find((p) => p.id === explicitId)
  if (!explicit) return capable
  return [explicit, ...capable.filter((p) => p.id !== explicit.id)]
}

export function newProvider(): StudioProvider {
  return {
    id: `prov_${crypto.randomUUID().slice(0, 8)}`,
    name: '新生成服务',
    endpoint: '',
    timeoutMs: 120_000,
    capabilities: ['keyframe', 'clip'],
  }
}

export function validateProviders(providers: StudioProvider[]): string {
  const tr = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
    translate(getLang(), key, params)
  if (!providers.length) return tr('providerErrors.noProviders')
  if (providers.length > MAX_PROVIDERS) return tr('providerErrors.tooMany', { max: MAX_PROVIDERS })
  const ids = new Set<string>()
  for (const p of providers) {
    if (!p.id) return tr('providerErrors.missingId')
    if (ids.has(p.id)) return tr('providerErrors.duplicateId')
    ids.add(p.id)
    if (!p.name.trim()) return tr('providerErrors.emptyName')
    if (!/^https?:\/\//.test(p.endpoint)) return tr('providerErrors.endpointHttp', { name: p.name })
    if (p.healthUrl && !/^https?:\/\//.test(p.healthUrl)) return tr('providerErrors.healthHttp', { name: p.name })
    if (p.endpoint.includes('your-proxy.example.com')) {
      return tr('providerErrors.placeholderEndpoint', { name: p.name })
    }
    if (!p.capabilities.length) return tr('providerErrors.noCapabilities', { name: p.name })
  }
  return ''
}
