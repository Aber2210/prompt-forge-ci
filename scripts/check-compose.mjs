/**
 * 提示词组合/链式引用回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：基本展开、嵌套引用、环检测、深度上限、缺失回报、
 *      负向/消息内联、变量保留、多引用、空引用、特殊字符标题。
 *
 * 用法：npm run check:compose
 */
import { resolveIncludes } from '../src/lib/compose.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n提示词组合/链式引用断言\n')

/* ---------------- 测试库 ---------------- */
const lib = {
  角色设定: { content: '你是一位专业的文案策划。' },
  输出格式: { content: '输出为 Markdown 列表。' },
  风格指南: { content: '语气：{{> 角色设定}}\n格式：{{> 输出格式}}' }, // 嵌套
  自引用: { content: '头部 {{> 自引用}} 尾部' }, // 直接自环
  环A: { content: 'A 开头 {{> 环B}} A 结尾' },
  环B: { content: 'B 开头 {{> 环A}} B 结尾' },
  含变量: { content: '你好 {{name}}，{{> 角色设定}}' },
  '特殊(字符)': { content: '带特殊字符的引用目标' },
  多片段: { content: '甲{{> 角色设定}}乙{{> 输出格式}}丙' },
  空模板: { content: '' },
}

const lookup = (ref) => lib[ref] ?? null

/* ---------------- 基本展开 ---------------- */
{
  const r = resolveIncludes({ content: '请参考：{{> 角色设定}}' }, lookup)
  check('基本 include 展开', r.content === '请参考：你是一位专业的文案策划。', JSON.stringify(r.content))
  check(
    '无 missing/circular',
    r.missing.length === 0 && r.circular.length === 0,
    `missing=${r.missing} circular=${r.circular}`,
  )
}

/* ---------------- 嵌套引用 ---------------- */
{
  const r = resolveIncludes({ content: '指南：{{> 风格指南}}' }, lookup)
  check(
    '嵌套两层展开',
    r.content.includes('你是一位专业的文案策划。') && r.content.includes('输出为 Markdown 列表。'),
    JSON.stringify(r.content),
  )
  check('嵌套无 circular', r.circular.length === 0, `circular=${r.circular}`)
}

/* ---------------- 环检测 ---------------- */
{
  const r1 = resolveIncludes({ content: '{{> 自引用}}' }, lookup)
  check('直接自环检测', r1.circular.includes('自引用'), `circular=${r1.circular}`)
  check('自环保留原指令', r1.content.includes('{{> 自引用}}'), JSON.stringify(r1.content))

  const r2 = resolveIncludes({ content: '{{> 环A}}' }, lookup)
  check('间接环 A→B→A 检测', r2.circular.includes('环A') || r2.circular.includes('环B'), `circular=${r2.circular}`)
  check('间接环不无限展开', r2.content.length < 200, `len=${r2.content.length}`)
}

/* ---------------- 深度上限 ---------------- */
{
  // 构造 A→B→C→D→E→F→G（7 层），默认 maxDepth=5 应在某层截断
  const deep = {}
  for (let i = 0; i < 7; i++) {
    deep[`层${i}`] = { content: i < 6 ? `[{{> 层${i + 1}}}]` : '底层' }
  }
  const dlookup = (ref) => deep[ref] ?? null
  const r = resolveIncludes({ content: '{{> 层0}}' }, dlookup, { maxDepth: 3 })
  check('深度上限截断', r.depthExceeded.length > 0, `depthExceeded=${r.depthExceeded}`)
  check('截断后仍返回文本', r.content.length > 0, `len=${r.content.length}`)
}

/* ---------------- 缺失引用 ---------------- */
{
  const r = resolveIncludes({ content: '引用：{{> 不存在的提示词}}' }, lookup)
  check('缺失引用回报', r.missing.includes('不存在的提示词'), `missing=${r.missing}`)
  check('缺失保留原指令', r.content.includes('{{> 不存在的提示词}}'), JSON.stringify(r.content))
}

/* ---------------- 负向 / 消息内联 ---------------- */
{
  const r = resolveIncludes(
    {
      content: '正文 {{> 角色设定}}',
      negative: '避免：{{> 输出格式}}',
      messages: [
        { role: 'system', content: '系统：{{> 角色设定}}' },
        { role: 'user', content: '用户消息' },
      ],
    },
    lookup,
  )
  check('负向里 include 展开', r.negative.includes('输出为 Markdown 列表。'), JSON.stringify(r.negative))
  check(
    '消息里 include 展开',
    r.messages[0].content.includes('你是一位专业的文案策划。'),
    JSON.stringify(r.messages[0].content),
  )
  check('无 include 的消息不动', r.messages[1].content === '用户消息')
}

