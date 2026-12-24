// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { UsageCapControl } from '../UsageCapControl'
import { useScheduleState } from '../../../../state/scheduleState'
import { computeStatus, formatUsageHoldDetail } from '../../scheduler/computeStatus'
import { toast } from '../../../../state/toast'
import type { ScheduleStateSnapshot } from '../../../../../preload/api'

const api = { schedule: { setConfig: vi.fn() } }
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)
let container: HTMLDivElement
let root: Root

function setSnapshot(over: Record<string, unknown> = {}, config: Record<string, unknown> = {}) {
  useScheduleState.setState({
    snapshot: {
      config: { enabled: true, offsetMinutes: 0, defaultCwd: '/p', firePolicy: 'when-available', utilizationThreshold: 80, schemaVersion: 1, ...config },
      jobs: [], lastRunAt: null, nextReset: null, paused: null, utilization: 50, pollHealth: undefined,
      effectiveUtilizationThreshold: null,
      utilizationHold: null,
      ...over,
    } as unknown as ScheduleStateSnapshot,
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.clearAllMocks()
  api.schedule.setConfig.mockResolvedValue({ ok: true, config: {} })
  ;(window as unknown as { api: unknown }).api = api
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  useScheduleState.setState({ snapshot: null })
  delete (window as unknown as { api?: unknown }).api
  vi.useRealTimers()
})

async function render() {
  await act(async () => {
    root.render(createElement(UsageCapControl))
    await Promise.resolve(); await Promise.resolve()
  })
}

async function typeValue(v: string, enter = false) {
  const input = q('home-usage-cap-value') as HTMLInputElement
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, v)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    if (enter) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })
}

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`)

describe('UsageCapControl', () => {
  it('shows the auto-job limit as a number input and the pro-rate switch off by default', async () => {
    setSnapshot()
    await render()
    const input = q('home-usage-cap-value') as HTMLInputElement
    expect(input.type).toBe('number')
    expect(input.value).toBe('80')
    expect(input.min).toBe('1'); expect(input.max).toBe('99'); expect(input.step).toBe('1')
    expect(q('home-usage-cap')?.textContent).toContain('Auto-job limit')
    const sw = q('home-usage-prorate')!
    expect(sw.getAttribute('role')).toBe('switch')
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(sw.closest('label')?.getAttribute('title')).toContain('paced across the week')
    expect(q('home-usage-cap-effective')).toBeNull()
    expect(q('home-usage-cap-held')).toBeNull()
    expect(q('home-usage-pace')).toBeNull()
  })

  it('defaults to 90 when no value is saved', async () => {
    setSnapshot({}, { utilizationThreshold: undefined })
    await render()
    expect((q('home-usage-cap-value') as HTMLInputElement).value).toBe('90')
  })

  it('commits on Enter through schedule.setConfig', async () => {
    setSnapshot()
    await render()
    await typeValue('85', true)
    expect(api.schedule.setConfig).toHaveBeenCalledWith({ utilizationThreshold: 85 })
  })

  it('rejects an invalid value with a toast and keeps the old value', async () => {
    const spy = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never)
    setSnapshot()
    await render()
    await typeValue('150')
    expect(spy).toHaveBeenCalled()
    expect(api.schedule.setConfig).not.toHaveBeenCalled()
    expect((q('home-usage-cap-value') as HTMLInputElement).value).toBe('80')
    spy.mockRestore()
  })

  it('shows a toast error when saving fails', async () => {
    const spy = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never)
    api.schedule.setConfig.mockRejectedValue(new Error('boom'))
    setSnapshot()
    await render()
    await typeValue('70')
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('boom'))
    expect((q('home-usage-cap-value') as HTMLInputElement).value).toBe('80')
    spy.mockRestore()
  })

  it('resets the field and toasts when saving resolves ok:false', async () => {
    const spy = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never)
    api.schedule.setConfig.mockResolvedValue({ ok: false })
    setSnapshot()
    await render()
    await typeValue('70')
    expect(spy).toHaveBeenCalled()
    expect((q('home-usage-cap-value') as HTMLInputElement).value).toBe('80')
    spy.mockRestore()
  })

  it('keeps the pro-rate switch on the snapshot value when saving fails', async () => {
    const spy = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never)
    setSnapshot()
    await render()
    for (const fail of [() => api.schedule.setConfig.mockResolvedValue({ ok: false }), () => api.schedule.setConfig.mockRejectedValue(new Error('x'))]) {
      spy.mockClear(); fail()
      await act(async () => { (q('home-usage-prorate') as HTMLButtonElement).click(); for (let i = 0; i < 5; i++) await Promise.resolve() })
      expect(q('home-usage-prorate')?.getAttribute('aria-checked')).toBe('false')
      expect(spy).toHaveBeenCalled()
    }
    spy.mockRestore()
  })

  it('describes pro-rating as rising toward 99%', async () => {
    setSnapshot()
    await render()
    const title = q('home-usage-prorate')!.closest('label')?.getAttribute('title') ?? ''
    expect(title).toContain('rises toward 99%')
    expect(title).toContain('runs freely until the limit')
  })

  it('toggles pro-rate via setConfig({ utilizationProRate })', async () => {
    setSnapshot()
    await render()
    await act(async () => { (q('home-usage-prorate') as HTMLButtonElement).click(); await Promise.resolve() })
    expect(api.schedule.setConfig).toHaveBeenCalledWith({ utilizationProRate: true })
  })

  it('shows the now line only when pro-rate is on', async () => {
    setSnapshot({ laneLimits: { queue: { limit: 57 }, script: { limit: 99 } } })
    await render()
    expect(q('home-usage-cap-effective')).toBeNull()
    expect(container.textContent).not.toContain('rising to 99%')
    setSnapshot({ laneLimits: { queue: { limit: 57 }, script: { limit: 99 } } }, { utilizationProRate: true })
    await render()
    expect(q('home-usage-cap-effective')?.textContent).toBe('now 57% queued jobs · 99% scripts')
    expect(q('home-usage-prorate')?.getAttribute('aria-checked')).toBe('true')
  })

  it('shows the pace line as information when known', async () => {
    setSnapshot({ utilizationPacePercent: 47 })
    await render()
    expect(q('home-usage-pace')?.textContent).toBe('Even pace: 47% by now — information only')
    expect(q('home-usage-cap-held')).toBeNull()
  })

  it('shows Held now with the hold detail while usage holds automatic work', async () => {
    setSnapshot({
      utilization: 93,
      utilizationHold: { window: 'five_hour', percent: 93, threshold: 80, resetsAt: new Date(NOW + 2 * 86_400_000 + 60_000).toISOString() },
    })
    await render()
    const held = q('home-usage-cap-held')?.textContent ?? ''
    expect(held).toContain('Held now')
    expect(held).toContain('Session · 5h')
    expect(held).toContain('93% ≥ 80%')
    expect(held).toContain('resets in 2 days')
  })

  it('renders the same hold text as the Scheduler band for the same snapshot', async () => {
    setSnapshot({
      utilization: 93,
      utilizationHold: { window: 'five_hour', percent: 93, threshold: 80, resetsAt: new Date(NOW + 60 * 60_000).toISOString() },
    })
    await render()
    const snap = { ...useScheduleState.getState().snapshot!, jobs: [{ status: 'pending', slug: 'a', title: 'A' }] } as unknown as ScheduleStateSnapshot
    const band = computeStatus({ snap, now: Date.now(), avgDurationMs: 0, runningJobs: [] })
    const detail = formatUsageHoldDetail(snap.utilizationHold!)
    expect(q('home-usage-cap-held')?.textContent ?? '').toContain(detail)
    expect(band.line1).toContain(detail)
  })

  it('renders nothing when the snapshot is null', async () => {
    useScheduleState.setState({ snapshot: null })
    await render()
    expect(q('home-usage-cap')).toBeNull()
  })

  it('renders nothing when the fire policy is not when-available', async () => {
    setSnapshot({}, { firePolicy: 'manual' })
    await render()
    expect(q('home-usage-cap')).toBeNull()
  })
})
