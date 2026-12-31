/**
 * WebDAV 配置存取、设备标识与本地快照打包（buildBundle）。
 * 从 sync.ts 拆出；外部调用方经 sync.ts 门面导入。
 */
import { db, getSetting, setSetting } from './db.ts'
import type { ProjectBundle, SyncBundle, WebdavConfig } from './types.ts'
import { buildProjectBundles } from './project-bundles.ts'
import { normalizeConfig, testConnection as runWebdavTest } from './webdav.ts'
import { toWireTomb } from './tombstones.ts'
import { markOpenFailure, openFromStorage, sealForStorage } from './secrets.ts'
import {
  HAS_SECRET_VAULT,
  LOCAL_ORIGIN,
  PASSPHRASE_REF,
  migrateVaultCredential,
  originOfUrl,
  planWebdavVaultSave,
  validateVaultHeadersInput,
  vaultOps,
  vaultStatusMatches,
  WEBDAV_HEADERS_REF,
  WEBDAV_PASSWORD_REF,
  type VaultOps,
  type VaultStatus,
} from './secret-vault.ts'

/* ---------------- 配置存取 ---------------- */

// 配置缓存：绑定存储原始内容签名与调用方 ops 引用。命中条件要求 settings 原始 JSON 未变
// （跨标签页/外部 setSetting 修改会让签名失配自动重读）且注入的 ops 引用相同；同时免掉重复迁移/解密开销。
let cachedConfig: { cfg: WebdavConfig; sig: string; opsRef: VaultOps } | null = null

const rawSig = (raw: unknown): string => JSON.stringify(raw ?? null)

/** 使配置缓存失效（清空数据等场景），下次 getWebdavConfig 重新读库 + 解密 */
export function invalidateWebdavConfigCache(): void {
  cachedConfig = null
}

/** Tauri 凭据库后端可注入（脚本/单测断言 vault 分支用；生产用 defaultWebdavVaultDeps） */
export interface WebdavVaultDeps {
  useVault: boolean
  ops: VaultOps
}

const defaultWebdavVaultDeps: WebdavVaultDeps = { useVault: HAS_SECRET_VAULT, ops: vaultOps }

function stripTransient(cfg: WebdavConfig): WebdavConfig {
  const {
    hasPassword: _hasPassword,
    hasHeaders: _hasHeaders,
    hasPassphrase: _hasPassphrase,
    transientAuthRefs: _transientAuthRefs,
    ...rest
  } = cfg as WebdavConfig & { clearPassword?: boolean; clearHeaders?: boolean; clearPassphrase?: boolean }
  delete (rest as Record<string, unknown>).clearPassword
  delete (rest as Record<string, unknown>).clearHeaders
  delete (rest as Record<string, unknown>).clearPassphrase
  return rest
}

async function safeVaultStatus(id: string, ops: VaultOps): Promise<VaultStatus | null> {
  try {
    return await ops.status(id)
  } catch {
    return null
  }
}

