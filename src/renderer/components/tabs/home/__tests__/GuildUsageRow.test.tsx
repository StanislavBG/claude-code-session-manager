// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { GuildHoldBanner, GuildStatCards } from '../GuildUsageRow'
import { useScheduleState } from '../../../../state/scheduleState'
import { useBilling } from '../../../../state/billing'
import type { ScheduleStateSnapshot, BillingFetchResult } from '../../../../../preload/api'

let container: HTMLDivElement
let root: Root

function setSnapshot(over: Record<string, unknown> = {}) {
  useScheduleState.setState({
    snapshot: {
      config: { enabled: true, offsetMinutes: 0, defaultCwd: '/p', firePolicy: 'when-available', utilizationThreshold: 80, schemaVersion: 1 },
      jobs: [], lastRunAt: null, nextReset: null, paused: null, utilization: 50, pollHealth: undefined,
      effectiveUtilizationThreshold: null,
      utilizationHold: null,
      ...over,
    } as unknown as ScheduleStateSnapshot,
  })
}

function setUsage(five: number, seven: number) {
  const resets = new Date(Date.now() + 3 * 3600_000).toISOString()
  useBilling.setState({
    data: {
      kind: 'ok',
      data: {
        usage: {
          five_hour: { utilization: five, resets_at: resets },
          seven_day: { utilization: seven, resets_at: resets },
          seven_day_sonnet: null, seven_day_opus: null, seven_day_oauth_apps: null,
          extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
        },
        subscriptionType: null, rateLimitTier: null, credentialsExpiresAt: null, fetchedAt: Date.now(),
      },
    } as unknown as BillingFetchResult,
  })
}

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`)

beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = { schedule: { setConfig: async () => ({ ok: true }) } }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  useScheduleState.setState({ snapshot: null })
  useBilling.setState({ data: null })
})

async function render(el: ReturnType<typeof createElement>) {
  await act(async () => { root.render(el); await Promise.resolve() })
}

describe('GuildHoldBanner', () => {
  it('is hidden without a hold', async () => {
    setSnapshot()
    await render(createElement(GuildHoldBanner))
    expect(q('guild-hold-banner')).toBeNull()
  })

  it('shows hold detail and toggles the limits panel', async () => {
    setSnapshot({ utilizationHold: { window: 'seven_day', percent: 91, threshold: 85, resetsAt: new Date(Date.now() + 7200_000).toISOString() } })
    await render(createElement(GuildHoldBanner))
    const text = q('guild-hold-banner')!.textContent!
    expect(text).toContain('Automatic work is held.')
    expect(text).toContain('91%')
    expect(text).toContain('85%')
    expect(text).toContain('resets in')
    expect(q('home-usage-cap')).toBeNull()
    await act(async () => { (q('guild-adjust-limits') as HTMLButtonElement).click() })
    expect(q('home-usage-cap')).not.toBeNull()
    await act(async () => { (q('guild-adjust-limits') as HTMLButtonElement).click() })
    expect(q('home-usage-cap')).toBeNull()
  })
})

describe('GuildStatCards', () => {
  it('renders one segment per slot', async () => {
    setSnapshot()
    await render(createElement(GuildStatCards, { inUse: 2, total: 5, segmentColors: ['#f00', '#0f0'] }))
    const slots = q('guild-card-slots')!
    expect(slots.textContent).toContain('2 / 5 busy')
    expect(slots.textContent).toContain('3 free')
    expect(slots.querySelectorAll('[data-testid="guild-slot-segment"]').length).toBe(5)
  })

  it('shows over-hold chip only when at/over the line', async () => {
    setSnapshot({ effectiveUtilizationThreshold: 70 })
    setUsage(10, 75)
    await render(createElement(GuildStatCards, { inUse: 0, total: 1, segmentColors: [] }))
    expect(q('guild-card-weekly')!.textContent).toContain('75%')
    expect(q('guild-card-weekly')!.textContent).toContain('Hold line at 70%')
    expect(q('guild-over-hold')).not.toBeNull()
    expect(q('guild-card-session')!.textContent).toContain('Plenty of room before auto-pause')
    expect(q('guild-card-session')!.textContent).toContain('pauses at 80%')
    setUsage(65, 40)
    await render(createElement(GuildStatCards, { inUse: 0, total: 1, segmentColors: [] }))
    expect(q('guild-over-hold')).toBeNull()
    expect(q('guild-card-session')!.textContent).toContain('Close to auto-pause')
  })

  it('renders — for unknown usage', async () => {
    setSnapshot()
    await render(createElement(GuildStatCards, { inUse: 0, total: 2, segmentColors: [] }))
    expect(q('guild-card-weekly')!.textContent).toContain('—')
    expect(q('guild-card-session')!.textContent).toContain('—')
    expect(q('guild-over-hold')).toBeNull()
  })
})
