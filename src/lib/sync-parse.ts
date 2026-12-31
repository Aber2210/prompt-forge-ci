/**
 * 同步/备份包解析与字段级校验归一（parseSyncBundleDetailed）。
 * 从 sync.ts 拆出：按实体拆为 validatePrompts / validateGroups / validateTags /
 * validateSources / validateTombstones，共用 Validators 做形状/规模/越界检查。
 */
import type { Group, Prompt, Source, SyncAuth, SyncBundle, Tag, Tombstone } from './types.ts'
import { PROMPT_TYPES } from './prompt-meta.ts'
import { WebdavError } from './webdav.ts'
import { breakGroupCycles, sanitizeParams, sanitizeSourceUrl } from './utils.ts'
import { normalizeIncomingPrompts } from './integrity.ts'
import { parsePipeline } from './pipeline.ts'
import { parseProjectBundles } from './project.ts'
import { normalizeRating } from './rating.ts'
import { MAX_IMPORT_GROUPS, MAX_IMPORT_ITEMS, MAX_IMPORT_TAGS, sanitizeTs } from './syncguard.ts'

/** 合法 prompt 类型集合（远端包 type 字段校验） */
const VALID_TYPES = new Set<string>(PROMPT_TYPES.map((t) => t.value))
/** 合法 source format 集合（远端包 format 字段校验） */
const VALID_FORMATS = new Set(['auto', 'json', 'jsonl', 'csv', 'markdown', 'yaml'])

interface Validators {
  bad(why: string): never
  arr(v: unknown, name: string): unknown[]
  arrCapped(v: unknown, name: string, max: number): unknown[]
  asRec(v: unknown, name: string): Record<string, unknown>
  asStr(v: unknown, name: string, max: number): string
  optStr(v: unknown, name: string, max: number): string | undefined
  optId(v: unknown): string | null
  num(v: unknown, dft: number): number
}

function createValidators(): Validators {
  const bad = (why: string): never => {
    throw new WebdavError(0, `备份/同步数据结构异常：${why}`)
  }
  const arr = (v: unknown, name: string): unknown[] => {
    if (v === undefined || v === null) return []
    if (!Array.isArray(v)) return bad(`${name} 不是数组`)
    return v
  }
  // 规模上限：容量再大也不该被一份坏包拖着一次性建十万对象（主线程冻结 / 内存爆掉）
  const arrCapped = (v: unknown, name: string, max: number): unknown[] => {
    const list = arr(v, name)
    if (list.length > max) bad(`${name} 超过 ${max} 条上限`)
    return list
  }
  const asRec = (v: unknown, name: string): Record<string, unknown> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return bad(`${name} 元素不是对象`)
    return v as Record<string, unknown>
  }
  const asStr = (v: unknown, name: string, max: number): string => {
    const s = v === undefined || v === null ? '' : String(v)
    if (s.length > max) return bad(`${name} 超长（>${max}）`)
    return s
  }
  const optStr = (v: unknown, name: string, max: number) => (typeof v === 'string' ? asStr(v, name, max) : undefined)
  const optId = (v: unknown) => (typeof v === 'string' ? asStr(v, 'id', 200) : null)
  const num = (v: unknown, dft: number) => (typeof v === 'number' && Number.isFinite(v) ? v : dft)
  return { bad, arr, arrCapped, asRec, asStr, optStr, optId, num }
}

