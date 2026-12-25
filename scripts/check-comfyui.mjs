/**
 * ComfyUI 桥接纯逻辑断言。
 *
 * 用法：npm run check:comfyui
 */
import {
  applyTokens,
  aspectSize,
  availableCheckpoints,
  findKeyframeAsset,
  parseDataUrl,
  pickOutput,
  tokensForRequest,
  validateWorkflow,
} from '../bridge/comfyui/lib.mjs'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

check(
  '画幅：16:9',
  (() => {
    const s = aspectSize('16:9')
    return s.width === 1024 && s.height === 576
  })(),
)
check(
  '画幅：9:16',
  (() => {
    const s = aspectSize('9:16')
    return s.width === 576 && s.height === 1024
  })(),
)
check('画幅：未知回退 16:9', aspectSize('unknown').height === 576)

const request = {
  requestId: 'run_seed_1',
  project: { style: 'noir', aspect: '16:9' },
  shot: { prompt: 'a cat', action: 'walk', durationSec: 5, negative: 'blur', params: { steps: 12, cfg: 3 } },
}
const tokens = tokensForRequest(request, { checkpoint: 'test.safetensors', videoCheckpoint: 'video.safetensors' })
check('tokens：风格前缀 + 提示词', tokens.__PROMPT__ === 'noir. a cat', tokens.__PROMPT__)
check('tokens：尺寸与帧数', tokens.__WIDTH__ === 1024 && tokens.__HEIGHT__ === 576 && tokens.__FRAMES__ === 40)
check('tokens：params 覆盖默认', tokens.__STEPS__ === 12 && tokens.__CFG__ === 3)
check('tokens：seed 稳定', tokens.__SEED__ === tokensForRequest(request, {}).__SEED__)

check(
  '替换：整串占位保留数字类型',
  (() => {
    const out = applyTokens({ width: '__WIDTH__', text: 'w=__WIDTH__' }, { __WIDTH__: 768 })
    return out.width === 768 && out.text === 'w=768'
  })(),
)
check(
  '替换：嵌套数组',
  (() => {
    const out = applyTokens({ a: ['__SEED__', 1, { b: '__PROMPT__' }] }, { __SEED__: 7, __PROMPT__: 'x' })
    return out.a[0] === 7 && out.a[2].b === 'x'
  })(),
)
check('替换：未知 token 保留原样', applyTokens('__UNKNOWN__', {}).includes('__UNKNOWN__') === true)

check(
  '输出：gifs 优先于 images',
  (() => {
    const o = pickOutput({
      1: { images: [{ filename: 'a.png' }] },
      2: { gifs: [{ filename: 'b.webp' }] },
    })
    return o && o.filename === 'b.webp' && o.mime === 'image/webp'
  })(),
)
check('输出：mp4 mime', pickOutput({ 1: { videos: [{ filename: 'c.mp4' }] } }).mime === 'video/mp4')
check('输出：空 outputs → null', pickOutput({}) === null)

check(
  'data URL：mime + base64',
  (() => {
    const d = parseDataUrl('data:image/png;base64,AAAA')
    return d && d.mime === 'image/png' && d.base64 === 'AAAA'
  })(),
)
check(
  '关键帧：从 assets 取 dataUrl',
  (() => {
    const a = findKeyframeAsset({
      assets: [
        { kind: 'reference', dataUrl: 'data:image/png;base64,AAAA' },
        { kind: 'keyframe', dataUrl: 'data:image/png;base64,BBBB' },
      ],
    })
    return a && a.base64 === 'BBBB'
  })(),
)

/* ---------------- 工作流预检 ---------------- */
const objectInfo = {
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sd_xl.safetensors', 'other.safetensors']] } } },
  KSampler: { input: { required: {} } },
  SaveImage: { input: { required: {} } },
}
const validWf = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd_xl.safetensors' } },
  2: { class_type: 'KSampler', inputs: { model: ['1', 0] } },
}
check('预检：合法 workflow', validateWorkflow(validWf, objectInfo, 'keyframe').errors.length === 0)
check(
  '预检：未安装节点',
  validateWorkflow(
    {
      1: { class_type: 'MissingNode', inputs: {} },
    },
    objectInfo,
    'keyframe',
  ).errors.some((e) => e.includes('未安装')),
)
check(
  '预检：checkpoint 不在列表',
  validateWorkflow(
    {
      1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'nope.safetensors' } },
    },
    objectInfo,
    'keyframe',
  ).errors.some((e) => e.includes('不在 ComfyUI 列表')),
)
check(
  '预检：连线指向不存在节点',
  validateWorkflow(
    {
      1: { class_type: 'KSampler', inputs: { model: ['9', 0] } },
    },
    objectInfo,
    'keyframe',
  ).errors.some((e) => e.includes('不存在的节点')),
)
check(
  '预检：片段缺 __IMAGE__ 警告',
  validateWorkflow(
    {
      1: { class_type: 'KSampler', inputs: { text: '__PROMPT__' } },
    },
    objectInfo,
    'clip',
  ).warnings.some((w) => w.includes('__IMAGE__')),
)
check(
  '预检：可用 checkpoint 去重排序',
  (() => {
    const list = availableCheckpoints(objectInfo)
    return list.length === 2 && list[0] === 'other.safetensors'
  })(),
)

summary()
