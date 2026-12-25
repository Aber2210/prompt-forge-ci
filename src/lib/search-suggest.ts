/**
 * 搜索建议（纯函数）：空结果近似词与过滤键自动补全。
 * 从 search.ts 拆出，check-search 直接断言。
 */
import { KNOWN_TYPES, typeLabel } from './search-query.ts'

/** Levenshtein 编辑距离（短串 DP，足够快；搜索建议的候选集都在千级以内） */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[b.length]
}

/**
 * 空结果近似建议「是搜 xxx 还是 yyy」：
 * 对候选词（标签名 / 标题）按编辑距离相似度打分，取最接近的若干个。
 * 纯函数，check-search 有断言守着。
 */
export function suggestTerms(query: string, vocab: string[], limit = 3): string[] {
  const probes = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!probes.length || !vocab.length) return []
  const scored: { v: string; s: number }[] = []
  for (const raw of vocab) {
    const v = raw.trim()
    if (!v) continue
    const lv = v.toLowerCase()
    // 与查询词完全一致的候选不叫「建议」；但整句查询与单候选互含仍值得提示
    if (probes.includes(lv)) continue
    let best = probes.some((p) => lv.includes(p) || p.includes(lv)) ? 0.75 : 0
    for (const p of probes) {
      const denom = Math.max(p.length, lv.length)
      if (!denom) continue
      // 长度差太大的先排掉，省得对长标题跑 DP
      if (Math.abs(p.length - lv.length) > Math.max(2, Math.ceil(denom * 0.4))) continue
      const sim = 1 - editDistance(p, lv) / denom
      if (sim > best) best = sim
    }
    if (best >= 0.5) scored.push({ v, s: best })
  }
  scored.sort((a, b) => b.s - a.s || a.v.localeCompare(b.v, 'zh-Hans-CN'))
  return scored.slice(0, limit).map((x) => x.v)
}

export interface TokenSuggestion {
  /** 被补全的过滤键（如 'tag:'） */
  key: string
  /** 已输入的片段 */
  fragment: string
  /** 可补全的值（插入后即 key:value） */
  items: string[]
}

/**
 * 过滤键输入自动补全：识别「正在敲的最后一个 token」并给出候选值。
 * 覆盖 tag: / type: / is: / group: / src: / rating: / used: / before: / after:。
 * 只在 token 位于输入末尾（正在输入）时提示，敲完空格即收起。纯函数。
 */
export function tokenSuggestions(
  input: string,
  tags: string[],
  opts?: { groups?: string[]; sources?: string[] },
): TokenSuggestion | null {
  const m = /(?:^|\s)(tag|type|is|group|src|rating|used|before|after|标签|类型|分组|源|评分|使用)[:：]([^\s]*)$/i.exec(
    input,
  )
  if (!m) return null
  const keyRaw = m[1].toLowerCase()
  const keyMap: Record<string, string> = {
    标签: 'tag',
    类型: 'type',
    分组: 'group',
    源: 'src',
    评分: 'rating',
    使用: 'used',
  }
  const key = keyMap[keyRaw] ?? keyRaw
  const fragment = m[2]
  const frag = fragment.toLowerCase()
  let items: string[] = []
  if (key === 'tag') {
    items = tags.filter((t) => t.toLowerCase().includes(frag)).slice(0, 8)
  } else if (key === 'type') {
    items = KNOWN_TYPES.filter((t) => t.includes(frag) || typeLabel(t).includes(fragment)).slice(0, 8)
  } else if (key === 'is') {
    items = ['fav', 'archived', 'var', 'pinned', 'unused'].filter((t) => t.startsWith(frag))
  } else if (key === 'group') {
    items = (opts?.groups ?? []).filter((t) => t.toLowerCase().includes(frag)).slice(0, 8)
  } else if (key === 'src') {
    items = (opts?.sources ?? []).filter((t) => t.toLowerCase().includes(frag)).slice(0, 8)
  } else if (key === 'rating') {
    items = ['>=4', '>=3', '>=2', '>=1', '<=2', '<=3', '5', '4', '3', '0'].filter((t) => t.includes(frag)).slice(0, 8)
  } else if (key === 'used') {
    items = ['>=10', '>=5', '>=3', '>=1', '5', '3', '1'].filter((t) => t.includes(frag)).slice(0, 8)
  } else if (key === 'before' || key === 'after') {
    items = ['1d', '3d', '7d', '2w', '1m', '3m', '2026-01-01'].filter((t) => t.includes(frag)).slice(0, 8)
  }
  return { key: `${m[1]}:`, fragment, items }
}

/** 补全键 → 规范过滤前缀（保留 group/src/rating/used/before/after，未知/中文别名回落 is） */
export function suggestionPrefix(key: string): string {
  const k = (key ?? '').trim().toLowerCase()
  const map: Record<string, string> = {
    'tag:': 'tag',
    '标签:': 'tag',
    'type:': 'type',
    '类型:': 'type',
    'is:': 'is',
    'group:': 'group',
    '分组:': 'group',
    'src:': 'src',
    '源:': 'src',
    'rating:': 'rating',
    '评分:': 'rating',
    'used:': 'used',
    '使用:': 'used',
    'before:': 'before',
    'after:': 'after',
  }
  return map[k] ?? 'is'
}