function validatePrompts(raw: unknown, v: Validators): Prompt[] {
  const { bad, arrCapped, asRec, asStr, optStr, optId, num } = v
  const prompts = arrCapped(raw, 'prompts', MAX_IMPORT_ITEMS).map((p, i): Prompt => {
    const r = asRec(p, `prompts[${i}]`)
    // tags 不是数组会让 search.ts 的 p.tags.some 直接崩
    const tags =
      r.tags === undefined || r.tags === null
        ? []
        : Array.isArray(r.tags)
          ? r.tags.slice(0, 200).map((t) => String(t))
          : bad(`prompts[${i}].tags 不是数组`)
    // messages 同理：p.messages.map 会在索引重建时崩（chat 类型）。非数组直接拒收，
    // 元素做 role/content 校验，非法元素丢弃，防远端坏数据沿同步网传播。
    const messages =
      r.messages === undefined || r.messages === null
        ? undefined
        : !Array.isArray(r.messages)
          ? bad(`prompts[${i}].messages 不是数组`)
          : r.messages.slice(0, 1000).map((m, j) => {
              if (!m || typeof m !== 'object' || Array.isArray(m)) return bad(`prompts[${i}].messages[${j}] 不是对象`)
              const mr = m as Record<string, unknown>
              const role = (
                mr.role === 'system' || mr.role === 'user' || mr.role === 'assistant' ? mr.role : 'user'
              ) as 'system' | 'user' | 'assistant'
              return { role, content: asStr(mr.content, `prompts[${i}].messages[${j}].content`, 2_000_000) }
            })
    // variables 应为 {name,label?,value?,required?}[]，元素级校验但保留元数据（显示名/默认值/必填），
    // 否则同步/备份/快照往返会静默丢这些字段并沿同步网扩散；params 应为 string|number 值的对象。
    const variables =
      r.variables === undefined || r.variables === null
        ? undefined
        : !Array.isArray(r.variables)
          ? bad(`prompts[${i}].variables 不是数组`)
          : r.variables.slice(0, 500).map((x, j) => {
              if (!x || typeof x !== 'object' || Array.isArray(x)) return bad(`prompts[${i}].variables[${j}] 不是对象`)
              const vr = x as Record<string, unknown>
              return {
                name: asStr(vr.name, `prompts[${i}].variables[${j}].name`, 200),
                label:
                  typeof vr.label === 'string'
                    ? asStr(vr.label, `prompts[${i}].variables[${j}].label`, 200)
                    : undefined,
                value:
                  typeof vr.value === 'string'
                    ? asStr(vr.value, `prompts[${i}].variables[${j}].value`, 2000)
                    : undefined,
                required: vr.required === true || vr.required === 1,
              }
            })
    const params = sanitizeParams(r.params)
    const type = (typeof r.type === 'string' && VALID_TYPES.has(r.type) ? r.type : 'text') as Prompt['type']
    const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0
    const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0
    const pid = asStr(r.id, `prompts[${i}].id`, 200)
    // 空 id 会让整包条目在 bulkPut 时互相覆盖成一条（v1 导出包就没有 id）
    if (!pid) return bad(`prompts[${i}].id 为空：请使用 v2 导出包`)
    return {
      id: pid,
      title: asStr(r.title, `prompts[${i}].title`, 2000),
      content: asStr(r.content, `prompts[${i}].content`, 2_000_000),
      type,
      description: optStr(r.description, `prompts[${i}].description`, 20_000),
      messages,
      negative: optStr(r.negative, `prompts[${i}].negative`, 2_000_000),
      params,
      // 工作流按类型解析：类型不匹配或结构非法则丢弃，不让一条坏数据拖垮整包
      pipeline: parsePipeline(r.pipeline, type),
      model: optStr(r.model, `prompts[${i}].model`, 500),
      groupId: optId(r.groupId),
      tags,
      sourceId: optId(r.sourceId),
      remoteId: optStr(r.remoteId, `prompts[${i}].remoteId`, 200),
      author: optStr(r.author, `prompts[${i}].author`, 500),
      variables: variables ?? [],
      status: (r.status === 'trashed' || r.status === 'archived' ? r.status : 'active') as Prompt['status'],
      favorite: r.favorite === 1 || r.favorite === true ? 1 : 0,
      pinned: r.pinned === 1 || r.pinned === true ? 1 : 0,
      rating: normalizeRating(r.rating),
      notes: optStr(r.notes, `prompts[${i}].notes`, 200_000),
      usageCount: Math.max(0, Math.floor(num(r.usageCount, 0))),
      lastUsedAt: normalizeLastUsedAt(r.lastUsedAt),
      contentHash: '', // 由下方 normalizeIncomingPrompts 统一重算
      createdAt,
      updatedAt,
    }
  })
  // contentHash 校验：缺/坏/失配一律重算，防止坏 hash 污染导入去重
  return normalizeIncomingPrompts(prompts).prompts
}

