/**
 * 编辑器纯逻辑回归断言（不开浏览器）
 *
 * 覆盖：草稿 flush 调度、变量提取（含 messages）、出现次数计数、参数键重命名防碰撞。
 *
 * 用法：npm run check:editor
 */
import {
  flushPolicy,
  collectDraftVariables,
  extractVariableNames,
  countVariableOccurrences,
  renameParamKey,
  mergeVariables,
  nextParamKey,
} from '../src/lib/editorlogic.ts'
import { extractVariables } from '../src/lib/utils.ts'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n编辑器纯逻辑断言\n')

/* ---------------- flushPolicy ---------------- */
{
  const T = 1000000
  check('不脏 → 不保存', flushPolicy({ dirty: false, dirtySince: null }, T).shouldSave === false)
  check('脏但 dirtySince=null → 不保存', flushPolicy({ dirty: true, dirtySince: null }, T).shouldSave === false)

  const d1 = flushPolicy({ dirty: true, dirtySince: T }, T)
  check('首次脏 → 防抖 1400ms', d1.delay === 1400 && !d1.shouldSave, `delay=${d1.delay}`)

  const d2 = flushPolicy({ dirty: true, dirtySince: T }, T + 3000)
  check('已等 3s → 防抖 1400ms（min(1400, 2000)）', d2.delay === 1400 && !d2.shouldSave, `delay=${d2.delay}`)

  const d2b = flushPolicy({ dirty: true, dirtySince: T }, T + 4000)
  check('已等 4s → 剩余 1s', d2b.delay === 1000 && !d2b.shouldSave, `delay=${d2b.delay}`)

  const d3 = flushPolicy({ dirty: true, dirtySince: T }, T + 5000)
  check('已等 5s → 立即保存', d3.shouldSave === true && d3.delay === 0)

  const d4 = flushPolicy({ dirty: true, dirtySince: T }, T + 6000)
  check('超 5s → 立即保存', d4.shouldSave === true)
}

/* ---------------- extractVariableNames ---------------- */
{
  const names = (t) => JSON.stringify(extractVariableNames(t))
  check('{{name}} 提取', names('{{topic}}') === '["topic"]', names('{{topic}}'))
  check('{name} 提取', names('{topic}') === '["topic"]', names('{topic}'))
  check('混合写法', names('{{a}} 和 {b}') === '["a","b"]', names('{{a}} 和 {b}'))
  check('带空格', names('{{ topic }}') === '["topic"]', names('{{ topic }}'))
  check('去重', names('{{a}} {{a}} {{a}}') === '["a"]', names('{{a}} {{a}} {{a}}'))
  check('多个', names('{{x}}{{y}}{{z}}') === '["x","y","z"]', names('{{x}}{{y}}{{z}}'))
  check('无变量', names('纯文本') === '[]')
  check('空串', names('') === '[]')
  check('不匹配单括号', names('{a') === '[]', names('{a'))
  check('嵌套 {{a}} 在 {{{a}}} 中仍提取', names('{{{a}}}') === '["a"]', names('{{{a}}}'))
}

/* ---------------- collectDraftVariables ---------------- */
{
  const v1 = collectDraftVariables('正文 {{topic}} 和 {{style}}')
  check(
    'content 变量提取',
    v1.length === 2 && v1[0].name === 'topic' && v1[1].name === 'style',
    JSON.stringify(v1.map((v) => v.name)),
  )

  const v2 = collectDraftVariables('正文 {{topic}}', [{ role: 'user', content: '问题 {{question}}' }])
  check('messages 变量也提取', v2.length === 2, JSON.stringify(v2.map((v) => v.name)))
  check(
    'messages 变量 name',
    v2.some((v) => v.name === 'question'),
  )

  const v3 = collectDraftVariables('{{a}}', [
    { role: 'user', content: '{{a}} {{b}}' },
    { role: 'assistant', content: '{{b}}' },
  ])
  check('去重', v3.length === 2, JSON.stringify(v3.map((v) => v.name)))

  const v4 = collectDraftVariables('无变量', [])
  check('无变量空数组', v4.length === 0)

  const v5 = collectDraftVariables('')
  check('空 content 空数组', v5.length === 0)

  const v6 = collectDraftVariables('{{x}}', undefined)
  check('messages undefined 不报错', v6.length === 1)
}

