/**
 * JSON 备份包负载构建（纯函数、零副作用，主线程与 Web Worker 共用）。
 * 从 exporters.ts 抽出的对象字面量部分：字段名与字段顺序保持原样，
 * 因此 `JSON.stringify(buildJsonBundlePayload(...), null, 2)` 与历史 `toJsonBundle` 字节一致。
 */
import type { Group, ProjectBundle, Prompt, PromptVersion, Source } from './types.ts'
import { buildGroupPathMap } from './utils.ts'

export interface JsonBundleInput {
  prompts: Prompt[]
  groups: (Pick<Group, 'id' | 'name' | 'parentId'> & Partial<Group>)[]
  sources: (Pick<Source, 'id' | 'name' | 'url'> & Partial<Source>)[]
  versions?: PromptVersion[]
  projectBundles?: ProjectBundle[]
}

export function buildJsonBundlePayload(input: JsonBundleInput) {
  const { prompts, groups, sources, versions, projectBundles } = input
  // 预建索引：groupPath / sourceName 会被 prompts.map 逐条调用，线性 find 会把导出变成 O(P×(G+S))
  const groupPathById = buildGroupPathMap(groups)
  const sourceNameById = new Map(sources.map((s) => [s.id, s.name]))
  const groupPath = (id: string | null): string => (id ? (groupPathById.get(id) ?? '') : '')
  const sourceName = (id: string | null) => (id ? (sourceNameById.get(id) ?? '') : '')
  const promptIds = new Set(prompts.map((p) => p.id))
  const withVersions = versions !== undefined
  const keptVersions = (versions ?? []).filter((v) => promptIds.has(v.promptId))

  return {
    format: 'prompt-forge',
    version: projectBundles !== undefined ? 3 : withVersions ? 2 : 1,
    exportedAt: new Date().toISOString(),
    count: prompts.length,
    versionCount: withVersions ? keptVersions.length : undefined,
    groups: groups.map((g) => ({
      // v2：还原时按 id 落库，父子关系不断
      id: g.id,
      name: groupPath(g.id),
      parentId: g.parentId,
      color: g.color,
      order: g.order,
      sourceId: g.sourceId ?? null,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
    })),
    sources: sources.map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      format: s.format,
      kind: s.kind,
      enabled: s.enabled,
      groupId: s.groupId,
      itemCount: s.itemCount,
      // 源上次同步基线：丢失会让 isLocallyEdited 失效，还原后本地编辑被当无冲突覆盖（F-13）
      lastSyncAt: s.lastSyncAt,
      description: s.description,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    })),
    prompts: prompts.map((p) => ({
      id: p.id,
      title: p.title,
      content: p.content,
      type: p.type,
      description: p.description,
      messages: p.messages,
      negative: p.negative,
      params: p.params,
      model: p.model,
      tags: p.tags,
      // v1 兼容字段：路径 / 源名，供旧导入器按名字建组
      group: groupPath(p.groupId),
      source: sourceName(p.sourceId),
      // v2 还原字段：稳定 id，避免同名分组被合并、源被重建
      groupId: p.groupId,
      sourceId: p.sourceId,
      author: p.author,
      // 变量的 label / value / required 是用户在变量面板里填的，只导 content 会全部丢失
      variables: p.variables,
      favorite: !!p.favorite,
      rating: p.rating,
      notes: p.notes,
      usageCount: p.usageCount,
      // 与 createdAt/updatedAt 一样导出毫秒数：sync-parse.ts 只按 number 解析（F-20）
      lastUsedAt: typeof p.lastUsedAt === 'number' ? p.lastUsedAt : undefined,
      // 往返字段：置顶/状态/远端 ID 不导出的话，还原后置顶丢失、回收站条目被复活成 active
      pinned: !!p.pinned,
      status: p.status,
      remoteId: p.remoteId,
      pipeline: p.pipeline,
      // 用毫秒数而非 ISO：还原侧 parseSyncBundleDetailed 按数字解析，字符串会被归零
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    })),
    ...(withVersions
      ? {
          versions: keptVersions.map((v) => ({
            id: v.id,
            promptId: v.promptId,
            version: v.version,
            title: v.title,
            content: v.content,
            negative: v.negative,
            messages: v.messages,
            changeNote: v.changeNote,
            createdAt: v.createdAt,
          })),
        }
      : {}),
    // v3：视频项目与其镜头；资产文件不随包（只在 manifest 中保留引用）
    ...(projectBundles ? { projects: projectBundles } : {}),
  }
}
