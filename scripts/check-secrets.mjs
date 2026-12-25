/**
 * 凭据密封断言（M-5）：seal/open 的纯逻辑不必开 Tauri——
 * 加解密函数作为参数注入，这里全部用桩函数验证边界行为。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ENC_PREFIX,
  PLAIN_PREFIX,
  parseSealed,
  sealValue,
  sealForStorage,
  openFromStorage,
  takeOpenFailure,
  takeSealFailure,
  isPlainAtRest,
  markOpenFailure,
} from '../src/lib/secrets.ts'
import {
  HAS_SECRET_VAULT,
  LOCAL_ORIGIN,
  PASSPHRASE_REF,
  WEBDAV_HEADERS_REF,
  WEBDAV_PASSWORD_REF,
  createVaultOps,
  migrateVaultCredential,
  originOfUrl,
  planVaultSecretSave,
  planWebdavVaultSave,
  providerTokenRef,
  sourceHeadersRef,
  supportsSecretVault,
  vaultStatusMatches,
} from '../src/lib/secret-vault.ts'
import { normalizeConfig, planWebdavAuth } from '../src/lib/webdav.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

// 以 assert 风格写用例：抛错 = 失败；断言体保持不动
const ok = async (name, fn) => {
  try {
    await fn()
    check(name, true)
  } catch (e) {
    check(name, false, e.message)
  }
}

console.log('\n凭据密封断言')

await ok('parseSealed：密文识别', () => {
  const r = parseSealed(ENC_PREFIX + 'abcd')
  assert.equal(r.sealed, true)
  assert.equal(r.payload, 'abcd')
})

await ok('parseSealed：明文原样', () => {
  const r = parseSealed('plain-password')
  assert.equal(r.sealed, false)
  assert.equal(r.payload, 'plain-password')
})

await ok('sealValue：加前缀', () => {
  assert.equal(sealValue('ff00'), ENC_PREFIX + 'ff00')
})

await ok('sealForStorage：有加密器时输出密文', async () => {
  const out = await sealForStorage('p@ss', async (p) => `enc(${p})`)
  assert.equal(out, ENC_PREFIX + 'enc(p@ss)')
})

await ok('sealForStorage：空串直接返回', async () => {
  assert.equal(await sealForStorage('', async () => 'x'), '')
})

await ok('sealForStorage：无加密器降级为标记明文', async () => {
  assert.equal(await sealForStorage('p@ss', null), PLAIN_PREFIX + 'p@ss')
})

await ok('sealForStorage：加密抛错降级为标记明文并登记', async () => {
  takeSealFailure()
  const out = await sealForStorage('p@ss', async () => {
    throw new Error('no dpapi')
  })
  assert.equal(out, PLAIN_PREFIX + 'p@ss')
  assert.equal(takeSealFailure(), true)
  assert.equal(takeSealFailure(), false)
})

await ok('isPlainAtRest：识别明文标记', () => {
  assert.equal(isPlainAtRest(PLAIN_PREFIX + 'x'), true)
  assert.equal(isPlainAtRest(ENC_PREFIX + 'x'), false)
  assert.equal(isPlainAtRest('legacy'), false)
})

await ok('openFromStorage：密文解出明文', async () => {
  const out = await openFromStorage(ENC_PREFIX + 'deadbeef', async (c) => `plain(${c})`)
  assert.equal(out, 'plain(deadbeef)')
})

await ok('openFromStorage：标记明文剥前缀', async () => {
  assert.equal(await openFromStorage(PLAIN_PREFIX + 'pw', async () => 'x'), 'pw')
})

await ok('openFromStorage：明文（旧数据）原样', async () => {
  assert.equal(await openFromStorage('legacy-plain', async () => 'x'), 'legacy-plain')
})

await ok('openFromStorage：解密失败返回空串并登记', async () => {
  assert.equal(takeOpenFailure(), false) // 先清干净
  const out = await openFromStorage(ENC_PREFIX + 'bad', async () => {
    throw new Error('foreign device')
  })
  assert.equal(out, '')
  assert.equal(takeOpenFailure(), true)
  assert.equal(takeOpenFailure(), false) // 一次性：取走即复位
})

await ok('openFromStorage：密文但无解密器也登记失败', async () => {
  const out = await openFromStorage(ENC_PREFIX + 'aa', null)
  assert.equal(out, '')
  assert.equal(takeOpenFailure(), true)
  takeOpenFailure()
})

await ok('seal/open 往返一致', async () => {
  const sealed = await sealForStorage('网盘应用密码', async (p) => Buffer.from(p).toString('hex'))
  const back = await openFromStorage(sealed, async (c) => Buffer.from(c, 'hex').toString())
  assert.equal(back, '网盘应用密码')
})

await ok('markOpenFailure：登记一次失败提示', () => {
  takeOpenFailure()
  markOpenFailure()
  assert.equal(takeOpenFailure(), true)
  assert.equal(takeOpenFailure(), false)
})

/* ---------------- B1：WebDAV 安全凭据库（Tauri + Windows 分支模拟） ---------------- */

