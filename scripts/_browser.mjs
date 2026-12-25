/**
 * 无头浏览器公共定位：本地（Windows Edge/Chrome、macOS Chrome、Linux Chromium）与 CI 通用。
 * 优先 PF_BROWSER_EXE / CHROME_PATH 环境变量，其次按平台查常见安装路径。
 * profileDir 把临时 profile 放到系统临时目录，避免写进项目触发 Vite 监听。
 */
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CANDIDATES =
  process.platform === 'win32'
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
          '/usr/bin/microsoft-edge',
        ]

export function resolveBrowser() {
  const env = process.env.PF_BROWSER_EXE || process.env.CHROME_PATH
  if (env && existsSync(env)) return env
  for (const p of CANDIDATES) if (existsSync(p)) return p
  throw new Error('未找到可用的 Chromium/Chrome/Edge：请设置 PF_BROWSER_EXE（或 CHROME_PATH）或安装浏览器')
}

export function profileDir(prefix) {
  const base = process.env.PF_SMOKE_TMP || os.tmpdir()
  return path.join(base, `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
}
