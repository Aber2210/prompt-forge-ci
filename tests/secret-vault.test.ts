import { beforeEach, describe, expect, it } from 'vitest'
import { db, getSetting } from '../src/lib/db.ts'
import { loadProviderStoreWith, saveProviderStoreWith } from '../src/lib/providers.ts'
import { addSource, deleteSource, resolveSourceHeaders, updateSource } from '../src/lib/organize-actions.ts'
import { getWebdavConfig, invalidateWebdavConfigCache, saveWebdavConfig } from '../src/lib/sync-config.ts'
import { openFromStorage, sealForStorage, takeOpenFailure } from '../src/lib/secrets.ts'
import {
  HAS_SECRET_VAULT,
  LOCAL_ORIGIN,
  PASSPHRASE_REF,
  WEBDAV_HEADERS_REF,
  WEBDAV_PASSWORD_REF,
  createVaultOps,
  migrateVaultCredential,
  planVaultSecretSave,
  planWebdavVaultSave,
  providerTokenRef,
  sourceHeadersRef,
  supportsSecretVault,
  type VaultStatus,
} from '../src/lib/secret-vault.ts'
import { signBundleWith, verifyBundleWith, signedPayload } from '../src/lib/syncauth.ts'
import type { StudioProvider } from '../src/lib/generation.ts'

function makeFakeVault() {
  const entries = new Map<string, VaultStatus>()
  const calls: unknown[][] = []
  const ops = createVaultOps({
    async set(id, value, mode, origin) {
      calls.push(['set', id, value, mode, origin])
      const st: VaultStatus = { id, mode, origin, updatedAt: 1, broken: false }
      entries.set(id, st)
      return st
    },
    async importLegacy(id, cipherHex, mode, origin) {
      calls.push(['importLegacy', id, cipherHex, mode, origin])
      if (cipherHex === 'bad') throw new Error('decrypt failed')
      const st: VaultStatus = { id, mode, origin, updatedAt: 1, broken: false }
      entries.set(id, st)
      return st
    },
    async remove(id) {
      calls.push(['remove', id])
      entries.delete(id)
    },
    async status(id) {
      return entries.get(id) ?? null
    },
    async clear() {
      entries.clear()
    },
  })
  return { entries, calls, ops }
}

const mkProvider = (over: Partial<StudioProvider> = {}): StudioProvider => ({
  id: 'prov_1',
  name: '本地桥接',
  endpoint: 'http://127.0.0.1:8188/generate',
  timeoutMs: 120_000,
  capabilities: ['keyframe', 'clip'],
  ...over,
})

const rawJson = async (key: string) => JSON.stringify((await db.settings.get(key))?.value ?? null)

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.settings.clear()
  await db.sources.clear()
  invalidateWebdavConfigCache()
  takeOpenFailure()
})

