import Dexie, { type Table, type Transaction } from 'dexie'
import type {
  Group,
  ProjectAsset,
  ProjectPlan,
  ProjectVersion,
  Prompt,
  PromptVersion,
  Setting,
  Shot,
  ShotRun,
  Source,
  Tag,
  Tombstone,
  VideoProject,
} from './types.ts'
import { promptHashOf, extractVariables } from './utils.ts'
import { engine } from './search.ts'
import { buildProjectFromLegacyPrompt } from './project.ts'
import { TAG_COLORS } from './tagmanage.ts'

export class PromptForgeDB extends Dexie {
  prompts!: Table<Prompt, string>
  groups!: Table<Group, string>
  tags!: Table<Tag, string>
  sources!: Table<Source, string>
  versions!: Table<PromptVersion, string>
  settings!: Table<Setting, string>
  tombstones!: Table<Tombstone, string>
  /** Studio：视频项目及其分镜 / 资产 / 生成记录（P0 起为一等实体） */
  projects!: Table<VideoProject, string>
  shots!: Table<Shot, string>
  assets!: Table<ProjectAsset, string>
  runs!: Table<ShotRun, string>
  /** 项目版本快照：分镜改动可回滚 */
  projectVersions!: Table<ProjectVersion, string>
  /** Agent 计划：进度持久化，刷新后可从断点继续 */
  plans!: Table<ProjectPlan, string>

  constructor() {
    super('prompt-forge')
    this.version(1).stores({
      prompts:
        'id, title, type, groupId, sourceId, status, favorite, pinned, updatedAt, createdAt, usageCount, *tags, contentHash, remoteId',
      groups: 'id, name, parentId, order, sourceId',
      tags: 'id, name',
      sources: 'id, name, url, enabled',
      versions: 'id, promptId, createdAt, [promptId+version]',
      settings: 'key',
    })
    // v2：为多设备同步新增删除墓碑表
    this.version(2).stores({
      tombstones: 'id, kind, deletedAt',
    })
    // v3：contentHash 纳入 negative / messages。
    // 旧算法只算标题与正文，导致「同标题同正文、多轮消息不同」的两条 chat 指纹相同：
    // 导入去重会跳过第二条，完整性体检会互相误判。升级时全库重算一次，
    // 避免体检面板把所有存量条目都标成「hash 失配」。
    // promptHashOf 对「无负向词、无消息」的条目沿用旧算法，因此多数行算出的值不变。
    this.version(3).upgrade((tx) =>
      tx
        .table('prompts')
        .toCollection()
        .modify((p: Prompt) => {
          p.contentHash = promptHashOf(p)
        }),
    )
    // v4：视频从 Prompt 内嵌结构独立为 Studio 的一等实体。
    // 迁移只新增项目/镜头，不改写、不删除原 prompt —— 它的 pipeline 仍是回滚依据。
    this.version(4)
      .stores({
        projects: 'id, title, status, updatedAt, createdAt, legacyPromptId',
        shots: 'id, projectId, order, status, [projectId+order]',
        assets: 'id, projectId, shotId, kind, createdAt',
        runs: 'id, projectId, shotId, status, startedAt',
      })
      .upgrade((tx) => migrateLegacyVideoProjectsInTx(tx))
    // v5：项目版本快照（项目聚合的 JSON 快照，独立表避免拖慢 shots 查询）
    this.version(5).stores({
      projectVersions: 'id, projectId, createdAt, [projectId+createdAt]',
    })
    // v6：Agent 计划（每项目一份，进度持久化）
    this.version(6).stores({
      plans: 'id, projectId, status, updatedAt',
    })
  }
}

export const db = new PromptForgeDB()

/* ---------------- 旧版内嵌分镜 → 视频项目 ---------------- */