export async function getWebdavConfig(deps: WebdavVaultDeps = defaultWebdavVaultDeps): Promise<WebdavConfig> {
  const raw = await getSetting<Partial<WebdavConfig> | null>('webdav:config', null)
  const inSig = rawSig(raw)
  if (cachedConfig && cachedConfig.sig === inSig && cachedConfig.opsRef === deps.ops) return cachedConfig.cfg
  const cfg = normalizeConfig(raw)
  let effectiveRaw: unknown = raw
  if (deps.useVault) {
    let origin = originOfUrl(cfg.url)
    const toClear = { password: false, headers: false, passphrase: false }
    let passwordStatus: VaultStatus | null
    let headersStatus: VaultStatus | null
    let passphraseStatus: VaultStatus | null

    if (cfg.password) {
      const r = await migrateVaultCredential(WEBDAV_PASSWORD_REF, cfg.password, 'basic', origin, deps.ops)
      toClear.password = r.clearStored
      if (r.failed) {
        markOpenFailure()
        passwordStatus = null
      } else passwordStatus = r.status
    } else {
      passwordStatus = await safeVaultStatus(WEBDAV_PASSWORD_REF, deps.ops)
      if (passwordStatus?.broken) markOpenFailure()
    }

    if (cfg.headers) {
      const r = await migrateVaultCredential(WEBDAV_HEADERS_REF, cfg.headers, 'headers', origin, deps.ops)
      toClear.headers = r.clearStored
      if (r.failed) {
        markOpenFailure()
        headersStatus = null
      } else headersStatus = r.status
    } else {
      headersStatus = await safeVaultStatus(WEBDAV_HEADERS_REF, deps.ops)
      if (headersStatus?.broken) markOpenFailure()
    }

    if (cfg.passphrase) {
      const r = await migrateVaultCredential(PASSPHRASE_REF, cfg.passphrase, 'passphrase', LOCAL_ORIGIN, deps.ops)
      toClear.passphrase = r.clearStored
      if (r.failed) {
        markOpenFailure()
        passphraseStatus = null
      } else passphraseStatus = r.status
    } else {
      passphraseStatus = await safeVaultStatus(PASSPHRASE_REF, deps.ops)
      if (passphraseStatus?.broken) markOpenFailure()
    }

    // 迁移 await 完成后重读最新存储，只擦除「当前值仍等于 t0 已迁移值」的字段，
    // 保留迁移窗口内并发写入的 url/auto 等新配置（F-05），并让返回状态基于最新 url 来源判定。
    const needsWrite = toClear.password || toClear.headers || toClear.passphrase
    const latestRaw = needsWrite ? await getSetting<Partial<WebdavConfig> | null>('webdav:config', null) : raw
    if (needsWrite) {
      const latest = normalizeConfig(latestRaw)
      const storedNext = stripTransient(latest)
      let changed = false
      if (toClear.password && latestRaw?.password === raw?.password) {
        storedNext.password = ''
        changed = true
      }
      if (toClear.headers && latestRaw?.headers === raw?.headers) {
        storedNext.headers = undefined
        changed = true
      }
      if (toClear.passphrase && latestRaw?.passphrase === raw?.passphrase) {
        storedNext.passphrase = undefined
        changed = true
      }
      if (changed) {
        await setSetting('webdav:config', storedNext)
        effectiveRaw = storedNext
      } else {
        effectiveRaw = latestRaw ?? raw
      }
    } else {
      effectiveRaw = raw
    }
    Object.assign(cfg, normalizeConfig(effectiveRaw as Partial<WebdavConfig>))
    origin = originOfUrl(cfg.url)

    // 密码、自定义头与同步口令只暴露「是否已保存」；明文永不经此函数回到组件/请求
    cfg.password = ''
    cfg.hasPassword = vaultStatusMatches(passwordStatus, origin, 'basic')
    cfg.hasHeaders = vaultStatusMatches(headersStatus, origin, 'headers')
    cfg.headers = cfg.hasHeaders ? '' : undefined
    cfg.passphrase = ''
    cfg.hasPassphrase = vaultStatusMatches(passphraseStatus, LOCAL_ORIGIN, 'passphrase')
  } else {
    // 浏览器 / 非 Windows：保持原有明文降级路径（password / headers / passphrase）
    cfg.password = await openFromStorage(cfg.password)
    if (cfg.headers) cfg.headers = await openFromStorage(cfg.headers)
    if (cfg.passphrase) cfg.passphrase = await openFromStorage(cfg.passphrase)
    cfg.hasPassword = !!cfg.password
    cfg.hasHeaders = !!cfg.headers
    cfg.hasPassphrase = !!(cfg.passphrase ?? '').trim()
  }
  cachedConfig = { cfg, sig: rawSig(effectiveRaw), opsRef: deps.ops }
  return cfg
}

export interface SaveWebdavInput extends Partial<WebdavConfig> {
  /** 仅本次保存生效：清除已保存的密码（保存后不再保留旧密文） */
  clearPassword?: boolean
  /** 仅本次保存生效：清除已保存的自定义请求头 */
  clearHeaders?: boolean
  /** 仅本次保存生效：清除已保存的同步口令 */
  clearPassphrase?: boolean
}