/* ---------------- 变量保留 ---------------- */
{
  const r = resolveIncludes({ content: '{{> 含变量}}' }, lookup)
  check('展开后变量占位符保留', r.content.includes('{{name}}'), JSON.stringify(r.content))
  check(
    'include 与变量共存',
    r.content.includes('你好 {{name}}') && r.content.includes('你是一位专业的文案策划。'),
    JSON.stringify(r.content),
  )
}

/* ---------------- 多引用 + 特殊字符 ---------------- */
{
  const r = resolveIncludes({ content: '{{> 多片段}}' }, lookup)
  check(
    '多片段全部展开',
    r.content === '甲你是一位专业的文案策划。乙输出为 Markdown 列表。丙',
    JSON.stringify(r.content),
  )

  const r2 = resolveIncludes({ content: '引用：{{> 特殊(字符)}}' }, lookup)
  check('特殊字符标题可引用', r2.content === '引用：带特殊字符的引用目标', JSON.stringify(r2.content))
}

/* ---------------- 空引用与边界 ---------------- */
{
  const r = resolveIncludes({ content: '{{> }}普通文本' }, lookup)
  check('空引用当字面量', r.content === '{{> }}普通文本', JSON.stringify(r.content))

  const r2 = resolveIncludes({ content: '{{> 空模板}}完成' }, lookup)
  check('空模板展开为空串', r2.content === '完成', JSON.stringify(r2.content))

  const r3 = resolveIncludes({ content: '无任何引用' }, lookup)
  check('无引用文本原样返回', r3.content === '无任何引用')
}

/* ---------------- 转义语法 ---------------- */
{
  const lookup = (ref) => (ref === 'ref' ? { content: '展开内容' } : null)
  const r1 = resolveIncludes({ content: '\\{\\{> ref\\}\\}', negative: '', messages: [] }, lookup)
  check('转义 → 字面量 {{> ref}}', r1.content === '{{> ref}}', r1.content)

  const r2 = resolveIncludes({ content: '前面 \\{\\{> ref\\}\\} 后面 {{> ref}}', negative: '', messages: [] }, lookup)
  check('转义+正常混合', r2.content === '前面 {{> ref}} 后面 展开内容', r2.content)
}

/* ---------------- 引号引用（含 } 的名字） ---------------- */
{
  const lookup = (ref) => (ref === 'a}b' ? { content: '含括号引用' } : null)
  const r1 = resolveIncludes({ content: '{{> "a}b"}}', negative: '', messages: [] }, lookup)
  check('引号引用含 }', r1.content === '含括号引用', r1.content)
}

/* ---------------- resolveLookup 歧义检测 ---------------- */
{
  const { resolveLookup } = await import('../src/lib/compose.ts')
  const cands = [
    { id: 'id1', title: '同名', status: 'active', updatedAt: 100, content: 'A' },
    { id: 'id2', title: '同名', status: 'archived', updatedAt: 200, content: 'B' },
    { id: 'id3', title: '独有', status: 'active', updatedAt: 50, content: 'C' },
    { id: 'id4', title: '已删', status: 'trashed', updatedAt: 300, content: 'D' },
  ]

  const r1 = resolveLookup(cands, 'id1')
  check('ID 精确匹配', r1.source?.content === 'A' && r1.ambiguous.length === 0)

  const r2 = resolveLookup(cands, '同名')
  check('同名 active 优先', r2.source?.content === 'A', r2.source?.content)
  check('同名报歧义', r2.ambiguous.length === 1)

  const r3 = resolveLookup(cands, '独有')
  check('独有标题匹配', r3.source?.content === 'C' && r3.ambiguous.length === 0)

  const r4 = resolveLookup(cands, '已删')
  check('trashed 不可引用', r4.source === null)

  const r5 = resolveLookup(cands, '不存在')
  check('不存在返回 null', r5.source === null && r5.ambiguous.length === 0)

  // 同名全 archived → updatedAt 降序取首条
  const arch = [
    { id: 'a1', title: 'X', status: 'archived', updatedAt: 10, content: '旧' },
    { id: 'a2', title: 'X', status: 'archived', updatedAt: 20, content: '新' },
  ]
  const r6 = resolveLookup(arch, 'X')
  check('同名 archived → updatedAt 降序', r6.source?.content === '新', r6.source?.content)
  check('同名 archived 报歧义', r6.ambiguous.length === 1)
}

summary()