console.log('\nWebDAV 凭据库（B1）')

await ok('Node/非 Tauri 环境不启用安全凭据库', () => {
  assert.equal(HAS_SECRET_VAULT, false)
})

await ok('supportsSecretVault：仅 Tauri + Windows 启用（macOS/Linux 桌面保持明文降级）', () => {
  assert.equal(supportsSecretVault('browser', { platform: 'Win32', userAgent: 'Windows NT 10.0' }), false)
  assert.equal(supportsSecretVault('tauri', { platform: 'Win32', userAgent: 'Windows NT 10.0' }), true)
  assert.equal(
    supportsSecretVault('tauri', { platform: '', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }),
    true,
  )
  // Darwin 含子串 win，不得误判为 Windows
  assert.equal(supportsSecretVault('tauri', { platform: 'MacIntel', userAgent: 'Macintosh; Intel Mac OS X' }), false)
  assert.equal(supportsSecretVault('tauri', { platform: 'Linux x86_64', userAgent: 'X11; Linux x86_64' }), false)
  assert.equal(supportsSecretVault('tauri', {}), false)
})

await ok('originOfUrl：按 Rust SecretBinding 规则归一（大小写/尾点/默认端口/无协议）', () => {
  assert.equal(originOfUrl('https://DAV.Example.COM./dav/'), 'https://dav.example.com:443')
  assert.equal(originOfUrl('http://192.168.1.10:5006/dav/'), 'http://192.168.1.10:5006')
  assert.equal(originOfUrl('https://dav.example.com:443/'), 'https://dav.example.com:443')
  assert.equal(originOfUrl('https://dav.example.com:8443/dav'), 'https://dav.example.com:8443')
  assert.equal(originOfUrl('dav.example.com/dav'), 'https://dav.example.com:443')
  assert.equal(originOfUrl('https://[::1]:5006/'), 'https://[::1]:5006')
  assert.equal(originOfUrl(''), null)
  assert.equal(originOfUrl('ftp://dav.example.com/'), null)
})

await ok('vaultStatusMatches：来源/类型/损坏三维校验', () => {
  const st = {
    id: WEBDAV_PASSWORD_REF,
    mode: 'basic',
    origin: 'https://dav.example.com:443',
    updatedAt: 1,
    broken: false,
  }
  assert.equal(vaultStatusMatches(st, 'https://dav.example.com:443', 'basic'), true)
  assert.equal(vaultStatusMatches(st, 'https://dav.example.com:443', 'headers'), false)
  assert.equal(vaultStatusMatches(st, 'https://evil.example.com:443', 'basic'), false)
  assert.equal(vaultStatusMatches({ ...st, broken: true }, 'https://dav.example.com:443', 'basic'), false)
  assert.equal(vaultStatusMatches(null, 'https://dav.example.com:443', 'basic'), false)
  assert.equal(vaultStatusMatches(st, null, 'basic'), false)
})

