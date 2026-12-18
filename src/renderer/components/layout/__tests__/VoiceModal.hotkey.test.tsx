// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { HotkeyModeToggle } from '../VoiceModal'

describe('HotkeyModeToggle page variant', () => {
  it('renders a Hold/Toggle Choice and saves the mode', async () => {
    const setHotkeyConfig = vi.fn().mockResolvedValue(undefined)
    ;(window as unknown as { api: unknown }).api = { voice: {
      getHotkeyConfig: vi.fn().mockResolvedValue({ mode: 'toggle', accelerator: 'Ctrl+Space' }),
      onHotkeyConfigChanged: vi.fn(() => () => {}),
      setHotkeyConfig,
    } }
    const c = document.createElement('div'); document.body.appendChild(c); const root = createRoot(c)
    await act(async () => { root.render(createElement(HotkeyModeToggle, { page: true })) })
    await act(async () => { await Promise.resolve() })
    const g = c.querySelector('[data-testid="hotkey-mode-choice"]')!
    expect(g.getAttribute('role')).toBe('group')
    const bs = Array.from(g.querySelectorAll('button'))
    expect(bs.map((b) => b.textContent)).toEqual(['Hold', 'Toggle'])
    expect(bs[1].getAttribute('aria-pressed')).toBe('true')
    await act(async () => { bs[0].click() })
    expect(setHotkeyConfig).toHaveBeenCalledWith({ mode: 'hold', accelerator: 'Ctrl+Space' })
    act(() => root.unmount()); c.remove()
  })
})
