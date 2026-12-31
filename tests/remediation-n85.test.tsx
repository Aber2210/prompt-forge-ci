import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, screen, fireEvent, render } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { db } from '../src/lib/db.ts'
import type { Prompt, RawPrompt, Source } from '../src/lib/types.ts'
import { promptHashOf } from '../src/lib/utils.ts'
import { MAX_IMPORT_ITEMS } from '../src/lib/syncguard.ts'
import { importRawPrompts, syncSource } from '../src/lib/import-actions.ts'
import { addSource } from '../src/lib/organize-actions.ts'
import { objectToRaw } from '../src/lib/importer-fields.ts'
import { fromUnknown, parsePromptsDetailedCore } from '../src/lib/import-parsers.ts'
import { parsePromptsDetailed } from '../src/lib/importers.ts'
import { manifestToCsv, type ProjectManifest } from '../src/lib/manifest.ts'
import { createZipAsync } from '../src/lib/zip.ts'
import { bytesToBase64 as sharedEncode, base64ToBytes as sharedDecode } from '../src/lib/base64.ts'
import { bytesToBase64 as httpEncode, base64ToBytes as httpDecode } from '../src/lib/http.ts'
import { toBase64 as authEncode, fromBase64 as authDecode } from '../src/lib/syncauth.ts'
import { useImportParse } from '../src/components/import/useImportParse.ts'
import { SourcesDialog } from '../src/components/SourcesDialog.tsx'
import { getLang, translate } from '../src/lib/i18n.ts'
import { useUI } from '../src/store.ts'

const importerCtl = vi.hoisted(() => ({
  fetchText: null as null | ((url: string, headers?: string, proxy?: string) => Promise<string>),
}))
const actionsMockCtl = vi.hoisted(() => ({
  syncSource: null as null | ((id: string, opts?: { silent?: boolean }) => Promise<unknown>),
}))

vi.mock('../src/lib/importers.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/importers.ts')>()
  return {
    ...actual,
    fetchText: (...args: Parameters<typeof actual.fetchText>) =>
      importerCtl.fetchText ? importerCtl.fetchText(args[0], args[1], args[2]) : actual.fetchText(...args),
  }
})

vi.mock('../src/lib/actions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/actions.ts')>()
  return {
    ...actual,
    syncSource: (...args: Parameters<typeof actual.syncSource>) =>
      actionsMockCtl.syncSource
        ? (actionsMockCtl.syncSource(...(args as [string, { silent?: boolean }?])) as ReturnType<
            typeof actual.syncSource
          >)
        : actual.syncSource(...args),
  }
})

const mkSourceRow = (id: string, extra: Partial<Source> = {}): Source => ({
  id,
  name: `源-${id}`,
  url: `https://example.com/${id}.json`,
  format: 'json',
  kind: 'remote',
  enabled: 1,
  groupId: null,
  itemCount: 0,
  createdAt: 100,
  updatedAt: 100,
  ...extra,
})

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  importerCtl.fetchText = null
  actionsMockCtl.syncSource = null
  useUI.setState({ toasts: [] })
  localStorage.clear()
})

afterEach(() => {
  importerCtl.fetchText = null
  actionsMockCtl.syncSource = null
  vi.restoreAllMocks()
})

describe('M-053 空标题导入 hash 与落库行 title/content 一致，手动重导去重', () => {
  it('空标题回退标题参与哈希：row.contentHash === promptHashOf(row)，同文件重导不重复入库', async () => {
    const raw = { title: '   ', content: '这是一段正文，用来触发空标题回退标题与指纹一致性校验。' }
    const r1 = await importRawPrompts([raw], { sourceId: null, dedupe: true })
    expect(r1.added).toBe(1)
    const row = (await db.prompts.toArray())[0]
    expect(row.contentHash).toBe(promptHashOf(row))

    const r2 = await importRawPrompts([raw], { sourceId: null, dedupe: true })
    expect(r2.added).toBe(0)
    expect(r2.skipped).toBe(1)
    expect(await db.prompts.count()).toBe(1)
  })
})

