/**
 * 关键词高亮回归断言（纯逻辑，不开浏览器）
 *
 * highlight() 原来是「先转义整段，再拿转义后的词去匹配」，会命中 HTML 实体内部。
 * 这些断言把「含 & < > " 的查询词」和「实体内误命中」两种情况都钉死。
 *
 * 用法：npm run check:utils
 */
import {
  highlight,
  escapeHtml,
  numOr,
  boolOr,
  isDraftDirty,
  DIRTY_FIELDS,
  DIRTY_JSON_FIELDS,
  sanitizeSourceUrl,
  isBlockedSourceHost,
  isPlainHttpUrl,
  buildGroupPathMap,
  togglePairPick,
  pickOrdered,
  promptCopyText,
  formatMessagesText,
} from '../src/lib/utils.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const M = (s) => `<mark class="pf-hl">${s}</mark>`

console.log('\n关键词高亮断言\n')

/* 基本 */
check('单词高亮', highlight('hello world', ['world']) === `hello ${M('world')}`, highlight('hello world', ['world']))
check(
  '大小写不敏感',
  highlight('Hello World', ['world']) === `Hello ${M('World')}`,
  highlight('Hello World', ['world']),
)
check('多处命中都高亮', highlight('aXbXc', ['x']) === `a${M('X')}b${M('X')}c`, highlight('aXbXc', ['x']))
check('无词时只转义不插 mark', highlight('<b>', []) === escapeHtml('<b>'), highlight('<b>', []))
check('空词被忽略', highlight('abc', ['', '  ']) === 'abc', highlight('abc', ['', '  ']))

/* 安全：高亮结果不能引入可执行标签 */
let h = highlight('<script>alert(1)</script>', ['script'])
check('XSS：原标签被转义', !h.includes('<script'), h)
// 只高亮「script」这个词本身，两侧的尖括号是转义后留在 mark 外面的
check('XSS：命中仍被高亮', h.includes(`&lt;${M('script')}&gt;`), h)

/* 含 HTML 特殊字符的查询词 —— 原实现失效的地方 */
h = highlight('Tom & Jerry', ['&'])
check('搜 & 能高亮', h === `Tom ${M('&amp;')} Jerry`, h)

h = highlight('a < b', ['<'])
check('搜 < 能高亮', h === `a ${M('&lt;')} b`, h)

h = highlight('say "hi"', ['"hi"'])
check('搜带引号短语能高亮', h === `say ${M('&quot;hi&quot;')}`, h)

h = highlight("it's", ["'"])
check('搜单引号能高亮', h === `it${M('&#39;')}s`, h)

/* 实体内误命中 —— 原实现的典型症状 */
h = highlight('Tom & Jerry', ['amp'])
check('搜 amp 不会高亮实体内部', !h.includes('<mark'), h)

h = highlight('say "hi"', ['quot'])
check('搜 quot 不会高亮实体内部', !h.includes('<mark'), h)

h = highlight('a < b', ['lt'])
check('搜 lt 不会高亮实体内部', !h.includes('<mark'), h)

/* 正则元字符要按字面量处理 */
h = highlight('a.b c', ['.'])
check('点号按字面量匹配', h === `a${M('.')}b c`, h)

h = highlight('a+b', ['+'])
check('加号按字面量匹配', h === `a${M('+')}b`, h)

/* 多词：长词优先，避免短词把长词切碎 */
h = highlight('abc', ['ab', 'abc'])
check('长词优先', h === M('abc'), h)

h = highlight('提示词管理器', ['提示词', '管理'])
check('中文多词都高亮', h === `${M('提示词')}${M('管理')}器`, h)

/* 还原成文本后必须与原文一致（不吞字符、不多字符） */
const src = 'a & b < c "d" \'e\' 提示词'
const stripped = highlight(src, ['&', '<', '"', "'", '提示词'])
  .replace(/<\/?mark[^>]*>/g, '')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
check('去掉标签后与原文完全一致', stripped === src, `${JSON.stringify(stripped)} vs ${JSON.stringify(src)}`)

/* 持久化边界清洗（P3-11：设置值不合法必须回退默认，不能穿透） */
console.log('\n持久化清洗断言\n')

