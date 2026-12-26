/**
 * 跨平台发布工作流与发布契约静态校验（npm run check 自动发现，零新增依赖，使用已有 js-yaml 解析 YAML）。
 *
 * 断言范围（不触发真实发布/tag/网络请求）：
 *   1. `.github/workflows/release.yml` 可被 js-yaml 解析，保留 name: Release、v* tag 触发、
 *      workflow_dispatch.inputs.tag 与 permissions.contents: write；
 *   2. 单一 matrix job `release-tauri`：fail-fast: false、max-parallel: 1（避免多平台并发覆盖 latest.json）、
 *      timeout-minutes: 90；矩阵含 Windows x64 / macOS x64（macos-15-intel）/ macOS arm64（macos-15）/
 *      Linux x64（ubuntu-22.04），每个平台非空 rust_targets 与正确的 target/bundle 参数；
 *   3. 构建步骤齐全：checkout（支持 inputs.tag / github.ref）、setup-node 22 + npm cache、npm ci、
 *      rust-toolchain targets 绑定 matrix.rust_targets、rust-cache（src-tauri）、Linux apt 依赖步骤；
 *   4. tag 解析步骤：手动触发必须填写 tag、校验 v 前缀、输出到 GITHUB_OUTPUT；
 *   5. 前置密钥门控：所有平台检查 TAURI_SIGNING_PRIVATE_KEY，macOS 额外检查 6 项 Apple secrets
 *      （只判断非空并列出缺失名称）；run 块不直接插值 secrets、不含 set -x、无字面私钥/证书；
 *   6. tauri-action：env 传入 GITHUB_TOKEN、updater 签名密钥与 Apple secrets；with 含
 *      tagName / releaseName / releaseDraft: false / prerelease: false / includeUpdaterJson: true /
 *      updaterJsonPreferNsis: true / uploadPlainBinary / args；
 *   7. `src-tauri/tauri.conf.json`：createUpdaterArtifacts === true、targets 含 nsis、
 *      updater.pubkey 非空 base64 样式、endpoints 含 releases/latest/download/latest.json；
 *   8. 文档同步：docs/RELEASE.md 覆盖 4 个平台键、全部 secrets、未验证声明、Linux 未 GPG 签名与串行说明；
 *      docs/CROSS-PLATFORM.md 反映正式发布流水线已配置但未用真实证书/tag 验证。
 *
 * 用法：node --experimental-strip-types scripts/check-release.mjs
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
console.log('\n跨平台发布契约静态校验\n')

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

// js-yaml 按 YAML 1.2 解析 `on` 为字符串；兼容 YAML 1.1 把 on 解析成 boolean true 的实现
const on = doc?.on ?? doc?.['on'] ?? doc?.[true] ?? {}
const jobs = doc?.jobs && typeof doc.jobs === 'object' ? doc.jobs : {}
const job = jobs['release-tauri']
const steps = Array.isArray(job?.steps) ? job.steps : []
const strategy = job?.strategy ?? {}
const matrix = Array.isArray(strategy.matrix?.include) ? strategy.matrix.include : []
const stepByUses = (prefix) => steps.find((s) => typeof s?.uses === 'string' && s.uses.startsWith(prefix))
const isStr = (v) => typeof v === 'string'
const has = (s, sub) => isStr(s) && s.includes(sub)

const TAG_INPUT = on?.workflow_dispatch?.inputs?.tag
check(
  'name: Release，触发为 v* tag push 与 workflow_dispatch.inputs.tag，permissions.contents: write',
  doc?.name === 'Release' &&
    Array.isArray(on?.push?.tags) &&
    on.push.tags.includes('v*') &&
    !!TAG_INPUT &&
    TAG_INPUT.type === 'string' &&
    doc?.permissions?.contents === 'write',
)

check(
  'jobs 仅保留单一跨平台 matrix job release-tauri（旧的 Windows-only release-windows 已移除）',
  Object.keys(jobs).length === 1 && !!job && !('release-windows' in jobs),
  `jobs=[${Object.keys(jobs).join(', ')}]`,
)

check(
  'strategy：fail-fast: false、max-parallel: 1（串行避免 latest.json 合并竞态）、timeout-minutes: 90',
  strategy['fail-fast'] === false && strategy['max-parallel'] === 1 && job?.['timeout-minutes'] === 90,
  `fail-fast=${strategy['fail-fast']} max-parallel=${strategy['max-parallel']} timeout=${job?.['timeout-minutes']}`,
)

const byTarget = (target) => matrix.find((m) => m?.rust_targets === target)
const winEntry = byTarget('x86_64-pc-windows-msvc')
const macX64 = byTarget('x86_64-apple-darwin')
const macArm64 = byTarget('aarch64-apple-darwin')
const linuxEntry = byTarget('x86_64-unknown-linux-gnu')
check(
  'matrix：4 个平台（Windows / macOS x64 / macOS arm64 / Linux），均有非空 rust_targets 与布尔 plain_binary，且不使用 macos-latest',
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
  `targets=[${matrix.map((m) => m?.rust_targets).join(', ')}]`,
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
  return (
    !!cfg &&
    Array.isArray(cfg.bundle?.icon) &&
    JSON.stringify(cfg.bundle.icon) === JSON.stringify(PNG_ICONS) &&
    !has(entry.args, 'icon.ico')
  )
}

check(
  'Windows 矩阵项：windows-latest、--bundles nsis、plain_binary: true（保留 NSIS + portable exe）',
  winEntry?.platform === 'windows-latest' &&
    winEntry?.plain_binary === true &&
    has(winEntry?.args, '--bundles nsis') &&
    !has(winEntry?.args, '--target'),
  String(winEntry?.args),
)

check(
  'macOS x64 矩阵项：macos-15-intel、--target x86_64-apple-darwin、--bundles app,dmg、纯 PNG icon 覆盖（去 icon.ico）',
  macX64?.platform === 'macos-15-intel' &&
    macX64?.plain_binary === false &&
    has(macX64?.args, '--target x86_64-apple-darwin') &&
    has(macX64?.args, '--bundles app,dmg') &&
    macIconOverrideOk(macX64),
  String(macX64?.args),
)

check(
  'macOS arm64 矩阵项：macos-15（arm64 显式标签）、--target aarch64-apple-darwin、--bundles app,dmg、纯 PNG icon 覆盖',
  macArm64?.platform === 'macos-15' &&
    macArm64?.plain_binary === false &&
    has(macArm64?.args, '--target aarch64-apple-darwin') &&
    has(macArm64?.args, '--bundles app,dmg') &&
    macIconOverrideOk(macArm64),
  String(macArm64?.args),
)

check(
  'Linux x64 矩阵项：ubuntu-22.04、--bundles appimage,deb、plain_binary: false（AppImage 供 updater，deb 为附加产物）',
  linuxEntry?.platform === 'ubuntu-22.04' &&
    linuxEntry?.plain_binary === false &&
    has(linuxEntry?.args, '--bundles appimage,deb'),
  String(linuxEntry?.args),
)

const checkout = stepByUses('actions/checkout@')
const setupNode = stepByUses('actions/setup-node@')
const rustToolchain = stepByUses('dtolnay/rust-toolchain@')
const rustCache = stepByUses('Swatinem/rust-cache@')
check(
  '构建基础步骤齐全：checkout、setup-node 22 + npm cache、npm ci、rust-toolchain、rust-cache(src-tauri)',
  !!checkout &&
    !!setupNode &&
    Number(setupNode.with?.['node-version']) === 22 &&
    setupNode.with?.cache === 'npm' &&
    steps.some((s) => isStr(s?.run) && /\bnpm ci\b/.test(s.run)) &&
    !!rustToolchain &&
    !!rustCache &&
    String(rustCache.with?.workspaces ?? '').includes('src-tauri'),
)

check(
  '步骤参数绑定：rust-toolchain targets: matrix.rust_targets；checkout ref 支持 inputs.tag 与 github.ref',
  rustToolchain?.with?.targets === '${{ matrix.rust_targets }}' &&
    checkout?.with?.ref === '${{ inputs.tag || github.ref }}',
  `targets=${rustToolchain?.with?.targets} ref=${checkout?.with?.ref}`,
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
  'Linux 依赖步骤：仅在 runner.os == Linux 运行，安装 Tauri 2 + AppImage 所需 apt 依赖',
  typeof linuxDeps?.['if'] === 'string' &&
    linuxDeps['if'].includes("runner.os == 'Linux'") &&
    has(linuxDeps?.run, 'sudo apt-get update') &&
    has(linuxDeps?.run, 'sudo apt-get install -y') &&
    LINUX_PACKAGES.every((p) => has(linuxDeps?.run, p)),
  `缺失=[${LINUX_PACKAGES.filter((p) => !has(linuxDeps?.run, p)).join(', ')}]`,
)

const tagStep = steps.find((s) => s?.id === 'tag')
const tagRun = isStr(tagStep?.run) ? tagStep.run : ''
check(
  'tag 解析步骤：手动触发必须填 tag、校验 v 前缀、支持 push github.ref_name、写入 GITHUB_OUTPUT',
  tagStep?.shell === 'bash' &&
    tagStep?.env?.REQUESTED_TAG === '${{ inputs.tag }}' &&
    has(tagStep?.env?.PUSH_TAG, "github.event_name == 'push'") &&
    has(tagStep?.env?.PUSH_TAG, 'github.ref_name') &&
    has(tagRun, '::error::') &&
    has(tagRun, 'exit 1') &&
    has(tagRun, 'v*') &&
    has(tagRun, 'tag=$TAG') &&
    has(tagRun, 'GITHUB_OUTPUT'),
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
const REQUIRED_SECRET_NAMES = SECRET_NAMES.filter((n) => n !== 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD')
const secretExpr = (name) => '${{ secrets.' + name + ' }}'
const gateStep = steps.find(
  (s) => isStr(s?.run) && s?.env && 'TAURI_SIGNING_PRIVATE_KEY' in s.env && s.name === 'Verify release signing secrets',
)
const gateRun = isStr(gateStep?.run) ? gateStep.run : ''
check(
  '前置密钥门控存在：env 传入 updater 签名密钥与 Apple secrets（均为 secrets 表达式，非字面值）',
  !!gateStep && SECRET_NAMES.every((n) => gateStep.env?.[n] === secretExpr(n)),
  `缺失/不匹配=[${SECRET_NAMES.filter((n) => gateStep?.env?.[n] !== secretExpr(n)).join(', ')}]`,
)

check(
  '密钥门控逻辑：检查 TAURI_SIGNING_PRIVATE_KEY（全平台）与 macOS 6 项 Apple secrets，列出缺失名称并 exit 1',
  isStr(gateRun) &&
    gateRun.includes('set -x') === false &&
    REQUIRED_SECRET_NAMES.every((n) => gateRun.includes(n)) &&
    has(gateRun, 'RUNNER_OS') &&
    has(gateRun, 'macOS') &&
    has(gateRun, '::error::') &&
    has(gateRun, 'exit 1') &&
    has(gateRun, 'missing'),
  `未提及=[${REQUIRED_SECRET_NAMES.filter((n) => !gateRun.includes(n)).join(', ')}]`,
)

// 不允许 echo/printf 直接展开 secret 环境变量；只允许输出缺失名称汇总变量
const echoSecretRe =
  /\b(?:echo|printf)\b[^\n]*\$\{?(?:TAURI_SIGNING_PRIVATE_KEY|TAURI_SIGNING_PRIVATE_KEY_PASSWORD|APPLE_CERTIFICATE|APPLE_CERTIFICATE_PASSWORD|APPLE_SIGNING_IDENTITY|APPLE_ID|APPLE_PASSWORD|APPLE_TEAM_ID)\b/
const allRunText = steps.map((s) => (isStr(s?.run) ? s.run : '')).join('\n')
check(
  '密钥不回显：run 块不直接插值 secrets、不含 set -x、无 echo/printf 展开 secret 值',
  !allRunText.includes('secrets.') &&
    !allRunText.includes('${{') &&
    !allRunText.includes('set -x') &&
    !echoSecretRe.test(allRunText),
)

check(
  'workflow 不含字面私钥/证书（BEGIN PRIVATE KEY / minisign 私钥注释 / 长 base64 字面量）',
  !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(releaseRaw) &&
    !/untrusted comment:/i.test(releaseRaw) &&
    !/minisign encrypted secret key/i.test(releaseRaw) &&
    !/RWT[A-Za-z0-9+/=]{30,}/.test(releaseRaw),
)

const tauriAction = steps.find((s) => isStr(s?.uses) && s.uses.startsWith('tauri-apps/tauri-action@'))
const actionEnv = tauriAction?.env ?? {}
check(
  'tauri-action 步骤：uses 为固定 major 版本，env 传入 GITHUB_TOKEN、updater 签名密钥与全部 Apple secrets',
  isStr(tauriAction?.uses) &&
    /^tauri-apps\/tauri-action@v\d+$/.test(tauriAction.uses) &&
    actionEnv.GITHUB_TOKEN === '${{ secrets.GITHUB_TOKEN }}' &&
    SECRET_NAMES.every((n) => actionEnv[n] === secretExpr(n)),
  `uses=${tauriAction?.uses} 异常env=[${['GITHUB_TOKEN', ...SECRET_NAMES].filter((n) => actionEnv[n] !== secretExpr(n)).join(', ')}]`,
)

check(
  'tauri-action with：tagName/releaseName 绑定 tag 输出，releaseDraft: false、prerelease: false，uploadPlainBinary 与 args 来自 matrix，includeUpdaterJson 与 updaterJsonPreferNsis 为 true',
  tauriAction?.with?.tagName === '${{ steps.tag.outputs.tag }}' &&
    has(tauriAction?.with?.releaseName, 'PromptForge') &&
    has(tauriAction?.with?.releaseName, '${{ steps.tag.outputs.tag }}') &&
    tauriAction?.with?.releaseDraft === false &&
    tauriAction?.with?.prerelease === false &&
    tauriAction?.with?.includeUpdaterJson === true &&
    tauriAction?.with?.updaterJsonPreferNsis === true &&
    tauriAction?.with?.uploadPlainBinary === '${{ matrix.plain_binary }}' &&
    tauriAction?.with?.args === '${{ matrix.args }}',
)

const tauriConfRaw = readOrEmpty('src-tauri/tauri.conf.json')
let tauriConf = null
try {
  tauriConf = JSON.parse(tauriConfRaw)
} catch {
  tauriConf = null
}
check(
  'tauri.conf.json：bundle.createUpdaterArtifacts === true 且 bundle.targets 包含 nsis',
  tauriConf?.bundle?.createUpdaterArtifacts === true &&
    Array.isArray(tauriConf?.bundle?.targets) &&
    tauriConf.bundle.targets.includes('nsis'),
)

const updaterConf = tauriConf?.plugins?.updater
const endpoints = Array.isArray(updaterConf?.endpoints) ? updaterConf.endpoints : []
check(
  'tauri.conf.json：updater.pubkey 为非空 base64 样式，endpoints 含 releases/latest/download/latest.json',
  isStr(updaterConf?.pubkey) &&
    updaterConf.pubkey.length > 40 &&
    /^[A-Za-z0-9+/=]+$/.test(updaterConf.pubkey) &&
    endpoints.some(
      (e) => isStr(e) && /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/latest\/download\/latest\.json$/.test(e),
    ),
)

const releaseDoc = readOrEmpty('docs/RELEASE.md')
const crossDoc = readOrEmpty('docs/CROSS-PLATFORM.md')
const PLATFORM_KEYS = ['windows-x86_64', 'darwin-x86_64', 'darwin-aarch64', 'linux-x86_64']
check(
  'docs/RELEASE.md：覆盖 4 个 latest.json 平台键与 Windows/macOS(x64+arm64)/Linux 多平台发布矩阵',
  PLATFORM_KEYS.every((k) => releaseDoc.includes(k)) &&
    ['Windows', 'macOS', 'Linux', 'macos-15-intel', 'ubuntu-22.04', '--bundles nsis', '--bundles appimage,deb'].every(
      (k) => releaseDoc.includes(k),
    ),
)

check(
  'docs/RELEASE.md：Secrets 表覆盖 TAURI_SIGNING_PRIVATE_KEY(_PASSWORD) 与 6 项 Apple secrets',
  SECRET_NAMES.every((n) => releaseDoc.includes(n)),
)

check(
  'docs/RELEASE.md：写明未验证声明（未用真实证书/tag 执行）、Linux 包未 GPG 签名与 max-parallel 串行假设',
  /(未验证|尚未.*验证|尚未.*执行|未在本仓库.*执行)/.test(releaseDoc) &&
    /(GPG|未.*包签名|未签名)/.test(releaseDoc) &&
    /(max-parallel|串行)/.test(releaseDoc),
)

check(
  'docs/CROSS-PLATFORM.md：正式发布流水线已支持 macOS/Linux 配置，但未用真实证书/tag 验证（debug package job 保留）',
  crossDoc.includes('release.yml') &&
    crossDoc.includes('APPLE_CERTIFICATE') &&
    /(未.*真实|尚未.*验证|未验证)/.test(crossDoc) &&
    crossDoc.includes('package'),
)

summary({
  render: ({ total, failed }) =>
    failed
      ? `发布契约静态校验：${total} 项，失败 ${failed} 项`
      : `发布契约静态校验通过：${total} 项（release.yml 4 平台矩阵 + 密钥门控 + tauri.conf.json + 文档）`,
})
