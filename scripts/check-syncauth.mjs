/**
 * 同步包签名断言（WebCrypto，零浏览器依赖）
 *
 * 覆盖：签名/验签往返、篡改正文、篡改墓碑、错误口令、缺签名、
 *      键序无关（canonicalJson）、auth 字段自身被改。
 *
 * 用法：npm run check:syncauth
 */
import {
  signBundle,
  verifyBundle,
  signBundleWith,
  verifyBundleWith,
  createWebCryptoBackend,
  signedPayload,
  hasAuthBlock,
  toBase64,
  fromBase64,
} from '../src/lib/syncauth.ts'
import { createVaultSyncBackend } from '../src/lib/secret-vault.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const base = () => ({
  format: 'prompt-forge-sync',
  version: 2,
  deviceId: 'dev_1',
  deviceName: '测试设备',
  updatedAt: 1000,
  prompts: [{ id: 'pm_1', title: '标题', content: '正文', type: 'text', tags: [], updatedAt: 1000 }],
  groups: [],
  tags: [],
  sources: [],
  tombstones: [{ id: 'pm_2', kind: 'prompt', deletedAt: 999 }],
})

console.log('\n同步包签名断言\n')

const PASS = 'correct horse battery staple'

/* ---------------- 基础往返 ---------------- */
{
  const signed = await signBundle(base(), PASS)
  check('签名后带 auth 块', hasAuthBlock(signed) === true)
  check('正确口令验签通过', (await verifyBundle(signed, PASS)) === true)
  check('错误口令验签失败', (await verifyBundle(signed, 'wrong pass')) === false)
  check('缺 auth 视为未签名', hasAuthBlock(base()) === false)
  check('缺 auth 验签失败', (await verifyBundle(base(), PASS)) === false)
}

/* ---------------- 篡改检测 ---------------- */
{
  const signed = await signBundle(base(), PASS)

  const t1 = structuredClone(signed)
  t1.prompts[0].content = '被改过的正文'
  check('篡改正文 → 验签失败', (await verifyBundle(t1, PASS)) === false)

  // 这是最关键的攻击面：伪造墓碑可以让所有设备删掉条目
  const t2 = structuredClone(signed)
  t2.tombstones[0].deletedAt = Date.now()
  check('篡改墓碑时间 → 验签失败', (await verifyBundle(t2, PASS)) === false)

  const t3 = structuredClone(signed)
  t3.tombstones.push({ id: 'pm_3', kind: 'prompt', deletedAt: Date.now() })
  check('追加伪造墓碑 → 验签失败', (await verifyBundle(t3, PASS)) === false)

  const t4 = structuredClone(signed)
  t4.prompts = []
  check('清空条目 → 验签失败', (await verifyBundle(t4, PASS)) === false)

  const t5 = structuredClone(signed)
  t5.auth.alg = 'none'
  check('改 auth.alg → 验签失败', (await verifyBundle(t5, PASS)) === false)

  const t6 = structuredClone(signed)
  t6.auth.sig = 'AAAA'
  check('改签名 → 验签失败', (await verifyBundle(t6, PASS)) === false)
}

/* ---------------- 键序无关 ---------------- */
{
  const signed = await signBundle(base(), PASS)
  // 接收端经过 JSON 序列化/反序列化后键序可能变化；规范化序列化应消除差异
  const reordered = JSON.parse(JSON.stringify(signed))
  const flipped = {}
  for (const k of Object.keys(reordered).reverse()) flipped[k] = reordered[k]
  check('键序翻转后仍可通过', (await verifyBundle(flipped, PASS)) === true)

  const p1 = signedPayload(base())
  const b = base()
  const shuffled = {
    tombstones: b.tombstones,
    sources: b.sources,
    tags: b.tags,
    groups: b.groups,
    prompts: b.prompts,
    updatedAt: b.updatedAt,
    deviceName: b.deviceName,
    deviceId: b.deviceId,
    version: b.version,
    format: b.format,
  }
  check('signedPayload 与键序无关', p1 === signedPayload(shuffled))
  check('signedPayload 不含 auth', !signedPayload(signed).includes('"auth"'))
}

/* ---------------- base64 往返 ---------------- */
{
  const bytes = new Uint8Array([0, 1, 2, 127, 128, 255])
  const back = fromBase64(toBase64(bytes))
  check('base64 往返一致', back.length === bytes.length && bytes.every((v, i) => back[i] === v))
}