describe('M-054/F-33 空正文跳过计入 skipped', () => {
  it('含空正文条目的导入 skipped 计数与实际跳过一致', async () => {
    const raws: RawPrompt[] = [
      { title: 'ok', content: 'valid content' },
      { title: 'e1', content: '' },
      { title: 'e2', content: '    ' },
    ]
    const r = await importRawPrompts(raws, { sourceId: null, dedupe: true })
    expect(r.added).toBe(1)
    expect(r.skipped).toBe(2)
    expect(r.ids).toHaveLength(1)
    expect(await db.prompts.count()).toBe(1)
  })
})

describe('M-055/F-17 跨源 byHash 命中不改写他人 sourceId/remoteId/updatedAt，源计数不漂移', () => {
  it('源 B 同步命中源 A 的同 hash 条目：不改归属、不新增重复、源计数与 DB 一致', async () => {
    await db.sources.put(mkSourceRow('srcA', { itemCount: 1 }))
    await db.sources.put(mkSourceRow('srcB', { itemCount: 0 }))
    const hash = promptHashOf({ title: 'Shared', content: 'shared body text' })
    const existing: Prompt = {
      id: 'p_shared',
      title: 'Shared',
      content: 'shared body text',
      type: 'text',
      tags: [],
      variables: [],
      contentHash: hash,
      status: 'active',
      favorite: 0,
      pinned: 0,
      usageCount: 0,
      groupId: null,
      sourceId: 'srcA',
      remoteId: 'ra',
      createdAt: 100,
      updatedAt: 111,
    } as Prompt
    await db.prompts.put(existing)

    await importRawPrompts([{ title: 'Shared', content: 'shared body text', remoteId: 'rb' }], {
      sourceId: 'srcB',
      dedupe: true,
    })

    const after = (await db.prompts.get('p_shared'))!
    expect(after.sourceId).toBe('srcA')
    expect(after.remoteId).toBe('ra')
    expect(after.updatedAt).toBe(111)
    expect(await db.prompts.count()).toBe(1)
    expect((await db.sources.get('srcB'))?.itemCount).toBe(0)
    expect((await db.sources.get('srcA'))?.itemCount).toBe(1)
  })
})

describe('M-056/F-14 批内去重回填与同一 prev 多次 update 防静默覆盖', () => {
  it('同一批内 3 条完全相同条目 dedupe 后只插入 1 条、跳过 2 条', async () => {
    const r = await importRawPrompts(
      [
        { title: 'D', content: 'same body' },
        { title: 'D', content: 'same body' },
        { title: 'D', content: 'same body' },
      ],
      { sourceId: null, dedupe: true },
    )
    expect(r.added).toBe(1)
    expect(r.skipped).toBe(2)
    expect(await db.prompts.count()).toBe(1)
  })

  it('两条不同 raws 命中同一 prev 时 toUpdate 同 id 不重复写、不静默丢失，ids 无重复', async () => {
    await db.sources.put(mkSourceRow('srcU'))
    await importRawPrompts([{ title: 'UniqueT', content: 'orig' }], { sourceId: 'srcU', dedupe: true })
    const r = await importRawPrompts(
      [
        { title: 'UniqueT', content: 'new body A' },
        { title: 'UniqueT', content: 'new body B' },
      ],
      { sourceId: 'srcU', dedupe: true, lastSyncAt: 0 },
    )
    expect(r.updated).toBeLessThanOrEqual(1)
    expect(new Set(r.ids).size).toBe(r.ids.length)
    expect(await db.prompts.where('sourceId').equals('srcU').count()).toBe(1)
  })
})

describe('M-057/F-15 importRawPrompts 单事务原子性：tags 写失败整体回滚', () => {
  it('ensureTags 阶段失败时 prompts/groups/sources 均回滚无半截提交', async () => {
    await db.sources.put(mkSourceRow('srcTX'))
    const spy = vi.spyOn(db.tags, 'bulkPut').mockRejectedValueOnce(new Error('injected tag bulkPut failure'))
    let err: unknown = null
    try {
      await importRawPrompts(
        [{ title: 'tx item', content: 'body', tags: ['brand_new_tag_never_exist'], group: 'BrandNewGroupTX' }],
        { sourceId: 'srcTX', groupMode: 'auto', dedupe: true, extraTags: ['extra_tag_tx'] },
      )
    } catch (e) {
      err = e
    } finally {
      spy.mockRestore()
    }
    expect(err).toBeTruthy()
    expect(await db.prompts.count()).toBe(0)
    expect(await db.groups.count()).toBe(0)
    expect((await db.sources.get('srcTX'))?.lastSyncAt).toBeUndefined()
  })
})

