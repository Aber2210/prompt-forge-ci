/**
 * Provider 配置存储的凭据边界断言（Node + fake-indexeddb + Dexie）。
 *
 * 覆盖 providers.ts 的存储/读取往返：
 *   - saveProviderStore 的 token 必须经过密封边界（Node 无 DPAPI → plain:v1: 标记，绝非裸明文）；
 *   - loadProviderStore 读回时还原明文 token；
 *   - 旧版 studio:provider 单条配置兼容升级；
 *   - enc:v1: 密文在无解密能力时返回空 token 并登记失败（不把密文当明文用）；
 *   - token 为空/缺失时不写多余字段。
 *
 * 用法：npm run check（自动发现）
 */
import 'fake-indexeddb/auto'
import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const { db, getSetting } = await import('../src/lib/db.ts')
const { loadProviderStore, saveProviderStore, loadProviderStoreWith, saveProviderStoreWith } =
  await import('../src/lib/providers.ts')
const { takeOpenFailure } = await import('../src/lib/secrets.ts')
const { addSource, updateSource, deleteSource, resolveSourceHeaders } = await import('../src/lib/organize-actions.ts')
const { getWebdavConfig, saveWebdavConfig, invalidateWebdavConfigCache } = await import('../src/lib/sync-config.ts')
const { createVaultOps, providerTokenRef, sourceHeadersRef, WEBDAV_PASSWORD_REF, WEBDAV_HEADERS_REF, PASSPHRASE_REF } =
  await import('../src/lib/secret-vault.ts')

await db.open()

const mkProvider = (over = {}) => ({
  id: 'prov_1',
  name: '本地桥接',
  endpoint: 'http://127.0.0.1:8188/generate',
  timeoutMs: 120_000,
  capabilities: ['keyframe', 'clip'],
  ...over,
})

async function reset() {
  await db.settings.clear()
  takeOpenFailure()
}

/* 1. 保存：token 经密封边界，不落裸明文 */
await reset()
await saveProviderStore({ version: 1, providers: [mkProvider({ token: 'tok-secret-123' })] })
const raw = await db.settings.get('studio:providers')
const storedToken = raw?.value?.providers?.[0]?.token
check('saveProviderStore：token 不落裸明文', typeof storedToken === 'string' && storedToken !== 'tok-secret-123')
check(
  'saveProviderStore：Node 无 DPAPI 时写入 plain:v1: 标记',
  storedToken === 'plain:v1:tok-secret-123',
  String(storedToken),
)

/* 2. 读取：还原明文 token 供请求使用 */
const loaded = await loadProviderStore()
check('loadProviderStore：还原明文 token', loaded.providers[0]?.token === 'tok-secret-123')

/* 3. 旧版单条配置：读取时升级为 default provider 并还原 token */
await reset()
await db.settings.put({
  key: 'studio:provider',
  value: mkProvider({ id: 'unused', token: 'plain:v1:legacy-tok' }),
})
const legacy = await loadProviderStore()
check(
  'loadProviderStore：兼容旧版 studio:provider 并解密',
  legacy.providers.length === 1 && legacy.providers[0].id === 'default' && legacy.providers[0].token === 'legacy-tok',
  JSON.stringify(legacy.providers),
)

/* 4. 密文但无解密能力：不把密文当明文，返回空 token 并登记失败 */
await reset()
await db.settings.put({
  key: 'studio:providers',
  value: { version: 1, providers: [mkProvider({ token: 'enc:v1:deadbeef' })] },
})
const encrypted = await loadProviderStore()
check('loadProviderStore：密文无解密器时不泄露密文为 token', encrypted.providers[0]?.token === undefined)
check('loadProviderStore：解密失败登记一次', takeOpenFailure() === true && takeOpenFailure() === false)

/* 5. 无 token：保存与读取都不产生多余字段 */
await reset()
await saveProviderStore({ version: 1, providers: [mkProvider()] })
const noTokenRaw = await db.settings.get('studio:providers')
check('saveProviderStore：无 token 保持 undefined', noTokenRaw?.value?.providers?.[0]?.token === undefined)
const noTokenLoaded = await loadProviderStore()
check('loadProviderStore：无 token 读回 undefined', noTokenLoaded.providers[0]?.token === undefined)

