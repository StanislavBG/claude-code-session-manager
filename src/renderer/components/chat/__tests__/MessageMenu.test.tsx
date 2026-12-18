// @vitest-environment jsdom
import { createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { MessageMenu } from '../MessageMenu'
import { Z } from '../../../lib/zLayers'

let host: HTMLDivElement
let root: Root
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove() })
const render = (el: ReactElement) => act(() => root.render(el))
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const click = (el: HTMLElement | null) => act(() => { el!.click() })
const menu = () => host.querySelector('[role="menu"]') as HTMLElement | null

describe('MessageMenu', () => {
  it('opens a 240px menu with Copy and Show raw', () => {
    render(createElement(MessageMenu, { onCopy: () => {}, onShowRaw: () => {} }))
    const btn = q('chat-message-menu')!
    expect(btn.getAttribute('aria-label')).toBe('More actions')
    expect(btn.getAttribute('aria-haspopup')).toBe('menu')
    expect(menu()).toBeNull()
    click(btn)
    expect(menu()!.className).toContain('w-[240px]')
    expect(menu()!.className).toContain(Z.dialog)
    expect(q('chat-message-menu-copy')!.textContent).toBe('Copy')
    expect(q('chat-message-menu-raw')!.textContent).toBe('Show raw')
  })

  it('Copy calls onCopy and closes', () => {
    const onCopy = vi.fn()
    render(createElement(MessageMenu, { onCopy, onShowRaw: () => {} }))
    click(q('chat-message-menu'))
    click(q('chat-message-menu-copy'))
    expect(onCopy).toHaveBeenCalledTimes(1)
    expect(menu()).toBeNull()
  })

  it('Show raw calls onShowRaw and closes', () => {
    const onShowRaw = vi.fn()
    render(createElement(MessageMenu, { onCopy: () => {}, onShowRaw }))
    click(q('chat-message-menu'))
    click(q('chat-message-menu-raw'))
    expect(onShowRaw).toHaveBeenCalledTimes(1)
    expect(menu()).toBeNull()
  })

  it('omits Show raw without onShowRaw', () => {
    render(createElement(MessageMenu, { onCopy: () => {} }))
    click(q('chat-message-menu'))
    expect(q('chat-message-menu-copy')).not.toBeNull()
    expect(q('chat-message-menu-raw')).toBeNull()
  })

  it('closes on Escape and on outside click', () => {
    render(createElement(MessageMenu, { onCopy: () => {} }))
    click(q('chat-message-menu'))
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(menu()).toBeNull()
    click(q('chat-message-menu'))
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(menu()).toBeNull()
  })

  it('never references navigator.clipboard', () => {
    const src = readFileSync(join(__dirname, '..', 'MessageMenu.tsx'), 'utf8')
    expect(src).not.toContain('navigator.clipboard')
  })
})