/** lastUsedAt 兼容数值毫秒与旧版导出的 ISO 字符串：统一归一为有限 number（毫秒），非法值 undefined（N90 F-20） */
function normalizeLastUsedAt(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v.trim())
    if (Number.isFinite(t)) return t
  }
  return undefined
}

function validateGroups(raw: unknown, v: Validators): Group[] {
  const { bad, arrCapped, asRec, asStr } = v
  const groups: Group[] = arrCapped(raw, 'groups', MAX_IMPORT_GROUPS).map((g, i) => {
    const r = asRec(g, `groups[${i}]`)
    const gid = asStr(r.id, `groups[${i}].id`, 200)
    if (!gid) bad(`groups[${i}].id 为空`)
    return {
      id: gid,
      name: asStr(r.name, `groups[${i}].name`, 500),
      parentId: typeof r.parentId === 'string' ? r.parentId : null,
      color: typeof r.color === 'string' ? asStr(r.color, `groups[${i}].color`, 50) : undefined,
      order: typeof r.order === 'number' && Number.isFinite(r.order) ? Math.floor(r.order) : 0,
      sourceId: typeof r.sourceId === 'string' ? r.sourceId : null,
      createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0,
      updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : undefined,
    }
  })
  // 断开循环 parentId（脏数据成环会让分组树渲染/路径计算无限递归栈溢出）
  breakGroupCycles(groups)
  normalizeGroupLeafNames(groups)
  return groups
}

/**
 * 导出包（toJsonBundle）的 groups[].name 是完整路径（兼容旧路径式导入），
 * 同步包的 name 是叶子名；按 parentId 链把重复的父路径前缀剥掉，统一成叶子名。
 * 这样两套入口（备份导入 / WebDAV 恢复）落库后的分组结构一致，不会出现 "父/子" 名称。
 */
function normalizeGroupLeafNames(groups: Group[]): void {
  const byId = new Map(groups.map((g) => [g.id, g]))
  const resolved = new Map<string, { leaf: string; full: string }>()
  const visiting = new Set<string>()
  const resolve = (id: string): { leaf: string; full: string } => {
    const hit = resolved.get(id)
    if (hit) return hit
    const g = byId.get(id)
    if (!g || visiting.has(id)) return { leaf: g?.name ?? '', full: g?.name ?? '' }
    visiting.add(id)
    const parent = g.parentId ? byId.get(g.parentId) : undefined
    const p = parent ? resolve(parent.id) : null
    visiting.delete(id)
    const prefix = p ? p.full + '/' : ''
    const leaf = p && prefix && g.name.startsWith(prefix) ? g.name.slice(prefix.length) : g.name
    const result = { leaf, full: p ? p.full + '/' + leaf : leaf }
    resolved.set(id, result)
    g.name = leaf
    return result
  }
  for (const g of groups) resolve(g.id)
}

function validateTags(raw: unknown, v: Validators): Tag[] {
  const { bad, arrCapped, asRec, asStr } = v
  return arrCapped(raw, 'tags', MAX_IMPORT_TAGS).map((t, i) => {
    const r = asRec(t, `tags[${i}]`)
    const tid = asStr(r.id, `tags[${i}].id`, 200)
    if (!tid) bad(`tags[${i}].id 为空`)
    return {
      id: tid,
      name: asStr(r.name, `tags[${i}].name`, 200),
      color: typeof r.color === 'string' ? asStr(r.color, `tags[${i}].color`, 50) : '',
      createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0,
      updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : undefined,
    }
  })
}

