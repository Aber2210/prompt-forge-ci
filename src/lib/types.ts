/** PromptForge 数据模型 */

export type PromptType = 'text' | 'chat' | 'image' | 'video' | 'audio' | 'structured' | 'code' | 'agent'

export type PromptStatus = 'active' | 'archived' | 'trashed'

export interface PromptMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface PromptVariable {
  name: string
  label?: string
  value?: string
  required?: boolean
}

/* ---------------- 结构化工作流：视频分镜 / 智能体编排 ---------------- */

export type VideoShotStatus = 'draft' | 'keyframe' | 'clip' | 'approved'

/**
 * 单个镜头。长视频不靠一条 prompt 直接生成，而是拆成 5–10 秒镜头逐个出片，
 * 最后按装配清单拼接；每个镜头都要能独立重试、替换、审核。
 */
export interface VideoShot {
  id: string
  /** 目标时长（秒）。生成模型通常只支持 5–10 秒，超长需拆镜头 */
  durationSec: number
  /** 机位 / 运镜，例如「中景，缓慢推近」 */
  camera: string
  /** 画面与动作描述（人读） */
  action: string
  /** 台词 / 旁白（可选） */
  dialogue?: string
  /** 该镜头的生成提示词（可含 {{变量}}） */
  prompt: string
  negative?: string
  status: VideoShotStatus
}

/** 角色 / 场景 / 风格锚点：每一镜都注入，保证跨镜头一致性 */
export interface VideoAnchors {
  characters?: string
  scenes?: string
  style?: string
}

export interface VideoPipeline {
  kind: 'video'
  /** 一句话故事 */
  logline: string
  /** 目标成片时长（秒） */
  targetDurationSec: number
  /** 画幅：16:9 / 9:16 / 1:1 / 21:9 */
  aspect: string
  style: string
  anchors?: VideoAnchors
  shots: VideoShot[]
  /** 装配说明：顺序、转场、音乐、字幕 */
  assembly?: { order?: string[]; transitions?: string; music?: string; subtitles?: string }
}

export interface AgentStep {
  id: string
  name: string
  instruction: string
  /** true = 需要人工确认后才能进入下一步（关键检查点） */
  checkpoint?: boolean
}

/**
 * 智能体编排规范。不是"让模型自由发挥"，而是一份可执行的流程：
 * 角色、目标、可用工具、步骤与人工检查点。具体执行交给外部 Agent 运行时。
 */
export interface AgentPipeline {
  kind: 'agent'
  role: string
  objective: string
  tools: string[]
  steps: AgentStep[]
  guardrails?: string
}

export type Pipeline = VideoPipeline | AgentPipeline

/* ---------------- 视频项目（Studio 的一等实体） ----------------
 *
 * 与 Prompt 的分工：
 *   - Prompt = 可复用的文本资产（单镜提示词也可以是一条 video prompt）；
 *   - VideoProject = 一部片子的生产状态（分镜、资产、生成记录）。
 * 项目通过 promptId 引用库内提示词，不复制整条 prompt，避免两个真相源。
 */

export type ProjectStatus = 'draft' | 'storyboard' | 'generating' | 'review' | 'done'

export interface VideoProject {
  id: string
  title: string
  logline: string
  targetDurationSec: number
  aspect: string
  style: string
  anchors?: VideoAnchors
  /** 装配说明：顺序、转场、音乐、字幕 */
  assembly?: VideoPipeline['assembly']
  /** 项目预算（美元）；空 = 不限。批量生成前先看余额，避免跑完才发现超支 */
  budget?: number
  status: ProjectStatus
  /** 由旧版 prompt.pipeline 迁移而来时记录来源，用于去重与回溯 */
  legacyPromptId?: string
  createdAt: number
  updatedAt: number
}

export interface Shot {
  id: string
  projectId: string
  order: number
  durationSec: number
  camera: string
  action: string
  dialogue?: string
  /** 关联库内提示词；为空表示镜头自带 prompt 文本 */
  promptId?: string
  prompt: string
  negative?: string
  status: VideoShotStatus
  params?: Record<string, string | number>
  createdAt: number
  updatedAt: number
}

