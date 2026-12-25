/**
 * 快捷键自定义纯逻辑断言（不开浏览器）
 *
 * 覆盖：和弦解析/规范化、精确匹配（修饰键全等）、裸键与保留键校验、
 *      冲突检测、默认+覆盖合并（坏值回退）、展示格式化。
 *
 * 用法：npm run check:shortcuts
 */
import {
  chordOf,
  normalizeChord,
  parseChord,
  matchesChord,
  matchesAction,
  validateChord,
  findConflicts,
  resolveBindings,
  formatChord,
  applyBinding,
  SHORTCUT_DEFS,
} from '../src/lib/shortcuts.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

// 事件构造器：mod 表示 ⌘/Ctrl（跨平台主修饰键）
const ev = (key, { mod = false, ctrl = false, alt = false, shift = false } = {}) => ({
  key,
  ctrlKey: ctrl || mod,
  metaKey: mod && !ctrl,
  altKey: alt,
  shiftKey: shift,
})

console.log('\n和弦解析与规范化断言\n')

{
  check('chordOf：Ctrl+K → mod+k', chordOf(ev('k', { mod: true })) === 'mod+k', chordOf(ev('k', { mod: true })))
  check(
    'chordOf：⌘+K 同样规范为 mod+k',
    chordOf({ key: 'k', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }) === 'mod+k',
  )
  check(
    'chordOf：修饰键排序固定 mod→ctrl→alt→shift',
    chordOf(ev('K', { mod: true, shift: true, alt: true })) === 'mod+alt+shift+k',
    chordOf(ev('K', { mod: true, shift: true, alt: true })),
  )
  check('chordOf：空格键规范为 space', chordOf(ev(' ')) === 'space')
  check('chordOf：Delete 规范小写', chordOf(ev('Delete')) === 'delete')

  check('normalizeChord：乱序修饰键规范化', normalizeChord('Shift+Mod+E') === 'mod+shift+e')
  check(
    'normalizeChord：非法输入归 null',
    normalizeChord('ctrl+') === null && normalizeChord('') === null && normalizeChord('ctrl+ctrl+k') === null,
  )
  check('parseChord：未知修饰键拒绝', parseChord('win+k') === null)
  check('parseChord：显式 ctrl 可解析', parseChord('ctrl+k')?.ctrl === true && parseChord('ctrl+k')?.mod === false)
}

console.log('\n精确匹配断言\n')

{
  check('mod+k 命中 Ctrl+K', matchesChord(ev('k', { mod: true }), 'mod+k'))
  check(
    'mod+k 命中 ⌘+K',
    matchesChord({ key: 'k', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }, 'mod+k'),
  )
  check('mod+k 不响应 Ctrl+Shift+K（修饰键全等）', !matchesChord(ev('k', { mod: true, shift: true }), 'mod+k'))
  check('mod+k 不响应 Ctrl+Alt+K', !matchesChord(ev('k', { mod: true, alt: true }), 'mod+k'))
  check('mod+k 不响应裸 K', !matchesChord(ev('k'), 'mod+k'))
  check(
    '显式 ctrl+k 不响应 ⌘+K',
    !matchesChord({ key: 'k', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }, 'ctrl+k'),
  )
  check(
    '显式 ctrl+k 命中 Ctrl+K（修正 mod 吞 ctrlKey）',
    matchesChord(ev('k', { ctrl: true }), 'ctrl+k'),
    JSON.stringify(ev('k', { ctrl: true })),
  )
  check('delete 命中裸 Delete 键', matchesChord(ev('Delete'), 'delete'))
  check('大小写不敏感（Shift 按下的 K）', matchesChord(ev('K', { mod: true }), 'mod+k'))

  const binds = { a1: ['mod+k'], a2: ['delete', 'backspace'] }
  check(
    'matchesAction：任一键位命中即真',
    matchesAction(ev('Backspace'), 'a2', binds) && matchesAction(ev('Delete'), 'a2', binds),
  )
  check('matchesAction：未绑定动作恒假', !matchesAction(ev('x', { mod: true }), 'ghost', binds))
}

console.log('\n校验与冲突断言\n')

