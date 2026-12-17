// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

const toastError = vi.fn()
vi.mock('../../../state/toast', () => ({ toast: { error: (m: string) => toastError(m), warn: vi.fn(), info: vi.fn() } }))
vi.mock('../../../lib/speechRecognition', () => ({
  refreshEngineStatus: () => window.api.voice.getEngineStatus(),
}))

import { VoiceEngineChoice } from '../VoiceModal'

let container: HTMLDivElement
let root: Root
let voice: Record<string, ReturnType<typeof vi.fn>>

function setup(status: { engine: 'moonshine' | 'parakeet'; installed: boolean }) {
  voice = {
    getEngineStatus: vi.fn().mockResolvedValue({ ...status, downloading: false }),
    setEngine: vi.fn(async (engine: string) => ({ ok: true, engine })),
    installEngine: vi.fn().mockResolvedValue({ ok: false, reason: 'network', detail: 'offline' }),
    onEngineProgress: vi.fn(() => () => {}),
  }
  ;(window as unknown as { api: unknown }).api = { voice }
}

async function render() {
  await act(async () => { root.render(createElement(VoiceEngineChoice)) })
  await act(async () => { await Promise.resolve() })
}

const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

beforeEach(() => {
  toastError.mockReset()
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove() })

describe('VoiceModal engine choice', () => {
  it('renders the radio group and saves a selection via setEngine', async () => {
    setup({ engine: 'moonshine', installed: true })
    await render()
    expect(q('voice-engine')).not.toBeNull()
    expect(q('voice-engine')!.textContent).toContain('Fast (Moonshine, English')
    expect(q('voice-engine')!.textContent).toContain('Accurate (Parakeet v3, 25 languages, about 870 MB download incl. runtime')
    expect((q('voice-engine-moonshine') as HTMLInputElement).checked).toBe(true)
    await act(async () => { q('voice-engine-parakeet')!.click() })
    expect(voice.setEngine).toHaveBeenCalledWith('parakeet')
  })

  it('hides Download when installed', async () => {
    setup({ engine: 'parakeet', installed: true })
    await render()
    expect(q('voice-engine-download')).toBeNull()
  })

  it('shows Download when not installed and toasts an install error', async () => {
    setup({ engine: 'parakeet', installed: false })
    await render()
    expect(q('voice-engine-download')).not.toBeNull()
    await act(async () => { q('voice-engine-download')!.click() })
    await act(async () => { await Promise.resolve() })
    expect(voice.installEngine).toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0][0]).toContain('network')
  })
})
