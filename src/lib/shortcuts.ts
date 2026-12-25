/**
 * 快捷键自定义纯逻辑（不开浏览器、零 DB 依赖）
 *
 * 覆盖：和弦（chord）解析与规范化（mod=⌘/Ctrl）、精确匹配（修饰键全等）、
 *      绑定校验（裸键限制/保留键）、冲突检测、默认+用户覆盖合并、展示格式化。
 *
 * 和弦文法：`[mod|ctrl|alt|shift]+...+<key>`，修饰键排序固定 mod → ctrl → alt → shift，
 * key 为 e.key 的小写形式（delete / arrowdown / a / 1 …）。
 */

export interface KeyEventLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export interface ChordParts {
  /** ⌘（Mac）或 Ctrl（其他平台） */
  mod: boolean
  ctrl: boolean
  alt: boolean
  shift: boolean
  key: string
}

/** 快捷动作注册表：id 稳定（设置持久化的键），defaultChords 为出厂绑定 */
export interface ShortcutDef {
  id: string
  label: string
  /** 出厂绑定（一般 1 个；trashSelected 兼容 Delete/Backspace 双键） */
  defaultChords: string[]
  /** 是否允许用户重绑；鼠标手势类条目为 false */
  rebindable: boolean
}

export const SHORTCUT_DEFS: ShortcutDef[] = [
  { id: 'palette', label: '打开命令面板', defaultChords: ['mod+k'], rebindable: true },
  { id: 'focusSearch', label: '聚焦搜索框', defaultChords: ['mod+f'], rebindable: true },
  { id: 'newPrompt', label: '新建提示词', defaultChords: ['mod+n'], rebindable: true },
  { id: 'import', label: '导入', defaultChords: ['mod+i'], rebindable: true },
  { id: 'export', label: '导出', defaultChords: ['mod+e'], rebindable: true },
  { id: 'saveEditor', label: '编辑器中保存', defaultChords: ['mod+s'], rebindable: true },
  { id: 'trashSelected', label: '选中条目移入回收站', defaultChords: ['delete', 'backspace'], rebindable: true },
  { id: 'undo', label: '撤销上一步', defaultChords: ['mod+z'], rebindable: true },
]

/** 保留键：与 Modal/输入框内建行为冲突，禁止绑定 */
const RESERVED_BARE = new Set(['escape', 'enter', 'tab'])

/** 单按修饰键不是和弦键（捕获时应继续等下一个键） */
const MODIFIER_KEYS = new Set(['control', 'shift', 'alt', 'meta', 'capslock', 'os', 'contextmenu'])

/** 允许裸键（不带修饰键）的特殊键；普通字符必须搭配修饰键 */
const BARE_ALLOWED = new Set([
  'delete',
  'backspace',
  'insert',
  'arrowup',
  'arrowdown',
  'arrowleft',
  'arrowright',
  'home',
  'end',
  'pageup',
  'pagedown',
  'f1',
  'f2',
  'f3',
  'f4',
  'f5',
  'f6',
  'f7',
  'f8',
  'f9',
  'f10',
  'f11',
  'f12',
])

const MOD_ORDER = ['mod', 'ctrl', 'alt', 'shift'] as const

const KEY_LABEL: Record<string, string> = {
  delete: 'Delete',
  backspace: 'Backspace',
  insert: 'Insert',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  home: 'Home',
  end: 'End',
  pageup: 'Page Up',
  pagedown: 'Page Down',
  space: 'Space',
}

/** 按键事件 → 规范和弦（如 Ctrl+Shift+K → 'mod+shift+k'） */
export function chordOf(e: KeyEventLike): string {
  const parts: ChordParts = {
    // mod 兼容两种平台主修饰键（与旧版 e.metaKey || e.ctrlKey 行为一致）
    mod: e.metaKey || e.ctrlKey,
    ctrl: false,
    alt: e.altKey,
    shift: e.shiftKey,
    key: normalizeKeyName(e.key),
  }
  return canonicalChord(parts)
}

/** e.key 规范为小写键名；空格 → space */
export function normalizeKeyName(key: string): string {
  if (key === ' ' || key === 'Spacebar') return 'space'
  return key.toLowerCase()
}

/** 解析和弦字符串；非法返回 null。输入大小写不敏感、修饰键顺序随意 */
export function parseChord(s: string): ChordParts | null {
  const tokens = s
    .trim()
    .toLowerCase()
    .split('+')
    .map((t) => t.trim())
  if (!tokens.length || tokens.some((t) => !t)) return null // 空段（'ctrl+'）/ 空串
  const key = tokens[tokens.length - 1]
  const mods = tokens.slice(0, -1)
  if (!key || !/^[a-z0-9]+$/.test(key)) return null
  const parts: ChordParts = { mod: false, ctrl: false, alt: false, shift: false, key }
  for (const m of mods) {
    if (m === 'mod' || m === 'ctrl' || m === 'alt' || m === 'shift') {
      if (parts[m]) return null // 重复修饰键
      parts[m] = true
    } else {
      return null // 未知修饰键
    }
  }
  return parts
}

function canonicalChord(p: ChordParts): string {
  const mods = MOD_ORDER.filter((m) => p[m])
  return [...mods, p.key].join('+')
}

/** 和弦串 → 规范形式（排序修饰键、小写键名）；非法返回 null */
export function normalizeChord(s: string): string | null {
  const p = parseChord(s)
  return p ? canonicalChord(p) : null
}