/* ---------------- countVariableOccurrences ---------------- */
{
  check('{{name}} 计数', countVariableOccurrences('{{topic}} 和 {{topic}}', 'topic') === 2)
  check('{name} 计数', countVariableOccurrences('{topic} {topic}', 'topic') === 2)
  check('混合计数', countVariableOccurrences('{{topic}} {topic}', 'topic') === 2)
  check('裸名不计', countVariableOccurrences('topic 在正文里 topic', 'topic') === 0)
  check('变量名是子串不误计', countVariableOccurrences('{{ab}} {{a}}', 'a') === 1)
  check('变量名是子串不误计2', countVariableOccurrences('{{a}} {{ab}}', 'ab') === 1)
  check('0 次', countVariableOccurrences('纯文本', 'topic') === 0)
  check('空名返回 0', countVariableOccurrences('{{a}}', '') === 0)
  check('带空格占位符', countVariableOccurrences('{{ topic }}', 'topic') === 1)
  check('正则元字符转义', countVariableOccurrences('{{a.b}}', 'a.b') === 1)
  check('正则元字符不误匹配', countVariableOccurrences('{{axb}}', 'a.b') === 0)
}

/* ---------------- renameParamKey ---------------- */
{
  const base = { temperature: 0.7, steps: 20 }

  const r1 = renameParamKey(base, 'temperature', 'temp')
  check('合法重命名', r1.ok && r1.map.temp === 0.7 && !('temperature' in r1.map), JSON.stringify(r1.map))

  const r2 = renameParamKey(base, 'temperature', 'steps')
  check('碰撞拒绝', !r2.ok && r2.error?.includes('已存在'), r2.error)

  const r3 = renameParamKey(base, 'temperature', '')
  check('空键拒绝', !r3.ok && r3.error?.includes('不能为空'), r3.error)

  const r4 = renameParamKey(base, 'temperature', '   ')
  check('纯空白拒绝', !r4.ok, r4.error)

  const r5 = renameParamKey(base, 'nonexistent', 'newkey')
  check('旧键不存在拒绝', !r5.ok, r5.error)

  const r6 = renameParamKey(base, 'temperature', 'temperature')
  check('同名返回 ok', r6.ok && r6.map === base)

  const r7 = renameParamKey(base, 'steps', '  steps  ')
  check('去空白后同名 ok', r7.ok)

  const r8 = renameParamKey(base, 'temperature', '  temp  ')
  check('去空白后合法', r8.ok && 'temp' in r8.map && !('temperature' in r8.map), JSON.stringify(r8.map))

  check('原 map 不被修改', 'temperature' in base && 'steps' in base)

  const r9 = renameParamKey({ a: 1 }, 'a', 'b')
  check('单键重命名', r9.ok && r9.map.b === 1 && !('a' in r9.map), JSON.stringify(r9.map))
}

