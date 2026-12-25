/**
 * 变量试跑纯逻辑断言（不开浏览器）
 *
 * 覆盖：字段收集（variables 元信息 + 正文/消息实际占位符）、必填检测、
 *      填值渲染（未填保留占位符 / 函数式替换防 $& 注入 / 变量名正则转义）、
 *      renderRun 多段渲染与残留汇总、renderPrompt 旧语义修正回归。
 *
 * 用法：npm run check:run
 */
import { collectRunFields, mergeRunValues, missingRequired, renderTemplate, renderRun } from '../src/lib/run.ts'
import { renderPrompt } from '../src/lib/utils.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n字段收集断言\n')

{
  const fields = collectRunFields({
    content: '关于 {{topic}} 的文章，风格 {style}',
    variables: [{ name: 'topic', label: '主题', required: true, value: '大模型' }, { name: 'style' }],
  })
  check(
    '字段来自正文占位符，元信息来自 variables',
    fields.length === 2 &&
      fields[0].name === 'topic' &&
      fields[0].label === '主题' &&
      fields[0].required &&
      fields[0].defaultValue === '大模型',
    JSON.stringify(fields),
  )
  check(
    '无 label 时回落变量名、无 value 默认空串',
    fields[1].label === 'style' && fields[1].defaultValue === '' && !fields[1].required,
  )

  const bare = collectRunFields({ content: '用 {{x}} 做 {{y}}', variables: undefined })
  check('无 variables 时从正文直接提取', bare.length === 2 && bare[0].label === 'x')

  const chat = collectRunFields({
    content: '系统提示 {{sys}}',
    messages: [{ role: 'user', content: '用户说 {{q}}' }],
    variables: [{ name: 'sys', label: '系统' }],
  })
  check(
    'chat 消息里的占位符一并收集',
    chat.length === 2 && chat.some((f) => f.name === 'q'),
    JSON.stringify(chat.map((f) => f.name)),
  )

  const dropped = collectRunFields({ content: '只剩 {{a}}', variables: [{ name: 'gone', value: 'x' }] })
  check('正文里已消失的变量不进字段表', dropped.length === 1 && dropped[0].name === 'a')
}

console.log('\n必填与渲染断言\n')

{
  const fields = [
    { name: 'a', label: 'a', required: true, defaultValue: '' },
    { name: 'b', label: 'b', required: false, defaultValue: '' },
    { name: 'c', label: 'c', required: true, defaultValue: '预填' },
  ]
  check(
    '必填检测只报空的必填项',
    JSON.stringify(missingRequired(fields, { a: '', b: '', c: '预填' })) === JSON.stringify(['a']),
    JSON.stringify(missingRequired(fields, { a: '', b: '', c: '预填' })),
  )
  check('全填后无缺失', missingRequired(fields, { a: '1', b: '', c: 'x' }).length === 0)

  check('双括号/单括号都填值', renderTemplate('{{a}} 与 {b}', { a: '甲', b: '乙' }) === '甲 与 乙')
  check(
    '未填（空串）保留占位符，不落变量名',
    renderTemplate('写一篇 {{topic}} 的文章', { topic: '' }) === '写一篇 {{topic}} 的文章',
    renderTemplate('写一篇 {{topic}} 的文章', { topic: '' }),
  )
  check('缺键同样保留占位符', renderTemplate('{{nokey}}', {}) === '{{nokey}}')
  check(
    '值含 $& $1 等替换模式时字面输出（函数式替换）',
    renderTemplate('{{v}}', { v: '价格 $& 折扣 $1' }) === '价格 $& 折扣 $1',
  )
  check('变量名含正则特殊字符不误匹配', renderTemplate('{{a.b}} 和 {{axb}}', { 'a.b': '点' }) === '点 和 {{axb}}')
}

console.log('\nrenderRun 与 renderPrompt 回归\n')

{
  const r = renderRun(
    {
      content: '正文 {{x}}',
      negative: '负向 {{y}}',
      messages: [
        { role: 'user', content: '问 {{x}}' },
        { role: 'assistant', content: '答 {{z}}' },
      ],
    },
    { x: '填了', y: '' },
  )
  check(
    '正文/负向/消息一并渲染',
    r.text === '正文 填了' && r.negative === '负向 {{y}}' && r.messages[0].content === '问 填了',
    JSON.stringify(r),
  )
  check(
    'unfilled 汇总残留占位符（y 未填、z 缺键）',
    r.unfilled.length === 2 && r.unfilled.includes('y') && r.unfilled.includes('z'),
    JSON.stringify(r.unfilled),
  )

  check(
    'mergeRunValues 默认值合成 + overrides 覆盖',
    JSON.stringify(mergeRunValues([{ name: 'a', label: 'a', required: false, defaultValue: '默认' }], { a: '改' })) ===
      JSON.stringify({ a: '改' }),
  )

  // renderPrompt 旧语义修正（#100）：未填保留占位符、不再把变量名当值
  check(
    'renderPrompt 未填保留占位符（修正旧「落变量名」语义）',
    renderPrompt('{{topic}} 之 {{who}}', [{ name: 'topic', value: 'AI' }, { name: 'who' }]) === 'AI 之 {{who}}',
    renderPrompt('{{topic}} 之 {{who}}', [{ name: 'topic', value: 'AI' }, { name: 'who' }]),
  )
  check('renderPrompt 填值与 $ 安全', renderPrompt('{{v}}', [{ name: 'v', value: '$&!' }]) === '$&!')
}

summary()