async function saveVaultWebdavConfig(
  next: WebdavConfig,
  clearPassword: boolean,
  clearHeaders: boolean,
  clearPassphrase: boolean,
  deps: WebdavVaultDeps,
): Promise<WebdavConfig> {
  const origin = originOfUrl(next.url)
  const [existingPassword, existingHeaders, existingPassphrase] = await Promise.all([
    safeVaultStatus(WEBDAV_PASSWORD_REF, deps.ops),
    safeVaultStatus(WEBDAV_HEADERS_REF, deps.ops),
    safeVaultStatus(PASSPHRASE_REF, deps.ops),
  ])
  const plan = planWebdavVaultSave({
    origin,
    passwordInput: next.password,
    headersInput: next.headers ?? '',
    passphraseInput: (next.passphrase ?? '').trim(),
    clearPassword,
    clearHeaders,
    clearPassphrase,
    existingPassword,
    existingHeaders,
    existingPassphrase,
  })
  if (plan.error) throw new Error(plan.error)

  if (plan.password.setValue) await deps.ops.set(WEBDAV_PASSWORD_REF, plan.password.setValue, 'basic', origin!)
  else if (plan.password.remove) await deps.ops.remove(WEBDAV_PASSWORD_REF)
  if (plan.headers.setValue) await deps.ops.set(WEBDAV_HEADERS_REF, plan.headers.setValue, 'headers', origin!)
  else if (plan.headers.remove) await deps.ops.remove(WEBDAV_HEADERS_REF)
  if (plan.passphrase.setValue) {
    await deps.ops.set(PASSPHRASE_REF, plan.passphrase.setValue, 'passphrase', LOCAL_ORIGIN)
  } else if (plan.passphrase.remove) {
    await deps.ops.remove(PASSPHRASE_REF)
  }

  const storedCfg: WebdavConfig = {
    ...stripTransient(next),
    password: '',
    headers: undefined,
    passphrase: undefined,
  }
  await setSetting('webdav:config', storedCfg)

  const result: WebdavConfig = {
    ...stripTransient(next),
    password: '',
    headers: plan.headers.has ? '' : undefined,
    hasPassword: plan.password.has,
    hasHeaders: plan.headers.has,
    passphrase: '',
    hasPassphrase: plan.passphrase.has,
  }
  cachedConfig = { cfg: result, sig: rawSig(storedCfg), opsRef: deps.ops }
  return result
}

export async function saveWebdavConfig(
  cfg: SaveWebdavInput,
  opts: SaveWebdavInput = {},
  deps: WebdavVaultDeps = defaultWebdavVaultDeps,
): Promise<WebdavConfig> {
  const prev = await getWebdavConfig(deps)
  const clearPassword = cfg.clearPassword === true || opts.clearPassword === true
  const clearHeaders = cfg.clearHeaders === true || opts.clearHeaders === true
  const clearPassphrase = cfg.clearPassphrase === true || opts.clearPassphrase === true
  const merged: Partial<WebdavConfig> = { ...prev, ...cfg }
  if (clearPassword) merged.password = ''
  if (clearHeaders) merged.headers = undefined
  if (clearPassphrase) merged.passphrase = ''
  const next = normalizeConfig(merged)
  if (deps.useVault) return saveVaultWebdavConfig(next, clearPassword, clearHeaders, clearPassphrase, deps)

  // 浏览器 / 非 Windows 桌面：保持现有行为（密码、自定义头、口令落盘前密封）
  const stored: WebdavConfig = {
    ...stripTransient(next),
    password: await sealForStorage(next.password),
    headers: next.headers ? await sealForStorage(next.headers) : undefined,
    passphrase: next.passphrase ? await sealForStorage(next.passphrase) : undefined,
  }
  await setSetting('webdav:config', stored)
  const result: WebdavConfig = {
    ...stripTransient(next),
    hasPassword: !!next.password,
    hasHeaders: !!next.headers,
    hasPassphrase: !!(next.passphrase ?? '').trim(),
  }
  cachedConfig = { cfg: result, sig: rawSig(stored), opsRef: deps.ops } // 缓存刷新为明文态，后续请求直接复用
  return result
}

/** 清除已保存的 WebDAV 密码、自定义请求头与同步口令（共享电脑/交接前清理入口） */
export function clearWebdavCredentials(deps: WebdavVaultDeps = defaultWebdavVaultDeps): Promise<WebdavConfig> {
  return saveWebdavConfig(
    { password: '', passphrase: '', headers: undefined },
    { clearPassword: true, clearHeaders: true, clearPassphrase: true },
    deps,
  )
}

export function isConfigured(cfg: WebdavConfig): boolean {
  return !!cfg.url.trim()
}