describe('M-058 syncSource 同源并发 single-flight', () => {
  it('同一 sourceId 并发 3 次 syncSource 只下载与导入一次，10 条不变 30 条', async () => {
    const s = await addSource({ name: 'feed', url: 'https://example.com/feed.json', format: 'json' })
    const payload = JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ title: `t${i}`, content: `body ${i}` })))
    let fetchCalls = 0
    importerCtl.fetchText = async () => {
      fetchCalls++
      await new Promise((r) => setTimeout(r, 40))
      return payload
    }
    const [r1, r2, r3] = await Promise.all([syncSource(s.id), syncSource(s.id), syncSource(s.id)])
    expect(fetchCalls).toBe(1)
    expect(r1.added).toBe(10)
    expect(r2.added).toBe(10)
    expect(r3.added).toBe(10)
    expect(await db.prompts.where('sourceId').equals(s.id).count()).toBe(10)
  })
})

describe('M-059/F-19 assertShallowNesting 跳过字符串字面量括号', () => {
  it('正文含大量 {{var}} 与未闭合 JSON 花括号示例不误判过深；真实超深数组仍拒绝', async () => {
    const tricky = '模板 {{var}} 示例：' + '{"a":'.repeat(1600) + '['.repeat(1500) + '}'.repeat(400)
    const text = JSON.stringify([{ title: 'tpl', content: tricky }])
    const res = await parsePromptsDetailedCore(text, 'json')
    expect(res.prompts).toHaveLength(1)
    expect(res.prompts[0].content).toContain('模板')

    const deep = '['.repeat(1100) + '1' + ']'.repeat(1100)
    await expect(parsePromptsDetailedCore(deep, 'json')).rejects.toThrow(/嵌套过深/)
  })
})

describe('M-060/F-18 ChatGPT 汇聚 DAG 主链改为多项式记忆化 DP（禁指数枚举全部简单路径）', () => {
  it('20 层二层交汇 DAG（约 104.8 万条简单路径）在限时内解析并选出正确主链', async () => {
    const L = 20
    const mkNode = (
      id: string,
      parent: string | null,
      children: string[],
      role: 'user' | 'assistant',
      text: string,
    ) => ({
      id,
      parent,
      children,
      message: { author: { role }, content: { content_type: 'text', parts: [text] } },
    })
    const mapping: Record<string, unknown> = {}
    const l0 = ['c0_a', 'c0_b']
    mapping.root = mkNode('root', null, l0, 'user', 'start')
    for (let i = 0; i < L; i++) {
      const a = `c${i}_a`
      const b = `c${i}_b`
      const nextChildren = i + 1 < L ? [`c${i + 1}_a`, `c${i + 1}_b`] : ['leaf']
      // 通过 children 连接为完全二分 DAG（mapping.children 是 ChatGPT 标准字段）
      mapping[a] = mkNode(
        a,
        i === 0 ? 'root' : `c${i - 1}_a`,
        nextChildren,
        i % 2 === 0 ? 'assistant' : 'user',
        `msg-${a}`,
      )
      mapping[b] = mkNode(
        b,
        i === 0 ? 'root' : `c${i - 1}_b`,
        nextChildren,
        i % 2 === 0 ? 'assistant' : 'user',
        `msg-${b}`,
      )
    }
    mapping.leaf = mkNode('leaf', `c${L - 1}_a`, [], 'assistant', 'final-answer')
    const convo = { title: 'DAG 对话', create_time: 1, update_time: 2, mapping }
    const json = JSON.stringify([convo])

    const t0 = performance.now()
    const r = await parsePromptsDetailedCore(json, 'json')
    const elapsed = performance.now() - t0
    expect(r.prompts).toHaveLength(1)
    const msgs = r.prompts[0].messages ?? []
    expect(msgs[0].content).toBe('start')
    expect(msgs.at(-1)?.content).toBe('final-answer')
    // 根(1) + L 层 + leaf(1) = L+2 个含有效消息节点
    expect(msgs.length).toBe(L + 2)
    expect(elapsed).toBeLessThan(1000)
  }, 30000)
})

