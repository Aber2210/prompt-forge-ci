/**
 * 提示词写操作：创建/更新、版本快照与回滚、状态流转、彻底删除、示例清理与单条标记。
 * 从 actions.ts 拆出；外部调用方仍经由 actions.ts 门面导入。
 */
import { db, SEED_TAG } from './db.ts'
import type { Prompt } from './types.ts'
import { extractVariables, promptHashOf, uid } from './utils.ts'
import { mergeVariables } from './editorlogic.ts'
import { canonicalEqual } from './canon.ts'
import { clonePromptAsCopy } from './importdecision.ts'
import { planSnapshot, normalizeMergeWindow } from './timeline.ts'
import { getRetention } from './maintenance.ts'
import { toast } from './uibridge.ts'
import { getLang, translate } from './i18n.ts'
import { addTombstones, commit, mutatePrompt, pushUndoToast } from './actions-core.ts'
import { ensureTags } from './organize-actions.ts'
import type { HashRepair } from './integrity.ts'

/* ---------------- 提示词 ---------------- */

/** 按哈希修复计划在事务内重读并重算 contentHash（撤销可用）；返回实际修复条数 */
export async function repairPromptHashes(plan: HashRepair[]): Promise<number> {
  if (!plan.length) return 0
  const map = new Map(plan.map((r) => [r.id, r.newHash]))
  const { before, next } = await db.transaction('rw', db.prompts, async () => {
    const items = (await db.prompts.bulkGet(plan.map((r) => r.id))).filter(Boolean) as Prompt[]
    const before = items.map((p) => ({ ...p }))
    const next = items
      .filter((p) => map.has(p.id) && p.contentHash !== map.get(p.id))
      .map((p) => ({ ...p, contentHash: map.get(p.id)! }))
    if (next.length) await db.prompts.bulkPut(next)
    return { before, next }
  })
  if (!next.length) return 0
  commit(next)
  pushUndoToast(before, translate(getLang(), 'domain.toast.hashesRepaired', { count: next.length }))
  return next.length
}

export async function createPrompt(init?: Partial<Prompt>): Promise<Prompt> {
  const now = Date.now()
  const content = init?.content ?? ''
  const title = init?.title?.trim() || '未命名提示词'
  const p: Prompt = {
    id: uid('pm_'),
    title,
    content,
    type: init?.type ?? 'text',
    description: init?.description,
    messages: init?.messages,
    negative: init?.negative,
    params: init?.params,
    model: init?.model,
    groupId: init?.groupId ?? null,
    tags: init?.tags ?? [],
    sourceId: init?.sourceId ?? null,
    remoteId: init?.remoteId,
    author: init?.author,
    notes: init?.notes,
    // 未评分保持 undefined（与导入/同步/导出的语义一致，rating:0 查询才不会被「从未评分」污染）
    rating: init?.rating,
    variables: init?.variables?.length
      ? mergeVariables(undefined, init.variables, [
          content,
          init.negative ?? '',
          ...(init.messages ?? []).map((m) => m.content),
        ])
      : extractVariables([content, init?.negative ?? '', ...(init?.messages ?? []).map((m) => m.content)].join('\n')),
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    contentHash: promptHashOf({ title, content, negative: init?.negative, messages: init?.messages }),
    createdAt: now,
    updatedAt: now,
  }
  await db.prompts.put(p)
  await ensureTags(p.tags)
  commit([p])
  return p
}

export async function updatePrompt(id: string, patch: Partial<Prompt>, changeNote?: string) {
  // 读改写必须同事务：自动保存（1.4s 防抖）会与 recordUsage / toggleFlag 交错，
  // 中间只要让出一次事件循环，后写者就会拿旧快照覆盖先写者（ENG-02）。
  const merged = await db.transaction('rw', db.prompts, db.versions, db.settings, async () => {
    const cur = await db.prompts.get(id)
    if (!cur) return null
    const contentChanged =
      (patch.content !== undefined && patch.content !== cur.content) ||
      (patch.title !== undefined && patch.title !== cur.title) ||
      (patch.negative !== undefined && patch.negative !== cur.negative) ||
      // chat 类型的正文在 messages 里：不比对它，对话型提示词就永远不会产生版本快照
      (patch.messages !== undefined && !canonicalEqual(patch.messages ?? null, cur.messages ?? null))

    if (contentChanged) {
      await snapshotBefore(cur, changeNote)
    }

    const next: Prompt = { ...cur, ...patch, id: cur.id, updatedAt: Date.now() }
    // 内容指纹覆盖所有正文相关字段。只比 title/content 会让负向词与多轮消息的改动
    // 不更新 hash，之后的导入去重与完整性体检就会误判。
    if (
      patch.content !== undefined ||
      patch.title !== undefined ||
      patch.negative !== undefined ||
      patch.messages !== undefined
    ) {
      next.contentHash = promptHashOf(next)
    }
    // 变量元数据合并：patch.variables 优先，其次 cur.variables，再次空
    // 文本源含 content + negative + messages（与 collectRunFields 同口径）
    // 只在任一文本源变更时重算，避免纯元数据编辑被覆盖
    if (
      patch.content !== undefined ||
      patch.negative !== undefined ||
      patch.messages !== undefined ||
      patch.variables !== undefined
    ) {
      const texts = [next.content ?? '', next.negative ?? '', ...(next.messages ?? []).map((m) => m.content)]
      next.variables = mergeVariables(cur.variables ?? [], patch.variables ?? next.variables, texts)
    }
    await db.prompts.put(next)
    return next
  })

  if (!merged) return
  await ensureTags(merged.tags)
  commit([merged])
}

