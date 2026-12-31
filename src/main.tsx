import React from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { installGlobalHandlers } from './lib/diagnostics.ts'
import { activatePwaUpdate, checkPwaUpdate, registerPwa } from './lib/pwa.ts'
import { useUI } from './store.ts'

// 尽早安装全局异常捕获，避免启动阶段的 uncaught error 漏记
installGlobalHandlers()

// 浏览器生产构建注册离线壳 Service Worker（Tauri / dev 在 registerPwa 内部直接跳过，异常静默）。
// 有新版本时只提示不自动刷新；用户点「刷新」后才 SKIP_WAITING，controllerchange 后重载一次。
void registerPwa(() => {
  useUI.getState().toast('发现新版本，点击刷新更新', 'info', {
    label: '刷新',
    sticky: true,
    onClick: () => {
      activatePwaUpdate()
    },
  })
})

// 离线期间不会检查更新；网络恢复时补查一次（仍只走上面的提示，不自动刷新）
window.addEventListener('online', () => {
  void checkPwaUpdate()
})

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
)
