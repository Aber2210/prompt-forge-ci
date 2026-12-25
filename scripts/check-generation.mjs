/**
 * 生成契约的纯逻辑断言（不开浏览器）。
 *
 * 覆盖：请求形状（镜号 / 参考资产过滤）、响应三态（asset / pending / error）、
 *      配置白名单（只允许 http(s)、超时收敛）、data URL 解析。
 *
 * 用法：npm run check:runner
 */
import {
  buildGenerationRequest,
  isRetryableStatus,
  parseGenerationReply,
  parseProviderConfig,
  parseRetryAfterMs,
  splitDataUrl,
} from '../src/lib/generation.ts'
import { planGenerationBatch } from '../src/lib/generationplan.ts'
import { PROVIDER_PRESETS, providerFromPreset } from '../src/lib/providerpresets.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const project = {
  id: 'prj_1',
  title: '雨夜',
  logline: '归途',
  targetDurationSec: 30,
  aspect: '16:9',
  style: 'noir',
  status: 'storyboard',
  createdAt: 1,
  updatedAt: 2,
  anchors: { characters: '短发', scenes: '街道', style: '冷色' },
}
const shots = [
  {
    id: 's1',
    projectId: 'prj_1',
    order: 0,
    durationSec: 5,
    camera: '中景',
    action: 'A',
    prompt: 'p1',
    status: 'draft',
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 's2',
    projectId: 'prj_1',
    order: 1,
    durationSec: 8,
    camera: '近景',
    action: 'B',
    prompt: 'p2',
    negative: 'blur',
    status: 'draft',
    createdAt: 1,
    updatedAt: 1,
  },
]
const assets = [
  { id: 'a1', projectId: 'prj_1', shotId: 's1', kind: 'reference', uri: 'opfs:/assets/prj_1/a1.png', createdAt: 1 },
  { id: 'a2', projectId: 'prj_1', shotId: 's1', kind: 'keyframe', uri: 'opfs:/assets/prj_1/a2.png', createdAt: 1 },
  { id: 'a3', projectId: 'prj_1', shotId: 's1', kind: 'clip', uri: 'opfs:/assets/prj_1/a3.mp4', createdAt: 1 },
]

const key = buildGenerationRequest({
  project,
  shot: shots[1],
  shots,
  assets,
  kind: 'keyframe',
  promptRef: '提示词甲',
  requestId: 'run_1',
})
check('请求：镜号按 order 计算', key.shot.index === 2)
check('请求：携带幂等键', key.requestId === 'run_1')
check('请求：关键帧只带参考图', key.assets.length === 1 && key.assets[0].kind === 'reference')
check('请求：附带项目锚点与风格', key.project.anchors.characters === '短发' && key.project.style === 'noir')
check('请求：提示词引用可回溯', key.shot.promptRef === '提示词甲')

const clip = buildGenerationRequest({ project, shot: shots[0], shots, assets, kind: 'clip', requestId: 'run_2' })
check('请求：片段带关键帧与参考图', clip.assets.length === 2 && clip.assets.some((a) => a.kind === 'keyframe'))