/** 迁移实现（只新增，不覆盖已有项目；按 legacyPromptId 去重）：upgrade 事务与运行时入口共用 */
async function migrateLegacyVideoProjectsWith(
  prompts: Table<Prompt, string>,
  projects: Table<VideoProject, string>,
  shots: Table<Shot, string>,
): Promise<{ projects: number; shots: number }> {
  let createdProjects = 0
  let createdShots = 0
  for (const p of await prompts.toArray()) {
    const built = buildProjectFromLegacyPrompt(p)
    if (!built) continue
    if (await projects.where('legacyPromptId').equals(p.id).count()) continue
    await projects.put(built.project)
    if (built.shots.length) await shots.bulkPut(built.shots)
    createdProjects++
    createdShots += built.shots.length
  }
  return { projects: createdProjects, shots: createdShots }
}

/** 在 v4 upgrade 事务内执行 */
async function migrateLegacyVideoProjectsInTx(tx: Transaction): Promise<void> {
  await migrateLegacyVideoProjectsWith(
    tx.table<Prompt, string>('prompts'),
    tx.table<VideoProject, string>('projects'),
    tx.table<Shot, string>('shots'),
  )
}

/**
 * 运行时迁移入口（幂等）：用于 v4 升级漏跑、或从旧备份恢复后补跑。
 * 返回本次新建的项目/镜头数；重复调用返回 0。
 */
export async function migrateLegacyVideoProjects(): Promise<{ projects: number; shots: number }> {
  return db.transaction('rw', db.prompts, db.projects, db.shots, async () =>
    migrateLegacyVideoProjectsWith(db.prompts, db.projects, db.shots),
  )
}

/* ---------------- 检索索引：由 DB 变更驱动 ----------------
 *
 * 以前每个写操作都必须记得走 commit() 里的 engine.upsert/remove；漏一处，
 * 索引就与数据库不一致（新条目搜不到、删掉的条目变幽灵）。三端同时写库时，
 * 这种「人工双写契约」迟早会漏。
 *
 * 现在下沉到表钩子：
 *   - creating / updating / deleting 在事务内同步入队（不立即改索引）；
 *   - 事务 complete 后统一应用，abort 时整批丢弃——索引永远不会领先于数据库；
 *   - 批量写（bulkPut / bulkDelete）自然也覆盖，不需要调用方配合。
 *
 * 唯一例外是 Table.clear()：Dexie 不为 clear 逐行触发 deleting 钩子，
 * 清库路径必须显式 engine.setAll([])（见 actions.clearAllData）。
 */
type IndexOp = { op: 'put'; p: Prompt } | { op: 'drop'; id: string }

function installIndexHooks(): void {
  const pending = new WeakMap<Transaction, IndexOp[]>()

  const bufferFor = (tx: Transaction): IndexOp[] => {
    let ops = pending.get(tx)
    if (!ops) {
      ops = []
      pending.set(tx, ops)
      tx.on('complete', () => {
        pending.delete(tx)
        // 事务已提交，这里的数据一定已落库
        for (const o of ops!) {
          try {
            if (o.op === 'put') engine.upsert(o.p)
            else engine.remove(o.id)
          } catch {
            /* 索引异常不能反过来影响写入 */
          }
        }
      })
      tx.on('abort', () => {
        pending.delete(tx)
      })
    }
    return ops
  }

  db.prompts.hook('creating', (_key, obj, tx) => {
    bufferFor(tx).push({ op: 'put', p: obj })
  })
  // put 覆盖已有行时，mods 是「新旧差异」而不是完整对象；合并回原对象才是最终值
  db.prompts.hook('updating', (mods, _key, obj, tx) => {
    bufferFor(tx).push({ op: 'put', p: { ...obj, ...(mods as Partial<Prompt>) } })
  })
  db.prompts.hook('deleting', (key, _obj, tx) => {
    bufferFor(tx).push({ op: 'drop', id: String(key) })
  })
}

installIndexHooks()