{
  const origin = 'https://dav.example.com:443'
  const matching = (id, mode) => ({ id, mode, origin, updatedAt: 1, broken: false })
  const other = (id, mode) => ({ id, mode, origin: 'https://old.example.com:443', updatedAt: 1, broken: false })

  const keep = planWebdavVaultSave({
    origin,
    passwordInput: '',
    headersInput: '',
    clearPassword: false,
    clearHeaders: false,
    existingPassword: matching(WEBDAV_PASSWORD_REF, 'basic'),
    existingHeaders: matching(WEBDAV_HEADERS_REF, 'headers'),
  })
  check(
    '保存计划：输入留空且已有匹配条目 → 保持不重写',
    !keep.error &&
      keep.password.setValue === '' &&
      !keep.password.remove &&
      keep.password.has &&
      keep.headers.has &&
      !keep.headers.remove,
    JSON.stringify(keep),
  )

  const replace = planWebdavVaultSave({
    origin,
    passwordInput: 'new-password',
    headersInput: '{"Authorization":"Bearer x"}',
    clearPassword: false,
    clearHeaders: false,
    existingPassword: matching(WEBDAV_PASSWORD_REF, 'basic'),
    existingHeaders: null,
  })
  check(
    '保存计划：输入新值 → 覆盖写入',
    !replace.error &&
      replace.password.setValue === 'new-password' &&
      replace.password.has &&
      replace.headers.setValue === '{"Authorization":"Bearer x"}' &&
      replace.headers.has,
    JSON.stringify(replace),
  )

  const cleared = planWebdavVaultSave({
    origin,
    passwordInput: '',
    headersInput: '',
    clearPassword: true,
    clearHeaders: true,
    existingPassword: matching(WEBDAV_PASSWORD_REF, 'basic'),
    existingHeaders: matching(WEBDAV_HEADERS_REF, 'headers'),
  })
  check(
    '保存计划：显式清除 → 删除条目且 has=false',
    !cleared.error &&
      cleared.password.remove &&
      !cleared.password.has &&
      cleared.headers.remove &&
      !cleared.headers.has,
    JSON.stringify(cleared),
  )

  const moved = planWebdavVaultSave({
    origin: 'https://new.example.com:443',
    passwordInput: '',
    headersInput: '',
    clearPassword: false,
    clearHeaders: false,
    existingPassword: other(WEBDAV_PASSWORD_REF, 'basic'),
    existingHeaders: matching(WEBDAV_HEADERS_REF, 'headers'),
  })
  check(
    '保存计划：换主机但未输入新值 → 删除旧绑定、不沿用旧凭据',
    !moved.error && moved.password.remove && !moved.password.has && moved.headers.remove && !moved.headers.has,
    JSON.stringify(moved),
  )

  const noOrigin = planWebdavVaultSave({
    origin: null,
    passwordInput: 'pw',
    headersInput: '',
    clearPassword: false,
    clearHeaders: false,
    existingPassword: null,
    existingHeaders: null,
  })
  check('保存计划：无合法地址写入新密码 → 报错且不写', !!noOrigin.error)

  const badHeaders = planWebdavVaultSave({
    origin,
    passwordInput: 'pw',
    headersInput: '{"Bad Header":"x"}',
    clearPassword: false,
    clearHeaders: false,
    existingPassword: null,
    existingHeaders: null,
  })
  check('保存计划：非法自定义头 → 报错（不先写密码）', !!badHeaders.error)
}

await ok('planWebdavAuth：浏览器分支构造 Basic + 自定义头', () => {
  const cfg = normalizeConfig({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'p@ss',
    headers: '{"X-Test":"1"}',
  })
  const plan = planWebdavAuth(cfg, false)
  const expected = 'Basic ' + Buffer.from('alice:p@ss', 'utf8').toString('base64')
  assert.equal(plan.headers.Authorization, expected)
  assert.equal(plan.headers['X-Test'], '1')
  assert.deepEqual(plan.authRefs, [])
})

await ok('planWebdavAuth：Tauri vault 分支不带 Authorization/自定义头，只传引用', () => {
  const cfg = normalizeConfig({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: '不应出现',
    headers: '{"Authorization":"Bearer leaked"}',
    hasPassword: true,
    hasHeaders: true,
  })
  const plan = planWebdavAuth(cfg, true)
  assert.deepEqual(plan.headers, {})
  assert.deepEqual(plan.authRefs, [WEBDAV_PASSWORD_REF, WEBDAV_HEADERS_REF])
  assert.equal(plan.authUsername, 'alice')
  // 只有用户名没有已保存密码 → 不应拼出 Basic user:
  const noPass = planWebdavAuth(normalizeConfig({ url: 'https://dav.example.com/', username: 'alice' }), true)
  assert.deepEqual(noPass.headers, {})
  assert.deepEqual(noPass.authRefs, [])
})