/* 6. settings 形状守卫：坏值被拒绝并删除，回退默认值 */
const badShapes = [
  ['sync:conflicts', [{ id: 1 }, 'bad'], []],
  ['sync:conflicts', { not: 'array' }, []],
  ['shortcutBindings', { 'prompt.save': 123 }, {}],
  ['shortcutBindings', ['bad'], {}],
  ['studio:providers', { providers: 'not-array' }, null],
  ['studio:providers', 'bad', null],
  ['studio:provider', ['bad'], null],
]
for (const [key, bad, fallback] of badShapes) {
  await db.settings.put({ key, value: bad })
  const got = await getSetting(key, fallback)
  const stillThere = await db.settings.get(key)
  check(
    `SETTING_GUARDS：${key} 拒绝坏值并回退`,
    JSON.stringify(got) === JSON.stringify(fallback) && stillThere === undefined,
    JSON.stringify(got),
  )
}
await db.settings.put({ key: 'sync:conflicts', value: [{ id: 'c1' }] })
check('SETTING_GUARDS：sync:conflicts 合法数组保留', (await getSetting('sync:conflicts', [])).length === 1)
await db.settings.put({ key: 'shortcutBindings', value: { 'prompt.save': ['mod+s'] } })
check(
  'SETTING_GUARDS：shortcutBindings 合法覆盖保留',
  JSON.stringify(await getSetting('shortcutBindings', {})) === JSON.stringify({ 'prompt.save': ['mod+s'] }),
)

/* ---------------- B1 阶段 2：Tauri vault 分支（可注入假后端） ---------------- */

function makeFakeVault() {
  const entries = new Map()
  const calls = []
  const ops = createVaultOps({
    async set(id, value, mode, origin) {
      calls.push(['set', id, value, mode, origin])
      const st = { id, mode, origin, updatedAt: Date.now(), broken: false }
      entries.set(id, st)
      return st
    },
    async importLegacy(id, cipherHex, mode, origin) {
      calls.push(['importLegacy', id, cipherHex, mode, origin])
      if (cipherHex === 'bad') throw new Error('legacy decrypt failed')
      const st = { id, mode, origin, updatedAt: Date.now(), broken: false }
      entries.set(id, st)
      return st
    },
    async remove(id) {
      calls.push(['remove', id])
      entries.delete(id)
    },
    async status(id) {
      const s = entries.get(id)
      return s ? { ...s } : null
    },
    async clear() {
      calls.push(['clear'])
      entries.clear()
    },
  })
  return { entries, calls, ops }
}

const rawSettingsJson = async (key) => JSON.stringify((await db.settings.get(key))?.value ?? null)

/* A. Provider token —— vault 分支 */

await reset()
{
  const vault = makeFakeVault()
  const deps = { useVault: true, ops: vault.ops }
  const prov = mkProvider({ token: 'tok-secret-123' })
  const ref = providerTokenRef(prov.id)
  await saveProviderStoreWith({ version: 1, providers: [prov] }, deps)
  check(
    'vault Provider：token 写入 vault（bearer + endpoint 来源）',
    vault.entries.has(ref) &&
      vault.calls.some(
        (c) =>
          c[0] === 'set' &&
          c[1] === ref &&
          c[2] === 'tok-secret-123' &&
          c[3] === 'bearer' &&
          c[4] === 'http://127.0.0.1:8188',
      ),
    JSON.stringify(vault.calls),
  )
  check(
    'vault Provider：IndexedDB 不落 token 明文',
    (await rawSettingsJson('studio:providers')).indexOf('tok-secret-123') === -1,
    await rawSettingsJson('studio:providers'),
  )
  const loaded = await loadProviderStoreWith(deps)
  check(
    'vault Provider：加载只给 hasToken，不回显 token',
    loaded.providers[0]?.token === undefined && loaded.providers[0]?.hasToken === true,
    JSON.stringify(loaded.providers),
  )

  // 留空保存保持原值（不重写 vault）
  vault.calls.length = 0
  await saveProviderStoreWith({ version: 1, providers: [mkProvider()] }, deps)
  check(
    'vault Provider：留空保存保持已存令牌',
    vault.entries.has(ref) && !vault.calls.some((c) => c[0] === 'set' || c[0] === 'remove'),
    JSON.stringify(vault.calls),
  )

  // 覆盖
  await saveProviderStoreWith({ version: 1, providers: [mkProvider({ token: 'tok-new' })] }, deps)
  check(
    'vault Provider：输入新令牌覆盖',
    vault.calls.some((c) => c[0] === 'set' && c[1] === ref && c[2] === 'tok-new'),
    JSON.stringify(vault.calls),
  )

  // 显式清除
  await saveProviderStoreWith({ version: 1, providers: [mkProvider({ token: '', clearToken: true })] }, deps)
  check('vault Provider：显式清除删除条目', !vault.entries.has(ref), JSON.stringify(vault.calls))
  const afterClear = await loadProviderStoreWith(deps)
  check('vault Provider：清除后 hasToken=false', afterClear.providers[0]?.hasToken === false)

  // 换 endpoint 未输入新令牌 → 删除旧绑定
  await saveProviderStoreWith({ version: 1, providers: [mkProvider({ token: 'tok-old-host' })] }, deps)
  await saveProviderStoreWith(
    { version: 1, providers: [mkProvider({ endpoint: 'https://evil.example.com/generate' })] },
    deps,
  )
  check('vault Provider：换端点不沿用旧令牌（删旧绑定）', !vault.entries.has(ref), JSON.stringify(vault.calls))

  // 删除 provider 时清理孤儿条目
  await saveProviderStoreWith(
    { version: 1, providers: [mkProvider({ id: 'keep', token: 'k' }), mkProvider({ id: 'drop', token: 'd' })] },
    deps,
  )
  await saveProviderStoreWith({ version: 1, providers: [mkProvider({ id: 'keep', token: '' })] }, deps)
  check(
    'vault Provider：移除 provider 时删除其 vault 条目',
    vault.entries.has(providerTokenRef('keep')) && !vault.entries.has(providerTokenRef('drop')),
    JSON.stringify([...vault.entries.keys()]),
  )
}