/* ---------------- mergeVariables：元数据合并规则 ---------------- */
{
  const texts = ['{{a}} {{b}}', '{{a}}']
  const cur = [
    { name: 'a', label: '旧标签', value: '旧值', required: true },
    { name: 'b', label: 'B', value: '', required: undefined },
  ]

  const r1 = mergeVariables(cur, undefined, texts)
  check('无 patch → 保留 cur 元数据', r1.length === 2 && r1[0].label === '旧标签' && r1[0].required === true)

  const r2 = mergeVariables(cur, [{ name: 'a', label: '新标签', value: '新值', required: false }], texts)
  check('patch 优先 → 用 patch 元数据', r2[0].label === '新标签' && r2[0].value === '新值' && r2[0].required === false)

  const r3 = mergeVariables(cur, [{ name: 'b', label: 'B-新' }], texts)
  check('patch 只改 b → a 保留 cur', r3[0].label === '旧标签' && r3[1].label === 'B-新')

  const r4 = mergeVariables(cur, undefined, ['{{a}}']) // b 不在文本中
  check('旧变量不在文本 → 摘除', r4.length === 1 && r4[0].name === 'a')

  const r5 = mergeVariables(undefined, undefined, ['{{new_var}}'])
  check('全新变量 → 空元数据', r5.length === 1 && r5[0].name === 'new_var' && !r5[0].label)

  const r6 = mergeVariables(cur, [{ name: 'c', label: 'C' }], ['{{a}} {{b}} {{c}}'])
  check('patch 新变量 → 被收录', r6.length === 3 && r6.some((v) => v.name === 'c' && v.label === 'C'))

  const r7 = mergeVariables(cur, undefined, [])
  check('空文本 → 全摘除', r7.length === 0)

  const r8 = mergeVariables(undefined, [{ name: 'x', label: 'X', required: true }], ['{{x}}'])
  check('patch only → 全用 patch', r8[0].label === 'X' && r8[0].required === true)

  // 防脏循环回归：合并后再合并应稳定
  const once = mergeVariables(cur, [{ name: 'a', label: '稳定' }], texts)
  const twice = mergeVariables(once, undefined, texts)
  check('合并幂等（防脏循环）', JSON.stringify(once) === JSON.stringify(twice))
}

/* ---------------- countVariableOccurrences 分段计数（跨界防假占位符） ---------------- */
{
  check('跨界不拼出假占位符', countVariableOccurrences(['{{tem', 'plate}}'], 'template') === 0)
  check('分段各计后求和', countVariableOccurrences(['{{a}}', '{{a}}'], 'a') === 2)
  check('负向/消息边界', countVariableOccurrences(['x{{a', 'b', 'a}}y'], 'a') === 0)
  check('数组含空串不影响', countVariableOccurrences(['{{x}}', '', '{{x}}'], 'x') === 2)
  check('字符串向后兼容', countVariableOccurrences('{{a}} {{a}}', 'a') === 2)
  check('数组单元素等价字符串', countVariableOccurrences(['{{a}}'], 'a') === countVariableOccurrences('{{a}}', 'a'))
}

/* ---------------- pickEditablePatch：stale patch 防护 ---------------- */
{
  const { pickEditablePatch } = await import('../src/lib/editorlogic.ts')

  // 非编辑字段被剥离
  const draft1 = {
    title: 't',
    content: 'c',
    description: 'd',
    negative: 'n',
    favorite: 1,
    pinned: 1,
    status: 'trashed',
    usageCount: 42,
    lastUsedAt: 999,
    tags: ['a'],
    messages: [],
    variables: [],
    params: {},
  }
  const patch1 = pickEditablePatch(draft1)
  check('剥离 favorite', patch1.favorite === undefined)
  check('剥离 pinned', patch1.pinned === undefined)
  check('剥离 status', patch1.status === undefined)
  check('剥离 usageCount', patch1.usageCount === undefined)
  check('剥离 lastUsedAt', patch1.lastUsedAt === undefined)
  check('保留 title', patch1.title === 't')
  check('保留 content', patch1.content === 'c')
  check('保留 tags', Array.isArray(patch1.tags))
  check('保留 messages', Array.isArray(patch1.messages))

  // 可编辑字段原样通过
  const patch2 = pickEditablePatch({ title: 'x', content: 'y', tags: ['a'], params: { k: 1 } })
  check('可编辑字段原样通过', patch2.title === 'x' && patch2.content === 'y' && patch2.params.k === 1)
  check(
    'patch 无多余键',
    Object.keys(patch2).every((k) => ['title', 'content', 'tags', 'params'].includes(k)),
  )
}