describe('M-061 fromUnknown 与 CSV 先限量检查再 map，超限不在全量数组上分配 RawPrompt', () => {
  it('超大 JSON 数组与 CSV 在 map 前拒绝，不对原始超大数组执行 .map', async () => {
    const bigJsonArr = Array.from({ length: MAX_IMPORT_ITEMS + 20 }, (_, i) => `item content ${i}`)
    const csvRows = MAX_IMPORT_ITEMS + 20
    const csvText = 'title,content\n' + Array.from({ length: csvRows }, (_, i) => `t${i},c${i}`).join('\n')

    const origMap = Array.prototype.map
    let mappedHuge = 0
    const spy = vi.spyOn(Array.prototype, 'map').mockImplementation(function (
      this: unknown[],
      cb: (...cbArgs: never[]) => unknown,
      ...rest: unknown[]
    ) {
      if (Array.isArray(this) && this.length > MAX_IMPORT_ITEMS + 1) mappedHuge++
      return origMap.call(this, cb as never, ...(rest as never[]))
    } as never)
    let jsonErr: unknown
    let csvErr: unknown
    try {
      try {
        fromUnknown(bigJsonArr)
      } catch (e) {
        jsonErr = e
      }
      try {
        await parsePromptsDetailedCore(csvText, 'csv')
      } catch (e) {
        csvErr = e
      }
    } finally {
      spy.mockRestore()
    }
    expect(jsonErr).toBeTruthy()
    expect(csvErr).toBeTruthy()
    expect(mappedHuge).toBe(0)
  }, 30000)
})

describe('M-062 parseJsonl 行错误计数透出与导入向导提示', () => {
  it('JSONL 含 2 好行 8 坏行：parsePromptsDetailed 返回 parseErrors.syntax=8，向导 toast 提示跳过 8 行', async () => {
    const text = [
      '{"title":"A","content":"a"}',
      '{broken json',
      '{"title":"B","content":"b"}',
      ...Array.from({ length: 7 }, (_, i) => `bad line ${i}`),
    ].join('\n')
    const res = (await parsePromptsDetailed(text, 'jsonl')) as unknown as {
      prompts: unknown[]
      parseErrors?: { syntax: number; invalidItem: number }
    }
    expect(res.prompts).toHaveLength(2)
    expect(res.parseErrors?.syntax).toBe(8)

    useUI.setState({ toasts: [] })
    const { result } = renderHook(() => useImportParse({ open: true, onParsed: () => {} }))
    act(() => {
      result.current.setFormat('jsonl')
      result.current.setRawText(text)
    })
    await act(async () => {
      await result.current.doParseText()
    })
    expect(result.current.raws.length).toBe(2)
    expect(result.current.parseErrors?.syntax).toBe(8)
    expect(useUI.getState().toasts.some((t) => t.message.includes('8') && /跳过|skipped/i.test(t.message))).toBe(true)
  })
})

describe('M-063/F-16 objectToRaw 与 importRawPrompts 保留 params', () => {
  it('JSON 对象 params 与 CSV JSON 字符串 params 均解析保留并落库', async () => {
    const rJson = objectToRaw({ title: 'P', content: 'C', params: { seed: 7, sampler: 'euler' } })
    expect(rJson?.params).toEqual({ seed: 7, sampler: 'euler' })

    const rCsv = objectToRaw({ title: 'P2', content: 'C', params: '{"steps":30,"cfg_scale":7}' }, undefined, true)
    expect(rCsv?.params).toEqual({ steps: 30, cfg_scale: 7 })

    const imp = await importRawPrompts([{ title: 'P3', content: 'C', params: { seed: 99, steps: 20 } }], {
      sourceId: null,
    })
    expect(imp.added).toBe(1)
    const row = (await db.prompts.toArray())[0]
    expect(row.params).toMatchObject({ seed: 99, steps: 20 })
  })
})