check('numOr：合法数字通过', numOr(30, 0) === 30)
check('numOr：字符串回退', numOr('30', 7) === 7)
check('numOr：NaN 回退', numOr(NaN, 7) === 7)
check('numOr：Infinity 回退', numOr(Infinity, 7) === 7)
check('numOr：null 回退', numOr(null, 7) === 7)
check('numOr：低于下限回退', numOr(0, 30, 1) === 30)
check('numOr：达到下限通过', numOr(1, 30, 1) === 1)
check('boolOr：合法布尔通过', boolOr(false, true) === false)
check('boolOr：字符串回退', boolOr('yes', true) === true)
check('boolOr：数字回退', boolOr(1, false) === false)

/* isDraftDirty：脏检查纯比较 */
{
  const F = [...DIRTY_FIELDS]
  const J = [...DIRTY_JSON_FIELDS]
  const base = { title: 'a', content: 'b', rating: 3, tags: ['x'], params: { k: 1 } }
  check('完全相同 → false', isDraftDirty({ ...base }, { ...base }, F, J) === false)
  check('title 变 → true', isDraftDirty({ ...base, title: 'z' }, { ...base }, F, J) === true)
  check('rating 变 → true（回归：曾漏比对）', isDraftDirty({ ...base, rating: 5 }, { ...base }, F, J) === true)
  check(
    'rating 从 undefined 到 4 → true',
    isDraftDirty({ ...base, rating: 4 }, { ...base, rating: undefined }, F, J) === true,
  )
  check('tags 变 → true（JSON 比对）', isDraftDirty({ ...base, tags: ['y'] }, { ...base }, F, J) === true)
  check('params 变 → true（JSON 比对）', isDraftDirty({ ...base, params: { k: 2 } }, { ...base }, F, J) === true)
  check(
    'params 键序不同 → false（canonicalEqual 键排序）',
    isDraftDirty({ ...base, params: { a: 1, b: 2 } }, { ...base, params: { b: 2, a: 1 } }, F, J) === false,
  )
  check('非比对字段变 → false', isDraftDirty({ ...base, id: 'x' }, { ...base, id: 'y' }, F, J) === false)
  check('字段清单含 rating', DIRTY_FIELDS.includes('rating'))
  check('字段清单含 notes', DIRTY_FIELDS.includes('notes'))
  check('JSON 清单含 tags', DIRTY_JSON_FIELDS.includes('tags'))
  check('JSON 清单含 variables', DIRTY_JSON_FIELDS.includes('variables'))
}

/* sanitizeSourceUrl：SSRF 收敛（源 URL 只放行公网 http/https） */
console.log('\n源 URL SSRF 收敛断言\n')

// 放行公网
check(
  '公网 https 放行',
  sanitizeSourceUrl('https://raw.githubusercontent.com/f/p.csv') === 'https://raw.githubusercontent.com/f/p.csv',
)
check('公网 http 放行', sanitizeSourceUrl('http://example.com/p.json') === 'http://example.com/p.json')
// 拦截私网 / 环回 / 链路本地 / 共享地址空间（与 Rust 侧 is_blocked_ip 对齐）
for (const t of [
  'http://127.0.0.1/x',
  'http://localhost/x',
  'http://10.0.0.5/x',
  'http://172.16.0.1/x',
  'http://192.168.1.1/x',
  'http://169.254.169.254/meta',
  'http://100.100.100.200/x',
  'http://0.0.0.0/x',
  'http://224.0.0.1/x',
  'http://[::1]/x',
  'http://[fe80::1]/x',
  'http://[fc00::1]/x',
  'http://[ff00::1]/x',
]) {
  check(`私网/环回/链路本地/组播被拦截：${t}`, sanitizeSourceUrl(t) === '', `got=${sanitizeSourceUrl(t) || '(空)'}`)
}
// 非法协议 / 非法输入置空
check('file:// 置空', sanitizeSourceUrl('file:///etc/passwd') === '')
check('非字符串置空', sanitizeSourceUrl(123) === '')
check('空串置空', sanitizeSourceUrl('  ') === '')
// isBlockedSourceHost 精确判定
check('isBlockedSourceHost：公网 false', isBlockedSourceHost('example.com') === false)
check('isBlockedSourceHost：私网 10/8 true', isBlockedSourceHost('10.1.2.3') === true)
check('isBlockedSourceHost：私网 172.16/12 true', isBlockedSourceHost('172.31.255.1') === true)
check('isBlockedSourceHost：172.15 边界 false（不在 172.16/12）', isBlockedSourceHost('172.15.0.1') === false)
check('isBlockedSourceHost：共享地址空间 100.64/10 true', isBlockedSourceHost('100.127.0.1') === true)
check('isBlockedSourceHost：100.63 边界 false', isBlockedSourceHost('100.63.0.1') === false)
// FQDN 尾点与 Rust 侧 trim_end_matches('.') 口径一致
for (const h of ['localhost.', 'foo.localhost.', '127.0.0.1.', '10.0.0.1.']) {
  check(`isBlockedSourceHost 尾点归一：${h}`, isBlockedSourceHost(h) === true)
}
check('sanitizeSourceUrl 拦截 localhost. 尾点', sanitizeSourceUrl('http://localhost./x') === '')
check('sanitizeSourceUrl 拦截 x.localhost. 尾点', sanitizeSourceUrl('http://x.localhost./x') === '')
check(
  'sanitizeSourceUrl 剥离 userinfo 凭据',
  sanitizeSourceUrl('https://alice:s3cret@example.com/p.json') === 'https://example.com/p.json',
  sanitizeSourceUrl('https://alice:s3cret@example.com/p.json'),
)