/* ---------------- RenameSession：重命名编辑会话（消除吞键） ---------------- */
{
  const { beginRename, editRename, commitRename, cancelRename } = await import('../src/lib/editorlogic.ts')

  const map = { a: 1, b: 2 }

  // beginRename
  const s1 = beginRename('a')
  check('beginRename editingKey', s1.editingKey === 'a')
  check('beginRename draft=原键', s1.draft === 'a')

  // editRename 允许临时碰撞
  const s2 = editRename(s1, 'b') // 'b' 已存在，但编辑中不拒绝
  check('editRename 容忍临时碰撞', s2.draft === 'b')
  const s3 = editRename(s2, '') // 空值也容忍
  check('editRename 容忍空值', s3.draft === '')

  // commitRename 成功
  const s4 = editRename(beginRename('a'), 'newKey')
  const r1 = commitRename(s4, map)
  check('commitRename 成功', r1.ok === true)
  check('commitRename 新 map', r1.map.newKey === 1 && r1.map.a === undefined)
  check('commitRename session 重置', r1.session.editingKey === null)

  // commitRename 拒绝碰撞
  const s5 = editRename(beginRename('a'), 'b')
  const r2 = commitRename(s5, map)
  check('commitRename 拒绝碰撞', r2.ok === false)
  check('碰撞时 map 不变', r2.map.a === 1 && r2.map.b === 2)

  // commitRename 拒绝空键
  const s6 = editRename(beginRename('a'), '')
  const r3 = commitRename(s6, map)
  check('commitRename 拒绝空键', r3.ok === false)

  // cancelRename
  const s7 = cancelRename()
  check('cancelRename 重置', s7.editingKey === null && s7.draft === '')
}

/* ---------------- nextParamKey：不碰撞生成 ---------------- */
{
  check('空 map → param1', nextParamKey({}) === 'param1')
  check('有 param1 → param2', nextParamKey({ param1: 'x' }) === 'param2')
  check('有 param1,2 → param3', nextParamKey({ param1: 'x', param2: 'y' }) === 'param3')
  check('跳过空洞', nextParamKey({ param1: 'x', param3: 'y' }) === 'param2')
  check('只认 param 前缀', nextParamKey({ other: 'x' }) === 'param1')
  check('param2 已有 → param1', nextParamKey({ param2: 'x' }) === 'param1')
}

/* ---------------- 双实现一致性（utils vs editorlogic） ---------------- */
{
  const inputs = [
    '{{a}} {{b}}',
    '{{my var}} {simple}',
    '{{a/b}} {{x.y.z}}',
    '纯文本',
    '',
    '{{a}} {{a}} {{ab}}',
    '{{  spaced  }}',
    '{a{b}c}',
  ]
  for (const inp of inputs) {
    const viaUtils = extractVariables(inp).map((v) => v.name)
    const viaEditor = extractVariableNames(inp)
    check(
      `双实现一致: "${inp.slice(0, 20)}"`,
      JSON.stringify(viaUtils) === JSON.stringify(viaEditor),
      `utils=${JSON.stringify(viaUtils)} editor=${JSON.stringify(viaEditor)}`,
    )
  }
  check('utils 提取 {{my var}}', extractVariables('{{my var}}').length === 1)
  check('utils 提取 {{a/b}}', extractVariables('{{a/b}}').length === 1)
}

/* ---------------- 汇总 ---------------- */
/* ---------------- 真实组件挂载验证（不满足于只测纯函数 flushPolicy，M-018） ---------------- */
try {
  const ROOT = path.resolve(import.meta.dirname, '..')
  // 用 createRequire 向上解析 vitest 包（兼容无本地 node_modules 的复评副本目录与 hoisted 布局）
  const req = createRequire(path.join(ROOT, 'package.json'))
  const vitestBin = path.join(path.dirname(req.resolve('vitest/package.json')), 'vitest.mjs')
  const r = spawnSync(process.execPath, [vitestBin, 'run', 'tests/editor-mount-flush.test.tsx'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  const out = `${r.stdout || ''}\n${r.stderr || ''}`.replace(/\x1b\[[0-9;]*m/g, '')
  const m = /Tests\s+(\d+) passed/.exec(out)
  const passedCount = m ? Number(m[1]) : 0
  check(
    'PromptEditor 挂载组件：防抖自动落库、Ctrl+S 与在途写期间卸载排空落库到 IndexedDB',
    r.status === 0 && passedCount >= 3,
    r.status === 0 ? `vitest passed=${passedCount}` : out.split('\n').slice(-14).join(' | '),
  )
} catch (e) {
  check('PromptEditor 挂载断言执行未抛异常', false, String(e))
}

summary()
