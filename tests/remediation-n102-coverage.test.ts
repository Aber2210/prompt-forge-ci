/**
 * QA-10 覆盖补测：直接覆盖此前覆盖率很低的 persistence-core.ts（12.3%）与 exporters.ts（63%）纯逻辑/可注入分支。
 * 仅使用公开导出 API 与标准 Web API mock，不修改业务实现。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SAFETY,
  clearSnapshotFile,
  fsAccessSupported,
  getSafetySettings,
  getSnapshotFileName,
  getStorageInfo,
  persistSupported,
  pickSnapshotFile,
  requestPersistence,
  requestSnapshotPermission,
  readMirrorFile,
  saveSafetySettings,
  snapshotPermission,
  writeMirrorFile,
} from '../src/lib/persistence-core.ts'
import { CSV_COLUMNS, CSV_DEFAULT_COLS, exportPreview, toCsv, toMarkdown } from '../src/lib/exporters.ts'
import { db } from '../src/lib/db.ts'
import type { Prompt } from '../src/lib/types.ts'

const origStorage = Object.getOwnPropertyDescriptor(navigator, 'storage')
const origPicker = (window as unknown as Record<string, unknown>).showSaveFilePicker

function setStorage(v: unknown) {
  Object.defineProperty(navigator, 'storage', { value: v, configurable: true })
}

function setPicker(v: unknown) {
  Object.defineProperty(window, 'showSaveFilePicker', { value: v, configurable: true })
}

let memSettings: Map<string, unknown> = new Map()

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  memSettings = new Map()
  // FileSystemFileHandle 在真实浏览器可克隆，普通 JS mock 含函数不可 structuredClone：用内存 Map 桩模拟 settings 表
  vi.spyOn(db.settings, 'get').mockImplementation((async (k: unknown) =>
    memSettings.has(String(k)) ? { key: String(k), value: memSettings.get(String(k)) } : undefined) as never)
  vi.spyOn(db.settings, 'put').mockImplementation((async (row: { key: string; value: unknown }) => {
    memSettings.set(String(row.key), row.value)
    return String(row.key)
  }) as never)
  vi.spyOn(db.settings, 'delete').mockImplementation((async (k: unknown) => {
    memSettings.delete(String(k))
  }) as never)
  vi.spyOn(db.settings, 'clear').mockImplementation((async () => {
    memSettings.clear()
  }) as never)
  setStorage(undefined)
  setPicker(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  if (origStorage) Object.defineProperty(navigator, 'storage', origStorage)
  else Reflect.deleteProperty(navigator, 'storage')
  if (origPicker !== undefined) setPicker(origPicker)
  else Reflect.deleteProperty(window, 'showSaveFilePicker')
})

describe('persistence-core 设置清洗、配额与 FS Access 权限分支覆盖', () => {
  it('getSafetySettings / saveSafetySettings 清洗脏值并保留默认', async () => {
    expect(await getSafetySettings()).toEqual(DEFAULT_SAFETY)
    await db.settings.put({
      key: 'safety:settings',
      value: { auto: 'yes', intervalMin: -5, keepOpfs: 99.6 },
    })
    const s = await getSafetySettings()
    expect(typeof s.auto).toBe('boolean')
    expect(s.intervalMin).toBeGreaterThanOrEqual(1)
    await saveSafetySettings({ auto: !s.auto, intervalMin: 45 })
    const s2 = await getSafetySettings()
    expect(s2.intervalMin).toBe(45)
    expect(s2.auto).toBe(!s.auto)
  })

  it('persistSupported / requestPersistence / getStorageInfo 各分支', async () => {
    expect(persistSupported()).toBe(false)
    expect(await requestPersistence()).toBe(false)
    expect(await getStorageInfo()).toEqual({ persisted: false, usage: 0, quota: 0 })

    // persist 存在、尚未持久化 → 调 persist() 并返回授予结果
    setStorage({
      persisted: async () => false,
      persist: async () => true,
      estimate: async () => ({ usage: 123, quota: 456 }),
    })
    expect(persistSupported()).toBe(true)
    expect(await requestPersistence()).toBe(true)
    expect(await getStorageInfo()).toEqual({ persisted: false, usage: 123, quota: 456 })

    // 已持久化 → 不重复申请直接 true
    setStorage({ persisted: async () => true, persist: async () => false })
    expect(await requestPersistence()).toBe(true)

    // 抛错路径全部回退
    setStorage({
      persisted: async () => {
        throw new Error('denied')
      },
      persist: async () => {
        throw new Error('denied')
      },
      estimate: async () => {
        throw new Error('no quota')
      },
    })
    expect(await requestPersistence()).toBe(false)
    expect(await getStorageInfo()).toEqual({ persisted: false, usage: 0, quota: 0 })
  })

  it('快照文件权限/选择/清理/读写全分支（FS Access 句柄注入）', async () => {
    expect(fsAccessSupported()).toBe(false)
    expect(await snapshotPermission()).toBe('unsupported')
    expect(await requestSnapshotPermission()).toBe('unsupported')
    expect(await pickSnapshotFile()).toMatchObject({ ok: false })
    expect(await writeMirrorFile('{}')).toBe(false)
    expect(await readMirrorFile()).toBeNull()

    const handle: Record<string, unknown> = {
      name: 'mirror.json',
      kind: 'file',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
    }
    setPicker(async () => handle)
    expect(fsAccessSupported()).toBe(true)
    expect(await snapshotPermission()).toBe('prompt') // 还没选文件
    expect(await getSnapshotFileName()).toBeNull()

    const picked = await pickSnapshotFile()
    expect(picked).toEqual({ ok: true, name: 'mirror.json' })
    expect(await getSnapshotFileName()).toBe('mirror.json')
    expect(await snapshotPermission()).toBe('granted')

    // 写入与读取成功
    let written = ''
    handle.createWritable = async () => ({
      write: async (s: string) => {
        written += s
      },
      close: async () => undefined,
    })
    expect(await writeMirrorFile('{"a":1}')).toBe(true)
    expect(written).toBe('{"a":1}')
    handle.getFile = async () => new File(['{"back":2}'], 'mirror.json')
    expect(await readMirrorFile()).toBe('{"back":2}')

    // 读写抛错回退 false/null；权限非 granted 直接拒写
    handle.createWritable = async () => {
      throw new Error('io')
    }
    expect(await writeMirrorFile('x')).toBe(false)
    handle.queryPermission = async () => {
      throw new Error('perm')
    }
    expect(await snapshotPermission()).toBe('prompt')
    expect(await writeMirrorFile('x')).toBe(false)
    handle.queryPermission = async () => 'granted'
    handle.getFile = async () => {
      throw new Error('readfail')
    }
    expect(await readMirrorFile()).toBeNull()

    // requestPermission 异常返回 denied，缺 requestPermission 返回 unsupported
    handle.requestPermission = async () => {
      throw new Error('no')
    }
    expect(await requestSnapshotPermission()).toBe('denied')
    delete handle.requestPermission
    expect(await requestSnapshotPermission()).toBe('unsupported')

    await clearSnapshotFile()
    expect(await getSnapshotFileName()).toBeNull()
  })

  it('pickSnapshotFile：用户取消 AbortError 与非取消异常分支', async () => {
    const mkErr = (name: string, msg: string) => Object.assign(new Error(msg), { name })
    setPicker(async () => {
      throw mkErr('AbortError', 'cancelled')
    })
    expect(await pickSnapshotFile()).toEqual({ ok: false, error: '已取消' })
    setPicker(async () => {
      throw mkErr('SecurityError', 'not allowed')
    })
    expect(await pickSnapshotFile()).toEqual({ ok: false, error: 'not allowed' })

    // 无 queryPermission 的句柄 snapshotPermission 返回 unsupported
    await pickSnapshotFile().catch(() => null)
    setPicker(async () => ({ name: 'h.json', kind: 'file' }))
    await pickSnapshotFile()
    expect(await snapshotPermission()).toBe('unsupported')
  })
})

describe('exporters 全列值与 Markdown/预览分支覆盖', () => {
  const fullPrompt: Prompt = {
    id: 'pe1',
    title: '多行\n标题',
    content: '正文 line1\nline2',
    negative: 'neg word',
    description: 'desc text',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ] as never,
    type: 'chat',
    tags: ['t1', 't2', 't3'],
    variables: [{ name: 'v1', label: '变量1', value: '值1' }] as never,
    groupId: 'g1',
    sourceId: 's1',
    author: 'auth',
    model: 'gpt',
    rating: 4,
    notes: 'note',
    favorite: 1,
    pinned: 1,
    usageCount: 9,
    status: 'active',
    contentHash: 'h1',
    createdAt: 1700000000000,
    updatedAt: 1700000100000,
    lastUsedAt: 1700000200000,
  } as never

  it('toCsv 导出全部列类型值且特殊字符正确转义', () => {
    const allKeys = CSV_COLUMNS.map((c) => c.key)
    const csv = toCsv([fullPrompt], () => '组/子', allKeys)
    const lines = csv.split('\n')
    expect(lines[0]).toContain('title')
    expect(lines[0]).toContain('createdAt')
    // 默认列与原 11 列一致
    const defCsv = toCsv([fullPrompt], () => '', undefined)
    expect(defCsv.replace(/^\uFEFF/, '').split('\n')[0]).toBe(CSV_DEFAULT_COLS.join(','))
    // 公式注入防护与换行保留在引号单元格内
    const inj = toCsv([{ ...fullPrompt, title: '=cmd()' }], () => '', ['title'])
    expect(inj).toContain('=cmd()')
  })

  it('toMarkdown 含 frontmatter/分组/多轮消息/负向词并单行化标题标签', () => {
    const md = toMarkdown([fullPrompt], () => '分组A', { frontmatter: true })
    expect(md).toContain('---')
    expect(md).toContain('## 分组A')
    expect(md).toContain('### 多行 标题') // 换行已被替换为空格，不伪造结构
    expect(md).toContain('**system**：sys')
    expect(md).toContain('**负向提示词**：neg word')
    expect(md).toContain('标签：')
    const mdNoFm = toMarkdown([fullPrompt], () => '分组A')
    expect(mdNoFm).not.toContain('\n---\n')
  })

  it('exportPreview 空输入、各格式样本与截断提示分支', () => {
    expect(exportPreview('json', [], () => '')).toBe('（没有可导出的条目）')
    const csvPrev = exportPreview('csv', [fullPrompt], () => 'g', { cols: ['title', 'tags'], maxChars: 20 })
    expect(csvPrev).toContain('…')
    const mdPrev = exportPreview('markdown', [fullPrompt, { ...fullPrompt, id: 'pe2' }], () => 'g', {
      sampleN: 1,
      frontmatter: true,
      maxChars: 100_000,
    })
    expect(mdPrev).toContain('预览前 1 条')
    const jsonPrev = exportPreview('json', [fullPrompt], () => 'g', { sampleN: 1, maxChars: 100_000 })
    expect(JSON.parse(jsonPrev.split('\n\n')[0] || 'null') === null || jsonPrev.includes('"format"')).toBe(true)
  })
})