describe('C5 跨平台凭据库判定与回退', () => {
  it('supportsSecretVault：仅 Tauri + Windows 启用，非 Windows 桌面回退明文降级', () => {
    expect(supportsSecretVault('browser', { platform: 'Win32', userAgent: 'Windows NT 10.0' })).toBe(false)
    expect(supportsSecretVault('tauri', { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' })).toBe(true)
    expect(supportsSecretVault('tauri', { platform: '', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })).toBe(
      true,
    )
    // Darwin 含子串 win，不能被误判为 Windows；macOS/Linux Tauri 不启用 DPAPI 凭据库
    expect(
      supportsSecretVault('tauri', {
        platform: 'MacIntel',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      }),
    ).toBe(false)
    expect(
      supportsSecretVault('tauri', { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }),
    ).toBe(false)
    expect(supportsSecretVault('tauri', {})).toBe(false)
  })

  it('Node/vitest（jsdom，非 Tauri）不启用 vault', () => {
    expect(HAS_SECRET_VAULT).toBe(false)
  })

  it('非 Windows 桌面回退：sealForStorage/openFromStorage 明文标记可正常往返，旧 enc:v1 失败关闭', async () => {
    const stored = await sealForStorage('p@ss-中文')
    expect(stored).toBe('plain:v1:p@ss-中文')
    expect(await openFromStorage(stored)).toBe('p@ss-中文')
    expect(await openFromStorage('legacy-plain')).toBe('legacy-plain')
    // 旧 DPAPI 密文在无解密能力环境不可解密：返回空串并登记一次性失败
    expect(await openFromStorage('enc:v1:deadbeef')).toBe('')
    expect(takeOpenFailure()).toBe(true)
  })
})

describe('B1 凭据库：保存计划与迁移', () => {
  it('口令条目 local 绑定，不受 WebDAV 主机变化影响', () => {
    const st: VaultStatus = {
      id: PASSPHRASE_REF,
      mode: 'passphrase',
      origin: LOCAL_ORIGIN,
      updatedAt: 1,
      broken: false,
    }
    const plan = planWebdavVaultSave({
      origin: 'https://new.example.com:443',
      passwordInput: '',
      headersInput: '',
      passphraseInput: '',
      clearPassword: false,
      clearHeaders: false,
      clearPassphrase: false,
      existingPassword: null,
      existingHeaders: null,
      existingPassphrase: st,
    })
    expect(plan.error).toBeUndefined()
    expect(plan.passphrase).toEqual({ setValue: '', remove: false, has: true })
    expect(
      planVaultSecretSave({ mode: 'passphrase', origin: LOCAL_ORIGIN, input: 'p', clear: false, existing: null }),
    ).toEqual({ setValue: 'p', remove: false, has: true })
    expect(
      planVaultSecretSave({ mode: 'passphrase', origin: LOCAL_ORIGIN, input: '', clear: true, existing: st }),
    ).toEqual({ setValue: '', remove: true, has: false })
  })

  it('enc:v1 经 importLegacy、plain/旧明文经 set；失败 fail-closed', async () => {
    const vault = makeFakeVault()
    const r1 = await migrateVaultCredential(
      WEBDAV_PASSWORD_REF,
      'enc:v1:deadbeef',
      'basic',
      'https://dav.example.com:443',
      vault.ops,
    )
    expect(r1).toMatchObject({ clearStored: true, failed: false })
    expect(vault.calls[0]).toEqual([
      'importLegacy',
      WEBDAV_PASSWORD_REF,
      'deadbeef',
      'basic',
      'https://dav.example.com:443',
    ])

    const r2 = await migrateVaultCredential(PASSPHRASE_REF, 'plain:v1:pass', 'passphrase', LOCAL_ORIGIN, vault.ops)
    expect(r2.clearStored).toBe(true)
    expect(vault.calls[1]).toEqual(['set', PASSPHRASE_REF, 'pass', 'passphrase', 'local'])

    const r3 = await migrateVaultCredential(
      WEBDAV_PASSWORD_REF,
      'enc:v1:bad',
      'basic',
      'https://dav.example.com:443',
      vault.ops,
    )
    expect(r3).toMatchObject({ clearStored: false, failed: true, status: null })
    expect(takeOpenFailure()).toBe(true)
  })

  it('provider/source 引用 id 稳定且符合 Rust validate_id', () => {
    const re = /^[a-z0-9:_.-]{1,64}$/
    expect(providerTokenRef('prov_1')).toMatch(re)
    expect(providerTokenRef('prov_1')).toBe(providerTokenRef('prov_1'))
    expect(providerTokenRef('prov_1')).not.toBe(providerTokenRef('prov_2'))
    expect(sourceHeadersRef('src_1')).toMatch(re)
  })
})

describe('B1 凭据库：Provider token', () => {
  it('保存只写 vault，加载只回 hasToken，清除/换端点删除旧绑定', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await saveProviderStoreWith({ version: 1, providers: [mkProvider({ token: 'tok-secret' })] }, deps)
    const ref = providerTokenRef('prov_1')
    expect(vault.entries.get(ref)).toMatchObject({ mode: 'bearer', origin: 'http://127.0.0.1:8188' })
    expect(await rawJson('studio:providers')).not.toContain('tok-secret')

    const loaded = await loadProviderStoreWith(deps)
    expect(loaded.providers[0].token).toBeUndefined()
    expect(loaded.providers[0].hasToken).toBe(true)

    await saveProviderStoreWith({ version: 1, providers: [mkProvider({ token: '', clearToken: true })] }, deps)
    expect(vault.entries.has(ref)).toBe(false)

    await saveProviderStoreWith({ version: 1, providers: [mkProvider({ token: 'tok-a' })] }, deps)
    await saveProviderStoreWith(
      { version: 1, providers: [mkProvider({ endpoint: 'https://other.example.com/generate' })] },
      deps,
    )
    expect(vault.entries.has(ref)).toBe(false)
  })

  it('迁移 enc:v1 / plain:v1 并清理旧字段，失败项保留待重试', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await db.settings.put({
      key: 'studio:providers',
      value: {
        version: 1,
        providers: [
          mkProvider({ id: 'p_enc', endpoint: 'https://api.example.com/generate', token: 'enc:v1:deadbeef' }),
          mkProvider({ id: 'p_plain', endpoint: 'https://plain.example.com/generate', token: 'plain:v1:tok' }),
          mkProvider({ id: 'p_bad', endpoint: 'https://bad.example.com/generate', token: 'enc:v1:bad' }),
        ],
      },
    })
    const loaded = await loadProviderStoreWith(deps)
    expect(
      vault.calls.some((c) => c[0] === 'importLegacy' && c[1] === providerTokenRef('p_enc') && c[2] === 'deadbeef'),
    ).toBe(true)
    expect(vault.calls.some((c) => c[0] === 'set' && c[1] === providerTokenRef('p_plain') && c[2] === 'tok')).toBe(true)
    expect(loaded.providers.every((p) => p.token === undefined)).toBe(true)
    expect(loaded.providers.find((p) => p.id === 'p_enc')?.hasToken).toBe(true)
    expect(loaded.providers.find((p) => p.id === 'p_bad')?.hasToken).toBe(false)
    const raw = await rawJson('studio:providers')
    expect(raw).toContain('enc:v1:bad')
    expect(raw).not.toContain('deadbeef')
    expect(raw).not.toContain('tok"')
    expect(takeOpenFailure()).toBe(true)
  })
})

describe('B1 凭据库：Source.headers', () => {
  it('添加/解析/更新/清除/删除均走 vault，行内不保留明文', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    const src = await addSource(
      {
        name: '私有源',
        url: 'https://raw.githubusercontent.com/a/b/main/p.json',
        headers: '{"Authorization":"Bearer t"}',
      },
      deps,
    )
    const ref = sourceHeadersRef(src.id)
    expect(vault.entries.get(ref)).toMatchObject({ mode: 'headers', origin: 'https://raw.githubusercontent.com:443' })
    expect((await db.sources.get(src.id))?.headers).toBeUndefined()
    const st = await resolveSourceHeaders((await db.sources.get(src.id))!, deps)
    expect(st).toEqual({ hasHeaders: true, authRefs: [ref], failed: false })

    await updateSource(src.id, { enabled: 0 }, deps)
    expect(vault.entries.has(ref)).toBe(true)

    await updateSource(src.id, { url: 'https://other.example.com/p.json' }, deps)
    expect(vault.entries.has(ref)).toBe(false)

    await updateSource(src.id, { headers: '{"X-New":"1"}' }, deps)
    expect(vault.entries.has(ref)).toBe(true)
    await updateSource(src.id, { clearHeaders: true }, deps)
    expect(vault.entries.has(ref)).toBe(false)

    await updateSource(src.id, { headers: '{"X-Yes":"1"}' }, deps)
    await deleteSource(src.id, false, deps)
    expect(vault.entries.has(ref)).toBe(false)
  })

  it('旧 enc:v1 迁移成功清字段，坏密文失败关闭并保留旧值', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await db.sources.put({
      id: 'src_leg1',
      name: '旧源',
      url: 'https://raw.githubusercontent.com/a/b/main/p.json',
      format: 'auto',
      kind: 'remote',
      enabled: 1,
      itemCount: 0,
      headers: 'enc:v1:deadbeef',
      createdAt: 1,
    })
    await db.sources.put({
      id: 'src_bad',
      name: '坏源',
      url: 'https://raw.githubusercontent.com/a/b/main/bad.json',
      format: 'auto',
      kind: 'remote',
      enabled: 1,
      itemCount: 0,
      headers: 'enc:v1:bad',
      createdAt: 1,
    })
    const ok = await resolveSourceHeaders((await db.sources.get('src_leg1'))!, deps)
    expect(ok.hasHeaders).toBe(true)
    expect((await db.sources.get('src_leg1'))?.headers).toBeUndefined()
    const bad = await resolveSourceHeaders((await db.sources.get('src_bad'))!, deps)
    expect(bad.failed).toBe(true)
    expect((await db.sources.get('src_bad'))?.headers).toBe('enc:v1:bad')
    expect(takeOpenFailure()).toBe(true)
  })
})