/**
 * 项目资产只存引用，不把图片/视频二进制塞进 IndexedDB。
 * uri 形如 opfs:/…、file:/…、https://…；实际文件由 OPFS / 本地文件系统 / 远端持有。
 */
export interface ProjectAsset {
  id: string
  projectId: string
  shotId?: string
  kind: 'reference' | 'keyframe' | 'clip' | 'audio'
  uri: string
  mime?: string
  /** 文件字节数；旧资产可能只有 meta.size */
  size?: number
  durationSec?: number
  width?: number
  height?: number
  createdAt: number
  meta?: Record<string, unknown>
}

export interface ShotRun {
  id: string
  projectId: string
  shotId: string
  /** 生成类型：关键帧 / 片段 */
  kind?: 'keyframe' | 'clip'
  provider: string
  model?: string
  params?: Record<string, string | number>
  status: 'queued' | 'running' | 'ok' | 'failed' | 'canceled'
  /** 实际尝试次数（含首次）；用于区分"一次失败"与"重试耗尽" */
  attempts?: number
  outputAssetId?: string
  cost?: number
  error?: string
  startedAt: number
  finishedAt?: number
}

/** 同步单位：项目与其全部分镜作为一个聚合，避免跨设备出现"有项目没镜头"的中间态 */
export interface ProjectBundle {
  project: VideoProject
  shots: Shot[]
}

/** 项目版本快照：分镜改动可回滚 */
export interface ProjectVersion {
  id: string
  projectId: string
  createdAt: number
  note?: string
  project: VideoProject
  shots: Shot[]
}

/* ---------------- Agent 计划 ---------------- */

export type PlanStatus = 'idle' | 'running' | 'paused' | 'done'
export type PlanSkill = 'keyframes.generate' | 'clips.generate' | 'project.snapshot'
export type PlanStepStatus = 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'canceled'

export interface PlanStep {
  id: string
  kind: 'skill' | 'checkpoint'
  /** skill 步骤必填 */
  skill?: PlanSkill
  title: string
  /** 生成范围：只补缺失 / 全部重跑 */
  scope?: 'missing' | 'all'
  /** 指定 provider；空 = 按能力自动选择 */
  providerId?: string
}

export interface PlanStepResult {
  index: number
  status: PlanStepStatus
  ok?: number
  failed?: number
  skipped?: number
  error?: string
  at?: number
}

/**
 * 计划是持久化的：cursor 指向下一步，刷新/重启后能从断点继续。
 * 运行中不做自动恢复（避免多标签页同时跑），面板会提示手动继续。
 */
export interface ProjectPlan {
  id: string
  projectId: string
  status: PlanStatus
  cursor: number
  steps: PlanStep[]
  results: PlanStepResult[]
  /** 当前进度/暂停原因，展示用 */
  note?: string
  createdAt: number
  updatedAt: number
}

export interface Prompt {
  id: string
  title: string
  /** 正文，chat 类型时为 system 内容，结构化时为 JSON/YAML 文本 */
  content: string
  type: PromptType
  description?: string
  /** 多轮对话 */
  messages?: PromptMessage[]
  /** 负向提示词（图片 / 视频） */
  negative?: string
  /** 生成参数：steps / cfg / size 等 */
  params?: Record<string, string | number>
  /**
   * 结构化工作流。video = 分镜计划，agent = 编排规范。
   * 其他类型为空。存在独立字段而不是塞 params，是因为它需要结构校验与专属编辑 UI。
   */
  pipeline?: Pipeline
  /** 推荐模型 */
  model?: string

  groupId: string | null
  tags: string[]
  sourceId: string | null
  /** 远端条目标识，用于增量同步去重 */
  remoteId?: string
  author?: string

  variables: PromptVariable[]

  status: PromptStatus
  favorite: 0 | 1
  pinned: 0 | 1
  rating?: number
  notes?: string
  usageCount: number
  /** 最近一次使用时间戳（毫秒）；0/undefined = 从未使用 */
  lastUsedAt?: number

  /** 内容指纹，用于跨源去重 */
  contentHash: string
  createdAt: number
  updatedAt: number
}