function validateSources(raw: unknown, v: Validators): Source[] {
  const { bad, arrCapped, asRec, asStr } = v
  return arrCapped(raw, 'sources', MAX_IMPORT_GROUPS).map((s, i) => {
    const r = asRec(s, `sources[${i}]`)
    const sid = asStr(r.id, `sources[${i}].id`, 200)
    if (!sid) bad(`sources[${i}].id 为空`)
    // 远端包不允许携带 headers（凭据），见 applyBundle 的注释；这里显式不落地 headers。
    // url 只放行公网 http/https，环回/链路本地（含云元数据 169.254.0.0/16）直接置空，
    // 防止恶意同步包注入 sources[].url 在用户「同步全部源」时驱动 SSRF。
    return {
      id: sid,
      name: asStr(r.name, `sources[${i}].name`, 500),
      url: sanitizeSourceUrl(r.url),
      format: (typeof r.format === 'string' && VALID_FORMATS.has(r.format) ? r.format : 'auto') as Source['format'],
      kind: r.kind === 'manual' ? 'manual' : 'remote',
      enabled: r.enabled === 1 || r.enabled === true ? 1 : 0,
      groupId: typeof r.groupId === 'string' ? r.groupId : null,
      itemCount: Math.max(
        0,
        Math.floor(typeof r.itemCount === 'number' && Number.isFinite(r.itemCount) ? r.itemCount : 0),
      ),
      lastSyncAt: typeof r.lastSyncAt === 'number' && Number.isFinite(r.lastSyncAt) ? r.lastSyncAt : undefined,
      lastSyncStatus:
        r.lastSyncStatus === 'idle' || r.lastSyncStatus === 'ok' || r.lastSyncStatus === 'error'
          ? r.lastSyncStatus
          : undefined,
      lastSyncMessage:
        typeof r.lastSyncMessage === 'string'
          ? asStr(r.lastSyncMessage, `sources[${i}].lastSyncMessage`, 2000)
          : undefined,
      ...(typeof r.lastSyncKey === 'string' && r.lastSyncKey
        ? { lastSyncKey: asStr(r.lastSyncKey, `sources[${i}].lastSyncKey`, 100) }
        : {}),
      ...(r.lastSyncParams && typeof r.lastSyncParams === 'object' && !Array.isArray(r.lastSyncParams)
        ? (() => {
            const lp = r.lastSyncParams as Record<string, unknown>
            const out: NonNullable<Source['lastSyncParams']> = {}
            for (const f of ['added', 'updated', 'skipped', 'conflicted', 'pruned', 'crossSkipped'] as const) {
              if (typeof lp[f] === 'number' && Number.isFinite(lp[f] as number)) out[f] = Math.floor(lp[f] as number)
            }
            if (typeof lp.parseNote === 'string') out.parseNote = lp.parseNote.slice(0, 500)
            return Object.keys(out).length ? { lastSyncParams: out } : {}
          })()
        : {}),
      lastSyncAdded:
        typeof r.lastSyncAdded === 'number' && Number.isFinite(r.lastSyncAdded)
          ? Math.floor(r.lastSyncAdded)
          : undefined,
      lastSyncUpdated:
        typeof r.lastSyncUpdated === 'number' && Number.isFinite(r.lastSyncUpdated)
          ? Math.floor(r.lastSyncUpdated)
          : undefined,
      description:
        typeof r.description === 'string' ? asStr(r.description, `sources[${i}].description`, 20_000) : undefined,
      createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0,
      updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : undefined,
    }
  })
}

