// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { TurnDetectorSelect } from '../VoiceModal'

let root: Root; let el: HTMLDivElement
afterEach(() => { act(() => root.unmount()); el.remove() })

async function mount() {
  const setTurnDetector = vi.fn().mockResolvedValue({ ok: true, state: { enabled: true, mode: 'text', schemaVersion: 1 } })
  ;(window as unknown as { api: unknown }).api = { voice: {
    getTurnDetector: vi.fn().mockResolvedValue({ enabled: false, mode: 'off', schemaVersion: 1 }),
    setTurnDetector,
  } }
  el = document.createElement('div'); document.body.appendChild(el); root = createRoot(el)
  await act(async () => { root.render(createElement(TurnDetectorSelect)) })
  const row = el.querySelector('[data-testid="voice-turn-detector"]') as HTMLElement
  const select = el.querySelector('[data-testid="voice-turn-detector-select"]') as HTMLSelectElement
  return { row, select, setTurnDetector }
}
async function choose(select: HTMLSelectElement, v: string) {
  await act(async () => {
    select.value = v
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await Promise.resolve(); await Promise.resolve()
  })
}

describe('VoiceModal turn-detector row', () => {
  it('offers off/text/audio with audio disabled and labelled', async () => {
    const { row, select } = await mount()
    expect(row).toBeTruthy()
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['off', 'text', 'audio'])
    const audio = el.querySelector('[data-testid="voice-turn-detector-audio-unavailable"]') as HTMLOptionElement
    expect(audio.disabled).toBe(true)
    expect(audio.textContent).toBe('Not available yet')
  })
  it('audio cannot be selected', async () => {
    const { select, setTurnDetector } = await mount()
    await choose(select, 'audio')
    expect(setTurnDetector).not.toHaveBeenCalled()
    expect(select.value).toBe('off')
  })
  it('changing to text calls setTurnDetector', async () => {
    const { select, setTurnDetector } = await mount()
    await choose(select, 'text')
    expect(setTurnDetector).toHaveBeenCalledWith({ enabled: true, mode: 'text', schemaVersion: 1 })
    expect(select.value).toBe('text')
  })
  it('shows a restart note only after the mode is changed', async () => {
    const { select } = await mount()
    expect(el.querySelector('[data-testid="voice-turn-detector-restart-note"]')).toBeNull()
    await choose(select, 'text')
    const note = el.querySelector('[data-testid="voice-turn-detector-restart-note"]')
    expect(note?.textContent).toMatch(/after restarting Session Manager/)
  })
})
