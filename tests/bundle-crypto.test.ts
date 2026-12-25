// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { decryptBundleJson, encryptBundleJson, isEncryptedBundle } from '../src/lib/bundle-crypto.ts'

const PASS = '正确口令-correct-horse🔒'
const WRONG = '错误口令-wrong-pass'
const WRONG_PASS_ERROR = '口令错误或备份包已损坏'

function parseEnvelope(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>
}

/** 翻转 base64 首字符（仍是合法等长 base64），用于篡改密文/IV */
function flipBase64Head(b64: string): string {
  return (b64[0] === 'A' ? 'B' : 'A') + b64.slice(1)
}

function base64OfLen(n: number): string {
  return btoa(String.fromCharCode(...new Uint8Array(n)))
}

describe('bundle-crypto 加密封套与往返', () => {
  it('加密→解密往返一致（中文 / emoji / 大 JSON），封套字段与长度符合格式', async () => {
    const plainObj = {
      format: 'prompt-forge',
      version: 3,
      prompts: [{ title: '中文标题 🎉', content: '正文内容——备份包加密测试🔐'.repeat(12000) }],
    }
    const plain = JSON.stringify(plainObj, null, 2)
    const envelopeJson = await encryptBundleJson(plain, PASS)
    const env = parseEnvelope(envelopeJson)

    expect(env.format).toBe('prompt-forge-encrypted')
    expect(env.version).toBe(1)
    expect(env.kdf).toBe('PBKDF2-SHA256')
    expect(env.iterations).toBe(210_000)
    expect(env.hash).toBe('SHA-256')
    expect(typeof env.salt).toBe('string')
    expect(typeof env.iv).toBe('string')
    expect(typeof env.ciphertext).toBe('string')
    expect(atob(env.salt as string).length).toBe(16)
    expect(atob(env.iv as string).length).toBe(12)
    // 大 JSON 的密文长度远大于 GCM 认证标签，验证分块 base64 往返
    expect(atob(env.ciphertext as string).length).toBeGreaterThan(32 * 1024)
    expect(envelopeJson).toContain('\n  "format": "prompt-forge-encrypted"')
    // 密文不含明文片段
    expect(envelopeJson).not.toContain('中文标题')
    expect(envelopeJson).not.toContain('正文内容')
    expect(isEncryptedBundle(env)).toBe(true)

    await expect(decryptBundleJson(envelopeJson, PASS)).resolves.toBe(plain)
  })

  it('每次加密随机 salt / iv，同明文同口令两次密文不同', async () => {
    const plain = JSON.stringify({ title: '同明文', content: '同样的内容' })
    const a = parseEnvelope(await encryptBundleJson(plain, PASS))
    const b = parseEnvelope(await encryptBundleJson(plain, PASS))

    expect(a.salt).not.toBe(b.salt)
    expect(a.iv).not.toBe(b.iv)
    expect(a.ciphertext).not.toBe(b.ciphertext)
    await expect(decryptBundleJson(JSON.stringify(a), PASS)).resolves.toBe(plain)
    await expect(decryptBundleJson(JSON.stringify(b), PASS)).resolves.toBe(plain)
  })

  it('接受紧凑/带空白的封套 JSON（解析不依赖格式化）', async () => {
    const plain = '{"ok":true}'
    const env = parseEnvelope(await encryptBundleJson(plain, PASS))
    await expect(decryptBundleJson(JSON.stringify(env), PASS)).resolves.toBe(plain)
    await expect(decryptBundleJson(`\n  ${JSON.stringify(env)}  \n`, PASS)).resolves.toBe(plain)
  })
})

