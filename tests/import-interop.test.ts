import { describe, expect, it } from 'vitest'
import { fromUnknown, parsePromptsDetailedCore } from '../src/lib/import-parsers.ts'
import { parsePromptsDetailed } from '../src/lib/importers.ts'

/** 简化版 ChatGPT 节点：只保留主链/分支所需字段 */
function gptNode(
  id: string,
  parent: string | null,
  children: string[],
  role?: string,
  content?: Record<string, unknown>,
) {
  return {
    id,
    parent,
    children,
    message: role
      ? {
          author: { role },
          content: content ?? { content_type: 'text', parts: [] },
          create_time: 1700000000,
        }
      : null,
  }
}

const CHATGPT_EXPORT = [
  {
    title: '写周报',
    create_time: 1700000000,
    update_time: 1700000100,
    mapping: {
      root: gptNode('root', null, ['sys']),
      sys: gptNode('sys', 'root', ['ctx'], 'system', { content_type: 'text', parts: ['你是写周报的助手'] }),
      // 占位内容：应跳过，但主链继续往下走
      ctx: gptNode('ctx', 'sys', ['u1'], 'user', {
        content_type: 'user_editable_context',
        parts: ['用户资料：...'],
      }),
      u1: gptNode('u1', 'ctx', ['tool1', 'a1'], 'user', {
        content_type: 'text',
        parts: ['帮我写', '周报'],
      }),
      // tool 角色忽略；该分支也没有有效消息，不应被选为主链
      tool1: gptNode('tool1', 'u1', [], 'tool', { content_type: 'text', parts: ['tool output'] }),
      a1: gptNode('a1', 'u1', ['a1_alt', 'a1b'], 'assistant', {
        content_type: 'text',
        parts: ['初稿'],
      }),
      // 短分支：重新生成的另一版回答
      a1_alt: gptNode('a1_alt', 'a1', [], 'assistant', {
        content_type: 'text',
        parts: ['备选短答案'],
      }),
      a1b: gptNode('a1b', 'a1', ['a2'], 'user', { content_type: 'text', parts: ['再简洁点'] }),
      a2: gptNode('a2', 'a1b', [], 'assistant', {
        content_type: 'text',
        parts: ['周报：', { text: '完成三件事' }, { content_type: 'image' }, 123],
      }),
    },
  },
  {
    // 缺 title → 默认标题；只有 user 消息 → content 兜底为各消息拼接
    mapping: {
      root: gptNode('root', null, ['u1']),
      u1: gptNode('u1', 'root', ['u2'], 'user', { parts: ['问题一'] }),
      u2: gptNode('u2', 'u1', [], 'user', { parts: ['问题二'] }),
    },
  },
  // 空 mapping / 只有占位消息 → 跳过
  { title: '空对话', mapping: {} },
  {
    title: '只有占位内容',
    mapping: {
      root: gptNode('root', null, [], 'user', { content_type: 'user_editable_context', parts: ['x'] }),
    },
  },
]

const CLAUDE_EXPORT = [
  {
    uuid: 'c1',
    name: '翻译润色',
    chat_messages: [
      { sender: 'human', text: '把这句翻成英文', created_at: '2025-01-01T00:00:00Z' },
      { sender: 'assistant', text: 'Sure.', created_at: '2025-01-01T00:00:01Z' },
      { sender: 'human', text: '   ' },
      { sender: 'system', text: '忽略这条' },
      { sender: 'human', text: '再润色' },
      { sender: 'assistant', text: 'Polished.' },
    ],
  },
  { uuid: 'c2', name: '空对话', chat_messages: [] },
  {
    uuid: 'c3',
    name: '只有人类',
    chat_messages: [
      { sender: 'human', text: '一' },
      { sender: 'human', text: '二' },
    ],
  },
]