describe('B1 凭据库：同步口令与 WebDAV 配置', () => {
  it('保存/读取只回 has* 标志；口令写 local 条目且 trim；清除与换主机语义正确', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    const saved = await saveWebdavConfig(
      {
        url: 'https://dav.example.com/dav/',
        username: 'alice',
        password: 'pw-1',
        headers: '{"X-Dav":"1"}',
        passphrase: ' pass-1 ',
      },
      {},
      deps,
    )
    expect(vault.entries.get(PASSPHRASE_REF)).toMatchObject({ mode: 'passphrase', origin: 'local' })
    expect(
      vault.calls.some((c) => c[0] === 'set' && c[1] === PASSPHRASE_REF && c[2] === 'pass-1' && c[4] === 'local'),
    ).toBe(true)
    expect(saved).toMatchObject({
      password: '',
      headers: '',
      passphrase: '',
      hasPassword: true,
      hasHeaders: true,
      hasPassphrase: true,
    })
    const raw = await rawJson('webdav:config')
    expect(raw).not.toContain('pw-1')
    expect(raw).not.toContain('pass-1')

    invalidateWebdavConfigCache()
    const reread = await getWebdavConfig(deps)
    expect(reread).toMatchObject({
      password: '',
      headers: '',
      passphrase: '',
      hasPassword: true,
      hasHeaders: true,
      hasPassphrase: true,
    })

    const cleared = await saveWebdavConfig({}, { clearPassphrase: true }, deps)
    expect(vault.entries.has(PASSPHRASE_REF)).toBe(false)
    expect(cleared).toMatchObject({ hasPassphrase: false, hasPassword: true, hasHeaders: true })

    await saveWebdavConfig({ passphrase: 'pass-2' }, {}, deps)
    const moved = await saveWebdavConfig({ url: 'https://new.example.com/dav/' }, {}, deps)
    expect(vault.entries.has(WEBDAV_PASSWORD_REF)).toBe(false)
    expect(vault.entries.has(WEBDAV_HEADERS_REF)).toBe(false)
    expect(vault.entries.has(PASSPHRASE_REF)).toBe(true)
    expect(moved).toMatchObject({ hasPassword: false, hasHeaders: false, hasPassphrase: true })
  })

  it('旧配置迁移：enc:v1 密码 importLegacy，headers/passphrase 明文 set；坏密文 fail-closed 保留旧值', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await db.settings.put({
      key: 'webdav:config',
      value: {
        url: 'https://dav.example.com/dav/',
        remoteDir: 'PromptForge',
        username: 'alice',
        password: 'enc:v1:deadbeef',
        headers: 'plain:v1:{"Authorization":"Bearer h1"}',
        passphrase: 'plain:v1:legacy-pass',
        mode: 'direct',
        auto: false,
        intervalMin: 30,
        rotateBackups: true,
        keepBackups: 10,
      },
    })
    const cfg = await getWebdavConfig(deps)
    expect(
      vault.calls.some((c) => c[0] === 'importLegacy' && c[1] === WEBDAV_PASSWORD_REF && c[2] === 'deadbeef'),
    ).toBe(true)
    expect(vault.calls.some((c) => c[0] === 'set' && c[1] === PASSPHRASE_REF && c[2] === 'legacy-pass')).toBe(true)
    expect(cfg).toMatchObject({
      password: '',
      headers: '',
      passphrase: '',
      hasPassword: true,
      hasHeaders: true,
      hasPassphrase: true,
    })
    const raw = await rawJson('webdav:config')
    expect(raw).not.toContain('deadbeef')
    expect(raw).not.toContain('legacy-pass')
    expect(raw).not.toContain('Bearer h1')
  })

  it('坏密文不降级为明文且旧值保留待重试', async () => {
    const vault = makeFakeVault()
    const deps = { useVault: true, ops: vault.ops }
    await db.settings.put({
      key: 'webdav:config',
      value: {
        url: 'https://dav.example.com/dav/',
        remoteDir: 'PromptForge',
        username: 'alice',
        password: 'enc:v1:bad',
        mode: 'direct',
        auto: false,
        intervalMin: 30,
        rotateBackups: true,
        keepBackups: 10,
      },
    })
    const cfg = await getWebdavConfig(deps)
    expect(cfg.password).toBe('')
    expect(cfg.hasPassword).toBe(false)
    expect(await rawJson('webdav:config')).toContain('enc:v1:bad')
    expect(takeOpenFailure()).toBe(true)
    expect(await getSetting('webdav:config', null)).toBeTruthy()
  })
})

