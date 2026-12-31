import { useMemo, useRef } from 'react'
import { parseQuery, suggestTerms, type FilterOptions } from '../lib/search.ts'
import { updateFilteredList, type FilteredListCache } from '../lib/filtered-list.ts'
import { buildGroupPathMap } from '../lib/utils.ts'
import { collectSubtreeGroupIds } from '../lib/sidebar-model.ts'
import type { Group, Prompt, Source, Tag } from '../lib/types.ts'
import { useUI } from '../store.ts'

interface FilteredPromptsInput {
  prompts: Prompt[]
  groups: Group[] | undefined
  tags: Tag[] | undefined
  sources: Source[] | undefined
  /** 搜索索引版本戳：索引重建（setAll/syncFrom）后递增，驱动 filtered 重算 */
  idxVersion: number
}

/** 列表筛选/派生：视图、筛选结果、搜索词、建议、选中条目与空态文案所需数据 */
export function useFilteredPrompts({ prompts, groups, tags, sources, idxVersion }: FilteredPromptsInput) {
  const view = useUI((s) => s.view)
  const query = useUI((s) => s.query)
  const types = useUI((s) => s.types)
  const sort = useUI((s) => s.sort)
  const sortDir = useUI((s) => s.sortDir)
  const selected = useUI((s) => s.selected)
  const editingId = useUI((s) => s.editingId)

  // group: / src: 语法按名字匹配，需要 id → 名字的映射。
  // 分组用「完整路径」（带环保护统一实现），group:绘画 能命中「绘画/人像」这类子分组
  const groupNames = useMemo(() => buildGroupPathMap(groups ?? []), [groups])
  const sourceNames = useMemo(() => new Map((sources ?? []).map((s) => [s.id, s.name])), [sources])

  // 过滤
  const viewStatus: 'active' | 'archived' | 'trashed' =
    view.kind === 'archived' ? 'archived' : view.kind === 'trash' ? 'trashed' : 'active'

  // memo 化过滤结果，避免每次渲染全表扫
  const totalInStatus = useMemo(() => prompts.filter((p) => p.status === viewStatus).length, [prompts, viewStatus])
  const selectedPrompts = useMemo(() => prompts.filter((p) => selected.has(p.id)), [prompts, selected])

  // 分组视图按子树过滤（含全部后代分组），与侧栏 buildGroupStats.subtreeTotal 徽标计数口径一致（PM-22）
  const groupViewIds = useMemo(
    () =>
      view.kind === 'group' && view.groupId
        ? collectSubtreeGroupIds(groups ?? [], view.groupId)
        : view.kind === 'ungrouped'
          ? ['__none__']
          : null,
    [view.kind, view.groupId, groups],
  )

  // 过滤/排序选项仅在相关状态变化时换引用：单条自动保存不改变选项，
  // 由 updateFilteredList 走单条增量路径，避免全库 O(N log N) 重排（P-05）
  const filterOpts = useMemo<FilterOptions>(
    () => ({
      query,
      types,
      tags: view.kind === 'tag' && view.tag ? [view.tag] : [],
      groupIds: groupViewIds,
      sourceId: view.kind === 'source' ? (view.sourceId ?? null) : null,
      status: viewStatus,
      favoriteOnly: view.kind === 'favorites',
      recent: view.kind === 'recent',
      sort,
      sortDir,
      groupNames,
      sourceNames,
    }),
    [query, types, view, viewStatus, sort, sortDir, groupNames, sourceNames, groupViewIds],
  )
  const listCacheRef = useRef<FilteredListCache | null>(null)
  // filtered 内部引用 idxVersion 驱动含搜索词的查询在索引重建后重算（见 filtered-list.ts）
  const filtered = useMemo(() => {
    const next = updateFilteredList(listCacheRef.current, prompts, filterOpts, idxVersion)
    listCacheRef.current = next
    return next.list
  }, [prompts, filterOpts, idxVersion])

  const terms = useMemo(() => {
    const q = parseQuery(query)
    const raw = q.text.trim()
    if (!raw) return []
    return [...new Set([raw, ...raw.split(/\s+/).filter((t) => t.length > 1)])].slice(0, 5)
  }, [query])

  const promptById = useMemo(() => new Map((prompts ?? []).map((p) => [p.id, p])), [prompts])
  const editingPrompt = useMemo(() => (editingId ? (promptById.get(editingId) ?? null) : null), [promptById, editingId])

  // 空结果近似建议「是搜 xxx 还是 yyy」：候选取标签名 + 标题，按编辑距离挑最接近的几个。
  // 只在有查询且零结果时计算，正常列表路径零开销（候选也只在需要时构建）
  const searchSuggests = useMemo(() => {
    if (!query.trim() || filtered.length > 0) return []
    const vocab = [...new Set([...(tags ?? []).map((t) => t.name), ...prompts.map((p) => p.title)])]
    return suggestTerms(query, vocab, 3)
  }, [query, filtered.length, prompts, tags])

  const scopeLabel = useMemo(() => {
    switch (view.kind) {
      case 'all':
        return '全部'
      case 'favorites':
        return '收藏'
      case 'recent':
        return '最近使用'
      case 'archived':
        return '归档'
      case 'trash':
        return '回收站'
      // 用预建的 Map 查（O(1)），group 用完整路径消除同名分组歧义
      case 'group':
        return groupNames.get(view.groupId ?? '') || '分组'
      case 'tag':
        return `#${view.tag}`
      case 'source':
        return sourceNames.get(view.sourceId ?? '') || '源'
      case 'ungrouped':
        return '未分组'
      case 'platform':
        return '平台适配'
      default:
        return '统计'
    }
  }, [view, groupNames, sourceNames])

  return {
    view,
    query,
    selected,
    editingId,
    promptById,
    editingPrompt,
    totalInStatus,
    selectedPrompts,
    filtered,
    terms,
    searchSuggests,
    scopeLabel,
  }
}