await ok('vaultOps：可注入假后端验证 set/import/delete/status/clear 参数透传', async () => {
  const calls = []
  const status = {
    id: WEBDAV_PASSWORD_REF,
    mode: 'basic',
    origin: 'https://dav.example.com:443',
    updatedAt: 1,
    broken: false,
  }
  const ops = createVaultOps({
    async set(id, value, mode, origin) {
      calls.push(['set', id, value, mode, origin])
      return status
    },
    async importLegacy(id, cipherHex, mode, origin) {
      calls.push(['importLegacy', id, cipherHex, mode, origin])
      return status
    },
    async remove(id) {
      calls.push(['remove', id])
    },
    async status(id) {
      calls.push(['status', id])
      return status
    },
    async clear() {
      calls.push(['clear'])
    },
  })
  assert.equal(await ops.set('webdav:password', 'pw', 'basic', 'https://dav.example.com:443'), status)
  assert.equal(await ops.importLegacy('webdav:password', 'enc', 'basic', 'https://dav.example.com:443'), status)
  assert.equal(await ops.status('webdav:password'), status)
  await ops.remove('webdav:password')
  await ops.clear()
  assert.deepEqual(calls, [
    ['set', 'webdav:password', 'pw', 'basic', 'https://dav.example.com:443'],
    ['importLegacy', 'webdav:password', 'enc', 'basic', 'https://dav.example.com:443'],
    ['status', 'webdav:password'],
    ['remove', 'webdav:password'],
    ['clear'],
  ])
})

/* ---------------- B1 阶段 2：通用条目计划 / 迁移 / 引用 id / 残留命令扫描 ---------------- */

console.log('\n凭据库通用规则（B1 阶段 2）')

function makeFakeVault(initial = {}) {
  const entries = new Map(Object.entries(initial))
  const calls = []
  const ops = createVaultOps({
    async set(id, value, mode, origin) {
      calls.push(['set', id, value, mode, origin])
      const st = { id, mode, origin, updatedAt: 1, broken: false }
      entries.set(id, st)
      return st
    },
    async importLegacy(id, cipherHex, mode, origin) {
      calls.push(['importLegacy', id, cipherHex, mode, origin])
      if (cipherHex === 'bad') throw new Error('decrypt failed')
      const st = { id, mode, origin, updatedAt: 1, broken: false }
      entries.set(id, st)
      return st
    },
    async remove(id) {
      calls.push(['remove', id])
      entries.delete(id)
    },
    async status(id) {
      calls.push(['status', id])
      return entries.get(id) ?? null
    },
    async clear() {
      calls.push(['clear'])
      entries.clear()
    },
  })
  return { entries, calls, ops }
}

await ok('planVaultSecretSave：bearer/headers 按来源保持/覆盖/清除/换主机', () => {
  const origin = 'https://api.example.com:443'
  const st = { id: 'provider:token:x', mode: 'bearer', origin, updatedAt: 1, broken: false }
  const keep = planVaultSecretSave({ mode: 'bearer', origin, input: '', clear: false, existing: st })
  assert.deepEqual(keep, { setValue: '', remove: false, has: true })
  const replace = planVaultSecretSave({ mode: 'bearer', origin, input: 'tok-new', clear: false, existing: st })
  assert.deepEqual(replace, { setValue: 'tok-new', remove: false, has: true })
  const clear = planVaultSecretSave({ mode: 'bearer', origin, input: '', clear: true, existing: st })
  assert.deepEqual(clear, { setValue: '', remove: true, has: false })
  const moved = planVaultSecretSave({
    mode: 'bearer',
    origin: 'https://new.example.com:443',
    input: '',
    clear: false,
    existing: st,
  })
  assert.deepEqual(moved, { setValue: '', remove: true, has: false })
  const wrongMode = planVaultSecretSave({ mode: 'headers', origin, input: '', clear: false, existing: st })
  assert.deepEqual(wrongMode, { setValue: '', remove: true, has: false })
  const broken = planVaultSecretSave({
    mode: 'bearer',
    origin,
    input: '',
    clear: false,
    existing: { ...st, broken: true },
  })
  assert.deepEqual(broken, { setValue: '', remove: true, has: false })
  const noOrigin = planVaultSecretSave({ mode: 'bearer', origin: null, input: '', clear: false, existing: st })
  assert.deepEqual(noOrigin, { setValue: '', remove: false, has: false })
})