export interface Group {
  id: string
  name: string
  parentId: string | null
  color?: string
  order: number
  /** 该分组是否由某个源自动创建 */
  sourceId?: string | null
  createdAt: number
  /** 同步用的最后修改时间；缺失时回退到 createdAt */
  updatedAt?: number
}

export interface Tag {
  id: string
  name: string
  color: string
  createdAt: number
  updatedAt?: number
}

export type SourceFormat = 'auto' | 'json' | 'jsonl' | 'csv' | 'markdown' | 'yaml'

export interface Source {
  id: string
  name: string
  url: string
  format: SourceFormat
  kind: 'remote' | 'manual'
  enabled: 0 | 1
  /** 目标分组：同步进来的条目归到哪里 */
  groupId?: string | null
  itemCount: number
  lastSyncAt?: number
  lastSyncStatus?: 'idle' | 'ok' | 'error'
  lastSyncMessage?: string
  /** 结构化源同步摘要标记（与 lastSyncParams 配合在渲染时按当前语言生成文本，切语言不重同步） */
  lastSyncKey?: string | null
  lastSyncParams?: {
    added?: number
    updated?: number
    skipped?: number
    conflicted?: number
    parseNote?: string
    pruned?: number
    crossSkipped?: number
  } | null
  lastSyncAdded?: number
  lastSyncUpdated?: number
  /**
   * 自定义请求头（JSON 字符串），用于私有仓库 Token。
   * Tauri + Windows：实测值保存在 Rust 安全凭据库（绑定规范化后的源 URL 来源），
   * IndexedDB 中该字段清空；内存中只作为表单输入/浏览器降级值。
   */
  headers?: string
  /** 非 vault 路径记录保存请求头时绑定的来源（scheme://host:port），URL 来源变化后拒绝沿用防外泄 */
  headersOrigin?: string
  description?: string
  createdAt: number
  updatedAt?: number
}

/* ---------------- 同步（WebDAV） ---------------- */

export type EntityKind = 'prompt' | 'group' | 'tag' | 'source' | 'project'

/** 删除墓碑：让"删除"这个动作也能在多设备之间传播，避免被对端复活 */
export interface Tombstone {
  id: string
  kind: EntityKind
  deletedAt: number
  /** 发起删除的设备 */
  deviceId?: string
  /** 仅本地存储辅助字段：裸实体 id（存储行 id 为 kind+SEP+rawId）；线格式导出会剥离 */
  entityId?: string
}

/** 上传到 WebDAV 的同步包 */
export interface SyncBundle {
  format: 'prompt-forge-sync'
  version: 2
  deviceId: string
  deviceName: string
  updatedAt: number
  prompts: Prompt[]
  groups: Group[]
  tags: Tag[]
  sources: Source[]
  tombstones: Tombstone[]
  /** 视频项目聚合（可选：旧客户端忽略该字段；资产不同步，只同步计划与状态） */
  projects?: ProjectBundle[]
  /** 可选签名：设置同步口令后由 syncauth 生成，覆盖除 auth 外的全部字段 */
  auth?: SyncAuth
}

/**
 * 同步包签名块。
 * salt 随包传输（公开值），密钥由「同步口令 + salt」经 PBKDF2 派生；
 * 攻击者即使能改写远端文件，没有口令也算不出 sig。
 */
export interface SyncAuth {
  v: 1
  alg: 'HMAC-SHA256'
  /** base64，16 字节随机盐 */
  salt: string
  /** base64，HMAC-SHA256 结果 */
  sig: string
}

export type SyncDirection = 'bidirectional' | 'push' | 'pull'