/* ---------------- 数据变更通知（依赖反转 P2-1） ----------------
 * 领域层写库后需同步「UI 列表」，但领域层不应反向依赖状态层（store）。
 * 这里提供注入点：组装层（App）启动时注入回调，领域层写库后调
 * notifyPromptsChanged 广播增量变更（upserts / drops），由注入方决定如何同步 UI。
 * 默认 no-op——App 注入前领域层不会被调用，注入后由 App 把变更落到 store.prompts。
 */
export type PromptsChanged = (upserts: Prompt[], drops: string[]) => void
let notifyPromptsChangedFn: PromptsChanged = () => {}
export function setPromptsChanged(fn: PromptsChanged): void {
  notifyPromptsChangedFn = fn
}
export function notifyPromptsChanged(upserts: Prompt[], drops: string[]): void {
  notifyPromptsChangedFn(upserts, drops)
}

/* ---------------- 设置 ---------------- */

/**
 * 设置项的轻量形状校验（P3-11）。
 * Dexie 里的 setting 可能被旧版本迁移或手改写坏，不校验就会把脏数据一路带到 store。
 * 已知键不合法时回退默认值并清掉坏行（自愈）；未知键不做假设，原样返回。
 */
type SettingGuard = (v: unknown) => boolean

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

const SETTING_GUARDS: Record<string, SettingGuard> = {
  // 与 importers.ts 的 ProxyMode 对齐
  proxy: (v) => v === 'direct' || v === 'allorigins' || v === 'codetabs',
  retention: isRecord,
  lastMaintenanceAt: isFiniteNum,
  'safety:settings': isRecord,
  // FileSystemFileHandle 无法深校验，只能看外形（有 name 字段）
  'safety:fileHandle': (v) => v === null || (isRecord(v) && typeof v.name === 'string'),
  'safety:fileName': (v) => v === null || typeof v === 'string',
  'safety:lastSnapshotAt': isFiniteNum,
  'safety:lastSnapshotBytes': isFiniteNum,
  'safety:lastFingerprint': (v) => typeof v === 'string',
  'webdav:config': (v) => v === null || isRecord(v),
  'webdav:lastSyncAt': isFiniteNum,
  'net:allowPrivate': (v) => typeof v === 'boolean',
  // 冲突留档：数组元素至少要有字符串 id，否则 loadConflicts/resolveConflict 会按坏形状处理
  'sync:conflicts': (v) => Array.isArray(v) && v.every((x) => isRecord(x) && typeof x.id === 'string'),
  // 快捷键覆盖：动作名 → 和弦/和弦数组
  shortcutBindings: (v) =>
    isRecord(v) &&
    Object.values(v).every((x) => typeof x === 'string' || (Array.isArray(x) && x.every((s) => typeof s === 'string'))),
  // 多 Provider 配置（token 可能为密文，外形只校验 providers 为数组，逐项由 parseProviderStore 清洗）
  'studio:providers': (v) => isRecord(v) && Array.isArray(v.providers),
  'studio:provider': (v) => v === null || isRecord(v),
  // C2 LLM 规划配置（只含 baseUrl/model/timeoutMs，不含密钥；逐字段兜底在 parseLlmConfig）
  'studio:llm-plan': isRecord,
}

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const row = await db.settings.get(key)
  if (row === undefined) return fallback
  const guard = SETTING_GUARDS[key]
  if (guard && !guard(row.value)) {
    await db.settings.delete(key).catch(() => {})
    return fallback
  }
  return row.value as T
}

export async function setSetting(key: string, value: unknown) {
  await db.settings.put({ key, value })
}

/* ---------------- 种子数据 ---------------- */

const SEED_GROUPS: { name: string; icon: string; color: string; children?: string[] }[] = [
  { name: '写作', icon: 'PenLine', color: '#6366f1', children: ['文案', '长文'] },
  { name: '编程', icon: 'Code2', color: '#22c55e', children: ['重构', '调试'] },
  { name: '绘画', icon: 'Image', color: '#ec4899' },
  { name: '智能体', icon: 'Bot', color: '#ef4444' },
]

