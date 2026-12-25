/**
 * PWA 注册与更新提示（浏览器生产构建专用）。
 *
 * 策略（与 public/sw.js、docs/PWA.md 对应）：
 * - 只在「生产构建 + 非 Tauri + 浏览器支持 Service Worker」时注册 `./sw.js`；
 *   dev 模式（Vite HMR）与 Tauri 桌面端（tauri:// / WebView2）一律跳过。
 * - 更新不自动生效：新 SW 进入 waiting 且页面已有旧 controller 时，通过 onUpdate 提示；
 *   用户点击「刷新」后由 activatePwaUpdate() 发送 SKIP_WAITING，controllerchange 后仅重载一次。
 * - 所有异常静默降级，不阻断启动。
 *
 * 本模块不依赖 store/React，便于纯逻辑测试：页面在 main.tsx 里把 toast 提示注入为 onUpdate。
 */
import { IS_TAURI } from './platform.ts'

/** 与 public/sw.js 的 CACHE_PREFIX 保持一致；随 SKIP_WAITING 消息带给 SW 做前缀校验 */
export const SW_CACHE_PREFIX = 'pf-shell-'
export const SW_URL = './sw.js'
export const SW_SCOPE = './'
export const SW_SKIP_WAITING = 'SKIP_WAITING'

export interface PwaEnv {
  /** 仅生产构建注册（dev 下 Vite HMR 与 SW 缓存冲突） */
  isProd: boolean
  /** Tauri 桌面端不注册（tauri:// / WebView2 协议不适用） */
  isTauri: boolean
  /** 浏览器是否支持 Service Worker API（非安全上下文下不存在） */
  hasServiceWorker: boolean
}

export function shouldRegisterPwa(env: PwaEnv): boolean {
  return env.isProd && !env.isTauri && env.hasServiceWorker
}

/** 仅当「页面已有旧 controller」且新 worker 已 installed（进入 waiting）时，才视为可用更新 */
export function isUpdateAvailable(hasController: boolean, workerState: string | null | undefined): boolean {
  return hasController && workerState === 'installed'
}

/** 与 ServiceWorkerContainer / ServiceWorkerRegistration / ServiceWorker 结构兼容的最小子集，便于测试注入 */
export interface SwWorkerLike {
  state: string
  addEventListener: (type: 'statechange', listener: () => void) => void
  postMessage: (message: unknown) => void
}

export interface SwRegistrationLike {
  installing: SwWorkerLike | null
  waiting: SwWorkerLike | null
  active: SwWorkerLike | null
  update: () => Promise<void>
  addEventListener: (type: 'updatefound', listener: () => void) => void
}

export interface SwContainerLike {
  controller: SwWorkerLike | null
  register: (url: string, options?: { scope?: string }) => Promise<SwRegistrationLike>
  addEventListener: (type: 'controllerchange', listener: () => void) => void
}

export interface PwaControllerDeps {
  env?: Partial<PwaEnv>
  /** 不传时使用 navigator.serviceWorker；显式传 null 表示无可用容器（测试用） */
  container?: SwContainerLike | null
  /** 默认 window.location.reload（测试注入计数桩） */
  reload?: () => void
}

export interface PwaController {
  register(onUpdate?: () => void): Promise<SwRegistrationLike | null>
  checkForUpdate(): Promise<boolean>
  activateUpdate(): boolean
}

function detectServiceWorker(): boolean {
  try {
    return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && Boolean(navigator.serviceWorker)
  } catch {
    return false
  }
}

function defaultReload(): void {
  window.location.reload()
}

/**
 * 创建一个 PWA 控制器（每个实例持有独立的注册/更新状态，便于单测隔离）。
 * 默认单例由下方的 registerPwa / checkPwaUpdate / activatePwaUpdate 懒创建。
 */