/* ---------------- 固定向量：与 Rust 单测逐字节一致 ---------------- */
{
  const VEC_PASS = 'pf-b1-sync-vector'
  const VEC_SALT_B64 = 'AAECAwQFBgcICQoLDA0ODw==' // 00 01 ... 0f
  const VEC_PAYLOAD = '{"format":"prompt-forge-sync","nested":{"a":1,"b":2},"title":"固定向量","version":2}'
  const VEC_SIG_B64 = 'YAuZ+HUl+gXcHlGA7P56fK7/PCdJQwdCc7cibFc/Z4U='
  const VEC_SIG_HEX = '600b99f87525fa05dc1e5180ecfe7a7caeff3c274943074273b7226c573f6785'

  const backend = createWebCryptoBackend(VEC_PASS)
  const sig = await backend.signPayload(VEC_PAYLOAD, VEC_SALT_B64)
  check('固定向量：WebCrypto 签名 base64 与 Rust 单测一致', sig === VEC_SIG_B64, sig)
  const hex = Buffer.from(sig, 'base64').toString('hex')
  check('固定向量：WebCrypto 签名 hex 与 Rust 单测一致', hex === VEC_SIG_HEX, hex)
  check('固定向量：验签通过', (await backend.verifyPayload(VEC_PAYLOAD, VEC_SALT_B64, sig)) === true)
  check(
    '固定向量：错口令验签失败',
    (await createWebCryptoBackend('wrong-pass').verifyPayload(VEC_PAYLOAD, VEC_SALT_B64, sig)) === false,
  )
  check('固定向量：篡改载荷验签失败', (await backend.verifyPayload(`${VEC_PAYLOAD} `, VEC_SALT_B64, sig)) === false)
  check(
    '固定向量：坏签名/坏盐返回 false',
    (await backend.verifyPayload(VEC_PAYLOAD, VEC_SALT_B64, 'AAAA')) === false &&
      (await backend.verifyPayload(VEC_PAYLOAD, 'bad!', sig)) === false,
  )
}

/* ---------------- 可注入签名后端（Tauri 凭据库路径抽象） ---------------- */
{
  const seen = []
  const fakeBackend = {
    async signPayload(payload, saltB64) {
      seen.push(['sign', payload, saltB64])
      return 'ZmFrZS1zaWc='
    },
    async verifyPayload(payload, saltB64, sigB64) {
      seen.push(['verify', payload, saltB64, sigB64])
      return payload === seen[0]?.[1] && sigB64 === 'ZmFrZS1zaWc='
    },
  }
  const salt = new Uint8Array([...Array(16).keys()])
  const signed = await signBundleWith(base(), fakeBackend, { salt })
  check(
    'signBundleWith：把 signedPayload 与固定盐交给后端并写入 auth',
    signed.auth.v === 1 &&
      signed.auth.alg === 'HMAC-SHA256' &&
      signed.auth.salt === toBase64(salt) &&
      signed.auth.sig === 'ZmFrZS1zaWc=' &&
      seen[0]?.[0] === 'sign' &&
      seen[0]?.[1] === signedPayload(base()),
    JSON.stringify(seen[0] ?? null),
  )
  check('verifyBundleWith：通过后端验证签名', (await verifyBundleWith(signed, fakeBackend)) === true)
  const tampered = structuredClone(signed)
  tampered.prompts[0].content = 'modified'
  check('verifyBundleWith：篡改后后端拒绝', (await verifyBundleWith(tampered, fakeBackend)) === false)
  const throwingBackend = {
    async signPayload() {
      throw new Error('no key')
    },
    async verifyPayload() {
      throw new Error('no key')
    },
  }
  check(
    'verifyBundleWith：后端异常时返回 false（fail-closed）',
    (await verifyBundleWith(signed, throwingBackend)) === false,
  )
}

/* ---------------- Tauri 凭据库签名后端命令参数 ---------------- */
{
  const calls = []
  const backend = createVaultSyncBackend('webdav:passphrase', async (cmd, args) => {
    calls.push([cmd, args])
    if (cmd === 'pf_vault_hmac_sha256') return 'c2ln'
    return true
  })
  const sig = await backend.signPayload('payload-1', 'salt-b64')
  const ok = await backend.verifyPayload('payload-1', 'salt-b64', 'c2ln')
  check('vault 签名后端：signPayload 调用 pf_vault_hmac_sha256（camelCase 参数）', sig === 'c2ln')
  check('vault 签名后端：verifyPayload 调用 pf_vault_verify_hmac（camelCase 参数）', ok === true)
  check(
    'vault 签名后端：命令名与参数键正确',
    calls.length === 2 &&
      calls[0][0] === 'pf_vault_hmac_sha256' &&
      calls[0][1].id === 'webdav:passphrase' &&
      calls[0][1].saltB64 === 'salt-b64' &&
      calls[0][1].payload === 'payload-1' &&
      calls[1][0] === 'pf_vault_verify_hmac' &&
      calls[1][1].sigB64 === 'c2ln',
    JSON.stringify(calls),
  )
}

summary()
