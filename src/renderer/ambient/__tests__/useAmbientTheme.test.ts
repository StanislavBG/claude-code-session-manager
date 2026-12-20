// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

let prefs: { terminal?: { theme: string; fontSize: number } } = {}
vi.mock('../../lib/uiSettingsPrefs', () => ({ readUiSettingsPrefs: async () => prefs }))
import { useAmbientTheme } from '../useAmbientTheme'

let seen = ''
function Probe() { seen = useAmbientTheme(); return null }
let root: Root; let host: HTMLDivElement
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
function setSystemDark(dark: boolean) {
  window.matchMedia = ((q: string) => ({ matches: dark && q.includes('dark'), media: q })) as unknown as typeof window.matchMedia
}

beforeEach(() => { (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true; host = document.createElement('div'); root = createRoot(host); setSystemDark(false) })
afterEach(() => { act(() => root.unmount()) })

describe('useAmbientTheme', () => {
  it('reads the initial theme from the terminal setting (paper → light, dark → dark)', async () => {
    prefs = { terminal: { theme: 'paper', fontSize: 13 } }
    setSystemDark(true)
    act(() => root.render(createElement(Probe)))
    await flush()
    expect(seen).toBe('light')
    act(() => root.unmount()); root = createRoot(host)
    prefs = { terminal: { theme: 'dark', fontSize: 13 } }
    setSystemDark(false)
    act(() => root.render(createElement(Probe)))
    await flush()
    expect(seen).toBe('dark')
  })
  it('updates live on the cross-window storage event', async () => {
    prefs = { terminal: { theme: 'light', fontSize: 13 } }
    act(() => root.render(createElement(Probe)))
    await flush()
    expect(seen).toBe('light')
    prefs = { terminal: { theme: 'dark', fontSize: 13 } }
    act(() => { window.dispatchEvent(new StorageEvent('storage')) })
    await flush()
    expect(seen).toBe('dark')
  })
  it('falls back to prefers-color-scheme when unset', async () => {
    prefs = {}
    setSystemDark(true)
    act(() => root.render(createElement(Probe)))
    await flush()
    expect(seen).toBe('dark')
  })
})
