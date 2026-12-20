// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

vi.mock('../../VoiceButton', () => ({ VoiceButton: () => null, TTSToggle: () => null }))
vi.mock('../../MicDevicePicker', () => ({ MicDevicePicker: () => null }))
vi.mock('../../MicLevelMeter', () => ({ MicLevelMeter: () => null }))
vi.mock('../../SubmitCountdown', () => ({ SubmitCountdown: () => null }))

import { VoiceModal } from '../VoiceModal'

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = {
    voice: {
      getHotkeyConfig: vi.fn().mockResolvedValue({ accelerator: 'X', mode: 'hold', global: true, schemaVersion: 1 }),
      onHotkeyConfigChanged: vi.fn(() => () => {}),
      setHotkeyConfig: vi.fn().mockResolvedValue({ ok: true }),
    },
  }
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove() })

describe('VoiceModal desktop section', () => {
  it('present for page', () => {
    act(() => root.render(createElement(VoiceModal, { open: true, onClose: () => {}, variant: 'page' })))
    expect(document.querySelector('[data-testid="desktop-control-section"]')).not.toBeNull()
  })
  it('absent for overlay', () => {
    act(() => root.render(createElement(VoiceModal, { open: true, onClose: () => {}, variant: 'overlay' })))
    expect(document.querySelector('[data-testid="desktop-control-section"]')).toBeNull()
    expect(document.querySelector('[data-testid="voice-overlay-body"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="voice-page-cards"]')).toBeNull()
    expect(document.querySelector('section.rounded-xl')).toBeNull()
  })
  it('page shows cards in order', () => {
    act(() => root.render(createElement(VoiceModal, { open: true, onClose: () => {}, variant: 'page' })))
    const ids = Array.from(document.querySelectorAll('[data-testid="voice-page-cards"] > section')).map((e) => e.getAttribute('data-testid'))
    expect(ids).toEqual(['voice-card-ambient', 'voice-card-microphone', 'voice-card-ptt', 'voice-card-engine', 'desktop-control-section'])
  })
  it('ambient card is first, holds the only toggle', () => {
    act(() => root.render(createElement(VoiceModal, { open: true, onClose: () => {}, variant: 'page' })))
    const first = document.querySelector('[data-testid="voice-page-cards"] > section')!
    expect(first.getAttribute('data-testid')).toBe('voice-card-ambient')
    expect(first.querySelector('[data-testid="voice-ambient-toggle"]')).not.toBeNull()
    expect(first.textContent).toContain('Ctrl+Alt+Esc to stop it.')
    expect(document.querySelectorAll('[data-testid="voice-ambient-toggle"]').length).toBe(1)
    expect(document.querySelector('[data-testid="voice-card-microphone"]')!.textContent).not.toContain('Ambient Agent')
  })
  it('overlay keeps its toggle', () => {
    act(() => root.render(createElement(VoiceModal, { open: true, onClose: () => {}, variant: 'overlay' })))
    expect(document.querySelector('[data-testid="voice-overlay-body"] [data-testid="voice-ambient-toggle"]')).not.toBeNull()
  })
})