/** 内置示例统一标签：用户可据此识别与一键移除（见 actions.removeSamplePrompts） */
export const SEED_TAG = '示例'

const SEED_PROMPTS: (Partial<Prompt> & { group?: string })[] = [
  {
    title: '技术博客写作助手',
    group: '长文',
    type: 'text',
    description: '把零散笔记整理成结构化的技术博客',
    content:
      '你是一位资深技术博主。请根据我提供的要点，写一篇面向 {{audience}} 的技术博客。\n\n要求：\n1. 标题要有吸引力，不要使用「浅谈」「初探」这类词\n2. 开头用一个真实场景切入\n3. 正文分为 3-5 个小节，每节配一个可运行的代码示例\n4. 结尾给出 3 条实践建议\n5. 全文使用中文，语气专业但不晦涩\n\n要点：{{notes}}',
    tags: ['写作', '博客'],
    model: 'GPT-4o / Claude',
  },
  {
    title: '代码重构评审官',
    group: '重构',
    type: 'code',
    description: '对给定代码做重构建议并输出 diff',
    content:
      '请审查以下 {{language}} 代码，输出：\n\n## 问题清单\n按严重程度排序，每条给出行号\n\n## 重构方案\n给出完整重构后的代码\n\n## 说明\n解释每处改动的原因\n\n```{{language}}\n{{code}}\n```',
    tags: ['编程', '重构'],
  },
  {
    title: '电影质感人像',
    group: '绘画',
    type: 'image',
    description: '胶片感、电影灯光的人像生成提示词',
    content:
      'cinematic film still of {{subject}}, shot on 35mm Kodak Portra 400, shallow depth of field, anamorphic lens flare, warm color grading, dramatic rim lighting, highly detailed skin texture, 8k',
    negative: 'blurry, low quality, watermark, oversaturated, plastic skin, extra fingers, deformed hands',
    tags: ['绘画', '人像', '胶片'],
    params: { steps: 30, cfg: 7, size: '1024x1536' },
  },
  {
    title: '产品需求澄清官',
    group: '文案',
    type: 'chat',
    description: '多轮对话式地帮用户把模糊需求问清楚',
    content: '你是一位资深产品经理，目标是通过提问把用户的模糊想法拆解成可执行的需求。',
    messages: [
      { role: 'system', content: '你是一位资深产品经理。每次只问一个问题，逐步澄清需求。' },
      { role: 'user', content: '我想做一个 {{product}}，帮我梳理需求。' },
      { role: 'assistant', content: '好的，先帮我确认：这个产品最主要解决谁的什么问题？' },
    ],
    tags: ['产品', '需求'],
  },
  {
    title: '结构化抽取模板',
    group: '编程',
    type: 'structured',
    description: '把非结构化文本抽取为 JSON Schema 定义的结构',
    content:
      '{\n  "task": "extract",\n  "schema": {\n    "title": "string",\n    "author": "string",\n    "published_at": "date",\n    "tags": ["string"],\n    "summary": "string"\n  },\n  "input": "{{text}}",\n  "rules": ["缺失字段填 null", "日期统一 ISO-8601"]\n}',
    tags: ['结构化', '抽取'],
  },
  {
    title: '研究型智能体',
    group: '智能体',
    type: 'agent',
    description: '具备搜索、验证、引用能力的研究 Agent 人设',
    content:
      '你是一个研究型智能体。\n\n能力：\n- 拆解问题为可检索的子问题\n- 对每个结论标注来源与置信度\n- 主动指出证据不足之处\n\n约束：\n- 不编造数据\n- 结论必须可追溯\n- 输出格式：结论 / 证据 / 不确定性',
    tags: ['智能体', '研究'],
  },
]

let seedingPromise: Promise<boolean> | null = null

/**
 * 幂等：并发调用（如 React StrictMode 的两次 effect）只会真正执行一次。
 * 返回本次是否真的写入了示例数据（库里已有数据时为 false）。
 */
