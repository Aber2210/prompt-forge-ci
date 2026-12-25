/**
 * 数据完整性回归断言（纯逻辑，不开浏览器）
 *
 * 覆盖：contentHash 校验、修复计划、外部数据归一化（缺 hash / 坏 hash / 类型错误）。
 *
 * 用法：npm run check:integrity
 */
import {
  isHashShape,
  verifyPromptHash,
  planHashRepair,
  normalizeIncomingPrompt,
  normalizeIncomingPrompts,
} from '../src/lib/integrity.ts'
import { contentHashOf, promptHashOf } from '../src/lib/utils.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

console.log('\n数据完整性断言\n')

/* ---------------- isHashShape ---------------- */
{
  check('字符串 hash 合法', isHashShape('abc123') === true)
  check('空串不合法', isHashShape('') === false)
  check('undefined 不合法', isHashShape(undefined) === false)
  check('null 不合法', isHashShape(null) === false)
  check('数字不合法', isHashShape(12345) === false)
  check('对象不合法', isHashShape({}) === false)
}

/* ---------------- verifyPromptHash ---------------- */
{
  const hash = contentHashOf('标题', '正文')
  check('一致 hash 通过', verifyPromptHash({ title: '标题', content: '正文', contentHash: hash }) === true)
  check('不一致 hash 拒绝', verifyPromptHash({ title: '标题', content: '正文', contentHash: 'wrong' }) === false)
  check('缺 hash 拒绝', verifyPromptHash({ title: '标题', content: '正文', contentHash: '' }) === false)
  check('标题变后 hash 失配', verifyPromptHash({ title: '新标题', content: '正文', contentHash: hash }) === false)
  check('正文变后 hash 失配', verifyPromptHash({ title: '标题', content: '新正文', contentHash: hash }) === false)
  // 空标题/空正文
  const h0 = contentHashOf('', '')
  check('空标题空正文一致', verifyPromptHash({ title: '', content: '', contentHash: h0 }) === true)
}

/* ---------------- planHashRepair ---------------- */
{
  const good = { id: 'a', title: '甲', content: 'x', contentHash: contentHashOf('甲', 'x') }
  const bad = { id: 'b', title: '乙', content: 'y', contentHash: 'stale-hash' }
  const missing = { id: 'c', title: '丙', content: 'z', contentHash: '' }

  const plan = planHashRepair([good, bad, missing])
  check('修复计划只列失配项', plan.length === 2, `plan=${JSON.stringify(plan.map((x) => x.id))}`)
  check('正确 hash 不入计划', !plan.some((x) => x.id === 'a'))
  const pb = plan.find((x) => x.id === 'b')
  check('坏 hash 给出正确值', pb?.newHash === contentHashOf('乙', 'y'), `newHash=${pb?.newHash}`)
  check('坏 hash 保留旧值供追溯', pb?.oldHash === 'stale-hash', `oldHash=${pb?.oldHash}`)
  const pc = plan.find((x) => x.id === 'c')
  check('缺 hash 也入计划', pc?.newHash === contentHashOf('丙', 'z'))

  // 修复收敛性：用 newHash 更新后再验全过
  const repaired = [good, bad, missing].map((p) => {
    const fix = plan.find((x) => x.id === p.id)
    return fix ? { ...p, contentHash: fix.newHash } : p
  })
  check('修复后再验全过', planHashRepair(repaired).length === 0)
  check('空列表计划为空', planHashRepair([]).length === 0)
}

/* ---------------- normalizeIncomingPrompt ---------------- */
{
  // 1. hash 正确 → 不改
  const okHash = contentHashOf('标题', '正文')
  const r1 = normalizeIncomingPrompt({ title: '标题', content: '正文', contentHash: okHash })
  check('正确 hash 不修正', r1.fixed === false && r1.prompt.contentHash === okHash)

  // 2. hash 缺失 → 重算
  const r2 = normalizeIncomingPrompt({ title: '标题', content: '正文', contentHash: undefined })
  check('缺 hash 重算补齐', r2.fixed === true && r2.prompt.contentHash === okHash)

  // 3. hash 类型错误（数字）→ 重算
  const r3 = normalizeIncomingPrompt({ title: '标题', content: '正文', contentHash: 12345 })
  check('数字 hash 重算修正', r3.fixed === true && r3.prompt.contentHash === okHash)

  // 4. hash 类型错误（对象）→ 重算
  const r4 = normalizeIncomingPrompt({ title: '标题', content: '正文', contentHash: { h: 'x' } })
  check('对象 hash 重算修正', r4.fixed === true && r4.prompt.contentHash === okHash)

  // 5. hash 与内容不符 → 重算
  const r5 = normalizeIncomingPrompt({ title: '标题', content: '正文', contentHash: 'stale' })
  check('失配 hash 重算修正', r5.fixed === true && r5.prompt.contentHash === okHash)

  // 6. title/content 非字符串 → 转字符串后重算
  const r6 = normalizeIncomingPrompt({ title: 42, content: null, contentHash: 'x' })
  check(
    '非字符串 title/content 归一化',
    r6.fixed === true && typeof r6.prompt.title === 'string' && typeof r6.prompt.content === 'string',
  )

  // 7. 修正后 title/content 不丢失
  const r7 = normalizeIncomingPrompt({ title: '原标题', content: '原正文', contentHash: 'bad' })
  check('修正保留原 title/content', r7.prompt.title === '原标题' && r7.prompt.content === '原正文')
}