/* isPlainHttpUrl：明文 WebDAV 二次确认判定必须按 hostname 精确匹配 */
console.log('\n明文 HTTP 判定断言\n')
check('非环回 http → 明文', isPlainHttpUrl('http://example.com/dav') === true)
check('localhost http 非明文（本机）', isPlainHttpUrl('http://localhost:8080/dav') === false)
check('127.0.0.1 http 非明文', isPlainHttpUrl('http://127.0.0.1:9/dav') === false)
check('http://localhost.evil.com 必须判为明文', isPlainHttpUrl('http://localhost.evil.com/dav') === true)
check('http://127.0.0.1.evil.com 必须判为明文', isPlainHttpUrl('http://127.0.0.1.evil.com/dav') === true)
check('https 非明文', isPlainHttpUrl('https://example.com/dav') === false)
check('非法 URL 不误报', isPlainHttpUrl('not a url') === false)

/* buildGroupPathMap：统一分组路径 + 环保护 */
console.log('\n分组路径断言\n')
{
  const map = buildGroupPathMap([
    { id: 'a', name: '绘画', parentId: null },
    { id: 'b', name: '人像', parentId: 'a' },
    { id: 'c', name: '写实', parentId: 'b' },
    { id: 'x', name: '孤立', parentId: 'missing' },
  ])
  check('分组路径：根', map.get('a') === '绘画', map.get('a'))
  check('分组路径：多级', map.get('c') === '绘画/人像/写实', map.get('c'))
  check('分组路径：缺父节点按根处理', map.get('x') === '孤立', map.get('x'))
  // 环不能无限递归/栈溢出
  const cyc = buildGroupPathMap([
    { id: 'p', name: 'P', parentId: 'q' },
    { id: 'q', name: 'Q', parentId: 'p' },
  ])
  check('分组路径：环被截断', typeof cyc.get('p') === 'string' && typeof cyc.get('q') === 'string')
  check('分组路径：null 返回空', buildGroupPathMap([{ id: 'r', name: 'R', parentId: null }]).get('r') === 'R')
}

/* 两两对比选择 / 复制文本统一实现 */
{
  check(
    'togglePairPick：添加/取消',
    JSON.stringify(togglePairPick(['a'], 'b')) === '["a","b"]' &&
      JSON.stringify(togglePairPick(['a', 'b'], 'a')) === '["b"]',
  )
  check('togglePairPick：满 2 保留较新', JSON.stringify(togglePairPick(['a', 'b'], 'c')) === '["b","c"]')
  const items = [
    { id: 'a', t: 1 },
    { id: 'b', t: 2 },
    { id: 'c', t: 3 },
  ]
  const picked = pickOrdered(['c', 'a'], items, (x, y) => y.t - x.t)
  check('pickOrdered：升序旧→新', picked.map((x) => x.id).join(',') === 'a,c')
  check(
    'promptCopyText：chat 用统一格式',
    promptCopyText({
      type: 'chat',
      content: 'x',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'yo' },
      ],
    }) === 'user: hi\n\nassistant: yo',
  )
  check('promptCopyText：非 chat 用正文', promptCopyText({ type: 'text', content: 'plain' }) === 'plain')
  check('formatMessagesText', formatMessagesText([{ role: 'system', content: 's' }]) === 'system: s')
}

summary()