export interface WebdavConfig {
  /** WebDAV 根地址，例如 https://dav.jianguoyun.com/dav/ */
  url: string
  /** 远端目录，例如 PromptForge */
  remoteDir: string
  username: string
  password: string
  /** direct = 浏览器直连（服务端需允许 CORS）；proxy = 走本地 CORS 代理 */
  mode: 'direct' | 'proxy'
  /** 本地代理地址 */
  proxyUrl: string
  /** 自定义请求头（JSON 字符串），用于 Bearer Token 之类的反向代理 */
  headers?: string
  /**
   * 仅内存派生：安全凭据库（Tauri + Windows）或浏览器存储中已保存密码。
   * 为 true 时 password 字段不回显明文，表单留空表示保持原值。
   */
  hasPassword?: boolean
  /** 仅内存派生：同上，自定义请求头已保存 */
  hasHeaders?: boolean
  /** 仅内存派生：同上，同步口令已保存（Tauri + Windows 凭据库不回显口令） */
  hasPassphrase?: boolean
  auto: boolean
  intervalMin: number
  /** 每次覆盖前先轮转一份历史备份 */
  rotateBackups: boolean
  keepBackups: number
  /**
   * 同步口令（可选）。设置后上下行都要求签名，防止对网盘有写权限者伪造墓碑删库。
   * Tauri + Windows：口令保存在 Rust 安全凭据库（`webdav:passphrase`，不绑定主机、
   * 不回显）；内存字段恒为空串，只由 `hasPassphrase` 表示是否已保存。
   * 浏览器 / 非 Windows：保持原有内存明文 + `sealForStorage` 落盘降级。
   */
  passphrase?: string
  /** 允许单次同步删除超过阈值（默认 false：超过 30% 或 20 条即暂停） */
  allowBulkDelete?: boolean
  /** 仅「测试连接」临时传入的 vault 凭据引用（测试后清理），绝不写回 settings 持久化 */
  transientAuthRefs?: string[]
}

/** 远端文件元信息（来自 PROPFIND） */
export interface DavEntry {
  href: string
  displayName: string
  isCollection: boolean
  size: number
  lastModified?: number
  etag?: string
}

export interface PromptVersion {
  id: string
  promptId: string
  version: number
  title: string
  content: string
  negative?: string
  messages?: PromptMessage[]
  changeNote?: string
  createdAt: number
}

export interface Setting {
  key: string
  value: unknown
}

/** 可撤销事件：受影响条目的修改前快照 + 彻底回滚所需的版本与墓碑（供撤销栈与领域层共用） */
export interface UndoEvent {
  id: string
  /** 修改前完整快照（含被彻底删除的行），撤销 = 原样回写 */
  before: Prompt[]
  /** 彻底删除时连带删掉的版本历史，撤销时一并还原 */
  versions?: PromptVersion[]
  /** 该操作写入的删除墓碑 id：撤销时必须清掉，否则下次同步会把删除传播出去 */
  tombstoneIds?: string[]
  /** 带实体类型的墓碑引用（撤销按 kind+裸 id 精确清墓碑，不跨 kind 误删） */
  tombstoneRefs?: { kind: EntityKind; id: string }[]
  /** 彻底删除时连带删掉的 runPresets 设置键值对，撤销时一并还原 */
  runPresets?: Record<string, unknown>[]
  /** 删除分组时连带删掉的分组行，撤销时一并还原 */
  groups?: Group[]
  /** 删除标签时连带改写的条目（tags 变更前快照） */
  tagMutated?: Prompt[]
}

/** 导入中间结构 */
export interface RawPrompt {
  title: string
  content: string
  type?: PromptType
  description?: string
  tags?: string[]
  group?: string
  negative?: string
  model?: string
  author?: string
  remoteId?: string
  messages?: PromptMessage[]
  params?: Record<string, string | number>
  /** 结构化工作流（video/agent），导入器可选产出 */
  pipeline?: Pipeline
  /* 以下只在「还原备份包」时才有值。普通源同步的解析器不会产出它们。 */
  /** 已解析好的源 id（按名字匹配不到时留空） */
  sourceId?: string | null
  favorite?: boolean
  rating?: number
  notes?: string
  variables?: PromptVariable[]
  usageCount?: number
  createdAt?: number
  updatedAt?: number
  /** 备份包往返：归档/回收站状态与置顶，缺了它们还原后会全部变回 active */
  status?: PromptStatus
  pinned?: boolean
  /** 备份包往返：最近使用时间，缺了还原后使用统计归零 */
  lastUsedAt?: number
}