/* ---------------- normalizeIncomingPrompts 批量 ---------------- */
{
  const raws = [
    { id: 'a', title: '甲', content: 'x', contentHash: contentHashOf('甲', 'x') },
    { id: 'b', title: '乙', content: 'y', contentHash: 'bad' },
    { id: 'c', title: '丙', content: 'z', contentHash: undefined },
    { id: 'd', title: '丁', content: 'w', contentHash: 999 },
  ]
  const { prompts, fixedCount } = normalizeIncomingPrompts(raws)
  check('批量归一化条数不变', prompts.length === 4, `len=${prompts.length}`)
  check('修正计数正确', fixedCount === 3, `fixed=${fixedCount}`)
  check('未修正项保持原 hash', prompts[0].contentHash === contentHashOf('甲', 'x'))
  check(
    '修正项 hash 正确',
    prompts[1].contentHash === contentHashOf('乙', 'y') && prompts[3].contentHash === contentHashOf('丁', 'w'),
  )
  check('空列表修正 0', normalizeIncomingPrompts([]).fixedCount === 0)
}

/* ---------------- clonePromptAsCopy：contentHash 重算 ---------------- */
{
  const { clonePromptAsCopy } = await import('../src/lib/importdecision.ts')
  const { verifyPromptHash } = await import('../src/lib/integrity.ts')

  const src = {
    id: 'p1',
    title: '原题',
    content: '正文',
    type: 'text',
    tags: ['a'],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 5,
    contentHash: contentHashOf('原题', '正文'),
    createdAt: 1,
    updatedAt: 1,
    variables: [],
  }

  const copy = clonePromptAsCopy(src, '（副本）', 1000)
  check('副本 title 加后缀', copy.title === '原题（副本）')
  check('副本 contentHash 重算', copy.contentHash === contentHashOf('原题（副本）', '正文'))
  check('副本 id 新建', copy.id !== 'p1')
  check('副本通过完整性校验', verifyPromptHash(copy) === true)
  check('副本 createdAt 更新', copy.createdAt === 1000 && copy.updatedAt === 1000)
  check('副本保留 tags', copy.tags[0] === 'a')

  const copy2 = clonePromptAsCopy(src, '（远端版）', 2000)
  check('远端版 contentHash 重算', copy2.contentHash === contentHashOf('原题（远端版）', '正文'))
  check('远端版通过完整性校验', verifyPromptHash(copy2) === true)
}

/* ---------------- contentHash 无歧义拼接（防 `|` 分隔符歧义） ---------------- */
{
  // 旧 djb2 用 `title|content` 拼接，"a|b"+"c" 与 "a"+"b|c" 会碰撞；JSON 序列化后应不同
  const h1 = contentHashOf('a|b', 'c')
  const h2 = contentHashOf('a', 'b|c')
  check('`a|b`+`c` 与 `a`+`b|c` 不再同 hash', h1 !== h2, `${h1} vs ${h2}`)
  // 同一输入 hash 稳定（幂等）
  check('hash 幂等', contentHashOf('标题', '正文') === contentHashOf('标题', '正文'))
  // 128 位：hash 长度应显著大于旧 32 位 djb2 的 base36（约 7 字符）
  check('128 位 hash 长度足够（>20）', contentHashOf('t', 'c').length > 20, String(contentHashOf('t', 'c').length))
}

/* ---------------- 指纹覆盖 negative / messages（A4 回归） ---------------- */
{
  const base = { title: '同题', content: '同文', negative: '', messages: [] }
  check('无负向/无消息时沿用旧算法', promptHashOf(base) === contentHashOf('同题', '同文'))
  check('负向词不同 → 指纹不同', promptHashOf({ ...base, negative: 'blurry' }) !== promptHashOf(base))
  check(
    '多轮消息不同 → 指纹不同',
    promptHashOf({ ...base, messages: [{ role: 'user', content: 'A' }] }) !==
      promptHashOf({ ...base, messages: [{ role: 'user', content: 'B' }] }),
  )
  check(
    '消息顺序不同 → 指纹不同',
    promptHashOf({
      ...base,
      messages: [
        { role: 'user', content: 'A' },
        { role: 'assistant', content: 'B' },
      ],
    }) !==
      promptHashOf({
        ...base,
        messages: [
          { role: 'assistant', content: 'B' },
          { role: 'user', content: 'A' },
        ],
      }),
  )
  check(
    'role 不同 → 指纹不同',
    promptHashOf({ ...base, messages: [{ role: 'system', content: 'X' }] }) !==
      promptHashOf({ ...base, messages: [{ role: 'user', content: 'X' }] }),
  )

  const chat = {
    title: '对话模板',
    content: '',
    negative: 'nsfw',
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '{{q}}' },
    ],
  }
  const withHash = { ...chat, contentHash: promptHashOf(chat) }
  check('verifyPromptHash 覆盖 messages', verifyPromptHash(withHash) === true)
  check(
    '改消息后校验失败',
    verifyPromptHash({ ...withHash, messages: [...chat.messages, { role: 'assistant', content: '补充' }] }) === false,
  )
  check('改负向词后校验失败', verifyPromptHash({ ...withHash, negative: '' }) === false)
}

summary()