/**
 * 在改动前记录快照。
 * 连续编辑时把合并窗口内的多次改动合并到同一条版本，避免版本历史被打字过程刷屏。
 * 窗口秒数可配（retention 设置里 versionMergeSec，0=关闭合并）；变化判定含
 * title/content/negative/messages——只比前两者会让负向与多轮消息的改动丢快照。
 */
async function snapshotBefore(cur: Prompt, changeNote?: string) {
  // 走 [promptId+version] 复合索引取最新一条，避免把整份版本历史读入内存再排序
  const last = await db.versions
    .where('[promptId+version]')
    .between([cur.id, 0], [cur.id, Number.MAX_SAFE_INTEGER], true, true)
    .reverse()
    .first()
  const now = Date.now()
  const mergeSec = normalizeMergeWindow((await getRetention()).versionMergeSec)
  const plan = planSnapshot(last, cur, now, mergeSec * 1000)

  if (plan === 'skip') return
  if (plan === 'merge' && last) {
    // DEV-07：合并窗口内保留窗口起点的历史快照正文（不覆盖 title/content/negative/messages/createdAt）。
    // 否则 ORIGINAL→EDIT_1→EDIT_2 会把 ORIGINAL 覆盖成 EDIT_1，回滚再也回不到窗口起点；
    // 窗口到期后 planSnapshot 会返回 'create'，把当时的 cur 正文作为新一条版本快照落库。
    return
  }

  await db.versions.put({
    id: uid('ver_'),
    promptId: cur.id,
    version: (last?.version ?? 0) + 1,
    title: cur.title,
    content: cur.content,
    negative: cur.negative,
    messages: cur.messages,
    changeNote,
    createdAt: now,
  })
}

export async function saveVersionSnapshot(p: Prompt, note?: string) {
  const last = await db.versions
    .where('[promptId+version]')
    .between([p.id, 0], [p.id, Number.MAX_SAFE_INTEGER], true, true)
    .reverse()
    .first()
  const nextVersion = (last?.version ?? 0) + 1
  await db.versions.put({
    id: uid('ver_'),
    promptId: p.id,
    version: nextVersion,
    title: p.title,
    content: p.content,
    negative: p.negative,
    messages: p.messages,
    changeNote: note,
    createdAt: Date.now(),
  })
}

export async function restoreVersion(promptId: string, versionId: string): Promise<Prompt | null> {
  // 回滚也是读改写：版本行与提示词行必须在一个事务里读，避免回滚期间的另一笔编辑被覆盖
  const np = await db.transaction('rw', db.prompts, db.versions, db.settings, async () => {
    const v = await db.versions.get(versionId)
    const p = await db.prompts.get(promptId)
    if (!v || !p) return null
    await saveVersionSnapshot(p, `回滚到 v${v.version} 前自动保存`)
    const next: Prompt = {
      ...p,
      title: v.title,
      content: v.content,
      negative: v.negative,
      messages: v.messages,
      // 保留变量元数据（label/required/value），文本源含 negative
      variables: mergeVariables(p.variables ?? [], undefined, [
        v.content ?? '',
        v.negative ?? '',
        ...(v.messages ?? []).map((m) => m.content),
      ]),
      contentHash: promptHashOf(v),
      updatedAt: Date.now(),
    }
    await db.prompts.put(next)
    return next
  })
  // 必须走 commit 同步 store 与检索索引：只 upsert 引擎的话，
  // 列表/编辑器仍显示回滚前内容，用户会以为回滚失败
  if (!np) return null
  commit([np])
  toast(translate(getLang(), 'domain.toast.rollbackDone'))
  return np
}

