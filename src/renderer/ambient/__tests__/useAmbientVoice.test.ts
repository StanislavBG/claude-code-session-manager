// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

interface Opts { onPartial?: (t: string) => void; onFinal: (t: string) => void; onError: (e: string) => void; onModelStatus?: (s: string, m: string) => void }
interface FakeHandle { opts: Opts; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; setVadThresholds: ReturnType<typeof vi.fn>; getAnalyser: ReturnType<typeof vi.fn>; resolve: () => void; reject: (e: unknown) => void }
const handles: FakeHandle[] = []
let amp = 0
const analyser = { fftSize: 4, getFloatTimeDomainData: (b: Float32Array) => b.fill(amp) }
vi.mock('../../lib/speechRecognition', () => ({
  VAD_DEFAULT_POSITIVE: 0.5, VAD_DEFAULT_NEGATIVE: 0.35, VAD_DUCKED_POSITIVE: 0.85, VAD_DUCKED_NEGATIVE: 0.7,
  createRecognition: (opts: Opts) => {
    const h = { opts, stop: vi.fn(), destroy: vi.fn(), setVadThresholds: vi.fn(), getAnalyser: vi.fn(() => analyser) } as unknown as FakeHandle
    h.start = vi.fn(() => new Promise<void>((res, rej) => { h.resolve = res; h.reject = rej }))
    handles.push(h)
    return h
  },
}))
const startL = new Set<() => void>()
const endL = new Set<() => void>()
const speak = vi.fn()
const stopSpeaking = vi.fn()
vi.mock('../../lib/speechSynthesis', () => ({
  speak: (t: string) => speak(t),
  stopSpeaking: () => stopSpeaking(),
  onSpeakStart: (f: () => void) => { startL.add(f); return () => startL.delete(f) },
  onSpeakEnd: (f: () => void) => { endL.add(f); return () => endL.delete(f) },
}))

import { useAmbientVoice } from '../useAmbientVoice'

let api: Record<string, ReturnType<typeof vi.fn>>
let onSpeakCb: (e: { text: string }) => void
let onStopCb: () => void
let container: HTMLDivElement
let root: Root
let lastError: string | null = null
let lastHeard = ''
let lastLevel = 0
let lastTts: string | null = null

function Harness({ enabled }: { enabled: boolean }) {
  const v = useAmbientVoice(enabled); lastError = v.error; lastHeard = v.heard; lastLevel = v.level; lastTts = v.ttsError
  return null
}
const render = (enabled: boolean) => act(() => root.render(createElement(Harness, { enabled })))
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
const live = () => handles.filter((h) => h.destroy.mock.calls.length === 0)

beforeEach(() => {
  vi.useFakeTimers()
  handles.length = 0; startL.clear(); endL.clear(); speak.mockClear(); stopSpeaking.mockClear(); lastError = null; amp = 0
  api = {
    turn: vi.fn().mockResolvedValue({ ok: true }),
    speakState: vi.fn().mockResolvedValue({ ok: true }),
    onSpeak: vi.fn((cb) => { onSpeakCb = cb; return () => {} }),
    onStopSpeaking: vi.fn((cb) => { onStopCb = cb; return () => {} }),
  }
  ;(window as unknown as { api: unknown }).api = { ambient: api }
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers() })

