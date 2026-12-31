/**
 * 全局弹层栈（纯逻辑，无 DOM/React 依赖，PM-03）。
 * - Modal / Drawer（经 useDialogFocus）打开时入栈，关闭/卸载时移除；
 * - 只有栈顶弹层响应 Escape，避免叠层弹窗一次 Esc 连锁关闭多层；
 * - 向全局快捷键分发器暴露当前是否有打开的弹层，阻断背景列表快捷键穿透。
 */
const stack: symbol[] = []

export function pushOverlayLayer(token: symbol): void {
  if (!stack.includes(token)) stack.push(token)
}

export function removeOverlayLayer(token: symbol): void {
  const i = stack.lastIndexOf(token)
  if (i >= 0) stack.splice(i, 1)
}

export function isTopOverlayLayer(token: symbol): boolean {
  return stack.length > 0 && stack[stack.length - 1] === token
}

export function openOverlayLayerCount(): number {
  return stack.length
}
