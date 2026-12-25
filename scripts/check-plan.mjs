/**
 * Agent 计划模型断言（纯逻辑，不开浏览器）。
 *
 * 用法：npm run check:plan
 */
import {
  defaultPlan,
  movePlanStep,
  newPlanStep,
  nextPlanAction,
  planProgress,
  resultAt,
  validatePlanSteps,
} from '../src/lib/planmodel.ts'
import {
  DEFAULT_LLM_BASE_URL,
  LlmPlanError,
  MAX_LLM_PLAN_SHOTS,
  buildChatRequest,
  buildPlanPrompt,
  llmChatCompletionsUrl,
  normalizeLlmBaseUrl,
  parseChatCompletion,
  parseLlmConfig,
  parsePlanResponse,
} from '../src/lib/llm-plan.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const plan = defaultPlan('prj_1')
check('默认计划 5 步', plan.steps.length === 5)
check(
  '顺序：关键帧 → 检查点 → 片段 → 检查点 → 快照',
  plan.steps.map((s) => s.skill ?? 'checkpoint').join(',') ===
    'keyframes.generate,checkpoint,clips.generate,checkpoint,project.snapshot',
)
check('初始状态 idle / cursor 0', plan.status === 'idle' && plan.cursor === 0)

check(
  '下一步：关键帧技能',
  (() => {
    const a = nextPlanAction(plan)
    return a.type === 'skill' && a.step.skill === 'keyframes.generate'
  })(),
)

check(
  '下一步：检查点',
  (() => {
    const a = nextPlanAction({ ...plan, cursor: 1 })
    return a.type === 'checkpoint' && a.step.id === 'review-keyframes'
  })(),
)

check('越界 → done', nextPlanAction({ ...plan, cursor: 5 }).type === 'done')

check(
  '进度：只统计 done',
  (() => {
    const p = {
      ...plan,
      results: [
        { index: 0, status: 'done' },
        { index: 1, status: 'waiting' },
      ],
    }
    const r = planProgress(p)
    return r.done === 1 && r.total === 5
  })(),
)

check(
  'resultAt 按 index 查找',
  (() => {
    const p = { ...plan, results: [{ index: 2, status: 'failed', error: 'x' }] }
    return resultAt(p, 2)?.status === 'failed' && resultAt(p, 0) === undefined
  })(),
)

/* ---------------- 编辑 ---------------- */
check(
  '新增：关键帧模板',
  (() => {
    const s = newPlanStep('keyframes')
    return s.kind === 'skill' && s.skill === 'keyframes.generate' && s.scope === 'missing' && !!s.id
  })(),
)
check(
  '新增：检查点无 skill',
  (() => {
    const s = newPlanStep('checkpoint')
    return s.kind === 'checkpoint' && s.skill === undefined
  })(),
)

const base = plan.steps
check(
  '上移交换相邻步骤',
  (() => {
    const moved = movePlanStep(base, 1, -1)
    return moved[0].id === 'review-keyframes' && moved[1].id === 'keyframes'
  })(),
)
check(
  '下移交换相邻步骤',
  (() => {
    const moved = movePlanStep(base, 0, 1)
    return moved[0].id === 'review-keyframes' && moved[1].id === 'keyframes'
  })(),
)
check(
  '越界移动原样返回',
  movePlanStep(base, 0, -1)[0].id === 'keyframes' && movePlanStep(base, 4, 1)[4].id === 'snapshot',
)

check('校验：空计划不合法', validatePlanSteps([]).includes('至少'))
check('校验：重复 id 不合法', validatePlanSteps([base[0], { ...base[0] }]).includes('重复'))
check('校验：标题为空不合法', validatePlanSteps([{ ...base[0], title: ' ' }]).includes('标题'))
check('校验：技能缺失不合法', validatePlanSteps([{ id: 'x', kind: 'skill', title: 'x' }]).includes('技能'))
check('校验：默认计划合法', validatePlanSteps(base) === '')