describe('M-066 manifestToCsv 输出 UTF-8 BOM 复用共享 CSV 序列化', () => {
  it('中文表头前带 \\uFEFF BOM 且单元格转义一致', () => {
    const m = {
      shots: [
        {
          index: 1,
          durationSec: 5,
          camera: '特写',
          action: '微笑',
          dialogue: '你好,世界',
          prompt: 'p',
          negative: '',
          status: 'draft',
          promptRef: '',
          assets: [],
        },
      ],
    } as unknown as ProjectManifest
    const csv = manifestToCsv(m)
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv.startsWith('\uFEFF镜号')).toBe(true)
    expect(csv).toContain('"你好,世界"')
  })
})

describe('M-101 zip uniqueName 中央目录不产生重复路径', () => {
  it('输入 a.txt、a-2.txt、a.txt 生成三个互不相同的条目名', async () => {
    const blob = await createZipAsync([
      { name: 'a.txt', data: new Uint8Array([1]) },
      { name: 'a-2.txt', data: new Uint8Array([2]) },
      { name: 'a.txt', data: new Uint8Array([3]) },
    ])
    const buf = new Uint8Array(await blob.arrayBuffer())
    const dv = new DataView(buf.buffer)
    let eocd = -1
    for (let i = buf.length - 22; i >= 0; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocd = i
        break
      }
    }
    expect(eocd).toBeGreaterThan(0)
    const count = dv.getUint16(eocd + 10, true)
    let ptr = dv.getUint32(eocd + 16, true)
    const names: string[] = []
    const dec = new TextDecoder()
    for (let n = 0; n < count; n++) {
      expect(dv.getUint32(ptr, true)).toBe(0x02014b50)
      const nameLen = dv.getUint16(ptr + 28, true)
      const extraLen = dv.getUint16(ptr + 30, true)
      const commentLen = dv.getUint16(ptr + 32, true)
      names.push(dec.decode(buf.subarray(ptr + 46, ptr + 46 + nameLen)))
      ptr += 46 + nameLen + extraLen + commentLen
    }
    expect(names).toHaveLength(3)
    expect(new Set(names).size).toBe(3)
    expect(names.sort()).toEqual(['a-3.txt', 'a-2.txt', 'a.txt'].sort())
  })
})

describe('M-041 SourcesDialog syncAll 有界并发下载且不逐源弹 toast', () => {
  it('4 个启用源并发峰值 ≥2 且 ≤3，全程只弹 1 条汇总 toast', async () => {
    const sources = Array.from({ length: 4 }, (_, i) => mkSourceRow(`s_${i}`, { name: `S${i}` }))
    let active = 0
    let maxActive = 0
    actionsMockCtl.syncSource = async (id, opts) => {
      if (!opts?.silent) useUI.getState().toast(`single toast ${id}`)
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 60))
      active--
      return { added: 1, updated: 0, skipped: 0, conflicted: 0, revived: 0, ids: [] }
    }

    render(<SourcesDialog open onClose={() => {}} sources={sources} groups={[]} />)
    const syncAllBtn = screen
      .getAllByRole('button')
      .find((b) => b.textContent?.includes(translate(getLang(), 'sources.syncAll')))
    expect(syncAllBtn).toBeTruthy()
    fireEvent.click(syncAllBtn!)

    for (let i = 0; i < 40 && useUI.getState().toasts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(maxActive).toBeGreaterThanOrEqual(2)
    expect(maxActive).toBeLessThanOrEqual(3)
    const toasts = useUI.getState().toasts
    expect(toasts).toHaveLength(1)
    expect(toasts[0].kind).toBe('ok')
    expect(toasts.some((t) => t.message.includes('single toast'))).toBe(false)
  })
})

