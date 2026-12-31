import { useEffect, useRef } from 'react'
import { getSetting } from '../lib/db.ts'
import { autoSyncOnStart, startAutoSync, stopAutoSync } from '../lib/sync.ts'
import { requestPersistence, startAutoSnapshot, stopAutoSnapshot } from '../lib/persistence.ts'
import { runMaintenance } from '../lib/maintenance.ts'
import type { ProxyMode } from '../lib/importers.ts'
import { setAllowPrivate } from '../lib/http.ts'
import { startSourceAutoSync, stopSourceAutoSync } from '../lib/actions.ts'

/**
 * 启动副作用：读取代理与私网访问设置，启动自动同步、持久化/定时快照与存储维护，
 * 卸载时停止后台任务。
 */
export function useAppStartup(setProxyMode: (p: ProxyMode) => void) {
  // 回调经 ref 持有最新引用，避免调用方传内联函数时引用变化重启整套启动副作用与定时器（M-046）
  const setProxyModeRef = useRef(setProxyMode)
  useEffect(() => {
    setProxyModeRef.current = setProxyMode
  }, [setProxyMode])

  // 初始化（仅挂载执行一次，卸载清理一次）
  useEffect(() => {
    let alive = true
    void getSetting<ProxyMode>('proxy', 'direct').then((p) => {
      if (alive) setProxyModeRef.current(p)
    })
    // 桌面端 pf_fetch 的私网目标开关（M-2）：跟随用户设置，默认关
    void getSetting<boolean>('net:allowPrivate', false).then((v) => {
      if (alive) setAllowPrivate(v === true)
    })
    startAutoSync()
    void autoSyncOnStart()
    startSourceAutoSync()
    // 数据固化：申请持久化配额 + 启动定时快照（数据有变动才写盘）
    void requestPersistence()
    startAutoSnapshot()
    // 存储维护：清掉过期墓碑 / 超量版本 / 超期回收站（内部有 24 小时节流，不必担心每次启动都扫库）
    void runMaintenance()
    return () => {
      alive = false
      stopAutoSync()
      stopAutoSnapshot()
      stopSourceAutoSync()
    }
  }, [])
}
