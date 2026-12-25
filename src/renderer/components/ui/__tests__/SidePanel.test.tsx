// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { SidePanel } from '../SidePanel'
import { useUiChromePrefs } from '../../../state/uiChromePrefs'

let root: Root | null = null
let c: HTMLDivElement
const tabs = [{ id: 'rec', label: 'Recording' }, { id: 'act', label: 'Activity' }]
function mount(props: Record<string, unknown> = {}) {
  c = document.createElement('div'); document.body.appendChild(c); root = createRoot(c)
  const p = { tabs, activeId: 'rec', onSelect: () => {}, onClose: () => {}, ...props }
  act(() => root!.render(createElement(SidePanel, p as never, createElement('p', { 'data-testid': 'kid' }, 'hello'))))
}
const q = (id: string) => c.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const width = () => q('side-panel')!.style.width
const stubParent = (px: number) => vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(px)
const pointer = (type: string, clientX: number) =>
  act(() => { q('side-panel-resize')!.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX })) })
const key = (k: string) =>
  act(() => { q('side-panel-resize')!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })) })
const narrowViewport = () =>
  vi.stubGlobal('matchMedia', (m: string) => ({ matches: true, media: m, addEventListener() {}, removeEventListener() {} }))

// Hydrated by default so a saved width applies; a test opts out explicitly.
beforeEach(() => { useUiChromePrefs.setState({ hydrated: true, rightPanelWidth: 560 }) })
afterEach(() => {
  act(() => root?.unmount()); c.remove()
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  delete (window as unknown as { api?: unknown }).api
})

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
  it('only a closable tab has a close button, and it does not select', () => {
    const onSelect = vi.fn(); const onCloseTab = vi.fn()
    mount({ tabs: [{ id: 'rec', label: 'Recording' }, { id: 'f', label: 'a.md', closable: true }], onSelect, onCloseTab })
    expect(q('side-panel-tab-close-rec')).toBeNull()
    const b = q('side-panel-tab-close-f')!
    expect(b.getAttribute('aria-label')).toBe('Close a.md')
    act(() => b.click())
    expect(onCloseTab).toHaveBeenCalledWith('f')
    expect(onSelect).not.toHaveBeenCalled()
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

  describe('resize', () => {
    it('exposes the handle as a separator with its range', () => {
      mount()
      const h = q('side-panel-resize')!
      expect(h.getAttribute('role')).toBe('separator')
      expect(h.getAttribute('aria-orientation')).toBe('vertical')
      expect(h.getAttribute('aria-valuenow')).toBe('560')
      expect(h.getAttribute('aria-valuemin')).toBe('320')
      expect(h.getAttribute('aria-valuemax')).toBe('960')
      expect(h.tabIndex).toBe(0)
    })
    it('drag follows the pointer and writes to disk once, on release', async () => {
      const writeJson = vi.fn().mockResolvedValue(undefined)
      ;(window as unknown as { api: unknown }).api = { config: { readJson: vi.fn().mockResolvedValue({ exists: false }), writeJson } }
      mount()
      pointer('pointerdown', 500)
      pointer('pointermove', 450)
      expect(width()).toBe('610px')
      pointer('pointermove', 400)
      expect(width()).toBe('660px')
      expect(useUiChromePrefs.getState().rightPanelWidth).toBe(560)
      pointer('pointerup', 400)
      expect(width()).toBe('660px')
      expect(q('side-panel-resize')!.getAttribute('aria-valuenow')).toBe('660')
      await vi.waitFor(() => expect(writeJson).toHaveBeenCalled())
      expect(writeJson).toHaveBeenCalledTimes(1)
      expect(writeJson.mock.calls[0][1]).toMatchObject({ rightPanelWidth: 660 })
      pointer('pointermove', 100)
      expect(width()).toBe('660px')
    })
    it('captures the pointer so an iframe cannot swallow the drag', () => {
      mount()
      const capture = vi.fn()
      ;(q('side-panel-resize') as unknown as { setPointerCapture: unknown }).setPointerCapture = capture
      pointer('pointerdown', 500)
      expect(capture).toHaveBeenCalledTimes(1)
    })
    it('drag clamps to 320 and 960', () => {
      mount()
      pointer('pointerdown', 500); pointer('pointermove', -2000)
      expect(width()).toBe('960px')
      pointer('pointermove', 3000)
      expect(width()).toBe('320px')
      pointer('pointerup', 3000)
      expect(useUiChromePrefs.getState().rightPanelWidth).toBe(320)
    })
    it('Left widens and Right narrows by 16px, within the range', () => {
      mount()
      key('ArrowLeft')
      expect(width()).toBe('576px')
      key('ArrowRight'); key('ArrowRight')
      expect(width()).toBe('544px')
      expect(useUiChromePrefs.getState().rightPanelWidth).toBe(544)
      act(() => useUiChromePrefs.setState({ rightPanelWidth: 955 }))
      key('ArrowLeft')
      expect(width()).toBe('960px')
      act(() => useUiChromePrefs.setState({ rightPanelWidth: 325 }))
      key('ArrowRight')
      expect(width()).toBe('320px')
    })
    it('uses the width prop until the pref is hydrated', async () => {
      useUiChromePrefs.setState({ hydrated: false })
      ;(window as unknown as { api: unknown }).api = {
        config: { readJson: vi.fn().mockResolvedValue({ exists: true, data: { rightPanelWidth: 700 } }), writeJson: vi.fn() },
      }
      mount({ width: 400 })
      expect(width()).toBe('400px')
      await act(async () => { await useUiChromePrefs.getState().hydrate() })
      expect(width()).toBe('700px')
    })
  })

  describe('parent cap', () => {
    it.each([[1000, '560px'], [800, '440px'], [500, '320px'], [0, '560px']])('parent %i gives %s', (parent, want) => {
      stubParent(parent)
      mount()
      expect(width()).toBe(want)
    })
    it('re-caps when the parent resizes, and keeps the saved width', () => {
      let fire = () => {}
      vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { const before = fire; fire = () => { before?.(); cb() } } observe() {} disconnect() {} })
      const spy = stubParent(1200)
      mount()
      expect(width()).toBe('560px')
      spy.mockReturnValue(800); act(() => fire())
      expect(width()).toBe('440px')
      pointer('pointerdown', 500); pointer('pointerup', 500); key('ArrowLeft')
      expect(useUiChromePrefs.getState().rightPanelWidth).toBe(560)
      spy.mockReturnValue(1200); act(() => fire())
      expect(width()).toBe('560px')
    })
  })

  describe('expand', () => {
    it('has no Expand button without onExpandedChange', () => {
      mount()
      expect(q('side-panel-expand')).toBeNull()
    })
    it('expands, drops the handle, and restores the saved width', () => {
      useUiChromePrefs.setState({ rightPanelWidth: 640 })
      const onExpandedChange = vi.fn()
      const render = (expanded: boolean) => act(() => root!.render(createElement(SidePanel, {
        tabs, activeId: 'rec', onSelect: () => {}, onClose: () => {}, expanded, onExpandedChange,
      })))
      mount({ expanded: false, onExpandedChange })
      expect(q('side-panel-expand')!.getAttribute('aria-label')).toBe('Expand panel')
      act(() => q('side-panel-expand')!.click())
      expect(onExpandedChange).toHaveBeenLastCalledWith(true)
      expect(width()).toBe('640px')
      render(true)
      expect(q('side-panel')!.style.flex).toBe('1 1 100%')
      expect(width()).toBe('')
      expect(q('side-panel-resize')).toBeNull()
      expect(q('side-panel-expand')!.getAttribute('aria-label')).toBe('Restore panel')
      act(() => q('side-panel-expand')!.click())
      expect(onExpandedChange).toHaveBeenLastCalledWith(false)
      render(false)
      expect(width()).toBe('640px')
      expect(q('side-panel')!.style.flex).toBe('')
      expect(q('side-panel-resize')).not.toBeNull()
    })
  })

  it.each([false, true])('narrow viewport fills the container with no handle or Expand (expanded=%s)', (expanded) => {
    narrowViewport()
    stubParent(700)
    mount({ expanded, onExpandedChange: () => {} })
    expect(width()).toBe('100%')
    expect(q('side-panel-resize')).toBeNull()
    expect(q('side-panel-expand')).toBeNull()
  })

  it('flushBody turns off body padding and scrolling', () => {
    mount({ flushBody: true })
    const cls = q('side-panel-body')!.className
    expect(cls).not.toContain('p-5')
    expect(cls).not.toContain('overflow-y-auto')
    expect(cls).toContain('min-h-0')
  })
})
