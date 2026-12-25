/**
 * 设备标识：统一读写入口（带 localStorage 不可用时的内存兜底）。
 * 旧实现在 actions-core / maintenance 直接 localStorage.getItem 且无 try/catch，
 * 隐私模式或禁用存储时删除/清空会抛异常回滚；且未同步设备上 deviceId 为 undefined。
 */
let memoryId: string | null = null

function newDeviceId(): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
  return `dev_${rand.slice(0, 12)}`
}

/** 同步读取设备 id；首次访问生成并持久化，存储不可用时退化为进程内内存值 */
export function getDeviceIdSync(): string {
  try {
    let id = localStorage.getItem('pf:deviceId')
    if (!id) {
      id = newDeviceId()
      localStorage.setItem('pf:deviceId', id)
    }
    return id
  } catch {
    if (!memoryId) memoryId = newDeviceId()
    return memoryId
  }
}

export async function getDeviceId(): Promise<string> {
  return getDeviceIdSync()
}
