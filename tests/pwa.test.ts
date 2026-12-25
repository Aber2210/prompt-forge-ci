import { describe, expect, it, vi } from 'vitest'
import {
  SW_CACHE_PREFIX,
  SW_SCOPE,
  SW_SKIP_WAITING,
  SW_URL,
  createPwaController,
  isUpdateAvailable,
  shouldRegisterPwa,
  type PwaEnv,
  type SwContainerLike,
  type SwRegistrationLike,
  type SwWorkerLike,
} from '../src/lib/pwa.ts'

/* ---------- 依赖桩：只实现 pwa.ts 用到的最小 Service Worker 接口 ---------- */

interface MockWorker extends SwWorkerLike {
  posted: unknown[]
  emitState(state: string): void
}

function makeWorker(state = 'installing'): MockWorker {
  const listeners = new Set<() => void>()
  const worker: MockWorker = {
    state,
    posted: [],
    addEventListener(type, listener) {
      if (type === 'statechange') listeners.add(listener)
    },
    postMessage(message) {
      worker.posted.push(message)
    },
    emitState(next) {
      worker.state = next
      for (const listener of [...listeners]) listener()
    },
  }
  return worker
}

interface MockRegistration extends SwRegistrationLike {
  updateCalls: number
  emitUpdateFound(worker?: SwWorkerLike | null): void
}

function makeRegistration(): MockRegistration {
  const listeners = new Set<() => void>()
  const reg: MockRegistration = {
    installing: null,
    waiting: null,
    active: null,
    updateCalls: 0,
    async update() {
      reg.updateCalls += 1
    },
    addEventListener(type, listener) {
      if (type === 'updatefound') listeners.add(listener)
    },
    emitUpdateFound(worker) {
      if (worker !== undefined) reg.installing = worker
      for (const listener of [...listeners]) listener()
    },
  }
  return reg
}

interface MockContainer extends SwContainerLike {
  registerCalls: Array<{ url: string; options?: { scope?: string } }>
  emitControllerChange(): void
}

function makeContainer(reg: SwRegistrationLike, controller: SwWorkerLike | null = null): MockContainer {
  const listeners = new Set<() => void>()
  const container: MockContainer = {
    controller,
    registerCalls: [],
    async register(url, options) {
      container.registerCalls.push({ url, options })
      return reg
    },
    addEventListener(type, listener) {
      if (type === 'controllerchange') listeners.add(listener)
    },
    emitControllerChange() {
      for (const listener of [...listeners]) listener()
    },
  }
  return container
}

const PROD_ENV: PwaEnv = { isProd: true, isTauri: false, hasServiceWorker: true }

/* ---------- 纯判定函数 ---------- */

describe('pwa 纯判定与常量', () => {
  it('shouldRegisterPwa：仅生产构建 + 非 Tauri + 支持 Service Worker 时注册', () => {
    expect(shouldRegisterPwa(PROD_ENV)).toBe(true)
    expect(shouldRegisterPwa({ ...PROD_ENV, isProd: false })).toBe(false)
    expect(shouldRegisterPwa({ ...PROD_ENV, isTauri: true })).toBe(false)
    expect(shouldRegisterPwa({ ...PROD_ENV, hasServiceWorker: false })).toBe(false)
  })

  it('isUpdateAvailable：已有 controller 且新 worker 为 installed 才算更新', () => {
    expect(isUpdateAvailable(true, 'installed')).toBe(true)
    // 首次安装没有旧 controller，不应提示「新版本」
    expect(isUpdateAvailable(false, 'installed')).toBe(false)
    expect(isUpdateAvailable(true, 'installing')).toBe(false)
    expect(isUpdateAvailable(true, 'activating')).toBe(false)
    expect(isUpdateAvailable(true, 'activated')).toBe(false)
    expect(isUpdateAvailable(true, null)).toBe(false)
    expect(isUpdateAvailable(true, undefined)).toBe(false)
  })

  it('SW 缓存前缀/注册 URL/scope/SKIP_WAITING 约定一致', () => {
    expect(SW_CACHE_PREFIX).toBe('pf-shell-')
    expect(SW_URL).toBe('./sw.js')
    expect(SW_SCOPE).toBe('./')
    expect(SW_SKIP_WAITING).toBe('SKIP_WAITING')
  })
})

/* ---------- 注册 ---------- */

