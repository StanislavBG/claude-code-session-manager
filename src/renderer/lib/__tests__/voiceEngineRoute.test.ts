import { describe, it, expect, vi } from 'vitest'
import { pickEngineRoute, routeTranscribe, createOnceFlag } from '../voiceEngineRoute'
import type { VoiceEngineStatus } from '../../../preload/api'

const PARAKEET: VoiceEngineStatus = { engine: 'parakeet', installed: true, downloading: false }
const samples = () => Float32Array.from([0.1, 0.2, 0.3])

describe('voiceEngineRoute', () => {
  it('picks moonshine by default, when not installed, or with no status', () => {
    expect(pickEngineRoute(null)).toBe('moonshine')
    expect(pickEngineRoute({ engine: 'moonshine', installed: true, downloading: false })).toBe('moonshine')
    expect(pickEngineRoute({ engine: 'parakeet', installed: false, downloading: false })).toBe('moonshine')
    expect(pickEngineRoute(PARAKEET)).toBe('parakeet')
  })

  it('routes to parakeet with a copied buffer and never calls moonshine', async () => {
    const a = samples()
    const parakeet = vi.fn(async (s: Float32Array) => {
      expect(s).not.toBe(a)
      expect(Array.from(s)).toEqual(Array.from(a))
      return { ok: true as const, text: 'hello world', ms: 5 }
    })
    const moonshine = vi.fn(async () => 'x')
    expect(await routeTranscribe(a, { status: PARAKEET, parakeet, moonshine })).toBe('hello world')
    expect(moonshine).not.toHaveBeenCalled()
  })

  it('moonshine default does not call parakeet', async () => {
    const parakeet = vi.fn()
    const moonshine = vi.fn(async () => 'hi there')
    expect(await routeTranscribe(samples(), { status: null, parakeet, moonshine })).toBe('hi there')
    expect(parakeet).not.toHaveBeenCalled()
  })

  it('falls back on ok:false with intact samples', async () => {
    const a = samples()
    const onFallback = vi.fn()
    const moonshine = vi.fn(async (s: Float32Array) => { expect(Array.from(s)).toEqual([...Float32Array.from([0.1, 0.2, 0.3])]); return 'fallback text' })
    const parakeet = vi.fn(async (s: Float32Array) => { s.fill(0); return { ok: false as const, reason: 'engine-error' as const } })
    expect(await routeTranscribe(a, { status: PARAKEET, parakeet, moonshine, onFallback })).toBe('fallback text')
    expect(onFallback).toHaveBeenCalledWith('engine-error')
  })

  it('falls back on a rejection with intact samples', async () => {
    const onFallback = vi.fn()
    const moonshine = vi.fn(async (s: Float32Array) => { expect(s.length).toBe(3); expect(s[0]).toBeCloseTo(0.1); return 'ok' })
    const parakeet = vi.fn(async (s: Float32Array) => { s.fill(0); throw new Error('ipc down') })
    expect(await routeTranscribe(samples(), { status: PARAKEET, parakeet, moonshine, onFallback })).toBe('ok')
    expect(onFallback).toHaveBeenCalledWith('ipc down')
  })

  it('warning flag fires once per handle', async () => {
    const once = createOnceFlag()
    const toast = vi.fn()
    const deps = {
      status: PARAKEET,
      parakeet: async () => ({ ok: false as const, reason: 'not-installed' as const }),
      moonshine: async () => 'x',
      onFallback: () => { if (once()) toast() },
    }
    await routeTranscribe(samples(), deps)
    await routeTranscribe(samples(), deps)
    await routeTranscribe(samples(), deps)
    expect(toast).toHaveBeenCalledTimes(1)
  })

  it('sanitizes a repetition loop and a [BLANK_AUDIO] tag on the parakeet branch', async () => {
    const loop = Array(12).fill('the').join(' ')
    const r1 = await routeTranscribe(samples(), {
      status: PARAKEET,
      parakeet: async () => ({ ok: true as const, text: `open ${loop}`, ms: 1 }),
      moonshine: async () => '',
    })
    expect(r1.split(' ').filter((w) => w === 'the').length).toBeLessThan(12)
    const r2 = await routeTranscribe(samples(), {
      status: PARAKEET,
      parakeet: async () => ({ ok: true as const, text: '[BLANK_AUDIO]', ms: 1 }),
      moonshine: async () => 'nope',
    })
    expect(r2).toBe('')
  })
})
