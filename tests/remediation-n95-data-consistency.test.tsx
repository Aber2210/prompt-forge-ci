import { fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db, seedIfEmpty, setSetting } from '../src/lib/db.ts'
import { updatePrompt } from '../src/lib/prompt-actions.ts'
import { importRawPrompts } from '../src/lib/import-actions.ts'
import { clearAllData, importBundle } from '../src/lib/backup-actions.ts'
import { toJsonBundle } from '../src/lib/exporters.ts'
import { buildBundle } from '../src/lib/sync-config.ts'
import { loadConflicts } from '../src/lib/sync.ts'
import { resolveSyncConflict } from '../src/lib/prompt-batch-actions.ts'
import { deleteForever } from '../src/lib/prompt-actions.ts'
import { mergeBundles } from '../src/lib/merge.ts'
import { tombRawId } from '../src/lib/tombstones.ts'
import { takeSnapshot } from '../src/lib/persistence-snapshot.ts'
import { fetchText } from '../src/lib/importers.ts'
import type { Prompt, Source } from '../src/lib/types.ts'
import { promptHashOf } from '../src/lib/utils.ts'

const ctl = vi.hoisted(() => ({
  mirrorWrites: [] as string[],
  failMirrorWrite: false,
  mirrorName: null as string | null,
}))

vi.mock('../src/lib/markdown.ts', () => ({ renderMarkdown: async (s: string) => `<p>${s}</p>` }))

vi.mock('../src/lib/persistence-core.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/persistence-core.ts')>()
  return {
    ...actual,
    writeMirrorFile: async (json: string) => {
      if (ctl.failMirrorWrite) return false
      ctl.mirrorWrites.push(json)
      return true
    },
    getSnapshotFileName: async () => ctl.mirrorName,
    pickSnapshotFile: async () => ({ ok: true, name: 'mirror.json' }),
    requestSnapshotPermission: async () => 'granted',
  }
})

const mkPrompt = (id: string, extra: Partial<Prompt> = {}): Prompt => {
  const base: Prompt = {
    id,
    title: 'T_' + id,
    content: 'C_' + id,
    type: 'text',
    tags: [],
    variables: [],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    groupId: null,
    sourceId: null,
    contentHash: '',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }
  const merged: Prompt = { ...base, ...extra }
  merged.contentHash =
    extra.contentHash ??
    promptHashOf({ title: merged.title, content: merged.content, negative: merged.negative, messages: merged.messages })
  return merged
}

const mkSource = (id: string, lastSyncAt = 1_700_000_000_000): Source => ({
  id,
  name: 'S_' + id,
  url: 'https://example.com/' + id + '.json',
  format: 'auto',
  kind: 'remote',
  enabled: 1,
  groupId: null,
  itemCount: 0,
  lastSyncAt,
  createdAt: lastSyncAt,
  updatedAt: lastSyncAt,
})

