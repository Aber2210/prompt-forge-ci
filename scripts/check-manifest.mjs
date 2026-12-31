/**
 * 项目 manifest 导出断言（纯逻辑，不开浏览器）。
 *
 * 覆盖：镜头排序/资产归组、缺口提示、时长超限提示、CSV 形状与公式注入防御、文件名清洗。
 *
 * 用法：npm run check:manifest
 */
import { buildProjectManifest, manifestToCsv, manifestFileName } from '../src/lib/manifest.ts'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()

const project = {
  id: 'prj_1',
  title: '雨夜 / 归途',
  logline: '归途',
  targetDurationSec: 10,
  aspect: '16:9',
  style: 'noir',
  status: 'storyboard',
  createdAt: 1,
  updatedAt: 2,
}
const shots = [
  {
    id: 's1',
    projectId: 'prj_1',
    order: 0,
    durationSec: 5,
    camera: '中景',
    action: '=cmd',
    prompt: 'rain',
    negative: 'blur',
    status: 'clip',
    promptId: 'pm_1',
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 's2',
    projectId: 'prj_1',
    order: 1,
    durationSec: 8,
    camera: '近景',
    action: '门',
    prompt: 'door',
    status: 'draft',
    createdAt: 1,
    updatedAt: 1,
  },
]
const assets = [
  {
    id: 'a1',
    projectId: 'prj_1',
    shotId: 's1',
    kind: 'keyframe',
    uri: 'opfs:/assets/prj_1/a1.png',
    mime: 'image/png',
    createdAt: 1,
    meta: { name: 'a1.png' },
  },
  { id: 'a2', projectId: 'prj_1', kind: 'audio', uri: 'https://x/music.mp3', createdAt: 1 },
]

const m = buildProjectManifest(project, shots, assets, new Map([['pm_1', '提示词甲']]))
check('manifest：镜头按 order 排序并编号', m.shots[0].index === 1 && m.shots[1].index === 2)
check('manifest：资产按镜头归组', m.shots[0].assets.length === 1 && m.shots[0].assets[0].kind === 'keyframe')
check('manifest：资产带 id（导出包重写路径用）', m.shots[0].assets[0].id === 'a1')
check('manifest：项目级资产单列', m.assets.length === 1 && m.assets[0].kind === 'audio')
check(
  'manifest：片段缺失给出提示',
  m.warnings.some((w) => w.includes('镜头 #1') && w.includes('没有片段资产')),
  JSON.stringify(m.warnings),
)
check(
  'manifest：总时长超目标给出提示',
  m.warnings.some((w) => w.includes('超过目标')),
  JSON.stringify(m.warnings),
)
check('manifest：引用提示词可回溯', m.shots[0].promptRef === '提示词甲')
check('manifest：格式与版本', m.format === 'prompt-forge-project' && m.version === 1)

const csv = manifestToCsv(m)
check('CSV：引用标题入列', csv.includes('提示词甲'))
const lines = csv.split('\n')
check(
  'CSV：带 UTF-8 BOM 的表头 + 两行',
  lines.length === 3 && lines[0].startsWith('\uFEFF镜号,时长(秒)'),
  lines[0]?.slice(0, 20),
)
check('CSV：公式注入防御', csv.includes(`'=cmd`), csv.slice(0, 60))
check('CSV：资产 uri 入列', lines[1].includes('opfs:/assets/prj_1/a1.png'))

check('文件名：去掉路径与空格', manifestFileName(project, 'json').startsWith('雨夜-归途-manifest-'))
check('文件名：扩展名正确', manifestFileName(project, 'csv').endsWith('.csv'))

summary()