{
  check('裸 Delete 可绑定', validateChord('delete').ok)
  check('裸字母拒绝（必须搭配修饰键）', !validateChord('x').ok)
  check(
    '保留键 Escape/Enter/Tab 拒绝',
    !validateChord('escape').ok && !validateChord('enter').ok && !validateChord('tab').ok,
  )
  check('F 键允许裸绑', validateChord('f5').ok)
  check('mod+普通键合法', validateChord('mod+shift+p').ok)
  check('mod+ctrl 同写拒绝', !validateChord('mod+ctrl+k').ok)
  check('无法识别的组合拒绝', !validateChord('mod+').ok && !validateChord('banana+split').ok)

  const conflicts = findConflicts({ save: ['mod+s'], open: ['mod+o'], dup: ['mod+s'] })
  check(
    '冲突检测：不同动作同和弦报冲突',
    conflicts.length === 1 && conflicts[0].chord === 'mod+s' && conflicts[0].actionIds.length === 2,
    JSON.stringify(conflicts),
  )
  check('单动作多键位不算冲突', findConflicts({ t: ['delete', 'backspace'] }).length === 0)
  check('规范化后再比冲突（Mod+S vs mod+s）', findConflicts({ a: ['Mod+S'], b: ['mod+s'] }).length === 1)
}

console.log('\n合并与格式化断言\n')

{
  const merged = resolveBindings({ palette: ['ctrl+p'], ghost: ['mod+g'], import: ['@bad@'] })
  check('覆盖生效', merged.palette.join() === 'ctrl+p')
  check('未知动作 id 忽略', !('ghost' in merged))
  check('非法覆盖回退默认', merged.import.join() === 'mod+i', JSON.stringify(merged.import))
  check('显式空数组=用户解绑（保持空）', resolveBindings({ palette: [] }).palette.length === 0)
  check('缺省动作取默认', merged.export.join() === 'mod+e')

  check('formatChord：mod+shift+k', formatChord('mod+shift+k') === 'Ctrl / ⌘ + Shift + K', formatChord('mod+shift+k'))
  check('formatChord：方向键带符号', formatChord('mod+arrowdown') === 'Ctrl / ⌘ + ↓')
  check('formatChord：数字键大写', formatChord('mod+1') === 'Ctrl / ⌘ + 1')

  check(
    '注册表含全部 8 个动作且出厂绑定可解析',
    SHORTCUT_DEFS.length === 8 && SHORTCUT_DEFS.every((d) => d.defaultChords.every((c) => normalizeChord(c) !== null)),
  )

  check('单独修饰键拒绝（捕获时应继续等键）', !validateChord('mod+shift').ok && !validateChord('control').ok)

  const base = resolveBindings({})
  const after = applyBinding(base, 'palette', ['mod+p'])
  check('applyBinding：赋值替换目标动作', after.palette.join() === 'mod+p')
  check('applyBinding：不伤及其他动作', after.export.join() === 'mod+e')

  const stolen = applyBinding(base, 'palette', ['mod+s'])
  check('applyBinding：占用键位从原动作驱逐', !stolen.saveEditor.includes('mod+s'))
  check('applyBinding：被清空且无可回填 → 置空（UI 提示未绑定）', stolen.saveEditor.length === 0)
  check('applyBinding：未涉及动作保持默认', stolen.trashSelected.join() === 'delete,backspace')
  check('applyBinding：结果无冲突', findConflicts(stolen).length === 0, JSON.stringify(findConflicts(stolen)))

  const stealDelete = applyBinding(base, 'palette', ['delete'])
  check('applyBinding：多键位动作只驱逐被占的那个', stealDelete.trashSelected.join() === 'backspace')
}

/* ---------------- undo 动作注册 ---------------- */
{
  const defs = SHORTCUT_DEFS
  check(
    'undo 动作已注册',
    defs.some((d) => d.id === 'undo'),
  )
  const undoDef = defs.find((d) => d.id === 'undo')
  check('undo 默认 mod+z', undoDef?.defaultChords?.join() === 'mod+z', undoDef?.defaultChords?.join())
  check('undo 可重绑', undoDef?.rebindable === true)
  check('注册表含 8 个动作', defs.length === 8, String(defs.length))
  // resolveBindings 应能解析 undo 默认绑定
  const binds = resolveBindings({})
  check('resolveBindings 含 undo', Array.isArray(binds.undo) && binds.undo.length > 0, JSON.stringify(binds.undo))
}

summary()