/**
 * 测试连接不持久化草稿配置（F-30）：
 * - 非 vault：直接用内存草稿参数请求，不写 settings；
 * - vault：草稿里新输入的密码/自定义头用「一次性临时 vault 条目」注册（测试后 finally 删除），
 *   不覆盖正式 webdav:password / webdav:headers 条目，也不执行 clearPassword 删除已存凭据。
 */
export async function testWebdavDraft(
  cfg: WebdavConfig & { clearPassword?: boolean; clearHeaders?: boolean },
  deps: WebdavVaultDeps = defaultWebdavVaultDeps,
) {
  if (!deps.useVault) return runWebdavTest(cfg)
  const origin = originOfUrl(cfg.url)
  const tempIds: string[] = []
  const authRefs: string[] = []
  try {
    if (origin) {
      const inputPw = cfg.password ?? ''
      if (!cfg.clearPassword && inputPw) {
        const id = `webdav:test-pw-${crypto.randomUUID()}`
        await deps.ops.set(id, inputPw, 'basic', origin)
        tempIds.push(id)
        authRefs.push(id)
      } else if (!cfg.clearPassword) {
        const existing = await safeVaultStatus(WEBDAV_PASSWORD_REF, deps.ops)
        if (vaultStatusMatches(existing, origin, 'basic')) authRefs.push(WEBDAV_PASSWORD_REF)
      }

      const inputHeaders = (cfg.headers ?? '').trim()
      if (!cfg.clearHeaders && inputHeaders) {
        const err = validateVaultHeadersInput(inputHeaders)
        if (err) throw new Error(err)
        const id = `webdav:test-hd-${crypto.randomUUID()}`
        await deps.ops.set(id, inputHeaders, 'headers', origin)
        tempIds.push(id)
        authRefs.push(id)
      } else if (!cfg.clearHeaders) {
        const existing = await safeVaultStatus(WEBDAV_HEADERS_REF, deps.ops)
        if (vaultStatusMatches(existing, origin, 'headers')) authRefs.push(WEBDAV_HEADERS_REF)
      }
    }
    return await runWebdavTest({
      ...cfg,
      password: '',
      headers: undefined,
      hasPassword: false,
      hasHeaders: false,
      transientAuthRefs: authRefs,
    })
  } finally {
    await Promise.all(tempIds.map((id) => deps.ops.remove(id).catch(() => {})))
  }
}

/* ---------------- 设备标识 ---------------- */

import { getDeviceId } from './device.ts'
export { getDeviceId, getDeviceIdSync } from './device.ts'

export function deviceName(): string {
  const ua = navigator.userAgent
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Macintosh|Mac OS/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad/.test(ua)
          ? 'iOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '未知'
  const br = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua)
      ? 'Chrome'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : '浏览器'
  return `${os} · ${br}`
}

/* ---------------- 快照 ---------------- */

export async function buildBundle(): Promise<SyncBundle> {
  // 快照时间必须在读取之前取：它同时充当「本次同步的删除保护线」。
  // 若在读取之后才取 now，读取期间新建的条目会被判成旧行，合并时误删。
  const snapshotAt = Date.now()
  const [prompts, groups, tags, sources, tombstones, projects, shots] = await Promise.all([
    db.prompts.toArray(),
    db.groups.toArray(),
    db.tags.toArray(),
    db.sources.toArray(),
    db.tombstones.toArray(),
    db.projects.toArray(),
    db.shots.toArray(),
  ])
  // Source.headers 存的是私有仓库 Token，不能随备份/同步外流到网盘或镜像文件
  const safeSources = sources.map((s) => {
    if (!s.headers) return s
    const copy = { ...s }
    delete copy.headers
    return copy
  })

  // 项目以聚合为单位同步：镜头跟着项目走，避免跨设备出现"有项目没镜头"的中间态
  const projectBundles: ProjectBundle[] = buildProjectBundles(projects, shots)

  return {
    format: 'prompt-forge-sync',
    version: 2,
    deviceId: await getDeviceId(),
    deviceName: deviceName(),
    updatedAt: snapshotAt,
    prompts,
    groups,
    tags,
    sources: safeSources,
    // 墓碑不按时间过滤：删除记录必须长期保留，否则离线超过保留期的设备会复活已删条目
    // 存储行使用复合 id + entityId，对外同步/备份包输出线格式裸 id（F-02）
    tombstones: tombstones.map(toWireTomb),
    projects: projectBundles,
  }
}