/* ---------------- C2：OpenAI 兼容 Chat 规划（纯逻辑） ---------------- */
check(
  'LLM 地址归一：去尾斜杠、补 https、拒绝非 http(s)',
  normalizeLlmBaseUrl(' https://api.openai.com/v1/// ') === 'https://api.openai.com/v1' &&
    normalizeLlmBaseUrl('api.openai.com/v1') === 'https://api.openai.com/v1' &&
    normalizeLlmBaseUrl('ftp://x/v1') === null &&
    llmChatCompletionsUrl('https://api.openai.com/v1/') === 'https://api.openai.com/v1/chat/completions',
)
check(
  'LLM 配置兜底：坏值回退默认、超时夹紧',
  parseLlmConfig('bad').baseUrl === DEFAULT_LLM_BASE_URL &&
    parseLlmConfig({ baseUrl: 'https://x/v1', model: ' m ', timeoutMs: 1 }).timeoutMs === 5_000 &&
    parseLlmConfig({ baseUrl: 'https://x/v1', model: 'm', timeoutMs: 9e9 }).timeoutMs === 180_000,
)
check(
  'LLM 请求：POST /chat/completions，默认不带 response_format，仅 apiKey 时拼 Bearer',
  (() => {
    const req = buildChatRequest({
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: '拆三镜' }],
    })
    const body = JSON.parse(req.body)
    return (
      req.url === 'https://api.openai.com/v1/chat/completions' &&
      !req.headers.authorization &&
      body.model === 'gpt-4o-mini' &&
      body.messages.length === 1 &&
      typeof body.temperature === 'number' &&
      body.response_format === undefined
    )
  })(),
)
check(
  'LLM 请求：apiKey 拼 Bearer，jsonMode 才带 response_format',
  (() => {
    const req = buildChatRequest({
      baseUrl: 'https://api.openai.com/v1',
      model: 'm',
      messages: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-check',
      jsonMode: true,
    })
    return (
      req.headers.authorization === 'Bearer sk-check' && JSON.parse(req.body).response_format?.type === 'json_object'
    )
  })(),
)
const llmProject = {
  id: 'p1',
  title: '雨夜归途',
  logline: '找回怀表',
  targetDurationSec: 30,
  aspect: '16:9',
  style: 'noir',
  status: 'storyboard',
  createdAt: 1,
  updatedAt: 1,
}
const llmPrompt = buildPlanPrompt({ project: llmProject, brief: '突出霓虹', shots: [] })
check(
  'LLM 提示词：中文要求严格 JSON schema（shots/title/durationSec/camera/action/prompt）',
  ['JSON', 'shots', 'title', 'durationSec', 'camera', 'action', 'prompt', '24'].every((k) =>
    llmPrompt.system.includes(k),
  ) &&
    llmPrompt.user.includes('雨夜归途') &&
    llmPrompt.user.includes('突出霓虹') &&
    !llmPrompt.system.includes('```'),
)
check(
  'LLM 响应：解析 choices[0].message.content',
  (() => {
    const r = parseChatCompletion({ choices: [{ message: { content: '  {"shots":[]}  ' } }], model: 'm' })
    return r.content === '{"shots":[]}' && r.model === 'm'
  })(),
)
check(
  'LLM 响应：容忍 ```json 代码块/前后说明并映射字段（忽略未知字段）',
  (() => {
    const text =
      '说明\n```json\n{"shots":[{"title":"开场","durationSec":5,"camera":"中景","action":"走入雨夜","prompt":"霓虹街道","negative":"模糊","junk":1}]}\n```\n结束'
    const d = parsePlanResponse(text)
    const s = d.shots[0]
    return (
      d.shots.length === 1 &&
      s.title === '开场' &&
      s.durationSec === 5 &&
      s.camera === '中景' &&
      s.action === '走入雨夜' &&
      s.prompt === '霓虹街道' &&
      s.negative === '模糊' &&
      !('junk' in s)
    )
  })(),
)
check(
  'LLM 响应：steps 别名 + planSteps 映射 PlanStep + 时长/数量上限',
  (() => {
    const many = Array.from({ length: MAX_LLM_PLAN_SHOTS + 3 }, (_, i) => ({ prompt: `p${i}`, durationSec: 999 }))
    const d = parsePlanResponse(
      JSON.stringify({
        steps: many,
        planSteps: [
          { title: '生成关键帧', kind: 'skill', skill: 'keyframes.generate', scope: 'missing' },
          { title: '检查点', kind: 'checkpoint' },
        ],
      }),
    )
    return (
      d.shots.length === MAX_LLM_PLAN_SHOTS &&
      d.truncated === true &&
      d.shots[0].durationSec === 60 &&
      d.steps.length === 2 &&
      d.steps[0].skill === 'keyframes.generate' &&
      d.steps[1].kind === 'checkpoint'
    )
  })(),
)
check(
  'LLM 响应：非法 JSON / 缺 shots / 全部无效均抛可读中文 LlmPlanError',
  ['不是 JSON', '{}', '{"shots":[{"title":"x"}]}'].every((t) => {
    try {
      parsePlanResponse(t)
      return false
    } catch (e) {
      return e instanceof LlmPlanError && e.code === 'parse' && e.message.length > 0
    }
  }),
)

summary()