function installFakeOpfs() {
  const written: string[] = []
  const dir = {
    getFileHandle: async (name: string) => ({
      name,
      kind: 'file',
      createWritable: async () => ({
        write: async (txt: string) => {
          written.push(txt)
        },
        close: async () => undefined,
      }),
      getFile: async () => ({ size: 1, lastModified: Date.now() }),
    }),
    removeEntry: async () => undefined,
    values: async function* () {
      // 测试只关心写入返回成功，无需枚举历史快照
    },
  }
  const root = {
    getDirectoryHandle: async () => dir,
  }
  Object.defineProperty(navigator, 'storage', {
    value: { getDirectory: async () => root },
    configurable: true,
  })
  return written
}

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) await t.clear()
  })
  ctl.mirrorWrites = []
  ctl.failMirrorWrite = false
  ctl.mirrorName = null
  installFakeOpfs()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('N95 Wave 2b：数据与同步一致性', () => {
  it('PM-01: 源冲突本地编辑在后续第 2、第 3 次同步中持续保留，不被推进后的 lastSyncAt 吞掉', async () => {
    let nowVal = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => nowVal)
    const s = mkSource('src_p1', nowVal)
    await db.sources.put(s)

    nowVal += 1000
    await importRawPrompts([{ title: 'T', content: 'remote v1', remoteId: 'r1' }], {
      sourceId: 'src_p1',
      lastSyncAt: s.lastSyncAt,
      dedupe: true,
    })
    const row = (await db.prompts.where('sourceId').equals('src_p1').first())!

    nowVal += 1000
    await updatePrompt(row.id, { content: 'LOCAL EDIT' })

    // 同步 2、同步 3：远端持续修改，本地已改保留必须跨多次同步持续有效
    for (const remoteContent of ['remote v2', 'remote v3']) {
      nowVal += 1000
      const curSrc = (await db.sources.get('src_p1'))!
      await importRawPrompts([{ title: 'T', content: remoteContent, remoteId: 'r1' }], {
        sourceId: 'src_p1',
        lastSyncAt: curSrc.lastSyncAt,
        dedupe: true,
      })
      expect((await db.prompts.get(row.id))?.content).toBe('LOCAL EDIT')
    }
  }, 20_000)

  it('PM-02: JSON 合并还原不覆盖较新本地行，且还原已删条目会清理本地墓碑、合并后不再二次消失', async () => {
    let nowVal = 1_700_000_100_000
    vi.spyOn(Date, 'now').mockImplementation(() => nowVal)

    const pOld = mkPrompt('pm_bk_old', { title: '备份里的旧标题', updatedAt: 1000, createdAt: 1000 })
    const pDel = mkPrompt('pm_bk_del', { title: '要从备份救回', updatedAt: 1000, createdAt: 1000 })
    // toJsonBundle 本身已返回 JSON 字符串
    const jsonOld = toJsonBundle([pOld], [], [])
    const jsonDel = toJsonBundle([pDel], [], [])

    // 1) 本地较新行不被旧备份覆盖
    await db.prompts.put(pOld)
    nowVal += 50_000
    await updatePrompt('pm_bk_old', { title: '本地更新后的新标题' })
    await importBundle(jsonOld)
    expect((await db.prompts.get('pm_bk_old'))?.title).toBe('本地更新后的新标题')

    // 2) 彻底删除后再导入备份：行恢复且本地墓碑被清除，跨端 merge 存活
    await db.prompts.put(pDel)
    await deleteForever(['pm_bk_del'])
    expect(await db.prompts.get('pm_bk_del')).toBeUndefined()
    nowVal += 50_000
    await importBundle(jsonDel)
    const restored = await db.prompts.get('pm_bk_del')
    expect(restored?.title).toBe('要从备份救回')
    const remainingTombs = (await db.tombstones.toArray()).filter((t) => tombRawId(t) === 'pm_bk_del')
    expect(remainingTombs.length).toBe(0)

    // 合并对端仍保留的旧墓碑（早于恢复时间）也不应再把已恢复行删掉
    const localB = await buildBundle()
    const remoteB = {
      ...localB,
      prompts: [],
      tombstones: [{ id: 'pm_bk_del', kind: 'prompt', deletedAt: nowVal - 1000 }],
    }
    const merged = mergeBundles(localB, remoteB as never)
    expect(merged.bundle.prompts.some((p) => p.id === 'pm_bk_del')).toBe(true)
  }, 20_000)

  it('PM-04: project takeRemote 真正写入项目与镜头；未执行写入的 keepBoth 不清留档；takeRemote 清本地墓碑', async () => {
    await db.projects.put({
      id: 'prj1',
      title: '本地项目',
      status: 'active',
      budget: 0,
      currency: 'USD',
      createdAt: 1000,
      updatedAt: 1000,
    } as never)
    const cfProject = {
      id: 'prj1',
      kind: 'project',
      label: '项目冲突',
      localText: '本地',
      remoteText: '远端',
      localEntity: { id: 'prj1' },
      remoteEntity: {
        project: {
          id: 'prj1',
          title: '远端项目标题',
          status: 'active',
          budget: 5,
          currency: 'USD',
          createdAt: 1000,
          updatedAt: 2000,
        },
        shots: [{ id: 'sh_remote1', projectId: 'prj1', title: '镜头1', order: 0, status: 'draft', prompt: 'p' }],
      },
    }
    const cfGroupKeepBoth = {
      id: 'grp_cf1',
      kind: 'group',
      label: '分组冲突',
      localText: '本地组',
      remoteText: '远端组',
      localEntity: { id: 'grp_cf1', name: '本地组' },
      remoteEntity: { id: 'grp_cf1', name: '远端组' },
    }
    await setSetting('sync:conflicts', [cfProject, cfGroupKeepBoth])

    const rProj = await resolveSyncConflict(cfProject as never, 'takeRemote')
    expect(rProj).toBe('applied')
    expect((await db.projects.get('prj1'))?.title).toBe('远端项目标题')
    expect(await db.shots.where('projectId').equals('prj1').count()).toBe(1)

    const rGroup = await resolveSyncConflict(cfGroupKeepBoth as never, 'keepBoth')
    expect(rGroup).toBe('unchanged')
    const remaining = await loadConflicts()
    expect(remaining.map((c) => c.id)).toContain('grp_cf1')
    expect(remaining.map((c) => c.id)).not.toContain('prj1')

    // prompt takeRemote 清理本地旧墓碑，下次合并不再被压掉
    await db.prompts.put(mkPrompt('pm_tomb', { title: '将被覆盖', updatedAt: 1000 }))
    await deleteForever(['pm_tomb'])
    const cfPrompt = {
      id: 'pm_tomb',
      kind: 'prompt',
      label: 't',
      localText: '',
      remoteText: '',
      localEntity: { id: 'pm_tomb' },
      remoteEntity: mkPrompt('pm_tomb', { title: '远端版本', updatedAt: 2000 }),
    }
    await setSetting('sync:conflicts', [cfPrompt])
    expect(await resolveSyncConflict(cfPrompt as never, 'takeRemote')).toBe('applied')
    expect(await db.prompts.get('pm_tomb')).toBeDefined()
    expect((await db.tombstones.toArray()).filter((t) => tombRawId(t) === 'pm_tomb').length).toBe(0)
  }, 20_000)

  it('LR-24 配套：桌面凭据库清理先于本地库清空执行，凭据原生确认被拒时整体中止不半清库', async () => {
    await clearAllData()
    await seedIfEmpty(true)
    expect(await db.prompts.count()).toBe(6)

    // 用户在原生确认框点「否」→ vault clear 抛错 → clearAllData 必须拒绝且本地 6 条一行不丢
    const declineClear = vi.fn(async () => {
      throw new Error('已取消或拒绝清空凭据库')
    })
    await expect(
      (clearAllData as (...args: unknown[]) => Promise<void>)({ useVault: true, clearVault: declineClear }),
    ).rejects.toThrow('已取消或拒绝清空凭据库')
    expect(declineClear).toHaveBeenCalledTimes(1)
    expect(await db.prompts.count()).toBe(6)

    // 原生确认通过 → 凭据清理发生在本地表清空前，随后本地库清空且保留防重播标记
    let countAtVaultClear = -1
    const okClear = vi.fn(async () => {
      countAtVaultClear = await db.prompts.count()
    })
    await (clearAllData as (...args: unknown[]) => Promise<void>)({ useVault: true, clearVault: okClear })
    expect(okClear).toHaveBeenCalledTimes(1)
    expect(countAtVaultClear).toBe(6)
    expect(await db.prompts.count()).toBe(0)
    expect(await db.settings.get('onboarding:seeded')).toBeDefined()

    // 非 vault 环境（useVault=false）不调用凭据清理但仍正常清空本地库
    await seedIfEmpty(true)
    const browserClear = vi.fn(async () => {})
    await (clearAllData as (...args: unknown[]) => Promise<void>)({ useVault: false, clearVault: browserClear })
    expect(browserClear).not.toHaveBeenCalled()
    expect(await db.prompts.count()).toBe(0)
  })

  it('PM-10: 清空数据后不再自动重播示例，手动「载入示例」在非空库可补齐缺失示例且不重复', async () => {
    const first = await seedIfEmpty()
    expect(first).toBe(true)
    expect(await db.prompts.count()).toBe(6)

    await clearAllData()
    expect(await db.prompts.count()).toBe(0)

    // 模拟重启/自动初始化再次调非 force 播种：不应重播
    expect(await seedIfEmpty()).toBe(false)
    expect(await db.prompts.count()).toBe(0)

    // 手动 force 载入：空库补齐 6 条
    expect(await seedIfEmpty(true)).toBe(true)
    expect(await db.prompts.count()).toBe(6)
    // 再手动载入：幂等不重复
    expect(await seedIfEmpty(true)).toBe(false)
    expect(await db.prompts.count()).toBe(6)

    // 非空库只有 1 条自定义 + 部分种子 → 手动载入补齐缺失且不重复
    await db.prompts.clear()
    await db.prompts.put(mkPrompt('pm_custom_keep', { title: '用户自己的' }))
    await seedIfEmpty(true)
    expect(await db.prompts.get('pm_custom_keep')).toBeDefined()
    const seedIds = (await db.prompts.toArray()).map((p) => p.id).filter((id) => id.startsWith('pm_seed_'))
    expect(seedIds.length).toBe(6)
    expect(new Set(seedIds).size).toBe(6)
  }, 20_000)

  it('PM-11/PM-23: 未关联本地条目在源同步时可归属本源（删源保留重加不死锁），更新补 pipeline，错误文案无误导读', async () => {
    await db.sources.put(mkSource('srcB', 1_000))
    // 模拟「删源保留条目」或本地手工条目：sourceId 为 null，但标题/正文与源远端一致
    await db.prompts.put(mkPrompt('pm_keep_orphan', { title: 'Shared', content: 'same body', sourceId: null }))

    await importRawPrompts([{ title: 'Shared', content: 'same body', remoteId: 'rb1' }], {
      sourceId: 'srcB',
      lastSyncAt: 500,
      dedupe: true,
    })
    const linked = await db.prompts.get('pm_keep_orphan')
    expect(linked?.sourceId).toBe('srcB')
    expect(linked?.remoteId).toBe('rb1')
    expect((await db.sources.get('srcB'))?.itemCount).toBe(1)

    // 已属于另一源（sourceId 非空）的同 hash 条目仍不抢改（M-055 保护不破）
    await db.prompts.put(mkPrompt('pm_other_src', { title: 'Other', content: 'other body', sourceId: 'srcA' }))
    await importRawPrompts([{ title: 'Other', content: 'other body', remoteId: 'rb_other' }], {
      sourceId: 'srcB',
      dedupe: true,
    })
    expect((await db.prompts.get('pm_other_src'))?.sourceId).toBe('srcA')

    // 源更新携带 pipeline 时不丢字段（PM-23）
    await importRawPrompts([{ title: 'WithPipe', content: 'p1', remoteId: 'rp1' }], {
      sourceId: 'srcB',
      lastSyncAt: 0,
      dedupe: true,
    })
    const pipeRow = (await db.prompts
      .where('sourceId')
      .equals('srcB')
      .filter((p) => p.remoteId === 'rp1')
      .first())!
    const pipeVal = [{ title: '步骤1', prompt: '正文' }]
    await importRawPrompts([{ title: 'WithPipe', content: 'p1-new', remoteId: 'rp1', pipeline: pipeVal } as never], {
      sourceId: 'srcB',
      lastSyncAt: pipeRow.updatedAt,
      dedupe: true,
    })
    expect((await db.prompts.get(pipeRow.id))?.pipeline).toBeDefined()

    // 带自定义头的公共代理报错不再提示不存在的导入「本地代理」选项（headersRaw 为 JSON 字符串）
    const hdrJson = JSON.stringify({ Authorization: 'Bearer tok' })
    await expect(fetchText('https://example.com/a.json', hdrJson, 'allorigins')).rejects.toThrow(/不能走公共代理/)
    let msg = ''
    try {
      await fetchText('https://example.com/a.json', hdrJson, 'allorigins')
    } catch (e) {
      msg = (e as Error).message
    }
    expect(msg).not.toContain('本地代理')
  }, 20_000)

  it('PM-09: 镜像写失败但 OPFS 成功时不推进镜像指纹，数据未再变化时下一轮非 force 快照仍刷新镜像', async () => {
    await db.prompts.put(mkPrompt('pm_m1', { title: '第一版', content: 'c1' }))
    ctl.mirrorName = 'mirror.json'

    // 初始强制写成功
    ctl.failMirrorWrite = false
    const r1 = await takeSnapshot(true)
    expect(r1.ok).toBe(true)
    expect(ctl.mirrorWrites.length).toBe(1)

    // 数据变更后：镜像写失败、OPFS 成功
    await updatePrompt('pm_m1', { title: '第二版' })
    ctl.failMirrorWrite = true
    const r2 = await takeSnapshot(false)
    expect(r2.ok).toBe(true)
    expect(ctl.mirrorWrites.length).toBe(1) // 失败未写入成功列表

    // 恢复可写，数据不再变：非 force 快照必须因为镜像指纹未同步而再次尝试镜像并写入「第二版」
    ctl.failMirrorWrite = false
    const r3 = await takeSnapshot(false)
    expect(r3.ok).toBe(true)
    expect(ctl.mirrorWrites.length).toBe(2)
    expect(ctl.mirrorWrites[1]).toContain('第二版')
  }, 20_000)

  it('PM-09 UI: 绑定本地镜像文件后立即写入一次当前快照', async () => {
    await db.prompts.put(mkPrompt('pm_pick', { title: '绑定即写', content: 'body' }))
    ctl.mirrorName = 'mirror.json'
    const { MirrorSection } = await import('../src/components/safety/MirrorSection.tsx')
    const st = {
      fsAccess: true,
      fileName: null,
      permission: 'prompt',
      opfsCount: 0,
      persisted: false,
      lastAt: 0,
      keepOpfs: 7,
      tombstoneDays: 0,
      versionKeep: 20,
      versionDays: 180,
      versionMergeSec: 60,
      trashDays: 30,
      maintenanceEnabled: true,
    }
    const { getByRole } = render(
      <MirrorSection
        st={st as never}
        onBusyChange={() => undefined}
        onMsg={() => undefined}
        onRefresh={() => undefined}
      />,
    )
    // 找到包含「选择」或镜像绑定动作的按钮（最后一个 outline 按钮）
    const buttons = document.querySelectorAll('button')
    const bindBtn = buttons[buttons.length - 1] as HTMLButtonElement
    fireEvent.click(bindBtn)
    await waitFor(() => expect(ctl.mirrorWrites.length).toBeGreaterThanOrEqual(1), { timeout: 5000 })
    expect(ctl.mirrorWrites.some((j) => j.includes('pm_pick'))).toBe(true)
    expect(getByRole).toBeDefined()
  }, 15_000)
})
