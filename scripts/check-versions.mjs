/**
 * 版本一致性断言（纯 Node，自动纳入 npm run check）：
 *   - package.json / src-tauri/Cargo.toml / src-tauri/tauri.conf.json / package-lock.json 根版本与 MCP SERVER_INFO 版本一致；
 *   - npm 侧 @tauri-apps/api 与 Rust 侧 tauri crate 的 major.minor 一致（Tauri 构建硬约束）；
 *   - package.json 声明 engines.node >= 22.6（脚本依赖 --experimental-strip-types）。
 *
 * 用法：npm run check（自动发现）
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createChecker } from './_harness.mjs'

const { check, summary } = createChecker()
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const read = (rel) => fs.readFile(path.join(ROOT, rel), 'utf8')

const pkg = JSON.parse(await read('package.json'))
const lock = JSON.parse(await read('package-lock.json'))
const cargo = await read('src-tauri/Cargo.toml')
const cargoLock = await read('src-tauri/Cargo.lock')
const tauriConf = JSON.parse(await read('src-tauri/tauri.conf.json'))
const limitsTs = await read('src/lib/limits.ts')
const mainRs = await read('src-tauri/src/main.rs')
const mcpServerJs = await read('tools/promptforge-mcp/server.mjs')

const cargoPkgVersion = (cargo.match(/\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m) ?? [])[1] || ''
const mcpServerVersion =
  (mcpServerJs.match(/const SERVER_INFO = \{ name: 'promptforge-mcp', version: '([^']+)' \}/) ?? [])[1] || ''
const tauriCrateVersion =
  (cargoLock.match(/\[\[package\]\]\s*name\s*=\s*"tauri"\s*version\s*=\s*"([^"]+)"/) ?? [])[1] || ''
const apiPkgVersion =
  lock.packages?.['node_modules/@tauri-apps/api']?.version ||
  (pkg.dependencies?.['@tauri-apps/api'] ?? '').replace(/^[^0-9]*/, '')

const minorOf = (v) => (v.match(/^(\d+)\.(\d+)/) ?? []).slice(1, 3).join('.')

check('package.json 版本非空', typeof pkg.version === 'string' && pkg.version.length > 0, String(pkg.version))
check(
  'Cargo.toml 版本与 package.json 一致',
  cargoPkgVersion === pkg.version && mcpServerVersion === pkg.version,
  `cargo=${cargoPkgVersion} mcp=${mcpServerVersion} vs pkg=${pkg.version}`,
)
check(
  'tauri.conf.json 版本与 package.json 一致',
  tauriConf.version === pkg.version,
  `${tauriConf.version} vs ${pkg.version}`,
)
check('package-lock 根版本与 package.json 一致', lock.version === pkg.version, `${lock.version} vs ${pkg.version}`)
check(
  'Tauri API 与 tauri crate major.minor 一致',
  minorOf(apiPkgVersion) === minorOf(tauriCrateVersion),
  `${apiPkgVersion} vs ${tauriCrateVersion}`,
)
check(
  'engines.node 约束覆盖 >=22.6',
  typeof pkg.engines?.node === 'string' && /22\.6/.test(pkg.engines.node),
  String(pkg.engines?.node),
)

// 跨运行时常量一致：TS MAX_SYNC_BODY_BYTES 与 Rust MAX_SYNC_BODY_BYTES
const evalBytes = (expr) =>
  expr
    .replace(/[\s_]/g, '')
    .split('*')
    .reduce((a, b) => a * Number(b), 1)
const tsLimit = limitsTs.match(/MAX_SYNC_BODY_BYTES\s*=\s*([\d\s*_]+)/)
const rsLimit = mainRs.match(/const MAX_SYNC_BODY_BYTES\s*:\s*usize\s*=\s*([\d\s*_]+);/)
check(
  '同步包体积上限 TS/Rust 一致',
  !!tsLimit && !!rsLimit && evalBytes(tsLimit[1]) === evalBytes(rsLimit[1]),
  `${tsLimit?.[1]?.trim()} vs ${rsLimit?.[1]?.trim()}`,
)

summary()