await ok('planVaultSecretSave：同步口令使用 local 绑定，不受 WebDAV 主机变化影响', () => {
  const st = { id: PASSPHRASE_REF, mode: 'passphrase', origin: LOCAL_ORIGIN, updatedAt: 1, broken: false }
  const keep = planVaultSecretSave({
    mode: 'passphrase',
    origin: LOCAL_ORIGIN,
    input: '',
    clear: false,
    existing: st,
  })
  assert.deepEqual(keep, { setValue: '', remove: false, has: true })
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
  assert.equal(plan.error, undefined)
  assert.deepEqual(plan.passphrase, { setValue: '', remove: false, has: true })
  const cleared = planWebdavVaultSave({
    origin: 'https://new.example.com:443',
    passwordInput: '',
    headersInput: '',
    passphraseInput: '',
    clearPassword: false,
    clearHeaders: false,
    clearPassphrase: true,
    existingPassword: null,
    existingHeaders: null,
    existingPassphrase: st,
  })
  assert.deepEqual(cleared.passphrase, { setValue: '', remove: true, has: false })
  const replaced = planWebdavVaultSave({
    origin: null,
    passwordInput: '',
    headersInput: '',
    passphraseInput: 'new-pass',
    clearPassword: false,
    clearHeaders: false,
    clearPassphrase: false,
    existingPassword: null,
    existingHeaders: null,
    existingPassphrase: null,
  })
  assert.equal(replaced.error, undefined)
  assert.deepEqual(replaced.passphrase, { setValue: 'new-pass', remove: false, has: true })
  // 某条口令条目损坏：留空保存会移除旧不可用条目并 has=false
  const reset = planWebdavVaultSave({
    origin: null,
    passwordInput: '',
    headersInput: '',
    passphraseInput: '',
    clearPassword: false,
    clearHeaders: false,
    clearPassphrase: false,
    existingPassword: null,
    existingHeaders: null,
    existingPassphrase: { ...st, broken: true },
  })
  assert.deepEqual(reset.passphrase, { setValue: '', remove: true, has: false })
})

await ok('migrateVaultCredential：enc:v1 → importLegacy（明文不出 Rust），plain:v1 / 旧明文 → set', async () => {
  const origin = 'https://dav.example.com:443'
  const encVault = makeFakeVault()
  const r1 = await migrateVaultCredential(WEBDAV_PASSWORD_REF, ENC_PREFIX + 'deadbeef', 'basic', origin, encVault.ops)
  assert.equal(r1.clearStored, true)
  assert.equal(r1.failed, false)
  assert.deepEqual(encVault.calls[0], ['importLegacy', WEBDAV_PASSWORD_REF, 'deadbeef', 'basic', origin])

  const plainVault = makeFakeVault()
  const r2 = await migrateVaultCredential(WEBDAV_PASSWORD_REF, PLAIN_PREFIX + 'p@ss', 'basic', origin, plainVault.ops)
  assert.equal(r2.clearStored, true)
  assert.deepEqual(plainVault.calls[0], ['set', WEBDAV_PASSWORD_REF, 'p@ss', 'basic', origin])

  const legacyVault = makeFakeVault()
  const r3 = await migrateVaultCredential(
    WEBDAV_HEADERS_REF,
    '{"Authorization":"Bearer x"}',
    'headers',
    origin,
    legacyVault.ops,
  )
  assert.equal(r3.clearStored, true)
  assert.equal(legacyVault.calls[0][1], WEBDAV_HEADERS_REF)
  assert.equal(legacyVault.calls[0][4], origin)

  const passVault = makeFakeVault()
  const r4 = await migrateVaultCredential(
    PASSPHRASE_REF,
    ENC_PREFIX + 'a1b2',
    'passphrase',
    LOCAL_ORIGIN,
    passVault.ops,
  )
  assert.equal(r4.clearStored, true)
  assert.equal(r4.status.origin, 'local')
  assert.deepEqual(passVault.calls[0], ['importLegacy', PASSPHRASE_REF, 'a1b2', 'passphrase', 'local'])

  const noOrigin = makeFakeVault()
  const r5 = await migrateVaultCredential(WEBDAV_PASSWORD_REF, ENC_PREFIX + 'aa', 'basic', null, noOrigin.ops)
  assert.equal(r5.failed, false)
  assert.equal(r5.clearStored, false)
  assert.equal(noOrigin.calls.length, 0)
})

