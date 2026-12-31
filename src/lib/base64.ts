/**
 * 零依赖 Uint8Array ↔ Base64 单一实现（M-047：消除 http/bundle-crypto/syncauth 多处重复编解码）。
 * 编解码循环只在本文件维护一份；严格封套校验/200MB 限额等业务守卫留在各自调用方。
 */

/** Uint8Array → base64（分块拼接，避免大数组一次性 String.fromCharCode 爆栈）。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}

/** base64 → Uint8Array<ArrayBuffer>（显式 ArrayBuffer 承载，可直接作 WebCrypto BufferSource 或 Response BodyInit）。 */
export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const buf = new ArrayBuffer(bin.length)
  const out = new Uint8Array(buf)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