const inlined = buildGenerationRequest({
  project,
  shot: shots[0],
  shots,
  kind: 'clip',
  requestId: 'run_3',
  assets: [
    { kind: 'keyframe', uri: 'opfs:/assets/prj_1/a2.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
  ],
})
check('请求：参考资产 dataUrl 透传', inlined.assets[0].dataUrl?.startsWith('data:image/png'))

check(
  '响应：asset.url',
  parseGenerationReply({ ok: true, asset: { url: 'https://x/a.png', mime: 'image/png' }, cost: 0.1 }).kind === 'asset',
)
check('响应：asset.base64', parseGenerationReply({ asset: { base64: 'AAAA' } }).kind === 'asset')
check(
  '响应：pending 轮询间隔收敛',
  (() => {
    const r = parseGenerationReply({ pending: { statusUrl: 'http://x/s', pollMs: 5 } })
    return r.kind === 'pending' && r.pollMs === 200
  })(),
)
check(
  '响应：ok:false → error',
  (() => {
    const r = parseGenerationReply({ ok: false, error: 'boom' })
    return r.kind === 'error' && r.error === 'boom'
  })(),
)
check('响应：缺少 asset/pending → error', parseGenerationReply({ ok: true }).kind === 'error')
check('响应：非对象 → error', parseGenerationReply('x').kind === 'error')
check(
  '响应：pending.cancelUrl 合法保留、非法/缺失为 undefined，pollMs 夹紧不变',
  (() => {
    const ok = parseGenerationReply({
      pending: { statusUrl: 'http://x/s', cancelUrl: 'http://x/s/cancel', pollMs: 1 },
    })
    const badStatus = parseGenerationReply({ pending: { statusUrl: 'ftp://x/s' } })
    const badCancel = parseGenerationReply({
      pending: { statusUrl: 'http://x/s', cancelUrl: 'javascript:alert(1)', pollMs: 999_999 },
    })
    const missing = parseGenerationReply({ pending: { statusUrl: 'http://x/s', pollMs: 500 } })
    return (
      ok.kind === 'pending' &&
      ok.cancelUrl === 'http://x/s/cancel' &&
      ok.pollMs === 200 &&
      badStatus.kind === 'error' &&
      badCancel.kind === 'pending' &&
      badCancel.cancelUrl === undefined &&
      badCancel.pollMs === 60_000 &&
      missing.kind === 'pending' &&
      missing.cancelUrl === undefined &&
      missing.pollMs === 500 &&
      parseGenerationReply({ pending: { statusUrl: 'http://x/s', cancelUrl: 123 } }).cancelUrl === undefined
    )
  })(),
)
check(
  '重试：parseRetryAfterMs 数字秒 / HTTP-date / 非法 / 夹紧',
  parseRetryAfterMs('2') === 2000 &&
    parseRetryAfterMs('0') === 0 &&
    parseRetryAfterMs(' 3 ') === 3000 &&
    parseRetryAfterMs('120') === 60_000 &&
    parseRetryAfterMs('Wed, 21 Oct 2015 07:28:00 GMT', Date.parse('2015-10-21T07:27:55Z')) === 5000 &&
    parseRetryAfterMs('Wed, 21 Oct 2015 07:28:00 GMT', Date.parse('2015-10-21T07:28:10Z')) === 0 &&
    parseRetryAfterMs('not-a-date') === undefined &&
    parseRetryAfterMs('') === undefined &&
    parseRetryAfterMs(null) === undefined &&
    parseRetryAfterMs('-1') === undefined &&
    parseRetryAfterMs('2.5') === undefined,
)

check('配置：拒绝非 http(s)', parseProviderConfig({ endpoint: 'ftp://x' }) === null)
check('配置：超时下限 10s', parseProviderConfig({ endpoint: 'http://x', timeoutMs: 1 }).timeoutMs === 10_000)
check('配置：超时上限 600s', parseProviderConfig({ endpoint: 'http://x', timeoutMs: 9_999_999 }).timeoutMs === 600_000)
check('配置：默认名称', parseProviderConfig({ endpoint: 'http://x' }).name === 'HTTP 生成服务')
check(
  '配置：默认 id 与双能力',
  (() => {
    const c = parseProviderConfig({ endpoint: 'http://x' })
    return c.id === 'default' && c.capabilities.join(',') === 'keyframe,clip'
  })(),
)
check(
  '配置：能力去重并过滤非法值',
  (() => {
    const c = parseProviderConfig({ endpoint: 'http://x', id: 'p1', capabilities: ['clip', 'clip', 'bad'] })
    return c.id === 'p1' && c.capabilities.join(',') === 'clip'
  })(),
)
check(
  '配置：保留健康检查地址',
  (() => {
    const c = parseProviderConfig({ endpoint: 'http://x', healthUrl: 'http://x/health' })
    return c.healthUrl === 'http://x/health'
  })(),
)

check(
  'data URL：拆出 mime 与 base64',
  (() => {
    const r = splitDataUrl('data:image/png;base64,AAAA')
    return r && r.mime === 'image/png' && r.base64 === 'AAAA'
  })(),
)
check('data URL：非 base64 → null', splitDataUrl('data:image/png,AAAA') === null)

/* ---------------- Provider 预设 ---------------- */
check(
  '预设：ComfyUI 为本地桥接',
  (() => {
    const p = PROVIDER_PRESETS.find((x) => x.id === 'comfyui')
    return p && p.requiresBridge === true && p.endpoint.includes('127.0.0.1:8189')
  })(),
)
check(
  '预设：ComfyUI 带健康检查地址',
  (() => {
    const p = PROVIDER_PRESETS.find((x) => x.id === 'comfyui')
    return p && p.healthUrl === 'http://127.0.0.1:8189/health'
  })(),
)
check('预设：实例继承健康检查地址', providerFromPreset('comfyui').healthUrl === 'http://127.0.0.1:8189/health')
check(
  '预设：云厂商默认是代理占位地址',
  (() => {
    const p = PROVIDER_PRESETS.find((x) => x.id === 'cloud')
    return p && p.requiresBridge === true && p.endpoint.includes('your-proxy.example.com')
  })(),
)
check(
  '预设：实例带 id / 能力 / 来源',
  (() => {
    const p = providerFromPreset('comfyui')
    return p.id.startsWith('prov_') && p.capabilities.join(',') === 'keyframe,clip' && p.preset === 'comfyui'
  })(),
)

/* ---------------- 重试分类 ---------------- */
check('重试：429 可重试', isRetryableStatus(429) === true)
check('重试：500/503 可重试', isRetryableStatus(500) && isRetryableStatus(503))
check('重试：408/425 可重试', isRetryableStatus(408) && isRetryableStatus(425))
check(
  '重试：400/401/404/422 不可重试',
  [400, 401, 404, 422].every((s) => !isRetryableStatus(s)),
)

/* ---------------- 批量计划 ---------------- */
const planShots = [
  { ...shots[0], id: 'b1', order: 0, prompt: 'p1' },
  { ...shots[1], id: 'b2', order: 1, prompt: 'p2' },
  { ...shots[0], id: 'b3', order: 2, prompt: '', action: '' },
]
const planAssets = [{ id: 'k1', projectId: 'prj_1', shotId: 'b1', kind: 'keyframe', uri: 'opfs:/x', createdAt: 1 }]
const missing = planGenerationBatch(planShots, planAssets, {
  keyframes: 'missing',
  clips: 'missing',
  pauseAfterKeyframes: false,
})
check('批量：missing 只补缺关键帧', missing.keyframes.map((s) => s.shotId).join(',') === 'b2')
check('批量：片段按顺序全补', missing.clips.map((s) => s.shotId).join(',') === 'b1,b2')
check('批量：空镜头跳过并警告', missing.warnings.length === 1 && missing.warnings[0].includes('镜头 #3'))
check('批量：镜号按 order 计算', missing.clips[0].index === 1 && missing.clips[1].index === 2)

const all = planGenerationBatch(planShots, planAssets, { keyframes: 'all', clips: 'off', pauseAfterKeyframes: true })
check('批量：all 重跑已有资产', all.keyframes.length === 2 && all.clips.length === 0)

const off = planGenerationBatch(planShots, planAssets, { keyframes: 'off', clips: 'off', pauseAfterKeyframes: false })
check('批量：全关 → 0 步', off.keyframes.length === 0 && off.clips.length === 0)

summary()