/* B. Provider token —— 旧存储迁移（enc:v1 / plain:v1 / 旧单键 / 失败 fail-closed） */

await reset()
{
  const vault = makeFakeVault()
  const deps = { useVault: true, ops: vault.ops }
  await db.settings.put({
    key: 'studio:providers',
    value: {
      version: 1,
      providers: [
        mkProvider({ id: 'p_enc', endpoint: 'https://api.example.com/generate', token: 'enc:v1:deadbeef' }),
        mkProvider({ id: 'p_plain', endpoint: 'https://plain.example.com/generate', token: 'plain:v1:tok-plain' }),
        mkProvider({ id: 'p_bad', endpoint: 'https://bad.example.com/generate', token: 'enc:v1:bad' }),
      ],
    },
  })
  takeOpenFailure()
  const loaded = await loadProviderStoreWith(deps)
  check(
    'vault Provider 迁移：enc:v1 经 importLegacy（Rust 内解封）',
    vault.calls.some(
      (c) =>
        c[0] === 'importLegacy' &&
        c[1] === providerTokenRef('p_enc') &&
        c[2] === 'deadbeef' &&
        c[3] === 'bearer' &&
        c[4] === 'https://api.example.com:443',
    ),
    JSON.stringify(vault.calls),
  )
  check(
    'vault Provider 迁移：plain:v1 经 set 去除前缀',
    vault.calls.some((c) => c[0] === 'set' && c[1] === providerTokenRef('p_plain') && c[2] === 'tok-plain'),
    JSON.stringify(vault.calls),
  )
  check(
    'vault Provider 迁移：坏密文失败关闭且登记失败',
    loaded.providers.find((p) => p.id === 'p_bad')?.token === undefined &&
      loaded.providers.find((p) => p.id === 'p_bad')?.hasToken === false &&
      takeOpenFailure() === true,
    JSON.stringify(loaded.providers),
  )
  check(
    'vault Provider 迁移：成功项旧 token 已清、失败项旧值保留待重试',
    (await rawSettingsJson('studio:providers')).includes('enc:v1:bad') === true &&
      (await rawSettingsJson('studio:providers')).includes('tok-plain') === false &&
      (await rawSettingsJson('studio:providers')).includes('deadbeef') === false,
    await rawSettingsJson('studio:providers'),
  )
  check(
    'vault Provider 迁移：成功项加载为 hasToken，且不回显明文',
    loaded.providers.find((p) => p.id === 'p_enc')?.hasToken === true &&
      loaded.providers.find((p) => p.id === 'p_plain')?.hasToken === true &&
      loaded.providers.every((p) => p.token === undefined),
  )
}