describe('bundle-crypto 拒绝错误口令与篡改', () => {
  it('错误口令拒绝，错误文案不泄露细节且统一', async () => {
    const envelopeJson = await encryptBundleJson('{"secret":"数据"}', PASS)
    await expect(decryptBundleJson(envelopeJson, WRONG)).rejects.toThrow(WRONG_PASS_ERROR)
    try {
      await decryptBundleJson(envelopeJson, WRONG)
    } catch (e) {
      expect((e as Error).message).toBe(WRONG_PASS_ERROR)
      expect((e as Error).message).not.toContain('OperationError')
      expect((e as Error).message).not.toContain('AES')
    }
    // 大小写/空白不同的口令也不等价
    await expect(decryptBundleJson(envelopeJson, `${PASS} `)).rejects.toThrow(WRONG_PASS_ERROR)
  })

  it('篡改 ciphertext 拒绝', async () => {
    const env = parseEnvelope(await encryptBundleJson('{"secret":"数据"}', PASS))
    const tampered = { ...env, ciphertext: flipBase64Head(env.ciphertext as string) }
    expect(isEncryptedBundle(tampered)).toBe(true)
    await expect(decryptBundleJson(JSON.stringify(tampered), PASS)).rejects.toThrow(WRONG_PASS_ERROR)
  })

  it('篡改 iv / salt 拒绝（认证失败统一报口令错误或损坏）', async () => {
    const env = parseEnvelope(await encryptBundleJson('{"secret":"数据"}', PASS))
    const badIv = { ...env, iv: flipBase64Head(env.iv as string) }
    expect(isEncryptedBundle(badIv)).toBe(true)
    await expect(decryptBundleJson(JSON.stringify(badIv), PASS)).rejects.toThrow(WRONG_PASS_ERROR)

    const badSalt = { ...env, salt: flipBase64Head(env.salt as string) }
    expect(isEncryptedBundle(badSalt)).toBe(true)
    await expect(decryptBundleJson(JSON.stringify(badSalt), PASS)).rejects.toThrow(WRONG_PASS_ERROR)
  })

  it('空口令 / 纯空白口令拒绝（加密与解密）', async () => {
    await expect(encryptBundleJson('{}', '')).rejects.toThrow('加密口令不能为空')
    await expect(encryptBundleJson('{}', '   \t\n')).rejects.toThrow('加密口令不能为空')

    const envelopeJson = await encryptBundleJson('{}', PASS)
    await expect(decryptBundleJson(envelopeJson, '')).rejects.toThrow('请输入解密口令')
    await expect(decryptBundleJson(envelopeJson, '   ')).rejects.toThrow('请输入解密口令')
  })
})

describe('bundle-crypto 封套格式校验与 isEncryptedBundle', () => {
  it('明文备份包 / 非加密 JSON / 非对象传给 decrypt 拒绝', async () => {
    const plainBundle = JSON.stringify({ format: 'prompt-forge', version: 1, prompts: [] })
    await expect(decryptBundleJson(plainBundle, PASS)).rejects.toThrow('不是有效的加密备份包')
    await expect(decryptBundleJson('[]', PASS)).rejects.toThrow('不是有效的加密备份包')
    await expect(decryptBundleJson('not json', PASS)).rejects.toThrow('不是有效的加密备份包')
    await expect(decryptBundleJson('"prompt-forge-encrypted"', PASS)).rejects.toThrow('不是有效的加密备份包')
  })

  it('isEncryptedBundle 真/假样例', async () => {
    const valid = parseEnvelope(await encryptBundleJson('{"a":1}', PASS))
    expect(isEncryptedBundle(valid)).toBe(true)

    const falsy: unknown[] = [
      null,
      undefined,
      true,
      0,
      'prompt-forge-encrypted',
      [],
      {},
      { format: 'prompt-forge', version: 1 },
      { ...valid, format: 'prompt-forge-encrypted ' },
      { ...valid, format: 'prompt-forge-encrypted-v2' },
      { ...valid, version: '1' },
      { ...valid, version: 2 },
      { ...valid, kdf: 'PBKDF2-SHA1' },
      { ...valid, iterations: 1000 },
      { ...valid, iterations: '210000' },
      { ...valid, hash: 'SHA-1' },
      { ...valid, salt: undefined },
      { ...valid, iv: null },
      { ...valid, ciphertext: undefined },
      { ...valid, salt: '' },
      { ...valid, salt: 'not base64!' },
      { ...valid, salt: base64OfLen(8) },
      { ...valid, iv: base64OfLen(16) },
      { ...valid, iv: '!!!!' },
      { ...valid, ciphertext: '' },
      { ...valid, ciphertext: base64OfLen(15) },
      { ...valid, ciphertext: 'A' },
      { ...valid, ciphertext: `${valid.ciphertext as string}\n` },
    ]
    for (const sample of falsy) expect(isEncryptedBundle(sample)).toBe(false)
  })

  it('格式/版本/参数/salt/iv/ciphertext 非法或缺失时 decrypt 拒绝', async () => {
    const valid = parseEnvelope(await encryptBundleJson('{"a":1}', PASS))
    const invalid: Record<string, unknown>[] = [
      { ...valid, format: 'prompt-forge' },
      { ...valid, version: 2 },
      { ...valid, iterations: 1 },
      { ...valid, hash: 'MD5' },
      { ...valid, kdf: 'scrypt' },
      { ...valid, salt: base64OfLen(8) },
      { ...valid, salt: 'bad' },
      { ...valid, iv: base64OfLen(8) },
      { ...valid, ciphertext: base64OfLen(15) },
      { ...valid, ciphertext: '%%%' },
    ]
    for (const env of invalid) {
      await expect(decryptBundleJson(JSON.stringify(env), PASS)).rejects.toThrow('不是有效的加密备份包')
    }
    for (const key of ['format', 'version', 'kdf', 'iterations', 'hash', 'salt', 'iv', 'ciphertext'] as const) {
      const missing = { ...valid }
      delete missing[key]
      expect(isEncryptedBundle(missing)).toBe(false)
      await expect(decryptBundleJson(JSON.stringify(missing), PASS)).rejects.toThrow('不是有效的加密备份包')
    }
  })
})
