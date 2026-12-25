/**
 * 诊断日志断言（纯逻辑，mock localStorage）
 *
 * 覆盖：脱敏（密码 / Token / Authorization 头）、诊断包导出不含明文凭据、条数统计。
 *
 * 用法：npm run check:diagnostics
 */
import { redactSecrets, buildDiagnosticsReport, recordDiag, diagnosticCount } from '../src/lib/diagnostics.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

// mock localStorage（Node 环境无）
const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => {
    store.set(k, String(v))
  },
  removeItem: (k) => {
    store.delete(k)
  },
  clear: () => store.clear(),
  key: () => null,
  get length() {
    return store.size
  },
}

console.log('\n诊断日志断言\n')

// 脱敏
{
  check('password 脱敏', !redactSecrets('password: s3cret').includes('s3cret'), redactSecrets('password: s3cret'))
  check('token 脱敏', redactSecrets('token=abc123') === 'token=[REDACTED]', redactSecrets('token=abc123'))
  check('Authorization 头脱敏', !redactSecrets('Authorization: Bearer TOPSECRET').includes('TOPSECRET'))
  check('无害文本保留', redactSecrets('failed to fetch https://example.com') === 'failed to fetch https://example.com')

  // 旧实现漏掉的形态
  const json = redactSecrets('{"password":"p@ss","token":"abc123","x-api-key":"k-999"}')
  check('JSON 引号键脱敏', !json.includes('p@ss') && !json.includes('abc123') && !json.includes('k-999'), json)
  const url = redactSecrets('GET https://alice:s3cret@dav.example.com/dir/')
  check('URL userinfo 脱敏', !url.includes('s3cret') && url.includes('dav.example.com'), url)
  const q = redactSecrets('https://x.test/cb?access_token=qqq111&next=1')
  check('query token 脱敏', !q.includes('qqq111') && q.includes('next=1'), q)
  const bare = redactSecrets('Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')
  check('裸 Bearer 脱敏', !bare.includes('eyJhbGci'), bare)
  const sk = redactSecrets('key sk-abcdefghijklmnopqrstuvwxyz012345')
  check('sk- 形态脱敏', !sk.includes('abcdefghijklmnop'), sk)
  check('bypass 不被误伤', redactSecrets('bypass=true') === 'bypass=true', redactSecrets('bypass=true'))
}

// 记录 + 导出不含明文
{
  recordDiag('error', '请求失败 password: s3cret token=abc', 'at fetch Authorization: Bearer X')
  const report = buildDiagnosticsReport()
  check('诊断包已生成', report.includes('PromptForge'))
  check('诊断包不含明文密码', !report.includes('s3cret'))
  check('诊断包不含明文 token', !report.includes('abc123'))
  check('诊断包不含明文 Bearer', !report.includes('Bearer X'))
  check('诊断条数正确', diagnosticCount() === 1, String(diagnosticCount()))
  const rawStored = store.get('pf:diag') || ''
  check('localStorage 落盘即脱敏（不含明文密码）', !rawStored.includes('s3cret'), rawStored.slice(0, 120))
  check('localStorage 落盘即脱敏（不含明文 Bearer）', !rawStored.includes('Bearer X'), rawStored.slice(0, 120))
}

summary()
