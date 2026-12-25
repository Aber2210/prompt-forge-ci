/**
 * 生成 Tauri 打包所需的图标。
 *
 * 不想为了几个 png 再引一个图形库，所以这里手写 PNG 编码：
 * IHDR / IDAT / IEND 三个 chunk + CRC32，像素用 4x 超采样求均值来做抗锯齿。
 *
 * 用法：node scripts/gen-icons.mjs
 */
import zlib from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'

const OUT = path.resolve(import.meta.dirname, '../src-tauri/icons')
fs.mkdirSync(OUT, { recursive: true })

/* ---------- CRC32 ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/* ---------- PNG 编码 ---------- */
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0 // deflate
  ihdr[11] = 0 // adaptive filtering
  ihdr[12] = 0 // no interlace

  // 每行前置 filter byte 0（None）
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1)
    raw[rowStart] = 0
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4)
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/* ---------- 绘制 ---------- */
// 渐变：indigo-400 -> indigo-600，与界面主色一致
const TOP = [129, 140, 248]
const BOTTOM = [79, 70, 229]
const WHITE = [255, 255, 255]

const lerp = (a, b, t) => a + (b - a) * t

function roundedRectHit(x, y, rx, ry, w, h, r) {
  const px = Math.min(x - rx, rx + w - x)
  const py = Math.min(y - ry, ry + h - y)
  if (px < 0 || py < 0) return false
  if (px < r && py < r) {
    const dx = r - px
    const dy = r - py
    return dx * dx + dy * dy <= r * r
  }
  return true
}

/** 三条长短不一的白条 = 一段提示词文本 */
const BARS = [{ wf: 0.5 }, { wf: 0.38 }, { wf: 0.26 }]

function colorAt(x, y, size) {
  if (!roundedRectHit(x, y, 0, 0, size, size, size * 0.22)) return [0, 0, 0, 0]

  const t = y / size
  let col = [lerp(TOP[0], BOTTOM[0], t), lerp(TOP[1], BOTTOM[1], t), lerp(TOP[2], BOTTOM[2], t)]

  const barH = size * 0.1
  const gap = size * 0.075
  const startY = (size - (BARS.length * barH + (BARS.length - 1) * gap)) / 2
  for (const [i, bar] of BARS.entries()) {
    const w = size * bar.wf
    const bx = (size - w) / 2
    const by = startY + i * (barH + gap)
    if (roundedRectHit(x, y, bx, by, w, barH, barH / 2)) col = WHITE
  }
  return [col[0], col[1], col[2], 255]
}

function render(size) {
  const ss = 4 // 超采样倍数
  const px = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let a = 0,
        r = 0,
        g = 0,
        b = 0
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const X = x + (sx + 0.5) / ss
          const Y = y + (sy + 0.5) / ss
          const [cr, cg, cb, ca] = colorAt(X, Y, size)
          const al = ca / 255
          a += al
          r += cr * al
          g += cg * al
          b += cb * al
        }
      }
      const n = ss * ss
      a /= n
      r /= n
      g /= n
      b /= n
      if (a > 0.0001) {
        r /= a
        g /= a
        b /= a
      } else {
        r = g = b = 0
      }
      const o = (y * size + x) * 4
      px[o] = Math.round(Math.min(255, r))
      px[o + 1] = Math.round(Math.min(255, g))
      px[o + 2] = Math.round(Math.min(255, b))
      px[o + 3] = Math.round(a * 255)
    }
  }
  return px
}

/* ---------- ICO ---------- */
function encodeIco(pngBuf, size) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(1, 4) // image count

  const entry = Buffer.alloc(16)
  entry[0] = size >= 256 ? 0 : size // width（256 用 0 表示）
  entry[1] = size >= 256 ? 0 : size // height
  entry[2] = 0 // palette
  entry[3] = 0 // reserved
  entry.writeUInt16LE(1, 4) // color planes
  entry.writeUInt16LE(32, 6) // bits per pixel
  entry.writeUInt32BE(0, 8)
  entry.writeUInt32LE(pngBuf.length, 8) // 数据长度
  entry.writeUInt32LE(22, 12) // 数据偏移（6 + 16）

  return Buffer.concat([header, entry, pngBuf])
}

/* ---------- 输出 ---------- */
const targets = [
  { name: '32x32.png', size: 32 },
  { name: '128x128.png', size: 128 },
  { name: '128x128@2x.png', size: 256 },
  { name: 'icon.png', size: 512 },
]

for (const t of targets) {
  const buf = encodePng(t.size, t.size, render(t.size))
  fs.writeFileSync(path.join(OUT, t.name), buf)
  console.log(`  ${t.name.padEnd(18)} ${t.size}x${t.size}  ${(buf.length / 1024).toFixed(1)} KB`)
}

const icoPng = encodePng(256, 256, render(256))
const ico = encodeIco(icoPng, 256)
fs.writeFileSync(path.join(OUT, 'icon.ico'), ico)
console.log(`  ${'icon.ico'.padEnd(18)} 256x256  ${(ico.length / 1024).toFixed(1)} KB`)
console.log('\n图标已写入 src-tauri/icons/')
