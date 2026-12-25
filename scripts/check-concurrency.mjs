/**
 * 并发互斥原语断言（纯逻辑，Node 直接跑）。
 * 用法：npm run check（或 node --experimental-strip-types scripts/check-concurrency.mjs）
 */
import { createKeyedExclusive, createKeyedSingleFlight } from '../src/lib/concurrency.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

// --- createKeyedExclusive ---
{
  const ex = createKeyedExclusive()
  const relA = ex.tryAcquire('p1')
  check('exclusive: 首次占位成功', typeof relA === 'function' && ex.isHeld('p1'))
  check('exclusive: 同 key 二次占位返回 null', ex.tryAcquire('p1') === null)
  const relB = ex.tryAcquire('p2')
  check('exclusive: 不同 key 互不影响', typeof relB === 'function' && ex.isHeld('p2'))
  relA()
  relA()
  check('exclusive: 释放幂等且只释放自己的 key', !ex.isHeld('p1') && ex.isHeld('p2'))
  const again = ex.tryAcquire('p1')
  check('exclusive: 释放后可重新占位', typeof again === 'function')
  relB()
  again()
  check('exclusive: 全部释放后为空', !ex.isHeld('p1') && !ex.isHeld('p2'))
}

// --- createKeyedSingleFlight ---
{
  const kf = createKeyedSingleFlight()
  let release
  const gate = new Promise((r) => (release = r))
  let n = 0
  const taskA = async () => {
    n++
    await gate
    return 'A'
  }
  const p1 = kf.run('push', taskA)
  const p2 = kf.run('push', taskA)
  check('keyed flight: 同 key 复用同一 Promise', p1 === p2 && n === 1)
  check('keyed flight: activeKey 正确', kf.activeKey() === 'push')
  let conflict = false
  try {
    await kf.run(
      'pull',
      async () => 'B',
      (active) => new Error(`busy:${active}`),
    )
  } catch (e) {
    conflict = e instanceof Error && e.message === 'busy:push'
  }
  check('keyed flight: 不同 key 明确拒绝而非静默合并', conflict)
  release()
  check('keyed flight: 完成后结果正确', (await p1) === 'A')
  await new Promise((r) => setTimeout(r, 0))
  check('keyed flight: 完成后释放', kf.activeKey() === null)
  const after = await kf.run('pull', async () => 'ok')
  check('keyed flight: 释放后其他方向可执行', after === 'ok')
}

summary({ render: ({ failed }) => `\ncheck-concurrency: ${failed ? 'FAIL' : 'OK'}（${failed} 项失败）` })
