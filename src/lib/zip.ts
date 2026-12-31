/**
 * 最小 ZIP 写入器：只做 store（不压缩），够用于"manifest + 资产"打包。
 *
 * 不引第三方依赖的原因：导出包是本项目的最终交付物之一，
 * 压缩算法不是核心价值，少一层依赖就少一处供应链风险。
 * 代价是包体积不压缩；图片/视频本身已压缩，收益有限。
 */

/** 超过可写范围时抛出；调用方应提示"项目过大，请拆分导出"而不是产出坏包 */
export class ZipLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZipLimitError'
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function dosDateTime(d = new Date()): { time: number; date: number } {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  return { time: time & 0xffff, date: date & 0xffff }
}

/**
 * ZIP 条目名净化。
 *
 * 除了 `..` 路径穿越，还要剔除控制字符与引号：这些字符会原样进入 ZIP 名称，
 * 在下游被写进 `concat.txt` 时切断行，或在 shell/日志里被二次解释。
 * 名称按 UTF-8 字节限制到 255，避免 16 位长度字段溢出。
 */
export function safeName(name: string): string {
  const cleaned = String(name)
    .replace(/\\/g, '/')
    // eslint-disable-next-line no-control-regex -- 按规范剔除控制字符
    .replace(/[\u0000-\u001f\u007f"']/g, '')
  const parts = cleaned.split('/').filter((p) => p && p !== '.' && p !== '..')
  const joined = parts.join('/') || 'file'
  const enc = new TextEncoder()
  const bytes = enc.encode(joined).length
  // ZIP 名称长度字段是 16 位；超过 65535 字节必须显式失败，不能静默写坏包
  if (bytes > 0xffff) throw new ZipLimitError(`ZIP 条目名过长（${bytes} 字节），请缩短文件名`)
  if (bytes <= 255) return joined
  // 255..65535：截断到常见文件系统上限，避免解压端失败
  let out = ''
  for (const ch of joined) {
    if (enc.encode(out + ch).length > 255) break
    out += ch
  }
  return out || 'file'
}

/**
 * 资产 id 进入条目名前的白名单净化。
 *
 * 资产 id 正常由本机 crypto.randomUUID 生成，但导入/同步包可能带来任意字符串；
 * 换行会切断 concat 行，`../` 会让 manifest 的 uri 与真实条目对不上。
 */
export function sanitizeAssetId(id: string): string {
  return (
    String(id)
      .replace(/[^A-Za-z0-9_-]+/g, '')
      .slice(0, 64) || 'asset'
  )
}

/** 同名文件追加 -2/-3，且候选名本身也必须在已占用集合 used 中去重避让（M-101） */
function uniqueName(name: string, seen: Map<string, number>, used: Set<string>): string {
  const slash = name.lastIndexOf('/')
  const dir = slash >= 0 ? name.slice(0, slash + 1) : ''
  const file = slash >= 0 ? name.slice(slash + 1) : name
  const dot = file.lastIndexOf('.')
  const base = dot > 0 ? file.slice(0, dot) : file
  const ext = dot > 0 ? file.slice(dot) : ''
  let candidate = name
  // seen 记录同名下次起始序号（均摊 O(1)），used 记录最终已写入中央目录的全部名字
  let seq = Math.max(2, seen.get(name) ?? 2)
  while (used.has(candidate)) {
    candidate = `${dir}${base}-${seq}${ext}`
    seq++
  }
  seen.set(name, seq)
  used.add(candidate)
  return candidate
}

export interface ZipSourceEntry {
  name: string
  data: Uint8Array | Blob
}

/**
 * 流式/分块友好版 ZIP 打包：资产可直接传 OPFS File/Blob，逐条读取计算 CRC 后释放，
 * 最终 Blob 由「局部头 + 原 Blob 引用 + 中央目录」拼接，避免把全部资产与整包输出
 * 同时驻留 JS 堆（旧 createZip 峰值约 2× 资产总量）。存储模式（不压缩）与 createZip 兼容。
 */
export async function createZipAsync(entries: ZipSourceEntry[]): Promise<Blob> {
  const enc = new TextEncoder()
  const seen = new Map<string, number>()
  const usedNames = new Set<string>()
  const MAX_ENTRIES = 0xffff
  const MAX_TOTAL = 0x7fffffff
  if (entries.length > MAX_ENTRIES) {
    throw new ZipLimitError(`ZIP 条目数 ${entries.length} 超过 ${MAX_ENTRIES}，请拆分项目后导出`)
  }
  const { time, date } = dosDateTime()
  const parts: BlobPart[] = []
  const meta: { nameBytes: Uint8Array; crc: number; size: number; offset: number }[] = []
  let offset = 0

  for (const e of entries) {
    const name = uniqueName(safeName(e.name), seen, usedNames)
    const nameBytes = enc.encode(name)
    if (nameBytes.length > 0xffff) {
      throw new ZipLimitError(`ZIP 条目名过长（${nameBytes.length} 字节），请缩短文件名`)
    }
    let crc: number
    let size: number
    let dataPart: Blob
    if (e.data instanceof Blob) {
      size = e.data.size
      if (size > 0xffffffff) throw new ZipLimitError('单个资产超过 4GiB，无法写入 ZIP')
      const buf = new Uint8Array(await e.data.arrayBuffer())
      crc = crc32(buf)
      dataPart = e.data
    } else {
      size = e.data.length
      if (size > 0xffffffff) throw new ZipLimitError('单个资产超过 4GiB，无法写入 ZIP')
      crc = crc32(e.data)
      dataPart = new Blob([e.data as unknown as BlobPart])
    }
    if (offset + 30 + nameBytes.length + size > MAX_TOTAL) {
      throw new ZipLimitError('ZIP 总大小超过 2GiB 上限，请拆分项目后导出')
    }
    const head = new Uint8Array(30 + nameBytes.length)
    const hdv = new DataView(head.buffer)
    hdv.setUint32(0, 0x04034b50, true)
    hdv.setUint16(4, 20, true)
    hdv.setUint16(6, 0x0800, true)
    hdv.setUint16(8, 0, true)
    hdv.setUint16(10, time, true)
    hdv.setUint16(12, date, true)
    hdv.setUint32(14, crc, true)
    hdv.setUint32(18, size, true)
    hdv.setUint32(22, size, true)
    hdv.setUint16(26, nameBytes.length, true)
    hdv.setUint16(28, 0, true)
    head.set(nameBytes, 30)
    parts.push(head, dataPart)
    meta.push({ nameBytes, crc, size, offset })
    offset += 30 + nameBytes.length + size
    // 每条资产之间让出事件循环，大项目导出期间 UI 仍可响应
    await new Promise((r) => setTimeout(r, 0))
  }

  const centralStart = offset
  const centralParts: Uint8Array<ArrayBuffer>[] = []
  let centralSize = 0
  for (const p of meta) {
    const rec = new Uint8Array(46 + p.nameBytes.length)
    const dv = new DataView(rec.buffer)
    dv.setUint32(0, 0x02014b50, true)
    dv.setUint16(4, 20, true)
    dv.setUint16(6, 20, true)
    dv.setUint16(8, 0x0800, true)
    dv.setUint16(10, 0, true)
    dv.setUint16(12, time, true)
    dv.setUint16(14, date, true)
    dv.setUint32(16, p.crc, true)
    dv.setUint32(20, p.size, true)
    dv.setUint32(24, p.size, true)
    dv.setUint16(28, p.nameBytes.length, true)
    dv.setUint16(30, 0, true)
    dv.setUint16(32, 0, true)
    dv.setUint16(34, 0, true)
    dv.setUint16(36, 0, true)
    dv.setUint32(38, 0, true)
    dv.setUint32(42, p.offset, true)
    rec.set(p.nameBytes, 46)
    centralParts.push(rec)
    centralSize += rec.length
  }
  if (centralStart + centralSize + 22 > MAX_TOTAL) {
    throw new ZipLimitError('ZIP 总大小超过 2GiB 上限，请拆分项目后导出')
  }
  const eocd = new Uint8Array(22)
  const edv = new DataView(eocd.buffer)
  edv.setUint32(0, 0x06054b50, true)
  edv.setUint16(4, 0, true)
  edv.setUint16(6, 0, true)
  edv.setUint16(8, meta.length, true)
  edv.setUint16(10, meta.length, true)
  edv.setUint32(12, centralSize, true)
  edv.setUint32(16, centralStart, true)
  edv.setUint16(20, 0, true)
  parts.push(...centralParts, eocd)
  return new Blob(parts, { type: 'application/zip' })
}