await ok('migrateVaultCredential：迁移失败 fail-closed（clearStored=false、failed=true、登记失败）', async () => {
  takeOpenFailure()
  const vault = makeFakeVault()
  const r = await migrateVaultCredential(
    WEBDAV_PASSWORD_REF,
    ENC_PREFIX + 'bad',
    'basic',
    'https://dav.example.com:443',
    vault.ops,
  )
  assert.equal(r.failed, true)
  assert.equal(r.clearStored, false)
  assert.equal(r.status, null)
  assert.equal(takeOpenFailure(), true)
})

await ok('providerTokenRef / sourceHeadersRef：稳定、互异且符合 Rust validate_id 字符集', () => {
  const re = /^[a-z0-9:_.-]{1,64}$/
  const p1 = providerTokenRef('prov_abc123')
  const p2 = providerTokenRef('prov_def456')
  assert.match(p1, re)
  assert.match(p2, re)
  assert.notEqual(p1, p2)
  assert.equal(p1, providerTokenRef('prov_abc123'))
  // 大小写/特殊字符的旧 id 也能安全映射
  assert.match(providerTokenRef('Legacy ID / 有空格'), re)
  const s1 = sourceHeadersRef('src_1')
  const s2 = sourceHeadersRef('src_2')
  assert.match(s1, re)
  assert.match(s2, re)
  assert.notEqual(s1, s2)
  assert.notEqual(p1, s1)
})

await ok('vaultStatusMatches：passphrase 条目按 local origin 匹配', () => {
  const st = { id: PASSPHRASE_REF, mode: 'passphrase', origin: 'local', updatedAt: 1, broken: false }
  assert.equal(vaultStatusMatches(st, LOCAL_ORIGIN, 'passphrase'), true)
  assert.equal(vaultStatusMatches(st, 'https://dav.example.com:443', 'passphrase'), false)
  assert.equal(vaultStatusMatches(st, 'local', 'basic'), false)
  assert.equal(vaultStatusMatches({ ...st, broken: true }, 'local', 'passphrase'), false)
})

/* ---------------- S-01：残留命令移除扫描 ---------------- */

console.log('\nS-01 残留命令扫描')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

const srcHits = []
for (const f of walk(path.join(ROOT, 'src'))) {
  const text = readFileSync(f, 'utf8')
  for (const cmd of ['pf_unprotect', 'pf_protect']) {
    if (new RegExp(`\\b${cmd}\\b`).test(text)) srcHits.push(`${path.relative(ROOT, f)} → ${cmd}`)
  }
}
check('生产前端源码不再引用 pf_unprotect / pf_protect', srcHits.length === 0, srcHits.join('；'))

const mainRs = readFileSync(path.join(ROOT, 'src-tauri/src/main.rs'), 'utf8')
const handlerBlock = mainRs.slice(mainRs.indexOf('.invoke_handler'), mainRs.indexOf('.setup('))
check(
  'Rust invoke_handler 不再注册 pf_unprotect / pf_protect',
  !/\bpf_unprotect\b|\bpf_protect\b/.test(handlerBlock),
  handlerBlock.replace(/\s+/g, ' ').slice(0, 300),
)
check(
  'Rust invoke_handler 注册 vault HMAC 命令（同步口令签名/验签）',
  /pf_vault_hmac_sha256/.test(handlerBlock) && /pf_vault_verify_hmac/.test(handlerBlock),
  handlerBlock.replace(/\s+/g, ' ').slice(0, 300),
)
const secretsRs = readFileSync(path.join(ROOT, 'src-tauri/src/secrets.rs'), 'utf8')
check(
  'secrets.rs 不再定义 pf_protect / pf_unprotect Tauri 命令',
  !/pub\s+fn\s+pf_protect\b/.test(secretsRs) && !/pub\s+fn\s+pf_unprotect\b/.test(secretsRs),
)
const vaultRs = readFileSync(path.join(ROOT, 'src-tauri/src/secret_vault.rs'), 'utf8')
check(
  'secret_vault.rs 支持 bearer / passphrase 模式与 HMAC 命令',
  /"bearer"/.test(vaultRs) &&
    /"passphrase"/.test(vaultRs) &&
    /pub fn pf_vault_hmac_sha256\b/.test(vaultRs) &&
    /pub fn pf_vault_verify_hmac\b/.test(vaultRs),
)

summary()
