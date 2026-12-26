// @vitest-environment jsdom
import { createElement, useState, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { DetailMenu, useDetailLevelKeys } from '../DetailMenu'
import type { ChatVerbosity } from '../../../lib/chatVerbosity'

let host: HTMLDivElement
let root: Root
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove() })
const render = (el: ReactElement) => act(() => root.render(el))
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const click = (el: HTMLElement | null) => act(() => { el!.click() })

describe('DetailMenu', () => {
  it('opens a menu of five radio items with the current one checked, default tag and footer', () => {
    render(createElement(DetailMenu, { value: 'detail', onChange: () => {} }))
    const btn = q('chat-detail-menu')!
    expect(btn.getAttribute('aria-label')).toMatch(/^Detail: /)
    expect(btn.textContent).toContain('⌄')
    expect(btn.textContent).not.toContain('\u25BE')
    expect(q('chat-detail-menu-chevron')!.className).toContain('text-fg-faint')
    expect(btn.getAttribute('aria-haspopup')).toBe('menu')
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('[role="menu"]')).toBeNull()
    click(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    const menu = host.querySelector('[role="menu"]')!
    expect(menu.classList.contains('w-[min(340px,calc(100cqw-3rem))]')).toBe(true)
    expect(menu.classList.contains('w-[340px]')).toBe(false)
    const items = [...host.querySelectorAll('[role="menuitemradio"]')].map((e) => e.getAttribute('data-testid'))
    expect(items).toEqual(['summary', 'brief', 'standard', 'detail', 'raw'].map((l) => `chat-detail-${l}`))
    expect(q('chat-detail-brief')!.textContent).toMatch(/^Brief/)
    expect(q('chat-detail-detail')!.getAttribute('aria-checked')).toBe('true')
    expect(q('chat-detail-detail')!.textContent).toContain('✓')
    expect(q('chat-detail-raw')!.getAttribute('aria-checked')).toBe('false')
    expect(q('chat-detail-standard')!.textContent).toContain('default')
    expect(q('chat-detail-summary')!.textContent).toContain('One card for the whole session')
    expect(host.textContent).toContain('Remembered per project · keys 1–5')
  })

  it('picks a level and closes', () => {
    const onChange = vi.fn()
    render(createElement(DetailMenu, { value: 'standard', onChange }))
    click(q('chat-detail-menu'))
    click(q('chat-detail-raw'))
    expect(onChange).toHaveBeenCalledWith('raw')
    expect(host.querySelector('[role="menu"]')).toBeNull()
  })

  it('closes on Escape and on outside click, and toggles from the button', () => {
    render(createElement(DetailMenu, { value: 'standard', onChange: () => {} }))
    click(q('chat-detail-menu'))
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(host.querySelector('[role="menu"]')).toBeNull()
    click(q('chat-detail-menu'))
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(host.querySelector('[role="menu"]')).toBeNull()
    click(q('chat-detail-menu'))
    click(q('chat-detail-menu'))
    expect(host.querySelector('[role="menu"]')).toBeNull()
  })
})

function KeyHarness({ onChange }: { onChange: (l: ChatVerbosity) => void }) {
  const [, setV] = useState<ChatVerbosity>('standard')
  useDetailLevelKeys((l) => { setV(l); onChange(l) })
  return createElement('textarea', { 'data-testid': 'ta' })
}

describe('useDetailLevelKeys', () => {
  const press = (key: string, target: EventTarget = window, init: KeyboardEventInit = {}) =>
    act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init })) })

  it('maps keys 1–5 to summary … raw', () => {
    const onChange = vi.fn()
    render(createElement(KeyHarness, { onChange }))
    ;['1', '2', '3', '4', '5'].forEach((k) => press(k))
    expect(onChange.mock.calls.map((c) => c[0])).toEqual(['summary', 'brief', 'standard', 'detail', 'raw'])
  })

  it('ignores keys typed inside a textarea and with a modifier held', () => {
    const onChange = vi.fn()
    render(createElement(KeyHarness, { onChange }))
    const ta = q('ta')!
    ta.focus()
    press('2', ta)
    ta.blur()
    press('2', window, { ctrlKey: true })
    press('2', window, { metaKey: true })
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('DetailMenu trigger width', () => {
  it('keeps one fixed min width at every level so the header row never reflows', () => {
    const classes = (['summary', 'brief', 'standard', 'detail', 'raw'] as ChatVerbosity[]).map((value) => {
      render(createElement(DetailMenu, { value, onChange: () => {} }))
      return q('chat-detail-menu')!.className
    })
    expect(classes[0]).toMatch(/\bmin-w-\[\d+px\]/)
    expect(classes[0]).toContain('whitespace-nowrap')
    for (const c of ['border', 'border-line', 'rounded-full', 'bg-bg-hi', 'px-2']) expect(classes[0].split(' ')).toContain(c)
    expect(new Set(classes).size).toBe(1)
  })

  it('label, level and chevron hug each other (no justify-between, gap <= 8px)', () => {
    render(createElement(DetailMenu, { value: 'standard', onChange: () => {} }))
    const cls = q('chat-detail-menu')!.className.split(' ')
    expect(cls).not.toContain('justify-between')
    const gap = cls.find((c) => /^gap-/.test(c))
    expect(['gap-0.5', 'gap-1', 'gap-1.5', 'gap-2']).toContain(gap)
  })
})