function validateTombstones(raw: unknown, v: Validators): Tombstone[] {
  const { bad, arrCapped, asRec, asStr } = v
  return arrCapped(raw, 'tombstones', MAX_IMPORT_ITEMS * 4).flatMap((t, i) => {
    const r = asRec(t, `tombstones[${i}]`)
    // kind 白名单：必须覆盖 EntityKind 全部取值（含 project，否则项目删除墓碑会被丢弃导致对端复活）
    const kind =
      r.kind === 'prompt' || r.kind === 'group' || r.kind === 'tag' || r.kind === 'source' || r.kind === 'project'
        ? r.kind
        : null
    if (!kind) return []
    const tid = asStr(r.id, `tombstones[${i}].id`, 200)
    if (!tid) bad(`tombstones[${i}].id 为空`)
    return [
      {
        id: tid,
        kind,
        // 未来时间戳一律归零：墓碑若带未来时间，会在每次合并中压过本地修改，
        // 等于把条目永久钉死为「已删除」，且编辑也救不回来（见 syncguard.MAX_CLOCK_SKEW_MS）。
        deletedAt: sanitizeTs(r.deletedAt),
        deviceId: typeof r.deviceId === 'string' ? asStr(r.deviceId, `tombstones[${i}].deviceId`, 200) : undefined,
      },
    ]
  })
}

/**
 * 校验并归一化外部同步/备份包。
 * 远端 WebDAV 文件是外部信任边界（共享网盘、其他设备、磁盘半写都可能产出坏数据），
 * 裸 `JSON.parse as SyncBundle` 会让形状错误的数据 bulkPut 进本地库、再沿同步网
 * 推给所有设备。这里做最小字段级校验 + 类型归一，不合格直接拒收。
 */
export function parseSyncBundleDetailed(text: string): { bundle: SyncBundle; raw: Record<string, unknown> } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new WebdavError(0, '远端文件不是合法的同步数据（可能路径被其他文件占用）')
  }
  const v = createValidators()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) v.bad('根节点不是对象')
  const b = raw as Record<string, unknown>
  // 'prompt-forge' 是导出/备份包，'prompt-forge-sync' 是 WebDAV 同步包；
  // 两者字段同构，还原入口要能读导出包（否则 v2 备份无法恢复）
  if (b.format !== 'prompt-forge-sync' && b.format !== 'prompt-forge') v.bad('format 不匹配')
  // QA-09：当携带 version 字段时校验为受支持的整数 1–3（导出包 1/2/3、同步包 2），拒绝未知未来版本与非数值；
  // 省略 version 的旧最小包保持兼容放行。
  if (
    b.version !== undefined &&
    (typeof b.version !== 'number' || !Number.isInteger(b.version) || b.version < 1 || b.version > 3)
  ) {
    v.bad(`不支持的包 version：${String(b.version)}（仅支持整数 1–3）`)
  }

  const prompts = validatePrompts(b.prompts, v)
  const groups = validateGroups(b.groups, v)
  const tags = validateTags(b.tags, v)
  const sources = validateSources(b.sources, v)
  const tombstones = validateTombstones(b.tombstones, v)

  const auth = parseAuthBlock(b.auth)
  // 旧包没有 projects 字段：保持 undefined，让 applyBundle 知道"本项目数据未知"，
  // 而不是把它当成空数组把本地项目全删了
  const projects = b.projects === undefined ? undefined : parseProjectBundles(b.projects)
  const bundle: SyncBundle = {
    format: 'prompt-forge-sync',
    version: 2,
    deviceId: v.asStr(b.deviceId, 'deviceId', 200),
    deviceName: v.asStr(b.deviceName, 'deviceName', 200),
    updatedAt: typeof b.updatedAt === 'number' && Number.isFinite(b.updatedAt) ? b.updatedAt : 0,
    prompts,
    groups,
    tags,
    sources,
    tombstones,
    ...(projects ? { projects } : {}),
    ...(auth ? { auth } : {}),
  }
  return { bundle, raw: b }
}

/** 只做形状校验；签名是否有效由 syncauth.verifyBundle 判断 */
function parseAuthBlock(v: unknown): SyncAuth | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const r = v as Record<string, unknown>
  if (r.v !== 1 || r.alg !== 'HMAC-SHA256') return undefined
  if (typeof r.salt !== 'string' || typeof r.sig !== 'string') return undefined
  if (!r.salt || !r.sig || r.salt.length > 200 || r.sig.length > 200) return undefined
  return { v: 1, alg: 'HMAC-SHA256', salt: r.salt, sig: r.sig }
}
