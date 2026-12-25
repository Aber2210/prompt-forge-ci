/**
 * 拼接计划断言：镜序、最新片段、缺失、concat 转义、脚本内容。
 *
 * 用法：npm run check:assembly
 */
import { buildAssemblyPlan, toConcatFile, toShellScript } from '../src/lib/assembly.ts'
import {
  buildUploadPlan,
  isValidJobId,
  newAssemblyJobId,
  normalizeOutputName,
  safeOutputFileName,
  toUploadMetaHeader,
} from '../src/lib/assembly-desktop.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const shots = [
  { id: 's1', projectId: 'p', order: 0, durationSec: 4 },
  { id: 's2', projectId: 'p', order: 1, durationSec: 5 },
  { id: 's3', projectId: 'p', order: 2, durationSec: 3 },
]
const assets = [
  { id: 'a1', projectId: 'p', shotId: 's1', kind: 'clip', uri: 'opfs:/1', createdAt: 1 },
  { id: 'a2', projectId: 'p', shotId: 's1', kind: 'clip', uri: 'opfs:/2', createdAt: 2 },
  { id: 'b1', projectId: 'p', shotId: 's2', kind: 'clip', uri: 'opfs:/3', createdAt: 1 },
  { id: 'k1', projectId: 'p', shotId: 's2', kind: 'keyframe', uri: 'opfs:/4', createdAt: 3 },
]
const paths = new Map([
  ['a1', 'assets/a1.mp4'],
  ['a2', 'assets/a2.mp4'],
  ['b1', 'assets/b1.mp4'],
  ['k1', 'assets/k1.png'],
])

const plan = buildAssemblyPlan(shots, assets, paths)
check('拼接：按镜头顺序', plan.clips.map((c) => c.index).join(',') === '1,2')
check('拼接：同镜取最新片段', plan.clips[0].path === 'assets/a2.mp4')
check(
  '拼接：关键帧不参与',
  plan.clips.every((c) => c.path.endsWith('.mp4')),
)
check('拼接：缺片段的镜头单列', plan.missing.length === 1 && plan.missing[0].shotId === 's3')
check('拼接：总时长只算可用片段', plan.totalSec === 9)

const concat = toConcatFile(plan)
check('concat：每行一个文件', concat.split('\n').filter(Boolean).length === 2)
check('concat：路径正确', concat.includes("file 'assets/a2.mp4'"))

const quotePlan = buildAssemblyPlan(
  [{ id: 's', projectId: 'p', order: 0, durationSec: 1 }],
  [{ id: 'x', projectId: 'p', shotId: 's', kind: 'clip', uri: 'opfs:/x', createdAt: 1 }],
  new Map([['x', "assets/a'b.mp4"]]),
)
check(
  'concat：单引号转义',
  toConcatFile(quotePlan).includes("file 'assets/a'\\''b.mp4'"),
  toConcatFile(quotePlan).trim(),
)

const script = toShellScript('final.mp4')
check('脚本：调用 ffmpeg concat', script.includes('ffmpeg') && script.includes('assembly/concat.txt'))
check('脚本：输出文件名', script.includes("'final.mp4'"))
check('脚本：先切到包根目录', script.includes('cd "$(dirname "$0")/.."'))
check('脚本：非法输出名被清理', toShellScript('a"\nb.mp4').includes("'ab.mp4'"))
check(
  '脚本：命令替换被清除',
  (() => {
    const evil = toShellScript('$(touch PWNED).mp4')
    const outLine =
      evil
        .split('\n')
        .reverse()
        .find((l) => l.trim().startsWith("'")) || ''
    return (
      !!outLine && !outLine.includes('$(') && !outLine.includes('`') && !outLine.includes(';') && !outLine.includes('&')
    )
  })(),
)

/* ---------- 桌面端 ffmpeg 拼接纯逻辑（C2 Phase 3） ---------- */
const jobId = newAssemblyJobId()
check('桌面拼接：job id 匹配合法字符集与长度', isValidJobId(jobId) && /^[a-z0-9-]{8,40}$/.test(jobId), jobId)
check('桌面拼接：非法 job id 被拒绝', !isValidJobId('../evil') && !isValidJobId('SHORT'))
check('桌面拼接：输出名归一为 .mp4', safeOutputFileName('final') === 'final.mp4')
check(
  '桌面拼接：非法输出名清洗为单段安全文件名',
  (() => {
    const out = safeOutputFileName('../evil name$.mp4')
    return /^[A-Za-z0-9._-]+\.mp4$/i.test(out) && !out.includes('/') && !out.includes(' ')
  })(),
  safeOutputFileName('../evil name$.mp4'),
)
check('桌面拼接：路径穿越输出名严格校验拒绝', normalizeOutputName('../evil.mp4') === null)

const uploadPlan = buildUploadPlan(
  [
    { id: 's1', order: 0, durationSec: 4 },
    { id: 's2', order: 1, durationSec: 5 },
    { id: 's3', order: 2, durationSec: 3 },
  ],
  [
    { id: 'a1', shotId: 's1', kind: 'clip', uri: 'opfs:/a1', createdAt: 1 },
    { id: 'a2', shotId: 's1', kind: 'clip', uri: 'opfs:/a2', createdAt: 2 },
    { id: 'b1', shotId: 's2', kind: 'clip', uri: 'https://ext/b1', createdAt: 3 },
    { id: 'c1', shotId: 's3', kind: 'clip', uri: 'opfs:/c1', createdAt: 1 },
  ],
  new Set(['a1', 'a2', 'c1']),
)
check('桌面拼接：上传计划按镜序取最新片段', uploadPlan.clips.map((c) => c.assetId).join(',') === 'a2,c1')
check(
  '桌面拼接：上传文件名按镜头位置零填充排序',
  uploadPlan.clips.map((c) => c.name).join(',') === 'shot-001.mp4,shot-003.mp4',
)
check(
  '桌面拼接：外部/不可读片段计入 missing（由调用方过滤）',
  uploadPlan.missing.length === 1 && uploadPlan.missing[0].shotId === 's2',
)
check('桌面拼接：无片段时 total 为 0', buildUploadPlan([], [], []).total === 0)

const metaHeader = toUploadMetaHeader({ job: 'asm-abc12345', name: 'shot-001.mp4' })
check(
  '桌面拼接：元数据头为 base64(JSON({job,name}))',
  JSON.stringify(JSON.parse(Buffer.from(metaHeader, 'base64').toString('utf8'))) ===
    JSON.stringify({ job: 'asm-abc12345', name: 'shot-001.mp4' }),
  metaHeader,
)

summary()