/**
 * 精确匹配：修饰键必须全等（mod+k 不响应 Ctrl+Shift+K）。
 * mod = ⌘ 或 Ctrl（任一，跨平台主修饰键）；显式 ctrl = 仅 Ctrl 且无 ⌘。
 */
export function matchesChord(e: KeyEventLike, chord: string): boolean {
  const want = parseChord(chord)
  if (!want) return false
  const key = normalizeKeyName(e.key)
  if (key !== want.key) return false
  if (want.alt !== e.altKey || want.shift !== e.shiftKey) return false
  if (want.mod && want.ctrl) return false // 冗余写法，validateChord 已拒，这里双保险
  if (want.mod) return e.metaKey || e.ctrlKey
  if (want.ctrl) return e.ctrlKey && !e.metaKey
  return !e.ctrlKey && !e.metaKey
}

/** 动作级匹配：任一绑定和弦命中即真 */
export function matchesAction(e: KeyEventLike, actionId: string, bindings: Record<string, string[]>): boolean {
  return (bindings[actionId] ?? []).some((c) => matchesChord(e, c))
}

export interface ChordIssue {
  ok: boolean
  /** 不可绑定的原因 */
  error?: string
}

/** 和弦可绑定性校验：文法 + 修饰键键名 + 保留键 + 裸键限制 */
export function validateChord(s: string): ChordIssue {
  const p = parseChord(s)
  if (!p) return { ok: false, error: '无法识别的按键组合' }
  if (p.mod && p.ctrl) return { ok: false, error: 'mod 与 ctrl 不必同时按下' }
  if (MODIFIER_KEYS.has(p.key)) return { ok: false, error: '请按下具体的按键（不含单独修饰键）' }
  const bare = !p.mod && !p.ctrl && !p.alt && !p.shift
  if (bare && RESERVED_BARE.has(p.key)) return { ok: false, error: `${formatKeyName(p.key)} 为保留键` }
  if (bare && !BARE_ALLOWED.has(p.key)) return { ok: false, error: '普通按键必须搭配修饰键（mod/ctrl/alt/shift）' }
  return { ok: true }
}

export interface ChordConflict {
  chord: string
  /** 共用该和弦的动作 id */
  actionIds: string[]
}

/** 冲突检测：不同动作绑同一和弦（单动作多键位不算冲突） */
export function findConflicts(bindings: Record<string, string[]>): ChordConflict[] {
  const byChord = new Map<string, string[]>()
  for (const [actionId, chords] of Object.entries(bindings)) {
    for (const raw of chords) {
      const c = normalizeChord(raw)
      if (!c) continue
      const list = byChord.get(c) ?? []
      if (!list.includes(actionId)) list.push(actionId)
      byChord.set(c, list)
    }
  }
  return [...byChord.entries()].filter(([, ids]) => ids.length > 1).map(([chord, actionIds]) => ({ chord, actionIds }))
}

/**
 * 出厂默认 + 用户覆盖合并。
 * 语义：显式空数组 = 用户解绑（保持空）；含条目但全非法 = 坏值回退默认；
 * 未配置/非数组 = 取默认。只认注册表内动作，未知 id 忽略。
 */
export function resolveBindings(overrides: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const def of SHORTCUT_DEFS) {
    const raw = overrides[def.id]
    if (Array.isArray(raw)) {
      const cleaned = raw
        .filter((c): c is string => typeof c === 'string')
        .map((c) => normalizeChord(c))
        .filter((c): c is string => c !== null && validateChord(c).ok)
      if (cleaned.length || raw.length === 0) {
        out[def.id] = [...new Set(cleaned)]
        continue
      }
    }
    out[def.id] = [...def.defaultChords]
  }
  return out
}

function formatKeyName(key: string): string {
  return KEY_LABEL[key] ?? (/^[a-z0-9]$/.test(key) ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1))
}

/** 展示格式化：'mod+shift+k' → 'Ctrl / ⌘ + Shift + K' */
export function formatChord(chord: string): string {
  const p = parseChord(chord)
  if (!p) return chord
  const mods: string[] = []
  if (p.mod) mods.push('Ctrl / ⌘')
  if (p.ctrl && !p.mod) mods.push('Ctrl')
  if (p.alt) mods.push('Alt')
  if (p.shift) mods.push('Shift')
  return [...mods, formatKeyName(p.key)].join(' + ')
}

/**
 * 绑定赋值：把 chords 整体赋给 actionId。
 * 语义：① 目标动作整体替换为规范化后的 chords；② 被占用和弦从其他动作驱逐；
 * ③ 被清空的其他动作回填其默认（扣除仍被占用的键位），保「每个键位至多一个动作」。
 */
export function applyBinding(
  bindings: Record<string, string[]>,
  actionId: string,
  chords: string[],
): Record<string, string[]> {
  const cleaned = [...new Set(chords.map((c) => normalizeChord(c)).filter((c): c is string => c !== null))]
  const taken = new Set(cleaned)
  const next: Record<string, string[]> = {}
  for (const def of SHORTCUT_DEFS) {
    if (def.id === actionId) {
      next[def.id] = cleaned
      continue
    }
    const kept = (bindings[def.id] ?? def.defaultChords)
      .map((c) => normalizeChord(c))
      .filter((c): c is string => c !== null && !taken.has(c))
    // 被驱逐清空 → 回填默认（扣除已被占用的键位）
    if (!kept.length) {
      const refill = def.defaultChords
        .map((c) => normalizeChord(c))
        .filter((c): c is string => c !== null && !taken.has(c))
      refill.forEach((c) => taken.add(c))
      next[def.id] = refill
    } else {
      next[def.id] = kept
    }
  }
  return next
}
