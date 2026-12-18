// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { SidePanel } from '../SidePanel'

let root: Root | null = null
let c: HTMLDivElement
const tabs = [{ id: 'rec', label: 'Recording' }, { id: 'act', label: 'Activity' }]
function mount(props: Record<string, unknown> = {}) {
  c = document.createElement('div'); document.body.appendChild(c); root = createRoot(c)
  const p = { tabs, activeId: 'rec', onSelect: () => {}, onClose: () => {}, ...props }
  act(() => root!.render(createElement(SidePanel, p as never, createElement('p', { 'data-testid': 'kid' }, 'hello'))))
}
afterEach(() => { act(() => root?.unmount()); c.remove(); vi.unstubAllGlobals() })

describe('SidePanel', () => {
  it('renders aside, tablist and tabs with default width', () => {
    mount()
    const aside = c.querySelector('[data-testid="side-panel"]') as HTMLElement
    expect(aside.tagName).toBe('ASIDE')
    expect(aside.style.width).toBe('560px')
    expect(aside.className).toContain('border-l')
    expect(c.querySelector('[role="tablist"]')).not.toBeNull()
    expect(c.querySelectorAll('[role="tab"]').length).toBe(2)
    expect(c.querySelector('[data-testid="side-panel-tab-act"]')!.textContent).toBe('Activity')
  })
  it('marks the active tab', () => {
    mount()
    const on = c.querySelector('[data-testid="side-panel-tab-rec"]')!
    const off = c.querySelector('[data-testid="side-panel-tab-act"]')!
    expect(on.className).toContain('bg-fg text-bg')
    expect(on.getAttribute('aria-selected')).toBe('true')
    expect(off.className).not.toContain('bg-fg text-bg')
  })
  it('calls onSelect with the tab id', () => {
    const onSelect = vi.fn(); mount({ onSelect })
    act(() => (c.querySelector('[data-testid="side-panel-tab-act"]') as HTMLElement).click())
    expect(onSelect).toHaveBeenCalledWith('act')
  })
  it('close button calls onClose', () => {
    const onClose = vi.fn(); mount({ onClose })
    const b = c.querySelector('[data-testid="side-panel-close"]') as HTMLElement
    expect(b.getAttribute('aria-label')).toBe('Close panel')
    act(() => b.click())
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('Escape inside the panel closes it', () => {
    const onClose = vi.fn(); mount({ onClose })
    const tab = c.querySelector('[data-testid="side-panel-tab-rec"]') as HTMLElement
    act(() => { tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('renders children in the one scrolling body', () => {
    mount()
    const body = c.querySelector('[data-testid="side-panel-body"]')!
    expect(body.className).toContain('overflow-y-auto')
    expect(body.className).toContain('min-h-0')
    expect(body.querySelector('[data-testid="kid"]')!.textContent).toBe('hello')
  })
  it('fills its container below 1100px', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} }))
    mount({ width: 400 })
    expect((c.querySelector('[data-testid="side-panel"]') as HTMLElement).style.width).toBe('100%')
  })
})