describe('useAmbientVoice', () => {
  it('with __AMBIENT_SHOTS__ unset, starts recognition as before', () => {
    expect((window as unknown as { __AMBIENT_SHOTS__?: unknown }).__AMBIENT_SHOTS__).toBeUndefined()
    render(true)
    expect(handles.length).toBe(1)
  })

  it('shots mode never starts recognition and returns heard/level from the object', () => {
    const w = window as unknown as { __AMBIENT_SHOTS__?: unknown }
    w.__AMBIENT_SHOTS__ = { heard: 'open the epic', level: 0.4 }
    try {
      act(() => root.unmount()); root = createRoot(container)
      render(true)
      expect(handles.length).toBe(0)
      expect(lastHeard).toBe('open the epic')
      expect(lastLevel).toBe(0.4)
      expect(lastError).toBeNull()
    } finally { delete w.__AMBIENT_SHOTS__ }
  })

  it('shots mode returns __AMBIENT_SHOTS__.error as the mic error', () => {
    const w = window as unknown as { __AMBIENT_SHOTS__?: unknown }
    w.__AMBIENT_SHOTS__ = { heard: '', level: 0, error: 'Voice: mic denied' }
    try {
      act(() => root.unmount()); root = createRoot(container)
      render(true)
      expect(handles.length).toBe(0)
      expect(lastError).toBe('Voice: mic denied')
    } finally { delete w.__AMBIENT_SHOTS__ }
  })

  it('starts when enabled, destroys when disabled and on unmount', async () => {
    render(false)
    expect(handles.length).toBe(0)
    render(true)
    expect(handles.length).toBe(1)
    expect(handles[0].start).toHaveBeenCalledTimes(1)
    await act(async () => { handles[0].resolve() }); await flush()
    render(false)
    expect(handles[0].destroy).toHaveBeenCalled()
    render(true)
    await act(async () => { handles[1].resolve() }); await flush()
    act(() => root.unmount())
    expect(handles[1].destroy).toHaveBeenCalled()
    root = createRoot(container)
  })

  it('sends a cleaned final as a voice turn and drops empty finals', async () => {
    render(true)
    await act(async () => { handles[0].resolve() }); await flush()
    act(() => handles[0].opts.onFinal('  open the scheduler  '))
    expect(api.turn).toHaveBeenCalledWith({ source: 'voice', text: 'open the scheduler' })
    act(() => handles[0].opts.onFinal('   '))
    expect(api.turn).toHaveBeenCalledTimes(1)
  })

  it('ducks while speaking, ignores finals until 500 ms after end, then restores', async () => {
    render(true)
    await act(async () => { handles[0].resolve() }); await flush()
    const h = handles[0]
    act(() => onSpeakCb({ text: 'hello there' }))
    expect(stopSpeaking).toHaveBeenCalledTimes(1)
    expect(speak).toHaveBeenCalledWith('hello there')
    act(() => startL.forEach((f) => f()))
    expect(h.setVadThresholds).toHaveBeenLastCalledWith(0.85, 0.7)
    act(() => h.opts.onFinal('echo one'))
    act(() => endL.forEach((f) => f()))
    act(() => { vi.advanceTimersByTime(300) })
    act(() => h.opts.onFinal('echo two'))
    expect(api.turn).not.toHaveBeenCalled()
    expect(h.setVadThresholds).toHaveBeenCalledTimes(1)
    act(() => { vi.advanceTimersByTime(250) })
    expect(h.setVadThresholds).toHaveBeenLastCalledWith(0.5, 0.35)
    act(() => h.opts.onFinal('real words'))
    expect(api.turn).toHaveBeenCalledWith({ source: 'voice', text: 'real words' })
    expect(h.stop).not.toHaveBeenCalled()
    expect(h.start).toHaveBeenCalledTimes(1)
  })

  it('onStopSpeaking stops speech at once', () => {
    render(true)
    act(() => onStopCb())
    expect(stopSpeaking).toHaveBeenCalledTimes(1)
    expect(speak).not.toHaveBeenCalled()
  })

  it('shows a mic error inline and retries at most once', async () => {
    render(true)
    await act(async () => { handles[0].resolve() }); await flush()
    act(() => handles[0].opts.onError('mic denied'))
    expect(lastError).toContain('mic denied')
    expect(handles[0].destroy).toHaveBeenCalled()
    expect(handles.length).toBe(2)
    await act(async () => { handles[1].reject(new Error('still denied')) }); await flush()
    expect(lastError).toContain('still denied')
    expect(handles.length).toBe(2)
    expect(live().length).toBe(0)
  })

  it('disabling before start resolves leaves no live recognition', async () => {
    render(true)
    const h = handles[0]
    render(false)
    await act(async () => { h.resolve() }); await flush()
    expect(h.destroy).toHaveBeenCalled()
    expect(live().length).toBe(0)
  })

  it('exposes heard from partials, cleared on final', async () => {
    render(true)
    await act(async () => { handles[0].resolve() }); await flush()
    act(() => handles[0].opts.onPartial!('open the'))
    expect(lastHeard).toBe('open the')
    act(() => handles[0].opts.onFinal('open the door'))
    expect(lastHeard).toBe('')
  })

  it('samples analyser RMS as level ~15/s, 0 while speaking; reports speakState', async () => {
    render(true)
    await act(async () => { handles[0].resolve() }); await flush()
    amp = 0.1
    act(() => { vi.advanceTimersByTime(70) })
    expect(lastLevel).toBeCloseTo(0.4)
    amp = 1
    act(() => { vi.advanceTimersByTime(70) })
    expect(lastLevel).toBe(1)
    act(() => startL.forEach((f) => f()))
    expect(api.speakState).toHaveBeenLastCalledWith({ speaking: true })
    act(() => { vi.advanceTimersByTime(70) })
    expect(lastLevel).toBe(0)
    act(() => endL.forEach((f) => f()))
    expect(api.speakState).toHaveBeenLastCalledWith({ speaking: false })
    act(() => { vi.advanceTimersByTime(600) })
    expect(lastLevel).toBe(1)
  })

  it('a rejecting speakState never throws', async () => {
    api.speakState.mockRejectedValue(new Error('x'))
    render(true)
    act(() => startL.forEach((f) => f()))
    await flush()
    expect(api.speakState).toHaveBeenCalled()
  })

  describe('ttsError', () => {
    const MSG = 'No speech voice on this computer — replies are shown as text only.'
    const w = window as unknown as { speechSynthesis?: unknown }
    let voices: unknown[] = []
    let listeners: Set<() => void>
    const install = () => {
      listeners = new Set()
      w.speechSynthesis = {
        getVoices: () => voices,
        addEventListener: (_: string, f: () => void) => listeners.add(f),
        removeEventListener: (_: string, f: () => void) => listeners.delete(f),
      }
    }
    afterEach(() => { delete w.speechSynthesis })
    it('voices present → null', () => {
      voices = [{ name: 'a' }]; install(); render(true)
      act(() => { vi.advanceTimersByTime(3000) })
      expect(lastTts).toBeNull()
    })
    it('empty list filled on voiceschanged → null', () => {
      voices = []; install(); render(true)
      voices = [{ name: 'a' }]
      act(() => { listeners.forEach((f) => f()) })
      act(() => { vi.advanceTimersByTime(3000) })
      expect(lastTts).toBeNull()
    })
    it('still empty after 2 s → message; cleanup removes listener', () => {
      voices = []; install(); render(true)
      act(() => { vi.advanceTimersByTime(1900) })
      expect(lastTts).toBeNull()
      act(() => { vi.advanceTimersByTime(200) })
      expect(lastTts).toBe(MSG)
      render(false)
      expect(lastTts).toBeNull()
      expect(listeners.size).toBe(0)
    })
    it('speechSynthesis missing → message', () => {
      delete w.speechSynthesis; render(true)
      expect(lastTts).toBe(MSG)
    })
    it('enabled false → null', () => {
      delete w.speechSynthesis; render(false)
      expect(lastTts).toBeNull()
    })
  })
})
