/**
 * 备份包可选端到端加密（纯前端 WebCrypto，无第三方依赖）。
 *
 * 加密格式（JSON 封套）：
 *   {
 *     format: 'prompt-forge-encrypted',
 *     version: 1,
 *     kdf: 'PBKDF2-SHA256',
 *     iterations: 210000,
 *     hash: 'SHA-256',
 *     salt: <base64, 16 字节随机>,
 *     iv: <base64, 12 字节随机>,
 *     ciphertext: <base64, AES-GCM-256 密文（含 16 字节认证标签）>
 *   }
 *
 * 口令经 UTF-8 编码后由 PBKDF2-HMAC-SHA256 派生 AES-GCM-256 密钥；AAD 绑定
 * `format:version` 字符串，防止降级或把密文挪到其他格式/版本下复用。
 * 每次加密都生成新的随机 salt / iv，同一明文同一口令的两次密文也不同。
 *
 * 注意：口令只存在于调用方内存中，本模块不读写任何存储、不打印日志。
 */

const FORMAT = 'prompt-forge-encrypted'
const VERSION = 1
const KDF = 'PBKDF2-SHA256'
const ITERATIONS = 210_000
const HASH = 'SHA-256'
const SALT_BYTES = 16
const IV_BYTES = 12
const GCM_TAG_BYTES = 16
/** 绑定 format/version 的附加认证数据：任何降级/替换都会导致解密认证失败 */
const AAD = `${FORMAT}:${VERSION}`
const WRONG_PASSPHRASE_ERROR = '口令错误或备份包已损坏'

const textEncoder = new TextEncoder()

/** Uint8Array → base64（分块拼接，避免大备份包一次性 String.fromCharCode 爆栈） */
function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** 严格 base64 → Uint8Array<ArrayBuffer>；非法输入返回 null（供封套校验用） */
function base64ToBytes(text: string): Uint8Array<ArrayBuffer> | null {
  if (typeof text !== 'string' || !text.length || text.length % 4 !== 0 || !BASE64_RE.test(text)) return null
  let bin: string
  try {
    bin = atob(text)
  } catch {
    return null
  }
  // 显式用 ArrayBuffer 承载：TS 5.7 起 Uint8Array 默认是 ArrayBufferLike，不能直接当 BufferSource 传给 WebCrypto
  const buf = new ArrayBuffer(bin.length)
  const out = new Uint8Array(buf)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

interface EnvelopeBytes {
  salt: Uint8Array<ArrayBuffer>
  iv: Uint8Array<ArrayBuffer>
  ciphertext: Uint8Array<ArrayBuffer>
}

/** 严格校验封套字段、常量与 base64 长度；不合法返回 null */
function parseEnvelope(obj: unknown): EnvelopeBytes | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const o = obj as Record<string, unknown>
  if (o.format !== FORMAT || o.version !== VERSION) return null
  // 迭代次数/哈希/KDF 也必须与当前格式完全一致：防止攻击者把参数改成低成本值降级
  if (o.kdf !== KDF || o.iterations !== ITERATIONS || o.hash !== HASH) return null
  if (typeof o.salt !== 'string' || typeof o.iv !== 'string' || typeof o.ciphertext !== 'string') return null
  const salt = base64ToBytes(o.salt)
  const iv = base64ToBytes(o.iv)
  const ciphertext = base64ToBytes(o.ciphertext)
  if (!salt || salt.length !== SALT_BYTES) return null
  if (!iv || iv.length !== IV_BYTES) return null
  if (!ciphertext || ciphertext.length < GCM_TAG_BYTES) return null
  return { salt, iv, ciphertext }
}

/** 判断任意已解析 JSON 值是否为本应用的加密备份包封套（严格校验 format 及结构） */
export function isEncryptedBundle(obj: unknown): boolean {
  return parseEnvelope(obj) !== null
}

function requireSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('当前环境不支持 WebCrypto，无法加解密备份包')
  return subtle
}

async function deriveKey(passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const subtle = requireSubtle()
  const material = await subtle.importKey('raw', textEncoder.encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: HASH },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/**
 * 用口令加密明文 JSON 文本，返回格式化后的加密封套 JSON 字符串。
 * 口令为空白时拒绝并抛出明确中文错误。
 */
export async function encryptBundleJson(plainJson: string, passphrase: string): Promise<string> {
  if (typeof passphrase !== 'string' || !passphrase.trim()) throw new Error('加密口令不能为空')
  if (typeof plainJson !== 'string') throw new Error('待加密的备份内容必须是文本')
  const subtle = requireSubtle()
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const key = await deriveKey(passphrase, salt)
  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: textEncoder.encode(AAD), tagLength: 128 },
      key,
      textEncoder.encode(plainJson),
    ),
  )
  return JSON.stringify(
    {
      format: FORMAT,
      version: VERSION,
      kdf: KDF,
      iterations: ITERATIONS,
      hash: HASH,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(ciphertext),
    },
    null,
    2,
  )
}

/**
 * 校验并解密加密备份包封套，返回明文 JSON 文本。
 * 口令错误、密文/IV/salt 被篡改统一抛出「口令错误或备份包已损坏」，不泄露内部细节。
 */
export async function decryptBundleJson(envelopeJson: string, passphrase: string): Promise<string> {
  if (typeof passphrase !== 'string' || !passphrase.trim()) throw new Error('请输入解密口令')
  let parsed: unknown
  try {
    parsed = JSON.parse(envelopeJson)
  } catch {
    throw new Error('不是有效的加密备份包')
  }
  const envelope = parseEnvelope(parsed)
  if (!envelope) throw new Error('不是有效的加密备份包')
  const key = await deriveKey(passphrase, envelope.salt)
  try {
    const plain = await requireSubtle().decrypt(
      {
        name: 'AES-GCM',
        iv: envelope.iv,
        additionalData: textEncoder.encode(AAD),
        tagLength: 128,
      },
      key,
      envelope.ciphertext,
    )
    // fatal：认证通过后密文理论上必为合法 UTF-8；若仍解码失败按损坏处理，不返回替换字符
    return new TextDecoder('utf-8', { fatal: true }).decode(plain)
  } catch {
    throw new Error(WRONG_PASSPHRASE_ERROR)
  }
}