export function seedIfEmpty(): Promise<boolean> {
  if (!seedingPromise) {
    seedingPromise = doSeed().finally(() => {
      seedingPromise = null
    })
  }
  return seedingPromise
}

async function doSeed(): Promise<boolean> {
  const count = await db.prompts.count()
  if (count > 0) return false

  const now = Date.now()
  const groupIds: Record<string, string> = {}

  for (const [i, g] of SEED_GROUPS.entries()) {
    const id = `grp_seed_${i}`
    groupIds[g.name] = id
    await db.groups.put({
      id,
      name: g.name,
      parentId: null,
      color: g.color,
      order: i,
      createdAt: now,
    })
    for (const [j, child] of (g.children ?? []).entries()) {
      const cid = `grp_seed_${i}_${j}`
      groupIds[child] = cid
      await db.groups.put({
        id: cid,
        name: child,
        parentId: id,
        color: g.color,
        order: j,
        createdAt: now,
      })
    }
  }

  const tagColorMap: Record<string, string> = {}
  const palette = TAG_COLORS
  let ti = 0

  for (const [i, p] of SEED_PROMPTS.entries()) {
    // 内置示例打标签：用户能一眼分辨哪些不是自己建的，也能一键移除
    const tags = [...new Set([...(p.tags ?? []), SEED_TAG])].map((t) => {
      if (!tagColorMap[t]) tagColorMap[t] = palette[ti++ % palette.length]
      return t
    })
    const content = p.content ?? ''
    // 显式标注为 Prompt：让 TS 做完整性检查，而不是 as 断言绕过
    const seeded: Prompt = {
      id: `pm_seed_${i}`,
      title: p.title ?? '未命名',
      content,
      type: p.type ?? 'text',
      description: p.description,
      messages: p.messages,
      negative: p.negative,
      params: p.params,
      model: p.model,
      groupId: p.group ? (groupIds[p.group] ?? null) : null,
      tags,
      sourceId: null,
      variables: extractVariables(content),
      status: 'active',
      favorite: 0,
      pinned: 0,
      usageCount: 0,
      contentHash: promptHashOf({ title: p.title ?? '', content, negative: p.negative, messages: p.messages }),
      createdAt: now - (SEED_PROMPTS.length - i) * 60000,
      updatedAt: now - (SEED_PROMPTS.length - i) * 60000,
    }
    await db.prompts.put(seeded)
  }

  // id 用确定性前缀：否则每台设备的种子标签 id 都不同，首次同步就会各成一套
  let tk = 0
  for (const [name, color] of Object.entries(tagColorMap)) {
    await db.tags.put({ id: `tag_seed_${tk++}`, name, color, createdAt: now, updatedAt: now })
  }
  return true
}

/* ---------------- 预设云端源 ---------------- */

export interface PresetSource {
  name: string
  url: string
  format: 'auto' | 'json' | 'csv' | 'markdown' | 'yaml' | 'jsonl'
  description: string
}

export const PRESET_SOURCES: PresetSource[] = [
  {
    name: 'prompts.chat 官方库',
    url: 'https://raw.githubusercontent.com/f/prompts.chat/main/prompts.csv',
    format: 'csv',
    description: '17 万星标的社区提示词库，CSV 格式（title / prompt / tags）',
  },
  {
    name: 'Awesome ChatGPT Prompts',
    url: 'https://raw.githubusercontent.com/f/awesome-chatgpt-prompts/main/prompts.csv',
    format: 'csv',
    description: '经典 Act-as 角色提示词集合（act / prompt）',
  },
  {
    name: 'TheBigPromptLibrary',
    url: 'https://raw.githubusercontent.com/0xeb/TheBigPromptLibrary/main/README.md',
    format: 'markdown',
    description: '系统提示词与 LLM 指令合集，Markdown 格式',
  },
]