export function createPwaController(deps: PwaControllerDeps = {}): PwaController {
  const env: PwaEnv = {
    isProd: deps.env?.isProd ?? Boolean(import.meta.env.PROD),
    isTauri: deps.env?.isTauri ?? IS_TAURI,
    hasServiceWorker: deps.env?.hasServiceWorker ?? detectServiceWorker(),
  }
  const reload = deps.reload ?? defaultReload

  let container: SwContainerLike | null | undefined = deps.container
  const getContainer = (): SwContainerLike | null => {
    if (container !== undefined) return container
    try {
      container =
        typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker
          ? (navigator.serviceWorker as unknown as SwContainerLike)
          : null
    } catch {
      container = null
    }
    return container ?? null
  }

  let reg: SwRegistrationLike | null = null
  let registerPromise: Promise<SwRegistrationLike | null> | null = null
  let updateCallback: (() => void) | undefined
  let notifiedWorker: SwWorkerLike | null = null
  let controllerChangeBound = false
  let pendingActivation = false
  let reloaded = false

  const notify = (worker: SwWorkerLike): void => {
    if (notifiedWorker === worker) return
    notifiedWorker = worker
    try {
      updateCallback?.()
    } catch {
      /* 提示回调异常不应影响注册/更新流程 */
    }
  }

  const watchWorker = (worker: SwWorkerLike | null): void => {
    if (!worker) return
    const onStateChange = (): void => {
      const current = getContainer()
      if (!current) return
      if (isUpdateAvailable(Boolean(current.controller), worker.state)) notify(worker)
    }
    worker.addEventListener('statechange', onStateChange)
    // 绑定监听时可能已经处于 installed（例如注册返回时已有 waiting worker）
    onStateChange()
  }

  const register = (onUpdate?: () => void): Promise<SwRegistrationLike | null> => {
    if (onUpdate) updateCallback = onUpdate
    if (registerPromise) return registerPromise
    if (!shouldRegisterPwa(env)) return Promise.resolve(null)
    const current = getContainer()
    if (!current) return Promise.resolve(null)

    registerPromise = (async () => {
      try {
        const next = await current.register(SW_URL, { scope: SW_SCOPE })
        reg = next
        if (next.waiting) watchWorker(next.waiting)
        next.addEventListener('updatefound', () => {
          watchWorker(next.installing ?? next.waiting)
        })
        return next
      } catch {
        // 注册失败（被策略禁用、非安全上下文、脚本 404 等）静默降级：不阻断启动
        return null
      }
    })()
    return registerPromise
  }

  const checkForUpdate = async (): Promise<boolean> => {
    try {
      if (!reg) return false
      await reg.update()
      const waiting = reg.waiting
      const current = getContainer()
      if (waiting && current && isUpdateAvailable(Boolean(current.controller), waiting.state)) {
        notify(waiting)
        return true
      }
      return false
    } catch {
      return false
    }
  }

  const onControllerChange = (): void => {
    if (!pendingActivation || reloaded) return
    reloaded = true
    pendingActivation = false
    try {
      reload()
    } catch {
      /* 重载失败忽略 */
    }
  }

  const activateUpdate = (): boolean => {
    const current = getContainer()
    const waiting = reg?.waiting ?? null
    if (!current || !waiting) return false
    try {
      if (!controllerChangeBound) {
        controllerChangeBound = true
        current.addEventListener('controllerchange', onControllerChange)
      }
      pendingActivation = true
      // 附带期望的缓存前缀：SW 前缀不一致时忽略切换请求，避免错配的页面驱动 SW 接管
      waiting.postMessage({ type: SW_SKIP_WAITING, cachePrefix: SW_CACHE_PREFIX })
      return true
    } catch {
      pendingActivation = false
      return false
    }
  }

  return { register, checkForUpdate, activateUpdate }
}

let defaultController: PwaController | null = null
function getDefaultController(): PwaController {
  defaultController ??= createPwaController()
  return defaultController
}

/** 生产浏览器环境注册 ./sw.js；Tauri / dev / 不支持 SW 时直接跳过；任何异常静默 */
export function registerPwa(onUpdate?: () => void): Promise<SwRegistrationLike | null> {
  return getDefaultController().register(onUpdate)
}

/** 手动触发 registration.update()；返回是否已有等待中的可用更新（异常静默返回 false） */
export function checkPwaUpdate(): Promise<boolean> {
  return getDefaultController().checkForUpdate()
}

/** 向等待中的 SW 发送 SKIP_WAITING；controllerchange 后仅重载一次（无等待版本时返回 false） */
export function activatePwaUpdate(): boolean {
  return getDefaultController().activateUpdate()
}
