/**
 * ZIP 写入器断言：CRC、条目名、数据、中央目录与 EOCD。
 *
 * 用法：npm run check:zip
 */
import { createZipAsync, crc32 } from '../src/lib/zip.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

check('CRC32：标准向量 123456789', crc32(new TextEncoder().encode('123456789')) === 0xcbf43926)

const enc = new TextEncoder()
const blob = await createZipAsync([
  { name: 'README.md', data: enc.encode('# hello') },
  { name: 'assets/a.txt', data: enc.encode('abc') },
])
check('类型：application/zip', blob.type === 'application/zip')

const buf = new Uint8Array(await blob.arrayBuffer())
const dv = new DataView(buf.buffer)
check('本地头签名 PK\\x03\\x04', dv.getUint32(0, true) === 0x04034b50)

function entriesOf(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out = []
  let off = 0
  while (off + 4 <= bytes.length && view.getUint32(off, true) === 0x04034b50) {
    const size = view.getUint32(off + 18, true)
    const nameLen = view.getUint16(off + 26, true)
    const name = new TextDecoder().decode(bytes.subarray(off + 30, off + 30 + nameLen))
    const start = off + 30 + nameLen
    out.push({ name, data: bytes.slice(start, start + size) })
    off = start + size
  }
  return out
}

const entries = entriesOf(buf)
check('条目数 2', entries.length === 2, JSON.stringify(entries.map((e) => e.name)))
check('条目名与顺序', entries[0].name === 'README.md' && entries[1].name === 'assets/a.txt')
check('数据完整', new TextDecoder().decode(entries[0].data) === '# hello')

const eocd = buf.length - 22
check('EOCD 签名', dv.getUint32(eocd, true) === 0x06054b50)
check('EOCD 条目数', dv.getUint16(eocd + 8, true) === 2)

const dup = await createZipAsync([
  { name: 'a.txt', data: enc.encode('1') },
  { name: 'a.txt', data: enc.encode('2') },
])
const dupNames = entriesOf(new Uint8Array(await dup.arrayBuffer())).map((e) => e.name)
check('同名条目自动去重', dupNames.join(',') === 'a.txt,a-2.txt', dupNames.join(','))

const traversal = await createZipAsync([{ name: '../../etc/passwd', data: enc.encode('x') }])
const safe = entriesOf(new Uint8Array(await traversal.arrayBuffer())).map((e) => e.name)
check('路径穿越被清理', safe[0] === 'etc/passwd', safe.join(','))

/* ---------------- createZipAsync（流式/Blob 资产） ---------------- */
{
  const blobZip = await createZipAsync([
    { name: 'README.md', data: enc.encode('# async') },
    { name: 'assets/a.bin', data: new Blob([new Uint8Array([1, 2, 3, 4])]) },
    { name: 'assets/a.bin', data: new Blob([new Uint8Array([5, 6])]) },
  ])
  const ab = new Uint8Array(await blobZip.arrayBuffer())
  const asyncEntries = entriesOf(ab)
  check('async ZIP 条目数', asyncEntries.length === 3, String(asyncEntries.length))
  check('async ZIP 文本条目', new TextDecoder().decode(asyncEntries[0].data) === '# async')
  check('async ZIP Blob 数据完整', Array.from(asyncEntries[1].data).join(',') === '1,2,3,4')
  check('async ZIP 同名去重', asyncEntries[2].name === 'assets/a-2.bin', asyncEntries[2].name)
  const view = new DataView(ab.buffer, ab.byteOffset, ab.byteLength)
  const eocdPos = ab.length - 22
  check('async ZIP EOCD 正确', view.getUint32(eocdPos, true) === 0x06054b50 && view.getUint16(eocdPos + 10, true) === 3)
  let centralOk = false
  for (let i = 0; i + 4 <= ab.length; i++) {
    if (view.getUint32(i, true) === 0x02014b50) {
      centralOk = true
      break
    }
  }
  check('async ZIP 中央目录存在', centralOk)
}

summary()