await reset()
{
  const vault = makeFakeVault()
  const deps = { useVault: true, ops: vault.ops }
  await db.settings.put({
    key: 'studio:provider',
    value: mkProvider({
      id: 'legacy-id',
      endpoint: 'https://legacy.example.com/generate',
      token: 'plain:v1:legacy-tok',
    }),
  })
  const loaded = await loadProviderStoreWith(deps)
  check(
    'vault Provider 旧单键迁移：token 迁到 default 引用并清除旧值',
    vault.calls.some(
      (c) => c[0] === 'set' && c[1] === providerTokenRef('default') && c[2] === 'legacy-tok' && c[3] === 'bearer',
    ) && (await rawSettingsJson('studio:provider')).includes('legacy-tok') === false,
    JSON.stringify(vault.calls),
  )
  check(
    'vault Provider 旧单键迁移：结果 id=default 且不回显明文',
    loaded.providers.length === 1 &&
      loaded.providers[0].id === 'default' &&
      loaded.providers[0].hasToken === true &&
      loaded.providers[0].token === undefined,
    JSON.stringify(loaded.providers),
  )
}

await reset()
{
  const vault = makeFakeVault()
  const deps = { useVault: true, ops: vault.ops }
  vault.entries.set(providerTokenRef('p_broken'), {
    id: providerTokenRef('p_broken'),
    mode: 'bearer',
    origin: 'https://api.example.com:443',
    updatedAt: 1,
    broken: true,
  })
  await db.settings.put({
    key: 'studio:providers',
    value: { version: 1, providers: [mkProvider({ id: 'p_broken', endpoint: 'https://api.example.com/generate' })] },
  })
  takeOpenFailure()
  const loaded = await loadProviderStoreWith(deps)
  check(
    'vault Provider：损坏条目 hasToken=false 并登记失败',
    loaded.providers[0]?.hasToken === false && takeOpenFailure() === true,
    JSON.stringify(loaded.providers),
  )
}

/* C. Source.headers —— vault 分支 / 迁移 / 清理 */

await reset()
{
  const vault = makeFakeVault()
  const deps = { useVault: true, ops: vault.ops }
  const src = await addSource(
    {
      name: '私有源',
      url: 'https://raw.githubusercontent.com/a/b/main/prompts.json',
      headers: '{"Authorization":"Bearer src-tok"}',
    },
    deps,
  )
  const ref = sourceHeadersRef(src.id)
  check(
    'vault Source：headers 写入 vault（headers + 规范化 URL 来源）',
    vault.entries.has(ref) &&
      vault.calls.some(
        (c) =>
          c[0] === 'set' &&
          c[1] === ref &&
          c[2] === '{"Authorization":"Bearer src-tok"}' &&
          c[3] === 'headers' &&
          c[4] === 'https://raw.githubusercontent.com:443',
      ),
    JSON.stringify(vault.calls),
  )
  const rawRow = await db.sources.get(src.id)
  check('vault Source：IndexedDB 行不含 headers 明文', rawRow?.headers === undefined)
  const st = await resolveSourceHeaders(rawRow, deps)
  check(
    'vault Source：resolveSourceHeaders 返回 authRefs（无明文）',
    st.hasHeaders === true && st.failed === false && st.authRefs.length === 1 && st.authRefs[0] === ref,
    JSON.stringify(st),
  )
  // 仅切换启用状态不动 headers
  vault.calls.length = 0
  await updateSource(src.id, { enabled: 0 }, deps)
  check(
    'vault Source：非 headers 更新不写 vault、不丢条目',
    vault.entries.has(ref) && vault.calls.length === 0 && (await db.sources.get(src.id))?.headers === undefined,
    JSON.stringify(vault.calls),
  )
  // 覆盖
  await updateSource(src.id, { headers: '{"X-New":"1"}' }, deps)
  check(
    'vault Source：输入新 headers 覆盖',
    vault.calls.some(
      (c) =>
        c[0] === 'set' && c[1] === ref && c[2] === '{"X-New":"1"}' && c[4] === 'https://raw.githubusercontent.com:443',
    ),
    JSON.stringify(vault.calls),
  )
  // 换 URL 未输入新 headers → 删除旧绑定
  await updateSource(src.id, { url: 'https://other.example.com/p.json' }, deps)
  check('vault Source：更换链接后旧 headers 绑定被删除', !vault.entries.has(ref), JSON.stringify(vault.calls))
  // 清空
  await addSource({ name: '待删除', url: 'https://x.example.com/a.json', headers: '{"X":"y"}' }, deps)
  const s2 = await db.sources.where('name').equals('待删除').first()
  const ref2 = sourceHeadersRef(s2.id)
  await updateSource(s2.id, { headers: '', clearHeaders: true }, deps)
  check('vault Source：显式清除删除条目', !vault.entries.has(ref2), JSON.stringify(vault.calls))
  await addSource({ name: '删除源', url: 'https://y.example.com/a.json', headers: '{"Z":"w"}' }, deps)
  const s3 = await db.sources.where('name').equals('删除源').first()
  const ref3 = sourceHeadersRef(s3.id)
  await deleteSource(s3.id, false, deps)
  check('vault Source：删除源清理其 vault 条目', !vault.entries.has(ref3), JSON.stringify(vault.calls))
}