describe('ChatGPT 导出（conversations.json）导入互操作', () => {
  it('沿 mapping 主链还原消息：忽略 tool/占位内容，分支取含消息最多的主链', () => {
    const rows = fromUnknown(CHATGPT_EXPORT)
    expect(rows.map((r) => r.title)).toEqual(['写周报', 'ChatGPT 对话'])
    expect(rows.every((r) => r.type === 'chat')).toBe(true)

    const first = rows[0]
    expect(first.messages).toEqual([
      { role: 'system', content: '你是写周报的助手' },
      { role: 'user', content: '帮我写周报' },
      { role: 'assistant', content: '初稿' },
      { role: 'user', content: '再简洁点' },
      { role: 'assistant', content: '周报：完成三件事' },
    ])
    // content = 最后一条 assistant 文本（含 parts 里的 .text）
    expect(first.content).toBe('周报：完成三件事')
    expect(first.tags).toEqual([])
  })

  it('缺 title 用默认值；无 assistant 时 content 为各消息拼接', () => {
    const rows = fromUnknown(CHATGPT_EXPORT)
    const second = rows[1]
    expect(second.title).toBe('ChatGPT 对话')
    expect(second.messages).toEqual([
      { role: 'user', content: '问题一' },
      { role: 'user', content: '问题二' },
    ])
    expect(second.content).toBe('问题一\n\n问题二')
  })

  it('经 JSON 文本解析管线同样生效（parsePromptsDetailedCore / parsePromptsDetailed）', async () => {
    const text = JSON.stringify(CHATGPT_EXPORT)
    const core = await parsePromptsDetailedCore(text, 'json')
    expect(core.prompts.map((r) => r.title)).toEqual(['写周报', 'ChatGPT 对话'])
    expect(core.prompts[0].type).toBe('chat')
    expect(core.prompts[0].messages?.length).toBe(5)

    const viaPublic = await parsePromptsDetailed(text, 'json')
    expect(viaPublic.prompts.map((r) => r.title)).toEqual(['写周报', 'ChatGPT 对话'])
    expect(viaPublic.prompts[0].messages).toEqual(core.prompts[0].messages)
  })

  it('坏节点 / parent 缺失 / 环 / 非字符串 parts 不崩溃且有确定结果', () => {
    // 纯环（a↔b），无自然根：从首个节点进入，链内集合阻止无限循环
    const cyclic = {
      title: '环',
      mapping: {
        a: gptNode('a', 'b', ['b', 'ghost'], 'user', { content_type: 'text', parts: ['甲'] }),
        b: gptNode('b', 'a', ['a'], 'assistant', { content_type: 'text', parts: ['乙'] }),
        bad: null,
        weird: { foo: 1 },
      },
    }
    const rows = fromUnknown([cyclic])
    expect(rows).toHaveLength(1)
    expect(rows[0].title).toBe('环')
    expect(rows[0].messages).toEqual([
      { role: 'user', content: '甲' },
      { role: 'assistant', content: '乙' },
    ])
    expect(rows[0].content).toBe('乙')

    // parent 指向不存在的节点 → 视为根；parts 全为非字符串/对象无 text → 空内容跳过
    const noText = {
      title: '无文本',
      mapping: {
        x: gptNode('x', 'missing-parent', [], 'user', {
          content_type: 'text',
          parts: [123, null, { foo: 'bar' }, { text: 5 }],
        }),
        y: gptNode('y', 'x', [], 'user', { content_type: 'text', parts: [] }),
      },
    }
    expect(fromUnknown([noText])).toEqual([])

    // 非对象/空数组条目直接跳过，不抛错
    expect(fromUnknown([null, 42, { title: '正常', content: '正文' }])).toHaveLength(1)
    expect(fromUnknown([{ title: '空映射', mapping: {} }])).toEqual([])
    expect(fromUnknown([{ title: '坏映射', mapping: 'not-object' }])).toHaveLength(1)
  })

  it('普通 RawPrompt 对象带 mapping 非节点字段时不被误判为 ChatGPT 对话', () => {
    const rows = fromUnknown([
      { title: '普通一', content: '正文一' },
      { title: '普通二', content: '正文二', mapping: { a: 1, b: { foo: 'bar' } } },
    ])
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => r.title)).toEqual(['普通一', '普通二'])
    expect(rows.every((r) => r.type === undefined)).toBe(true)
    expect(rows[1].content).toBe('正文二')
  })
})

describe('Claude 导出（conversations.json）导入互操作', () => {
  it('sender 映射 human→user / assistant→assistant，过滤空文本与未知 sender，顺序保持', () => {
    const rows = fromUnknown(CLAUDE_EXPORT)
    expect(rows.map((r) => r.title)).toEqual(['翻译润色', '只有人类'])
    expect(rows.every((r) => r.type === 'chat')).toBe(true)

    expect(rows[0].messages).toEqual([
      { role: 'user', content: '把这句翻成英文' },
      { role: 'assistant', content: 'Sure.' },
      { role: 'user', content: '再润色' },
      { role: 'assistant', content: 'Polished.' },
    ])
    expect(rows[0].content).toBe('Polished.')

    // 无 assistant → content 拼接
    expect(rows[1].messages).toEqual([
      { role: 'user', content: '一' },
      { role: 'user', content: '二' },
    ])
    expect(rows[1].content).toBe('一\n\n二')
  })

  it('单个 Claude 对话对象也能识别；content 取最后一条 assistant（不要求是最后一条消息）', () => {
    const single = {
      uuid: 'c4',
      name: '单对象对话',
      chat_messages: [
        { sender: 'assistant', text: '先答' },
        { sender: 'human', text: '再问' },
      ],
    }
    const rows = fromUnknown(single)
    expect(rows).toHaveLength(1)
    expect(rows[0].title).toBe('单对象对话')
    expect(rows[0].type).toBe('chat')
    expect(rows[0].messages).toEqual([
      { role: 'assistant', content: '先答' },
      { role: 'user', content: '再问' },
    ])
    expect(rows[0].content).toBe('先答')

    // 空 chat_messages / 无 name → 可预期：空对话跳过、缺省标题
    expect(fromUnknown([{ uuid: 'c5', chat_messages: [] }])).toEqual([])
    const noName = fromUnknown([{ uuid: 'c6', chat_messages: [{ sender: 'human', text: '你好' }] }])
    expect(noName[0].title).toBe('Claude 对话')
  })
})