export async function setStatus(ids: string[], status: Prompt['status']) {
  const now = Date.now()
  // 读改写收进同一事务：bulkGet 与 bulkPut 之间若发生自动保存/使用计数更新，
  // 旧实现会用快照整行覆盖导致并发修改丢失。
  const { before, next } = await db.transaction('rw', db.prompts, async () => {
    const items = await db.prompts.bulkGet(ids)
    const before = items.filter(Boolean) as Prompt[]
    const next = before.map((p) => ({ ...p, status, updatedAt: now }))
    await db.prompts.bulkPut(next)
    return { before, next }
  })
  commit(next)
  pushUndoToast(
    before,
    translate(
      getLang(),
      status === 'trashed'
        ? 'domain.toast.statusTrashed'
        : status === 'archived'
          ? 'domain.toast.statusArchived'
          : 'domain.toast.statusRestored',
      { count: next.length },
    ),
  )
}

export async function deleteForever(ids: string[]) {
  if (!ids.length) return
  const before = (await db.prompts.bulkGet(ids)).filter(Boolean) as Prompt[]
  // anyOf 一次捞出所有待删条目的版本行：原来逐个 id 查，删 100 条就是 100 次查询
  const versionRows = await db.versions.where('promptId').anyOf(ids).toArray()
  // 清理 runPresets 设置键（一次 bulkDelete），先捕获快照供撤销还原
  const presetKeys = ids.map((id) => `runPresets:${id}`)
  const presetRows = await db.settings.bulkGet(presetKeys)
  const runPresetsSnap = presetKeys
    .map((key, i) => ({ key, value: presetRows[i]?.value }))
    .filter((rp) => rp.value !== undefined)
  // 行删除与墓碑写入必须同事务：先删行、后写墓碑时，中途崩溃（quota / 页面被杀）
  // 会留下「行没了、墓碑没写」的状态，下次同步对端把条目原样推回来（删除复活）。
  await db.transaction('rw', db.prompts, db.tombstones, db.versions, db.settings, async () => {
    await db.prompts.bulkDelete(ids)
    await addTombstones(ids, 'prompt')
    if (versionRows.length) await db.versions.bulkDelete(versionRows.map((v) => v.id))
    await db.settings.bulkDelete(presetKeys)
  })
  commit([], ids)
  // 撤销要连版本历史与删除墓碑一起回滚，否则「彻底删除」在同步语义上仍不可逆
  pushUndoToast(before, translate(getLang(), 'domain.toast.deleted', { count: ids.length }), {
    versions: versionRows,
    tombstoneRefs: ids.map((id) => ({ id, kind: 'prompt' as const })),
    runPresets: runPresetsSnap,
  })
}

/* ---------------- 内置示例 ---------------- */

/**
 * 带「示例」标签的条目数。
 * 示例数据由 seedIfEmpty 注入，用户既可能是"想留着看看"，也可能是"不需要"；
 * 先给数量再让用户确认，避免一键删掉自己手动打了同名标签的条目。
 */
export async function countSamplePrompts(): Promise<number> {
  return db.prompts.where('tags').equals(SEED_TAG).count()
}

/** 移除内置示例（写入墓碑，其他设备同步后同样删除）。返回删除条数。 */
export async function removeSamplePrompts(): Promise<number> {
  const items = await db.prompts.where('tags').equals(SEED_TAG).toArray()
  if (!items.length) return 0
  await deleteForever(items.map((p) => p.id))
  return items.length
}

export async function duplicatePrompt(id: string) {
  const p = await db.prompts.get(id)
  if (!p) return
  const now = Date.now()
  // title 变了必须重算 hash（clonePromptAsCopy 内部处理），否则导入去重误判
  // 副本清 remoteId/sourceId + 重置 usageCount/pinned/lastUsedAt 由 clonePromptAsCopy 保证
  const copy = clonePromptAsCopy(p, '（副本）', now)
  await db.prompts.put(copy)
  commit([copy])
  toast(translate(getLang(), 'domain.toast.duplicated'))
}

export async function toggleFlag(id: string, flag: 'favorite' | 'pinned') {
  // 必须更新 updatedAt：同步是按 updatedAt 判胜负的，
  // 保持原值会让收藏/置顶永远推不到对端
  const next = await mutatePrompt(id, (p) => ({
    ...p,
    [flag]: (p[flag] ? 0 : 1) as 0 | 1,
    updatedAt: Date.now(),
  }))
  if (next) commit([next])
}

export async function recordUsage(id: string) {
  // 刻意不改 updatedAt：使用次数是本机统计，不该把条目顶到「最近更新」最前
  const next = await mutatePrompt(id, (p) => ({
    ...p,
    usageCount: p.usageCount + 1,
    lastUsedAt: Date.now(),
  }))
  if (next) commit([next])
}