await reset()
{
  const vault = makeFakeVault()
  const deps = { useVault: true, ops: vault.ops }
  await db.sources.put({
    id: 'src_leg1',
    name: '旧源',
    url: 'https://raw.githubusercontent.com/a/b/main/prompts.json',
    format: 'auto',
    kind: 'remote',
    enabled: 1,
    itemCount: 0,
    headers: 'enc:v1:deadbeef',
    createdAt: 1,
  })
  await db.sources.put({
    id: 'src_leg_bad',
    name: '坏源',
    url: 'https://raw.githubusercontent.com/a/b/main/bad.json',
    format: 'auto',
    kind: 'remote',
    enabled: 1,
    itemCount: 0,
    headers: 'enc:v1:bad',
    createdAt: 1,
  })
  const okState = await resolveSourceHeaders(await db.sources.get('src_leg1'), deps)
  check(
    'vault Source 迁移：enc:v1 走 importLegacy 且旧字段清空',
    okState.hasHeaders === true &&
      okState.failed === false &&
      vault.calls.some(
        (c) =>
          c[0] === 'importLegacy' &&
          c[1] === sourceHeadersRef('src_leg1') &&
          c[2] === 'deadbeef' &&
          c[3] === 'headers' &&
          c[4] === 'https://raw.githubusercontent.com:443',
      ) &&
      (await db.sources.get('src_leg1'))?.headers === undefined,
    JSON.stringify(vault.calls),
  )
  takeOpenFailure()
  const badState = await resolveSourceHeaders(await db.sources.get('src_leg_bad'), deps)
  check(
    'vault Source 迁移：坏密文 fail-closed（failed=true 且保留旧值）',
    badState.failed === true &&
      badState.hasHeaders === false &&
      (await db.sources.get('src_leg_bad'))?.headers === 'enc:v1:bad' &&
      takeOpenFailure() === true,
    JSON.stringify(badState),
  )
}

/* D. 同步口令 passphrase + WebDAV 配置 —— vault 分支 */

await reset()
invalidateWebdavConfigCache()
{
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
  check(
    'vault WebDAV：password/headers/passphrase 分别写入（口令 local 绑定、trim）',
    vault.calls.some(
      (c) =>
        c[0] === 'set' &&
        c[1] === WEBDAV_PASSWORD_REF &&
        c[2] === 'pw-1' &&
        c[3] === 'basic' &&
        c[4] === 'https://dav.example.com:443',
    ) &&
      vault.calls.some(
        (c) =>
          c[0] === 'set' && c[1] === WEBDAV_HEADERS_REF && c[3] === 'headers' && c[4] === 'https://dav.example.com:443',
      ) &&
      vault.calls.some(
        (c) =>
          c[0] === 'set' && c[1] === PASSPHRASE_REF && c[2] === 'pass-1' && c[3] === 'passphrase' && c[4] === 'local',
      ),
    JSON.stringify(vault.calls),
  )
  check(
    'vault WebDAV：返回与落盘均不含明文（仅 has* 标志）',
    saved.password === '' &&
      saved.headers === '' &&
      saved.passphrase === '' &&
      saved.hasPassword === true &&
      saved.hasHeaders === true &&
      saved.hasPassphrase === true &&
      (await rawSettingsJson('webdav:config')).indexOf('pw-1') === -1 &&
      (await rawSettingsJson('webdav:config')).indexOf('pass-1') === -1,
    await rawSettingsJson('webdav:config'),
  )

  invalidateWebdavConfigCache()
  const reread = await getWebdavConfig(deps)
  check(
    'vault WebDAV：重新读取仍只给 has* 标志',
    reread.password === '' &&
      reread.headers === '' &&
      reread.passphrase === '' &&
      reread.hasPassword === true &&
      reread.hasHeaders === true &&
      reread.hasPassphrase === true,
    JSON.stringify(reread),
  )

  // 留空保存保持三条凭据
  vault.calls.length = 0
  const kept = await saveWebdavConfig({ remoteDir: 'Changed' }, {}, deps)
  check(
    'vault WebDAV：留空保存保持三条凭据不重写',
    kept.hasPassword &&
      kept.hasHeaders &&
      kept.hasPassphrase &&
      !vault.calls.some((c) => c[0] === 'set' || c[0] === 'remove') &&
      vault.entries.size === 3,
    JSON.stringify(vault.calls),
  )

  // 显式清除口令（其余保留）
  const cleared = await saveWebdavConfig({}, { clearPassphrase: true }, deps)
  check(
    'vault WebDAV：显式清除口令删除条目且其余保留',
    !vault.entries.has(PASSPHRASE_REF) &&
      cleared.hasPassphrase === false &&
      cleared.hasPassword === true &&
      cleared.hasHeaders === true,
    JSON.stringify(vault.calls),
  )

  // 重新设置口令后换 WebDAV 主机：口令（local）保留，密码/头随旧主机删除
  await saveWebdavConfig({ passphrase: 'pass-2' }, {}, deps)
  const moved = await saveWebdavConfig({ url: 'https://new.example.com/dav/' }, {}, deps)
  check(
    'vault WebDAV：换主机删除 password/headers 旧绑定，口令（不绑定主机）保留',
    !vault.entries.has(WEBDAV_PASSWORD_REF) &&
      !vault.entries.has(WEBDAV_HEADERS_REF) &&
      vault.entries.has(PASSPHRASE_REF) &&
      moved.hasPassword === false &&
      moved.hasHeaders === false &&
      moved.hasPassphrase === true,
    JSON.stringify(moved),
  )
}