describe('M-045/F-34 useImportParse changeMode 与 doFetch 失败清空旧 raws 预览', () => {
  it('来源 A 解析成功后切到 url 模式或新 URL 抓取失败，raws 清空防以 URL B 导入 A 条目', async () => {
    importerCtl.fetchText = async (url) => {
      if (url.includes('url-a')) return JSON.stringify([{ title: 'FromA', content: 'content A' }])
      throw new Error('fetch failed B')
    }
    const { result } = renderHook(() => useImportParse({ open: true, onParsed: () => {} }))

    await act(async () => {
      result.current.setUrl('https://example.com/url-a.json')
    })
    await act(async () => {
      await result.current.doFetch()
    })
    expect(result.current.raws).toHaveLength(1)

    act(() => result.current.setMode('text'))
    expect(result.current.raws).toEqual([])

    // 再导入一次 A，随后 URL B 抓取失败也应清空 A 的 raws
    act(() => result.current.setMode('url'))
    await act(async () => {
      result.current.setUrl('https://example.com/url-a.json')
    })
    await act(async () => {
      await result.current.doFetch()
    })
    expect(result.current.raws).toHaveLength(1)

    await act(async () => {
      result.current.setUrl('https://example.com/url-b.json')
    })
    await act(async () => {
      await result.current.doFetch()
    })
    expect(result.current.raws).toEqual([])
  })
})

describe('M-047 bytesToBase64/base64ToBytes 单一共享实现复用', () => {
  it('http/base64 模块函数引用一致，bundle-crypto 与 syncauth 委托共享编解码且往返一致', () => {
    expect(httpEncode).toBe(sharedEncode)
    expect(httpDecode).toBe(sharedDecode)
    const bcSrc = readFileSync(resolve(process.cwd(), 'src/lib/bundle-crypto.ts'), 'utf8')
    const authSrc = readFileSync(resolve(process.cwd(), 'src/lib/syncauth.ts'), 'utf8')
    expect(bcSrc).not.toContain('const CHUNK = 0x8000')
    expect(authSrc).not.toContain('s += String.fromCharCode(bytes[i])')

    const bytes = new Uint8Array([0, 1, 2, 250, 255, 128])
    expect(Array.from(authDecode(authEncode(bytes)))).toEqual(Array.from(bytes))
    expect(Array.from(sharedDecode(sharedEncode(bytes)))).toEqual(Array.from(bytes))
  })
})

/* === N90 focused re-review assertions === */
describe('N90 聚焦 F-34 抓取后手动改 URL 清空旧预览并使在途响应失效', () => {
  it('URL A 抓取成功后手改 setUrl(urlB) 未重抓时立即清空 raws', async () => {
    importerCtl.fetchText = async () => JSON.stringify([{ title: 'FromA', content: 'content A' }])
    const { result } = renderHook(() => useImportParse({ open: true, onParsed: () => {} }))
    await act(async () => {
      result.current.setUrl('https://example.com/url-a.json')
    })
    await act(async () => {
      await result.current.doFetch()
    })
    expect(result.current.raws).toHaveLength(1)

    act(() => {
      result.current.setUrl('https://example.com/url-b.json')
    })
    expect(result.current.raws).toEqual([])
  })

  it('URL A 抓取在途时用户改 setUrl(urlB)，A 的迟到响应不得回填 raws', async () => {
    let releaseA: (v: string) => void = () => {}
    importerCtl.fetchText = async (u: string) => {
      if (u.includes('url-a')) {
        return new Promise<string>((r) => {
          releaseA = r
        })
      }
      return JSON.stringify([{ title: 'FromB', content: 'content B' }])
    }
    const { result } = renderHook(() => useImportParse({ open: true, onParsed: () => {} }))
    await act(async () => {
      result.current.setUrl('https://example.com/url-a.json')
    })
    let pFetch!: Promise<void>
    await act(async () => {
      pFetch = result.current.doFetch()
      await Promise.resolve()
    })
    act(() => {
      result.current.setUrl('https://example.com/url-b.json')
    })
    await act(async () => {
      releaseA(JSON.stringify([{ title: 'FromA', content: 'late A' }]))
      await pFetch
    })
    expect(result.current.raws).toEqual([])
  })
})
