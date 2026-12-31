/**
 * 跨平台发布工作流与发布契约静态校验（N103 更新：quality-gate/rust-gate 前置门禁、tag 版本一致、
 * 草稿构建 + latest.json 先验后原子公开、公开分发仓 endpoint 对齐、密钥零回显、文档同步）。
 * 自动纳入 npm run check（脚本数保持 50，不触发真实发布/网络请求）。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import yaml from 'js-yaml'

import { createChecker } from './_harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const abs = (rel) => path.join(ROOT, rel)
const readOrEmpty = (rel) => (existsSync(abs(rel)) ? readFileSync(abs(rel), 'utf-8') : '')

const { check, summary } = createChecker()
console.log('\n跨平台发布契约静态校验（N103 门禁版）\n')

const releaseRaw = readOrEmpty('.github/workflows/release.yml')
let doc = null
let parseError = ''
try {
  doc = yaml.load(releaseRaw)
} catch (e) {
  parseError = e instanceof Error ? e.message : String(e)
}

check(
  '.github/workflows/release.yml 存在且可被 js-yaml 解析为映射',
  !!doc && typeof doc === 'object' && !Array.isArray(doc) && !parseError,
  parseError,
)

const on = doc?.on ?? doc?.['on'] ?? doc?.[true] ?? {}
const jobs = doc?.jobs && typeof doc.jobs === 'object' ? doc.jobs : {}
const job = jobs['release-tauri']
const steps = Array.isArray(job?.steps) ? job.steps : []
const strategy = job?.strategy ?? {}
const matrix = Array.isArray(strategy.matrix?.include) ? strategy.matrix.include : []
const isStr = (v) => typeof v === 'string'
const has = (s, sub) => isStr(s) && s.includes(sub)
const asList = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v])

const TAG_INPUT = on?.workflow_dispatch?.inputs?.tag
const PLAT_INPUT = on?.workflow_dispatch?.inputs?.platforms
check(
  'name: Release，v* tag push + workflow_dispatch.inputs.tag/platforms，permissions.contents: write',
  doc?.name === 'Release' &&
    Array.isArray(on?.push?.tags) &&
    on.push.tags.includes('v*') &&
    !!TAG_INPUT &&
    TAG_INPUT.type === 'string' &&
    doc?.permissions?.contents === 'write',
)
check(
  'platforms 默认 windows-linux（无 Apple 证书时默认只发 Windows+Linux），可选 all/windows/linux/macos/windows-linux',
  PLAT_INPUT?.default === 'windows-linux' &&
    Array.isArray(PLAT_INPUT?.options) &&
    ['windows-linux', 'all', 'windows', 'linux', 'macos'].every((x) => PLAT_INPUT.options.includes(x)),
)

check(
  'jobs 恰为 quality-gate / rust-gate / release-tauri / publish-release 四个（前置门禁 + 草稿构建 + 原子发布）',
  JSON.stringify(Object.keys(jobs).sort()) ===
    JSON.stringify(['publish-release', 'quality-gate', 'release-tauri', 'rust-gate'].sort()),
  `jobs=[${Object.keys(jobs).join(', ')}]`,
)

// ---------- quality-gate / rust-gate ----------
const qJob = jobs['quality-gate'] ?? {}
const qSteps = Array.isArray(qJob.steps) ? qJob.steps : []
const qRun = qSteps.map((s) => (isStr(s?.run) ? s.run : '')).join('\n')
const tagStep = qSteps.find((s) => s?.id === 'tag')
const tagRun = isStr(tagStep?.run) ? tagStep.run : ''
check(
  'quality-gate：ubuntu-latest、输出 tag 供下游使用、覆盖 typecheck/lint/format/check/test/coverage/smoke:comfyui/build',
  qJob['runs-on'] === 'ubuntu-latest' &&
    has(qJob.outputs?.tag, 'steps.tag.outputs.tag') &&
    qRun.includes('npm run typecheck') &&
    qRun.includes('npm run lint') &&
    qRun.includes('npm run format:check') &&
    qRun.includes('npm run check') &&
    /(test:coverage|vitest run)/.test(qRun) &&
    qRun.includes('smoke:comfyui') &&
    qRun.includes('npm run build'),
)
check(
  'tag 门禁：手动必填 + v 前缀 + 与 package.json version 比对不一致即 exit 1（QA-02）',
  tagStep?.shell === 'bash' &&
    tagStep?.env?.REQUESTED_TAG === '${{ inputs.tag }}' &&
    has(tagStep?.env?.PUSH_TAG, "github.event_name == 'push'") &&
    has(tagStep?.env?.PUSH_TAG, 'github.ref_name') &&
    tagRun.includes('package.json') &&
    tagRun.includes('version') &&
    tagRun.includes('::error::') &&
    tagRun.includes('exit 1') &&
    tagRun.includes('v*') &&
    tagRun.includes('tag=$TAG') &&
    tagRun.includes('GITHUB_OUTPUT'),
)

const rJob = jobs['rust-gate'] ?? {}
const rSteps = Array.isArray(rJob.steps) ? rJob.steps : []
const rRun = rSteps.map((s) => (isStr(s?.run) ? s.run : '')).join('\n')
const rustTestStep = rSteps.find((s) => s?.name === 'Rust unit tests')
check(
  'rust-gate：windows-latest、fmt/clippy、choco 安装 ffmpeg 并 PF_REQUIRE_REAL_FFMPEG=1 cargo test',
  rJob['runs-on'] === 'windows-latest' &&
    rRun.includes('cargo fmt --check') &&
    rRun.includes('cargo clippy') &&
    rRun.includes('choco install ffmpeg') &&
    rRun.includes('cargo test --locked') &&
    String(rustTestStep?.env?.PF_REQUIRE_REAL_FFMPEG) === '1',
)

// ---------- release-tauri ----------
check(
  'release-tauri needs [quality-gate, rust-gate]，job 级 if 只判 needs.result 且不引用 matrix（避免 GitHub job-if 求值无 matrix 上下文启动失败）',
  asList(job?.needs).includes('quality-gate') &&
    asList(job?.needs).includes('rust-gate') &&
    has(job?.if, 'needs.quality-gate.result') &&
    has(job?.if, 'needs.rust-gate.result') &&
    !has(job?.if, 'matrix') &&
    has(job?.if, "result == 'success'") &&
    Object.values(jobs).every((j) => !has(j?.if, 'matrix')),
)
check(
  'release-tauri 每个 step 的 if 都带 windows-linux/matrix.target 平台过滤（未选平台秒级跳过全部步骤且不跑构建）',
  steps.length > 5 && steps.every((s) => has(s?.if, 'windows-linux') && has(s?.if, 'matrix.target')),
)
check(
  'strategy：fail-fast: false、max-parallel: 1（串行避免 latest.json 合并竞态）、timeout-minutes: 90',
  strategy['fail-fast'] === false && strategy['max-parallel'] === 1 && job?.['timeout-minutes'] === 90,
)

const byTarget = (target) => matrix.find((m) => m?.rust_targets === target)
const winEntry = byTarget('x86_64-pc-windows-msvc')
const macX64 = byTarget('x86_64-apple-darwin')
const macArm64 = byTarget('aarch64-apple-darwin')
const linuxEntry = byTarget('x86_64-unknown-linux-gnu')
check(
  'matrix：4 个平台行齐全且 rust_targets/plain_binary/args 合法、不使用 macos-latest',
  matrix.length === 4 &&
    matrix.every(
      (m) =>
        isStr(m?.name) &&
        m.name.length > 0 &&
        isStr(m?.platform) &&
        isStr(m?.rust_targets) &&
        m.rust_targets.trim().length > 0 &&
        typeof m?.plain_binary === 'boolean' &&
        isStr(m?.args),
    ) &&
    matrix.every((m) => m.platform !== 'macos-latest') &&
    !!winEntry &&
    !!macX64 &&
    !!macArm64 &&
    !!linuxEntry,
)
const PNG_ICONS = ['icons/32x32.png', 'icons/128x128.png', 'icons/128x128@2x.png', 'icons/icon.png']
const parseConfigArg = (args) => {
  const m = String(args ?? '').match(/--config\s+(\{.*\})\s*$/)
  if (!m) return null
  try {
    return JSON.parse(m[1])
  } catch {
    return null
  }
}
const macIconOverrideOk = (entry) => {
  const cfg = parseConfigArg(entry?.args)
  return !!cfg && JSON.stringify(cfg.bundle?.icon) === JSON.stringify(PNG_ICONS) && !has(entry.args, 'icon.ico')
}
check(
  'Windows/macOS x64/arm64/Linux 四个 matrix 参数（bundles、target、PNG icon 覆盖、plain_binary）保持正确',
  winEntry?.platform === 'windows-latest' &&
    winEntry?.plain_binary === true &&
    has(winEntry?.args, '--bundles nsis') &&
    !has(winEntry?.args, '--target') &&
    macX64?.platform === 'macos-15-intel' &&
    macX64?.plain_binary === false &&
    has(macX64?.args, '--target x86_64-apple-darwin') &&
    has(macX64?.args, '--bundles app,dmg') &&
    macIconOverrideOk(macX64) &&
    macArm64?.platform === 'macos-15' &&
    macArm64?.plain_binary === false &&
    has(macArm64?.args, '--target aarch64-apple-darwin') &&
    has(macArm64?.args, '--bundles app,dmg') &&
    macIconOverrideOk(macArm64) &&
    linuxEntry?.platform === 'ubuntu-22.04' &&
    linuxEntry?.plain_binary === false &&
    has(linuxEntry?.args, '--bundles appimage,deb'),
)

const checkout = steps.find((s) => typeof s?.uses === 'string' && s.uses.startsWith('actions/checkout@'))
const setupNode = steps.find((s) => typeof s?.uses === 'string' && s.uses.startsWith('actions/setup-node@'))
const rustToolchain = steps.find((s) => typeof s?.uses === 'string' && s.uses.startsWith('dtolnay/rust-toolchain@'))
const rustCache = steps.find((s) => typeof s?.uses === 'string' && s.uses.startsWith('Swatinem/rust-cache@'))
check(
  '构建基础步骤齐全：checkout(ref)、setup-node 22+cache、npm ci、rust-toolchain targets、rust-cache(src-tauri)',
  !!checkout &&
    checkout?.with?.ref === '${{ inputs.tag || github.ref }}' &&
    Number(setupNode?.with?.['node-version']) === 22 &&
    setupNode?.with?.cache === 'npm' &&
    steps.some((s) => isStr(s?.run) && /\bnpm ci\b/.test(s.run)) &&
    rustToolchain?.with?.targets === '${{ matrix.rust_targets }}' &&
    String(rustCache?.with?.workspaces ?? '').includes('src-tauri'),
)
const linuxDeps = steps.find((s) => s?.name === 'Install Linux Tauri dependencies')
const LINUX_PACKAGES = [
  'libwebkit2gtk-4.1-dev',
  'libgtk-3-dev',
  'libayatana-appindicator3-dev',
  'librsvg2-dev',
  'patchelf',
  'libssl-dev',
  'libsoup-3.0-dev',
  'xdg-utils',
  'libfuse2',
  'file',
]
check(
  'Linux 依赖步骤仅在 runner.os == Linux 运行且安装 AppImage/Tauri 全部依赖',
  typeof linuxDeps?.['if'] === 'string' &&
    linuxDeps['if'].includes("runner.os == 'Linux'") &&
    has(linuxDeps?.run, 'sudo apt-get update') &&
    has(linuxDeps?.run, 'sudo apt-get install -y') &&
    LINUX_PACKAGES.every((p) => has(linuxDeps?.run, p)),
)
const tauriActionIdx = steps.findIndex((s) => isStr(s?.uses) && s.uses.startsWith('tauri-apps/tauri-action@'))
const cleanupIdx = steps.findIndex((s) => s?.name === 'Cleanup Windows Authenticode certificate')
const portableSignStep = steps.find((s) => s?.name === 'Sign and upload signed portable Windows exe')
const portableSignIdx = steps.indexOf(portableSignStep)
const pSignRun = isStr(portableSignStep?.run) ? portableSignStep.run : ''
check(
  '便携裸 exe 显式签名上传且位于 tauri-action 后/证书清理前，Linux AppImage 开启 APPIMAGE_EXTRACT_AND_RUN 防 FUSE 失败',
  !!portableSignStep &&
    portableSignStep.shell === 'pwsh' &&
    portableSignIdx > tauriActionIdx &&
    cleanupIdx > portableSignIdx &&
    has(portableSignStep.if, 'matrix.plain_binary') &&
    has(portableSignStep.if, 'windows-linux') &&
    portableSignStep.env?.GH_TOKEN === '${{ secrets.GITHUB_TOKEN }}' &&
    portableSignStep.env?.TAG === '${{ needs.quality-gate.outputs.tag }}' &&
    pSignRun.includes('/sha1') &&
    pSignRun.includes('Get-AuthenticodeSignature') &&
    pSignRun.includes('HashMismatch') &&
    pSignRun.includes('gh release upload') &&
    pSignRun.includes('--clobber') &&
    String(job.env?.APPIMAGE_EXTRACT_AND_RUN) === '1',
)

const SECRET_NAMES = [
  'TAURI_SIGNING_PRIVATE_KEY',
  'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
  'APPLE_CERTIFICATE',
  'APPLE_CERTIFICATE_PASSWORD',
  'APPLE_SIGNING_IDENTITY',
  'APPLE_ID',
  'APPLE_PASSWORD',
  'APPLE_TEAM_ID',
]
const secretExpr = (name) => '${{ secrets.' + name + ' }}'
const gateStep = steps.find((s) => s?.name === 'Verify release signing secrets')
const gateRun = isStr(gateStep?.run) ? gateStep.run : ''
check(
  '密钥门控 env 覆盖 updater 私钥/密码、Apple 6 项与 Windows PFX/密码（均为 secrets 表达式）',
  !!gateStep &&
    SECRET_NAMES.every((n) => gateStep.env?.[n] === secretExpr(n)) &&
    gateStep.env?.WINDOWS_CERTIFICATE_PFX_BASE64 === secretExpr('WINDOWS_CERTIFICATE_PFX_BASE64') &&
    gateStep.env?.WINDOWS_CERTIFICATE_PASSWORD === secretExpr('WINDOWS_CERTIFICATE_PASSWORD'),
)
check(
  '密钥门控逻辑：所有平台查 updater key，Windows 查 PFX/密码，macOS 查 6 项 Apple secrets，缺失 exit 1',
  isStr(gateRun) &&
    !gateRun.includes('set -x') &&
    gateRun.includes('TAURI_SIGNING_PRIVATE_KEY') &&
    gateRun.includes('WINDOWS_CERTIFICATE_PFX_BASE64') &&
    gateRun.includes('WINDOWS_CERTIFICATE_PASSWORD') &&
    gateRun.includes('APPLE_CERTIFICATE') &&
    gateRun.includes('RUNNER_OS') &&
    gateRun.includes('Windows') &&
    gateRun.includes('macOS') &&
    gateRun.includes('::error::') &&
    gateRun.includes('exit 1') &&
    gateRun.includes('missing'),
)

const winSignStep = steps.find((s) => s?.id === 'win-sign')
check(
  'Windows PFX 导入与 certificateThumbprint/sha256/时间戳配置步骤存在',
  !!winSignStep &&
    has(winSignStep.run, 'Import-PfxCertificate') &&
    has(winSignStep.run, 'certificateThumbprint') &&
    has(winSignStep.run, 'sha256'),
)

const tauriAction = steps.find((s) => isStr(s?.uses) && s.uses.startsWith('tauri-apps/tauri-action@'))
const actionEnv = tauriAction?.env ?? {}
check(
  'tauri-action：env 传密钥、tagName 绑定、releaseDraft: true 且 includeUpdaterJson: false（latest.json 统一由 publish-release 生成避免竞态）',
  !!tauriAction &&
    /^tauri-apps\/tauri-action@v\d+$/.test(tauriAction.uses) &&
    actionEnv.GITHUB_TOKEN === '${{ secrets.GITHUB_TOKEN }}' &&
    SECRET_NAMES.every((n) => actionEnv[n] === secretExpr(n)) &&
    tauriAction.with?.tagName === '${{ needs.quality-gate.outputs.tag }}' &&
    has(tauriAction.with?.releaseName, 'PromptForge') &&
    tauriAction.with?.releaseDraft === true &&
    tauriAction.with?.prerelease === false &&
    tauriAction.with?.includeUpdaterJson === false &&
    tauriAction.with?.updaterJsonPreferNsis === true &&
    // 禁用 tauri-action 直传裸 exe（实测其 uploadPlainBinary 上传的是未签名工作副本）：
    // 改由下方显式 signtool 签名 + 指纹校验步骤上传到草稿 Release，确保分发的便携 exe 也已签名。
    tauriAction.with?.uploadPlainBinary === false &&
    tauriAction.with?.args === '${{ matrix.args }}',
)

// ---------- publish-release ----------
const pJob = jobs['publish-release'] ?? {}
const pSteps = Array.isArray(pJob.steps) ? pJob.steps : []
const pRun = pSteps.map((s) => (isStr(s?.run) ? s.run : '')).join('\n')
check(
  'publish-release needs 前置两门禁与 release-tauri 且要求 result == success 才执行（QA-01/QA-03）',
  asList(pJob.needs).includes('quality-gate') &&
    asList(pJob.needs).includes('rust-gate') &&
    asList(pJob.needs).includes('release-tauri') &&
    pJob['runs-on'] === 'ubuntu-latest' &&
    has(pJob.if, 'needs.release-tauri.result') &&
    has(pJob.if, "result == 'success'"),
)
check(
  'publish-release 先下载并校验 latest.json 平台键齐全，再执行 --draft=false --latest 原子公开发布（先验后发顺序）',
  pRun.includes('gh release download') &&
    pRun.includes('latest.json') &&
    pRun.includes('gh release edit') &&
    pRun.includes('--draft=false') &&
    pRun.includes('--latest') &&
    pRun.indexOf('latest.json') < pRun.indexOf('--draft=false') &&
    pRun.includes('windows-x86_64') &&
    pRun.includes('linux-x86_64') &&
    pRun.includes('darwin-x86_64') &&
    pRun.includes('darwin-aarch64') &&
    pRun.includes('signature') &&
    pRun.includes('prompt-forge_windows_x64.exe') &&
    pRun.includes('asset-names.txt'),
)
check(
  'publish-release 在公开后用纯 curl（无 GH_TOKEN 环境）匿名下载 latest.json 复核可达与版本',
  pSteps.some(
    (s) =>
      isStr(s?.run) &&
      s.run.includes('curl -fsSL') &&
      s.run.includes('/releases/latest/download/latest.json') &&
      !s.env?.GH_TOKEN &&
      !s.env?.GITHUB_TOKEN,
  ),
)

check(
  'latest.json 由 publish-release 独立步骤从草稿 .sig 与资产名生成并重试上传（位于完整性校验与原子公开之前）',
  (() => {
    const idxBuild = pSteps.findIndex((s) => s?.name === 'Build and upload updater latest.json')
    const idxVerify = pSteps.findIndex((s) => s?.name === 'Verify latest.json completeness and publish atomically')
    const bRun = idxBuild >= 0 && isStr(pSteps[idxBuild]?.run) ? pSteps[idxBuild].run : ''
    return (
      idxBuild >= 0 &&
      idxVerify > idxBuild &&
      bRun.includes('*.sig') &&
      bRun.includes('writeFileSync') &&
      bRun.includes('windows-x86_64') &&
      bRun.includes('linux-x86_64') &&
      bRun.includes('/releases/download/') &&
      bRun.includes('gh release upload') &&
      bRun.includes('--clobber') &&
      bRun.includes('for i in 1 2 3 4 5') &&
      !bRun.includes('browser_download_url')
    )
  })(),
)

// ---------- 全局密钥零回显 ----------
const allJobRuns = Object.values(jobs)
  .flatMap((j) => (Array.isArray(j?.steps) ? j.steps : []))
  .map((s) => (isStr(s?.run) ? s.run : ''))
  .join('\n')
const echoSecretRe =
  /\b(?:echo|printf|Write-Host)\b[^\n]*\$\{?(?:TAURI_SIGNING_PRIVATE_KEY|TAURI_SIGNING_PRIVATE_KEY_PASSWORD|WINDOWS_CERTIFICATE_PASSWORD|APPLE_CERTIFICATE_PASSWORD|APPLE_PASSWORD)\b/
check(
  '密钥零回显：所有 job 的 run 块不含 secrets. / ${{ 插值 / set -x，也不 echo 密钥环境变量',
  !allJobRuns.includes('secrets.') &&
    !allJobRuns.includes('${{') &&
    !allJobRuns.includes('set -x') &&
    !echoSecretRe.test(allJobRuns),
)
check(
  'workflow 不含字面私钥/证书/长 minisign 密钥串',
  !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(releaseRaw) &&
    !/untrusted comment:/i.test(releaseRaw) &&
    !/minisign encrypted secret key/i.test(releaseRaw) &&
    !/RWT[A-Za-z0-9+/=]{30,}/.test(releaseRaw),
)

// ---------- tauri.conf.json ----------
const tauriConf = (() => {
  try {
    return JSON.parse(readOrEmpty('src-tauri/tauri.conf.json'))
  } catch {
    return null
  }
})()
check(
  'tauri.conf.json：createUpdaterArtifacts === true 且 targets 包含 nsis',
  tauriConf?.bundle?.createUpdaterArtifacts === true &&
    Array.isArray(tauriConf?.bundle?.targets) &&
    tauriConf.bundle.targets.includes('nsis'),
)
const updaterConf = tauriConf?.plugins?.updater
const endpoints = Array.isArray(updaterConf?.endpoints) ? updaterConf.endpoints : []
check(
  'tauri.conf.json updater endpoint 统一指向公开分发仓 Aber2210/prompt-forge-ci（非私有 origin）',
  isStr(updaterConf?.pubkey) &&
    updaterConf.pubkey.length > 40 &&
    /^[A-Za-z0-9+/=]+$/.test(updaterConf.pubkey) &&
    endpoints.includes('https://github.com/Aber2210/prompt-forge-ci/releases/latest/download/latest.json') &&
    endpoints.every((e) => !(typeof e === 'string' && e.includes('github.com/Aber2210/prompt-forge/'))),
)

// ---------- 文档同步（依赖抽离：仅全量主仓存在 docs 与文档检查模块时执行） ----------
const hasReleaseDoc = existsSync(abs('docs/RELEASE.md'))
const docHelperPath = path.join(ROOT, 'scripts/_release-doc-checks.mjs')
if (hasReleaseDoc && existsSync(docHelperPath)) {
  const { checkReleaseDocs } = await import('./_release-doc-checks.mjs')
  checkReleaseDocs(check, readOrEmpty, SECRET_NAMES)
}

summary({
  render: ({ total, failed }) =>
    failed
      ? `发布契约静态校验：${total} 项，失败 ${failed} 项`
      : `发布契约静态校验通过：${total} 项（quality-gate/rust-gate 前置门禁 + tag 版本一致 + draft 原子发布 + 公开 endpoint + 密钥零回显${hasReleaseDoc ? ' + 文档' : '；无 docs 最小快照模式仅校验工作流/配置'}）`,
})
