import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Drawer, Modal, Tabs } from '../src/components/ui'

function TabsHarness({ onChange }: { onChange: (v: string) => void }) {
  const [value, setValue] = useState('a')
  return (
    <Tabs
      value={value}
      onChange={(v) => {
        setValue(v)
        onChange(v)
      }}
      tabs={[
        { value: 'a', label: '甲' },
        { value: 'b', label: '乙' },
        { value: 'c', label: '丙' },
      ]}
    />
  )
}

describe('Tabs 键盘与焦点', () => {
  it('方向键/Home/End 切换选中项并把焦点移到对应 tab', () => {
    const onChange = vi.fn()
    render(<TabsHarness onChange={onChange} />)
    const first = screen.getByRole('tab', { name: '甲' })
    first.focus()

    fireEvent.keyDown(first, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith('b')
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '乙' }))

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith('c')
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '丙' }))

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' })
    expect(onChange).toHaveBeenLastCalledWith('c')

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' })
    expect(onChange).toHaveBeenLastCalledWith('a')
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '甲' }))
  })
})

function DrawerHarness({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <>
      <button>触发按钮</button>
      <Drawer open={open} onClose={onClose} label="测试抽屉">
        <button>内部按钮</button>
        <button disabled>禁用按钮</button>
        <button>尾按钮</button>
      </Drawer>
    </>
  )
}

describe('Drawer / Modal 可访问性与焦点陷阱', () => {
  it('Drawer 暴露可读名称，打开聚焦内部、Tab 首尾环绕并跳过 disabled', async () => {
    const onClose = vi.fn()
    const { rerender } = render(<DrawerHarness open={false} onClose={onClose} />)
    rerender(<DrawerHarness open onClose={onClose} />)
    const dialog = screen.getByRole('dialog', { name: '测试抽屉' })
    expect(dialog).toBeTruthy()
    await waitFor(() => expect(document.activeElement?.textContent).toBe('内部按钮'))

    const last = screen.getByRole('button', { name: '尾按钮' })
    last.focus()
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement?.textContent).toBe('内部按钮')

    const first = screen.getByRole('button', { name: '内部按钮' })
    first.focus()
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement?.textContent).toBe('尾按钮')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('关闭 Drawer 后焦点恢复到触发元素', async () => {
    const onClose = vi.fn()
    const { rerender } = render(<DrawerHarness open={false} onClose={onClose} />)
    const trigger = screen.getByRole('button', { name: '触发按钮' })
    trigger.focus()
    rerender(<DrawerHarness open onClose={onClose} />)
    await waitFor(() => expect(document.activeElement?.textContent).toBe('内部按钮'))
    rerender(<DrawerHarness open={false} onClose={onClose} />)
    expect(document.activeElement).toBe(trigger)
  })

  it('Modal 带 aria-modal/aria-labelledby 与可读的关闭按钮名称', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="对话框标题">
        <p>内容</p>
      </Modal>,
    )
    expect(screen.getByRole('dialog', { name: '对话框标题' })).toBeTruthy()
    const close = screen.getByRole('button', { name: '关闭' })
    fireEvent.click(close)
    expect(onClose).toHaveBeenCalled()
  })
})
