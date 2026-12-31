/**
 * 导入变更检测纯逻辑（不开浏览器、零 DB 依赖）
 *
 * classifyImport 判定导入条目是新增/更新/跳过：
 * contentHash/title 不变时，还要检查 messages/negative/tags 等是否变化，
 * 否则只改了消息体的更新在重导入时会被 skip 吞掉。
 *
 */

import type { Prompt, PromptMessage, PromptVersion, RawPrompt } from './types.ts'
import { canonicalEqual } from './canon.ts'
import { promptHashOf, uid } from './utils.ts'

export interface ImportClass {
  action: 'add' | 'update' | 'skip'
  revived: boolean
}

/**
 * 判定导入动作（纯函数，Node 可断言）。
 *
 * 变更检测覆盖：contentHash、title、status、pinned、negative、messages、
 * tags（排序后比较）、description、model、params、notes、rating、variables。
 * r 中字段为 undefined 表示"本次未提供"，不触发 update。
 */
export function classifyImport(prev: Prompt | undefined, hash: string, title: string, r: RawPrompt): ImportClass {
  if (!prev) return { action: 'add', revived: false }
  const metaChanged =
    (r.status !== undefined && r.status !== prev.status) ||
    (r.pinned !== undefined && (r.pinned ? 1 : 0) !== prev.pinned) ||
    (r.type !== undefined && r.type !== prev.type) ||
    (r.favorite !== undefined && (r.favorite ? 1 : 0) !== prev.favorite) ||
    (r.author !== undefined && (r.author ?? '') !== (prev.author ?? ''))
  // 全字段变更判定：contentHash/title 不变时，检查 messages/negative/tags 等是否变化
  // 注意：usageCount/lastUsedAt/createdAt 刻意不参与判定（跨设备频繁变动会制造 update churn）
  const bodyChanged =
    (r.negative !== undefined && (r.negative ?? '') !== (prev.negative ?? '')) ||
    (r.messages !== undefined && !canonicalEqual(r.messages ?? null, prev.messages ?? null)) ||
    (r.tags !== undefined && !canonicalEqual([...(r.tags ?? [])].sort(), [...(prev.tags ?? [])].sort())) ||
    (r.description !== undefined && (r.description ?? '') !== (prev.description ?? '')) ||
    (r.model !== undefined && (r.model ?? '') !== (prev.model ?? '')) ||
    (r.params !== undefined && !canonicalEqual(r.params ?? {}, prev.params ?? {})) ||
    (r.pipeline !== undefined && !canonicalEqual(r.pipeline ?? null, prev.pipeline ?? null)) ||
    (r.notes !== undefined && (r.notes ?? '') !== (prev.notes ?? '')) ||
    (r.rating !== undefined && (r.rating ?? 0) !== (prev.rating ?? 0)) ||
    (r.variables !== undefined && !canonicalEqual(r.variables ?? [], prev.variables ?? []))
  if (prev.contentHash === hash && prev.title === title && !metaChanged && !bodyChanged)
    return { action: 'skip', revived: false }
  return { action: 'update', revived: prev.status !== 'active' && r.status === 'active' }
}

/**
 * 源同步三态判定的「本地侧」：条目是否在上次同步完成之后被编辑过。
 *
 * 用 updatedAt 与源的 lastSyncAt 比较即可，不需要额外存 base 快照：
 * - recordUsage 刻意不改 updatedAt，所以「用过一次」不会被误判成编辑；
 * - 收藏 / 置顶 / 改标签会改 updatedAt，这类改动也确实属于用户编辑，判成冲突是保守且可接受的。
 *
 * 首次同步（lastSyncAt 缺省）返回 false：此时没有基线，按远端为准。
 */
export function isLocallyEdited(prev: Pick<Prompt, 'updatedAt' | 'createdAt'>, lastSyncAt?: number): boolean {
  if (!lastSyncAt) return false
  // 用 || 而非 ??：外部包/旧数据可能把 updatedAt 归一成 0，此时应回退到 createdAt
  return (prev.updatedAt || prev.createdAt || 0) > lastSyncAt
}