describe('B1 签名后端抽象', () => {
  it('signBundleWith / verifyBundleWith 通过注入后端签名验签，篡改拒绝', async () => {
    const seen: string[] = []
    const backend = {
      async signPayload(payload: string, saltB64: string) {
        seen.push(payload, saltB64)
        return 'ZmFrZS1zaWc='
      },
      async verifyPayload(payload: string, _saltB64: string, sigB64: string) {
        return payload === seen[0] && sigB64 === 'ZmFrZS1zaWc='
      },
    }
    const bundle = { format: 'prompt-forge-sync', version: 2, prompts: [{ id: 'p1', content: 'c' }] }
    const signed = await signBundleWith(bundle, backend, { salt: Uint8Array.from([0, 1, 2, 3]) })
    expect(seen[0]).toBe(signedPayload(bundle))
    expect(signed.auth).toMatchObject({ v: 1, alg: 'HMAC-SHA256', sig: 'ZmFrZS1zaWc=' })
    expect(await verifyBundleWith(signed, backend)).toBe(true)
    const tampered = structuredClone(signed)
    tampered.prompts[0].content = 'changed'
    expect(await verifyBundleWith(tampered, backend)).toBe(false)
    const throwing = {
      async signPayload(): Promise<string> {
        throw new Error('no')
      },
      async verifyPayload(): Promise<boolean> {
        throw new Error('no')
      },
    }
    expect(await verifyBundleWith(signed, throwing)).toBe(false)
  })
})