describe('pwa 注册与更新提示', () => {
  it('Tauri 环境、非 PROD（dev）与不支持 Service Worker 时都不注册且返回 null', async () => {
    const cases: PwaEnv[] = [
      { ...PROD_ENV, isTauri: true },
      { ...PROD_ENV, isProd: false },
      { ...PROD_ENV, hasServiceWorker: false },
    ]
    for (const env of cases) {
      const reg = makeRegistration()
      const container = makeContainer(reg)
      const ctrl = createPwaController({ env, container })
      await expect(ctrl.register()).resolves.toBeNull()
      expect(container.registerCalls).toHaveLength(0)
    }
  })

  it('生产浏览器环境注册 ./sw.js 且 scope 为 ./', async () => {
    const reg = makeRegistration()
    const container = makeContainer(reg)
    const ctrl = createPwaController({ env: PROD_ENV, container })
    await expect(ctrl.register()).resolves.toBe(reg)
    expect(container.registerCalls).toEqual([{ url: './sw.js', options: { scope: './' } }])
  })

  it('注册抛错静默返回 null；onUpdate 抛错也不阻断注册', async () => {
    const failing: SwContainerLike = {
      controller: null,
      register: async () => {
        throw new Error('registration denied')
      },
      addEventListener: () => {},
    }
    const ctrlA = createPwaController({ env: PROD_ENV, container: failing })
    await expect(ctrlA.register(() => {})).resolves.toBeNull()

    const reg = makeRegistration()
    const waiting = makeWorker('installed')
    reg.waiting = waiting
    const container = makeContainer(reg, makeWorker('activated'))
    const ctrlB = createPwaController({ env: PROD_ENV, container })
    const result = await ctrlB.register(() => {
      throw new Error('toast failed')
    })
    expect(result).toBe(reg)
  })

  it('updatefound → installed 且已有旧 controller 时提示一次；首次安装（无 controller）不提示', async () => {
    const reg = makeRegistration()
    const container = makeContainer(reg, makeWorker('activated'))
    const onUpdate = vi.fn()
    const ctrl = createPwaController({ env: PROD_ENV, container })
    await ctrl.register(onUpdate)

    const next = makeWorker('installing')
    reg.emitUpdateFound(next)
    next.emitState('installing')
    expect(onUpdate).not.toHaveBeenCalled()

    next.emitState('installed')
    next.emitState('installed')
    expect(onUpdate).toHaveBeenCalledTimes(1)

    // 首次安装：页面还没有 controller，不提示更新
    const firstReg = makeRegistration()
    const firstContainer = makeContainer(firstReg, null)
    const firstUpdate = vi.fn()
    const firstCtrl = createPwaController({ env: PROD_ENV, container: firstContainer })
    await firstCtrl.register(firstUpdate)
    const firstWorker = makeWorker('installing')
    firstReg.emitUpdateFound(firstWorker)
    firstWorker.emitState('installed')
    expect(firstUpdate).not.toHaveBeenCalled()
  })

  it('注册时已存在 waiting worker：有 controller 才提示，无 controller 不提示', async () => {
    const reg = makeRegistration()
    reg.waiting = makeWorker('installed')
    const onUpdate = vi.fn()
    const ctrl = createPwaController({ env: PROD_ENV, container: makeContainer(reg, makeWorker('activated')) })
    await ctrl.register(onUpdate)
    expect(onUpdate).toHaveBeenCalledTimes(1)

    const firstReg = makeRegistration()
    firstReg.waiting = makeWorker('installed')
    const firstUpdate = vi.fn()
    const firstCtrl = createPwaController({ env: PROD_ENV, container: makeContainer(firstReg, null) })
    await firstCtrl.register(firstUpdate)
    expect(firstUpdate).not.toHaveBeenCalled()
  })

  it('checkForUpdate 触发 registration.update；有等待版本时提示并返回 true；异常/未注册静默返回 false', async () => {
    const reg = makeRegistration()
    const container = makeContainer(reg, makeWorker('activated'))
    const onUpdate = vi.fn()
    const ctrl = createPwaController({ env: PROD_ENV, container })
    await ctrl.register(onUpdate)

    await expect(ctrl.checkForUpdate()).resolves.toBe(false)
    expect(reg.updateCalls).toBe(1)

    reg.waiting = makeWorker('installed')
    await expect(ctrl.checkForUpdate()).resolves.toBe(true)
    expect(reg.updateCalls).toBe(2)
    expect(onUpdate).toHaveBeenCalledTimes(1)

    // 未注册：直接 false
    const unregistered = createPwaController({ env: PROD_ENV, container: null })
    await expect(unregistered.checkForUpdate()).resolves.toBe(false)

    // update 抛错：静默 false
    const brokenReg = makeRegistration()
    brokenReg.update = async () => {
      throw new Error('offline')
    }
    const brokenCtrl = createPwaController({ env: PROD_ENV, container: makeContainer(brokenReg) })
    await brokenCtrl.register()
    await expect(brokenCtrl.checkForUpdate()).resolves.toBe(false)
  })

  it('activateUpdate：无等待版本返回 false；未点击前 controllerchange 不重载', async () => {
    const reg = makeRegistration()
    const container = makeContainer(reg, makeWorker('activated'))
    const reload = vi.fn()
    const ctrl = createPwaController({ env: PROD_ENV, container, reload })
    await ctrl.register()

    expect(ctrl.activateUpdate()).toBe(false)
    // 首次安装时 SW activate 的 clients.claim() 也会触发 controllerchange，不应引发重载
    container.emitControllerChange()
    expect(reload).not.toHaveBeenCalled()
  })

  it('activateUpdate：发送 SKIP_WAITING（带缓存前缀），controllerchange 后只 reload 一次（重复事件/重复点击亦然）', async () => {
    const reg = makeRegistration()
    const waiting = makeWorker('installed')
    reg.waiting = waiting
    const container = makeContainer(reg, makeWorker('activated'))
    const reload = vi.fn()
    const ctrl = createPwaController({ env: PROD_ENV, container, reload })
    await ctrl.register()

    expect(ctrl.activateUpdate()).toBe(true)
    expect(waiting.posted).toEqual([{ type: SW_SKIP_WAITING, cachePrefix: SW_CACHE_PREFIX }])

    container.emitControllerChange()
    container.emitControllerChange()
    expect(reload).toHaveBeenCalledTimes(1)

    expect(ctrl.activateUpdate()).toBe(true)
    container.emitControllerChange()
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