/**
 * 解析备份包里的版本历史（纯函数，Node 可断言）。
 *
 * 只保留 `promptId` 属于本次还原条目的行——整库还原后，指向已删条目的版本
 * 没有归属，留着只会在时间线里变成孤儿。
 * 字段级校验 + 上限，防止坏包把版本表刷爆或注入超长内容。
 */
export function parseExportedVersions(value: unknown, validPromptIds: Set<string>): PromptVersion[] {
  if (!Array.isArray(value)) return []
  const out: PromptVersion[] = []
  for (const raw of value.slice(0, 100_000)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const r = raw as Record<string, unknown>
    const id = typeof r.id === 'string' ? r.id.trim() : ''
    const promptId = typeof r.promptId === 'string' ? r.promptId.trim() : ''
    if (!id || !promptId || id.length > 200 || promptId.length > 200) continue
    if (!validPromptIds.has(promptId)) continue
    const createdAt =
      typeof r.createdAt === 'number' && Number.isFinite(r.createdAt)
        ? r.createdAt
        : typeof r.createdAt === 'string'
          ? Date.parse(r.createdAt)
          : NaN
    if (!Number.isFinite(createdAt)) continue
    const messages: PromptMessage[] | undefined = Array.isArray(r.messages)
      ? r.messages
          .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && !Array.isArray(m))
          .slice(0, 1000)
          .map((m) => ({
            role: (m.role === 'system' || m.role === 'assistant' ? m.role : 'user') as PromptMessage['role'],
            content: typeof m.content === 'string' ? m.content.slice(0, 2_000_000) : '',
          }))
      : undefined
    out.push({
      id,
      promptId,
      version: typeof r.version === 'number' && Number.isFinite(r.version) ? Math.floor(r.version) : 0,
      title: typeof r.title === 'string' ? r.title.slice(0, 2000) : '',
      content: typeof r.content === 'string' ? r.content.slice(0, 2_000_000) : '',
      negative: typeof r.negative === 'string' ? r.negative.slice(0, 2_000_000) : undefined,
      messages,
      changeNote: typeof r.changeNote === 'string' ? r.changeNote.slice(0, 2000) : undefined,
      createdAt,
    })
  }
  return out
}

/**
 * 标签合并语义（纯函数，Node 可断言）。
 *
 * r.tags !== undefined 时**替换**（与 title/content 同信任级），
 * r.tags === undefined 时保留 prev.tags（本次未提供）。
 * 消除"远端删标签永不生效 + 每次同步报更新"的 churn。
 */
export function mergeRawTags(prevTags: string[] | undefined, rawTags: string[] | undefined): string[] {
  if (rawTags !== undefined) return [...new Set(rawTags)]
  return prevTags ?? []
}

/**
 * 构造提示词副本（纯函数，Node 可断言）。
 * 标题变了一定重算 contentHash，否则导入去重误判 + 完整性校验报损坏。
 * 供 duplicatePrompt 和 resolveConflict keepBoth 共用，防漂移。
 *
 * 副本是本地新条目，必须清 remoteId（否则同 remoteId 两行在同步时互相覆盖），
 * 并重置 usageCount/pinned/lastUsedAt（副本无使用历史）。
 */
export function clonePromptAsCopy(source: Prompt, titleSuffix: string, now: number): Prompt {
  const title = `${source.title}${titleSuffix}`
  return {
    ...source,
    id: uid('pm_'),
    title,
    // 指纹必须覆盖 negative/messages：副本保留了原件的这两项，只算标题正文会与原件同 hash
    contentHash: promptHashOf({ title, content: source.content, negative: source.negative, messages: source.messages }),
    createdAt: now,
    updatedAt: now,
    // 副本是独立本地条目，不与原件共享 remoteId/sourceId
    remoteId: undefined,
    sourceId: null,
    usageCount: 0,
    pinned: 0,
    lastUsedAt: undefined,
  }
}
