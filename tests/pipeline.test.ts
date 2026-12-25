import { describe, expect, it } from 'vitest'
import { MAX_SHOTS, MAX_STEPS, MAX_TOOLS, parsePipeline, pipelineText, totalShotSeconds } from '../src/lib/pipeline.ts'
import type { AgentPipeline, VideoPipeline } from '../src/lib/types.ts'

describe('pipeline 工作流解析与归一化', () => {
  it('非对象输入 / 类型不匹配返回 undefined', () => {
    expect(parsePipeline(undefined, 'video')).toBeUndefined()
    expect(parsePipeline(null, 'video')).toBeUndefined()
    expect(parsePipeline('x', 'video')).toBeUndefined()
    expect(parsePipeline(42, 'agent')).toBeUndefined()
    expect(parsePipeline([], 'video')).toBeUndefined()
    expect(parsePipeline({ kind: 'agent' }, 'video')).toBeUndefined()
    expect(parsePipeline({ kind: 'video' }, 'agent')).toBeUndefined()
    expect(parsePipeline({ kind: 'video' }, 'text')).toBeUndefined()
    expect(parsePipeline({ kind: 'agent' }, 'image')).toBeUndefined()
    expect(parsePipeline({ shots: [] }, 'structured')).toBeUndefined()
  })

  describe('video 工作流', () => {
    it('合法结构：字段归一化、非法分镜丢弃、默认值与截断', () => {
      const p = parsePipeline(
        {
          kind: 'video',
          logline: '甲'.repeat(2005),
          style: '霓虹',
          aspect: '9:16',
          targetDurationSec: 30,
          shots: [
            {
              id: '  s1  ',
              durationSec: 10,
              camera: '中景',
              action: '推近',
              dialogue: '你好',
              prompt: '高清',
              negative: '模糊',
              status: 'approved',
            },
            { id: '   ', action: '只有动作', status: 'keyframe' },
            { prompt: '只有提示词', status: 'clip' },
            { action: '', prompt: '', status: 'approved' },
            null,
            'bad',
            ['array'],
            { durationSec: -5, action: '下限', status: 'unknown' },
            { durationSec: 999, prompt: '上限', status: 'draft' },
            { durationSec: '30', camera: 123, dialogue: 456, negative: {}, action: '非法类型' },
          ],
        },
        'video',
      ) as VideoPipeline

      expect(p.kind).toBe('video')
      expect(p.logline).toHaveLength(2000)
      expect(p.style).toBe('霓虹')
      expect(p.aspect).toBe('9:16')
      expect(p.targetDurationSec).toBe(30)
      expect(p.shots).toHaveLength(6)

      const [s1, s2, s3, s4, s5, s6] = p.shots
      expect(s1).toEqual({
        id: 's1',
        durationSec: 10,
        camera: '中景',
        action: '推近',
        dialogue: '你好',
        prompt: '高清',
        negative: '模糊',
        status: 'approved',
      })
      expect(s2).toMatchObject({
        id: 'shot_2',
        durationSec: 5,
        camera: '',
        action: '只有动作',
        prompt: '',
        status: 'keyframe',
      })
      expect(s2.dialogue).toBeUndefined()
      expect(s2.negative).toBeUndefined()
      expect(s3).toMatchObject({ id: 'shot_3', durationSec: 5, action: '', prompt: '只有提示词', status: 'clip' })
      expect(s4).toMatchObject({ id: 'shot_4', durationSec: 1, action: '下限', status: 'draft' })
      expect(s5).toMatchObject({ id: 'shot_5', durationSec: 120, prompt: '上限', status: 'draft' })
      expect(s6).toMatchObject({ id: 'shot_6', durationSec: 5, camera: '', action: '非法类型' })
      expect(s6.dialogue).toBeUndefined()
      expect(s6.negative).toBeUndefined()
    })

    it('缺省值：无分镜默认时长 60、画幅 16:9、时长钳制与目标时长默认回退', () => {
      const empty = parsePipeline({}, 'video') as VideoPipeline
      expect(empty).toEqual({ kind: 'video', logline: '', targetDurationSec: 60, aspect: '16:9', style: '', shots: [] })
      expect('anchors' in empty).toBe(false)
      expect('assembly' in empty).toBe(false)

      const sum = parsePipeline(
        {
          shots: [
            { action: 'a', durationSec: 5 },
            { action: 'b', durationSec: 7 },
          ],
        },
        'video',
      ) as VideoPipeline
      expect(sum.targetDurationSec).toBe(12)
      expect(totalShotSeconds(sum)).toBe(12)
      expect(totalShotSeconds({ shots: [] })).toBe(0)

      expect((parsePipeline({ targetDurationSec: 0 }, 'video') as VideoPipeline).targetDurationSec).toBe(1)
      expect((parsePipeline({ targetDurationSec: 99999 }, 'video') as VideoPipeline).targetDurationSec).toBe(3600)
      const nonNumberTarget = parsePipeline(
        { targetDurationSec: '90', shots: [{ action: 'a', durationSec: 5 }] },
        'video',
      ) as VideoPipeline
      expect(nonNumberTarget.targetDurationSec).toBe(5)
      expect((parsePipeline({ aspect: 16 }, 'video') as VideoPipeline).aspect).toBe('16:9')
      expect((parsePipeline({ style: '风'.repeat(1005) }, 'video') as VideoPipeline).style).toHaveLength(1000)
      expect((parsePipeline({ logline: 123 }, 'video') as VideoPipeline).logline).toBe('')
    })

    it('分镜上限 MAX_SHOTS，ID 与字段长度截断', () => {
      const many = Array.from({ length: MAX_SHOTS + 5 }, (_, i) => ({ action: `动作${i}` }))
      const p = parsePipeline({ shots: many }, 'video') as VideoPipeline
      expect(p.shots).toHaveLength(MAX_SHOTS)
      expect(p.shots[0].id).toBe('shot_1')
      expect(p.shots[MAX_SHOTS - 1].action).toBe(`动作${MAX_SHOTS - 1}`)

      const p2 = parsePipeline(
        {
          shots: [
            {
              id: 'x'.repeat(205),
              action: '动'.repeat(20_005),
              camera: '机'.repeat(505),
              dialogue: '白'.repeat(5005),
              prompt: '词'.repeat(20_005),
              negative: '负'.repeat(5005),
            },
          ],
        },
        'video',
      ) as VideoPipeline
      const shot = p2.shots[0]
      expect(shot.id).toHaveLength(200)
      expect(shot.action).toHaveLength(20_000)
      expect(shot.camera).toHaveLength(500)
      expect(shot.dialogue).toHaveLength(5000)
      expect(shot.prompt).toHaveLength(20_000)
      expect(shot.negative).toHaveLength(5000)
    })

    it('anchors 与 assembly 仅接受对象并归一化字段', () => {
      const p = parsePipeline(
        {
          anchors: { characters: '主角', scenes: 7, style: '冷色', extra: 'x' },
          assembly: {
            order: ['s1', 3, null, 's2', 'z'.repeat(205)],
            transitions: '硬切',
            music: 9,
            subtitles: '双语',
          },
          shots: [{ action: 'a' }],
        },
        'video',
      ) as VideoPipeline
      expect(p.anchors).toEqual({ characters: '主角', scenes: undefined, style: '冷色' })
      expect(p.assembly?.order).toEqual(['s1', 's2', 'z'.repeat(200)])
      expect(p.assembly?.transitions).toBe('硬切')
      expect(p.assembly?.music).toBeUndefined()
      expect(p.assembly?.subtitles).toBe('双语')

      const noExtras = parsePipeline({ anchors: ['a'], assembly: 'bad' }, 'video') as VideoPipeline
      expect('anchors' in noExtras).toBe(false)
      expect('assembly' in noExtras).toBe(false)
      const noExtras2 = parsePipeline({ anchors: null, assembly: [] }, 'video') as VideoPipeline
      expect('anchors' in noExtras2).toBe(false)
      expect('assembly' in noExtras2).toBe(false)

      const badOrder = parsePipeline({ assembly: { order: 's1' } }, 'video') as VideoPipeline
      expect(badOrder.assembly?.order).toBeUndefined()
      expect(badOrder.assembly?.transitions).toBeUndefined()
      expect(badOrder.assembly?.music).toBeUndefined()
      expect(badOrder.assembly?.subtitles).toBeUndefined()
    })
  })

  describe('agent 工作流', () => {
    it('工具去空白、去重、截断并限制上限', () => {
      const p = parsePipeline(
        {
          kind: 'agent',
          role: '助手',
          objective: '完成任务',
          guardrails: '不得泄露',
          tools: [
            ' read ',
            'read',
            'write',
            '',
            '  ',
            1,
            null,
            'x'.repeat(205),
            ...Array.from({ length: MAX_TOOLS + 10 }, (_, i) => `tool_${i}`),
          ],
        },
        'agent',
      ) as AgentPipeline

      expect(p.kind).toBe('agent')
      expect(p.role).toBe('助手')
      expect(p.objective).toBe('完成任务')
      expect(p.guardrails).toBe('不得泄露')
      expect(p.tools).toHaveLength(MAX_TOOLS)
      expect(p.tools[0]).toBe('read')
      expect(p.tools[1]).toBe('write')
      expect(p.tools[2]).toBe('x'.repeat(200))
      expect(p.tools).not.toContain('')
      expect(new Set(p.tools).size).toBe(p.tools.length)
    })

    it('步骤归一化：默认名、检查点严格布尔、上限与默认值', () => {
      const p = parsePipeline(
        {
          kind: 'agent',
          steps: [
            { id: ' st_1 ', name: ' 收集信息 ', instruction: '读文件', checkpoint: true },
            { name: '', instruction: '无名字步骤' },
            { name: '只有名字' },
            { name: '', instruction: '' },
            null,
            'bad',
            ['array'],
            { instruction: '强转检查点', checkpoint: 'true' },
            { name: '数值检查点', checkpoint: 1 },
          ],
        },
        'agent',
      ) as AgentPipeline

      expect(p.role).toBe('')
      expect(p.objective).toBe('')
      expect(p.tools).toEqual([])
      expect(p.guardrails).toBeUndefined()
      expect(p.steps).toHaveLength(5)
      // name 仅做类型/长度归一化，不额外 trim（保留原文本）
      expect(p.steps[0]).toEqual({ id: 'st_1', name: ' 收集信息 ', instruction: '读文件', checkpoint: true })
      expect(p.steps[1]).toEqual({ id: 'step_2', name: '步骤 2', instruction: '无名字步骤', checkpoint: false })
      expect(p.steps[2]).toEqual({ id: 'step_3', name: '只有名字', instruction: '', checkpoint: false })
      expect(p.steps[3]).toEqual({ id: 'step_4', name: '步骤 4', instruction: '强转检查点', checkpoint: false })
      expect(p.steps[4]).toEqual({ id: 'step_5', name: '数值检查点', instruction: '', checkpoint: false })

      const capped = parsePipeline(
        {
          kind: 'agent',
          steps: Array.from({ length: MAX_STEPS + 5 }, (_, i) => ({ name: `步骤名${i}`, instruction: `做${i}` })),
        },
        'agent',
      ) as AgentPipeline
      expect(capped.steps).toHaveLength(MAX_STEPS)

      const nonString = parsePipeline(
        { role: 123, objective: {}, guardrails: 42, tools: 'read', steps: 'nope' },
        'agent',
      ) as AgentPipeline
      expect(nonString.role).toBe('')
      expect(nonString.objective).toBe('')
      expect(nonString.guardrails).toBeUndefined()
      expect(nonString.tools).toEqual([])
      expect(nonString.steps).toEqual([])

      const longFields = parsePipeline(
        {
          role: '角'.repeat(2005),
          objective: '目'.repeat(20_005),
          steps: [{ id: 'i'.repeat(205), instruction: '做'.repeat(20_005), name: '名'.repeat(505) }],
        },
        'agent',
      ) as AgentPipeline
      expect(longFields.role).toHaveLength(2000)
      expect(longFields.objective).toHaveLength(20_000)
      expect(longFields.steps[0].id).toHaveLength(200)
      expect(longFields.steps[0].name).toHaveLength(500)
      expect(longFields.steps[0].instruction).toHaveLength(20_000)
    })

    it('带 kind 的显式 agent 与无 kind 均能解析', () => {
      const explicit = parsePipeline({ kind: 'agent', role: 'r' }, 'agent') as AgentPipeline
      expect(explicit.kind).toBe('agent')
      const implicit = parsePipeline({ role: 'r' }, 'agent') as AgentPipeline
      expect(implicit.kind).toBe('agent')
      const videoImplicit = parsePipeline({ logline: 'l' }, 'video') as VideoPipeline
      expect(videoImplicit.kind).toBe('video')
    })
  })

  describe('pipelineText', () => {
    it('undefined 返回空串', () => {
      expect(pipelineText(undefined)).toBe('')
    })

    it('视频工作流检索文本包含分镜与装配字段', () => {
      const p = parsePipeline(
        {
          kind: 'video',
          logline: '一句话',
          style: '赛博',
          anchors: { characters: '主角', scenes: '雨夜' },
          shots: [
            {
              id: 's1',
              camera: '中景',
              action: '推近',
              dialogue: '台词',
              prompt: '提示',
              negative: '模糊',
              durationSec: 5,
            },
            { id: 's2', action: '远景', durationSec: 7 },
          ],
          assembly: { transitions: '硬切', music: '钢琴', subtitles: '中文' },
        },
        'video',
      )!

      expect(pipelineText(p)).toBe(
        ['一句话', '赛博', '主角', '雨夜', '中景 推近 台词 提示 模糊', ' 远景   ', '硬切', '钢琴', '中文'].join('\n'),
      )
    })

    it('视频工作流缺少可选字段时用空串占位', () => {
      const p = parsePipeline({ kind: 'video', shots: [{ action: '动作', durationSec: 5 }] }, 'video')!
      expect(pipelineText(p)).toBe(['', '', '', '', ' 动作   ', '', '', ''].join('\n'))
    })

    it('智能体工作流检索文本包含角色、目标、工具、护栏与步骤', () => {
      const p = parsePipeline(
        {
          kind: 'agent',
          role: '研究员',
          objective: '写报告',
          tools: ['search', 'read'],
          guardrails: '引用来源',
          steps: [
            { name: '检索', instruction: '查资料' },
            { name: '撰写', instruction: '写正文' },
          ],
        },
        'agent',
      )!

      expect(pipelineText(p)).toBe(
        ['研究员', '写报告', 'search read', '引用来源', '检索 查资料', '撰写 写正文'].join('\n'),
      )
    })
  })
})