await reset()
invalidateWebdavConfigCache()
{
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
      proxyUrl: 'http://127.0.0.1:8787',
      auto: false,
      intervalMin: 30,
      rotateBackups: true,
      keepBackups: 10,
    },
  })
  const cfg = await getWebdavConfig(deps)
  check(
    'vault WebDAV 迁移：密码 enc:v1→importLegacy，headers/passphrase 明文→set',
    vault.calls.some(
      (c) =>
        c[0] === 'importLegacy' &&
        c[1] === WEBDAV_PASSWORD_REF &&
        c[2] === 'deadbeef' &&
        c[3] === 'basic' &&
        c[4] === 'https://dav.example.com:443',
    ) &&
      vault.calls.some(
        (c) =>
          c[0] === 'set' &&
          c[1] === WEBDAV_HEADERS_REF &&
          c[2] === '{"Authorization":"Bearer h1"}' &&
          c[3] === 'headers',
      ) &&
      vault.calls.some(
        (c) =>
          c[0] === 'set' &&
          c[1] === PASSPHRASE_REF &&
          c[2] === 'legacy-pass' &&
          c[3] === 'passphrase' &&
          c[4] === 'local',
      ),
    JSON.stringify(vault.calls),
  )
  const rawText = await rawSettingsJson('webdav:config')
  check(
    'vault WebDAV 迁移：旧密文/明文已从 IndexedDB 清除，结果全部 has* 为 true 且不回显',
    !rawText.includes('deadbeef') &&
      !rawText.includes('legacy-pass') &&
      !rawText.includes('Bearer h1') &&
      cfg.password === '' &&
      cfg.headers === '' &&
      cfg.passphrase === '' &&
      cfg.hasPassword === true &&
      cfg.hasHeaders === true &&
      cfg.hasPassphrase === true,
    rawText,
  )
}

await reset()
invalidateWebdavConfigCache()
{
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
  takeOpenFailure()
  const cfg = await getWebdavConfig(deps)
  check(
    'vault WebDAV 迁移：坏密文 fail-closed（不当作明文返回、保留旧值待重试、登记失败）',
    cfg.password === '' &&
      cfg.hasPassword === false &&
      (await rawSettingsJson('webdav:config')).includes('enc:v1:bad') === true &&
      takeOpenFailure() === true,
    JSON.stringify(cfg),
  )
}

await reset()
invalidateWebdavConfigCache()
{
  const vault = makeFakeVault()
  const deps = { useVault: true, ops: vault.ops }
  vault.entries.set(PASSPHRASE_REF, {
    id: PASSPHRASE_REF,
    mode: 'passphrase',
    origin: 'local',
    updatedAt: 1,
    broken: true,
  })
  const cfg = await getWebdavConfig(deps)
  check(
    'vault WebDAV：损坏口令条目 hasPassphrase=false 并登记失败',
    cfg.hasPassphrase === false && cfg.passphrase === '' && takeOpenFailure() === true,
    JSON.stringify(cfg),
  )
}

invalidateWebdavConfigCache()

await db.close()
summary()
