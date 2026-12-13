// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { GuildHoldBanner, GuildStatCards } from '../GuildUsageRow'
import { formatHoldDetail } from '../UsageCapControl'
import { useScheduleState } from '../../../../state/scheduleState'
import { useBilling } from '../../../../state/billing'
import type { ScheduleStateSnapshot, BillingFetchResult } from '../../../../../preload/api'

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)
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
  const resets = new Date(NOW + 3 * 3600_000).toISOString()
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
        subscriptionType: null, rateLimitTier: null, credentialsExpiresAt: null, fetchedAt: NOW,
      },
    } as unknown as BillingFetchResult,
  })
}

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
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
  vi.useRealTimers()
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
    setSnapshot({ utilizationHold: { window: 'seven_day', percent: 91, threshold: 85, resetsAt: new Date(NOW + 7200_000).toISOString() } })
    await render(createElement(GuildHoldBanner))
    const text = q('guild-hold-banner')!.textContent!
    expect(text).toContain('Automatic work is held.')
    expect(text).toContain('91%')
    expect(text).toContain('85%')
    expect(text).toContain('until the reset in 2 hours,')
    const line = q('guild-hold-text')!.textContent!
    expect(line).toContain('Automatic work is held. Weekly use')
    expect(line).toContain('until the reset in 2 hours,')
    expect(q('home-usage-cap')).toBeNull()
    await act(async () => { (q('guild-adjust-limits') as HTMLButtonElement).click() })
    expect(q('home-usage-cap')).not.toBeNull()
    await act(async () => { (q('guild-adjust-limits') as HTMLButtonElement).click() })
    expect(q('home-usage-cap')).toBeNull()
  })
})

describe('pinned clock', () => {
  it('keeps the same wording when 1 ms elapses between fixture and render', async () => {
    setSnapshot({ utilizationHold: { window: 'seven_day', percent: 91, threshold: 85, resetsAt: new Date(NOW + 7200_000 + 30 * 60_000).toISOString() } })
    await render(createElement(GuildHoldBanner))
    const before = q('guild-hold-banner')!.textContent
    vi.setSystemTime(NOW + 1)
    await render(createElement('div'))
    await render(createElement(GuildHoldBanner))
    expect(before).toContain('until the reset in 2 hours,')
    expect(q('guild-hold-banner')!.textContent).toBe(before)
  })
})

describe('GuildHoldBanner copy', () => {
  const text = () => q('guild-hold-text')!.textContent!.replace(/^Automatic work is held\. /, '')
  it('names seven_day as Weekly use with the reset clause', async () => {
    setSnapshot({ utilizationHold: { window: 'seven_day', percent: 36, threshold: 27, resetsAt: new Date(NOW + 7200_000).toISOString() } })
    await render(createElement(GuildHoldBanner))
    expect(text()).toMatch(/^Weekly use \(36%\) is past your 27% hold line\. Queued quests wait until the reset in 2 hours, or until you raise the line\.$/)
    expect(q('guild-hold-banner')!.textContent).not.toContain('seven_day')
  })
  it('uses Usage for a null window and drops the reset clause without resetsAt', async () => {
    setSnapshot({ utilizationHold: { window: null, percent: 27.24, threshold: 25, resetsAt: null } })
    await render(createElement(GuildHoldBanner))
    expect(text()).toBe('Usage (27.2%) is past your 25% hold line. Queued quests wait until you raise the line.')
  })
  it('drops the reset clause when resetsAt is past', async () => {
    setSnapshot({ utilizationHold: { window: 'five_hour', percent: 90, threshold: 80, resetsAt: new Date(NOW - 1000).toISOString() } })
    await render(createElement(GuildHoldBanner))
    expect(text()).toBe('Session use (90%) is past your 80% hold line. Queued quests wait until you raise the line.')
  })
  it('shows the shared hold detail exactly once with Adjust open', async () => {
    const hold = { window: 'seven_day', percent: 36, threshold: 27, resetsAt: new Date(NOW + 7200_000).toISOString() }
    setSnapshot({ utilizationHold: hold })
    await render(createElement(GuildHoldBanner))
    await act(async () => { (q('guild-adjust-limits') as HTMLButtonElement).click() })
    const detail = formatHoldDetail(hold)
    expect(q('guild-hold-banner')!.textContent!.split(detail).length - 1).toBe(1)
  })
})

describe('GuildStatCards', () => {
  it('puts meta on the title row and colours busy segments only', async () => {
    setSnapshot()
    setUsage(27.24, 36)
    await render(createElement(GuildStatCards, { inUse: 2, total: 4, segmentColors: ['#ff0000', '#00ff00', '#0000ff'] }))
    const rows = Array.from(container.querySelectorAll('[data-testid="guild-card-title-row"]')).map((r) => r.textContent)
    expect(rows[0]).toBe('Agent slots2 free')
    expect(rows[1]).toMatch(/^Weekly use · all modelsresets in 3 hours/)
    expect(rows[2]).toBe('Current session usepauses at 80%')
    expect(q('guild-card-session')!.textContent).toContain('27.2%')
    expect(q('guild-card-weekly')!.textContent).toContain('36%')
    const segs = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="guild-slot-segment"]'))
    expect(segs[0].style.backgroundColor).toBe('rgb(255, 0, 0)')
    expect(segs[1].style.backgroundColor).toBe('rgb(0, 255, 0)')
    expect(segs[2].style.backgroundColor).toBe('')
    expect(segs[3].style.backgroundColor).toBe('')
  })

  it('renders one segment per slot', async () => {
    setSnapshot()
    await render(createElement(GuildStatCards, { inUse: 2, total: 5, segmentColors: ['#f00', '#0f0'] }))
    const slots = q('guild-card-slots')!
    expect(slots.textContent).toContain('2 / 5 busy')
    expect(slots.textContent).toContain('3 free')
    expect(slots.querySelectorAll('[data-testid="guild-slot-segment"]').length).toBe(5)
    expect(q('guild-slots-number')!.textContent).toBe('2')
    for (const s of Array.from(slots.querySelectorAll('[data-testid="guild-slot-segment"]'))) {
      expect(s.className).toContain('h-2.5'); expect(s.className).toContain('bg-guild-track')
    }
    const track = q('guild-card-weekly')!.querySelector('.relative')!
    expect(track.className).toContain('h-2.5'); expect(track.className).toContain('bg-guild-track')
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

describe('Guild usage row visual polish', () => {
  it('uses the shared surface, gold/green bar fills and N / M busy text', async () => {
    setSnapshot({ effectiveUtilizationThreshold: 70 })
    setUsage(90, 75)
    await render(createElement(GuildStatCards, { inUse: 7, total: 10, segmentColors: [] }))
    for (const id of ['guild-card-slots', 'guild-card-weekly', 'guild-card-session']) {
      const cls = q(id)!.className
      for (const c of ['rounded-guild', 'border', 'border-line-warm', 'bg-surface']) expect(cls.split(' ')).toContain(c)
      expect(cls).not.toContain('bg-white')
    }
    expect(q('guild-card-slots')!.textContent).toContain('7 / 10 busy')
    expect(q('guild-over-hold')).not.toBeNull()
    expect(q('guild-card-weekly')!.querySelector('[data-testid="guild-bar-fill"]')!.className).toContain('bg-guild-gold')
    expect(q('guild-card-session')!.querySelector('[data-testid="guild-bar-fill"]')!.className).toContain('bg-guild-green')
    setUsage(10, 20)
    await render(createElement(GuildStatCards, { inUse: 7, total: 10, segmentColors: [] }))
    expect(q('guild-card-weekly')!.querySelector('[data-testid="guild-bar-fill"]')!.className).toContain('bg-guild-gold')
    expect(q('guild-card-session')!.querySelector('[data-testid="guild-bar-fill"]')!.className).toContain('bg-guild-green')
    expect(q('guild-card-weekly')!.querySelector('[data-testid="guild-bar-tick"]')!.className).toContain('bg-fg')
  })

  it('banner has the pause icon and peach surface', async () => {
    setSnapshot({ utilizationHold: { window: 'seven_day', percent: 91, threshold: 85, resetsAt: null } })
    await render(createElement(GuildHoldBanner))
    expect(q('home-usage-cap')).toBeNull()
    const icon = q('guild-hold-icon')!
    expect(icon.querySelector('svg')).not.toBeNull()
    expect(icon.parentElement!.firstElementChild).toBe(icon)
    const cls = q('guild-hold-banner')!.className
    expect(cls).toContain('bg-guild-peach')
    expect(cls).toContain('border-guild-banner-line')
    expect(cls).toContain('rounded-[10px]')
    const detailCls = q('guild-hold-text')!.className
    expect(detailCls).toContain('text-guild-ink-warm')
    expect(q('guild-hold-banner')!.outerHTML).not.toMatch(/text-amber-/)
    const rects = Array.from(icon.querySelectorAll('rect'))
    expect(rects.length).toBe(2)
    for (const r of rects) {
      expect(r.getAttribute('fill')).toBeNull()
      expect(r.getAttribute('stroke')).toBeNull()
    }
    const svgEl = icon.querySelector('svg')!
    expect(svgEl.getAttribute('fill')).toBe('none')
    expect(svgEl.getAttribute('stroke')).toBe('currentColor')
    expect(icon.className).toContain('text-[#8A5A0B]')
  })
})

describe('GuildHoldBanner styling (mock)', () => {
  it('uses 14px body, mock Adjust button and an outlined pause glyph', async () => {
    setSnapshot({ utilizationHold: { window: 'seven_day', percent: 36, threshold: 27, resetsAt: null } })
    await render(createElement(GuildHoldBanner))
    const banner = q('guild-hold-banner')!.className
    expect(banner).toContain('text-[14px]')
    expect(banner).not.toContain('text-[13px]')
    const adj = q('guild-adjust-limits')!.className
    for (const c of ['px-[14px]', 'rounded-[8px]', 'text-[14px]', 'text-guild-strong-warm', 'min-h-[36px]', 'border', 'border-guild-adjust-line']) expect(adj.split(/\s+/)).toContain(c)
    for (const c of ['px-2.5', 'text-[12px]', 'rounded-md']) expect(adj.split(/\s+/)).not.toContain(c)
    const svg = q('guild-hold-icon')!.querySelector('svg')!
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24')
    expect(svg.getAttribute('width')).toBe('20')
    expect(svg.getAttribute('height')).toBe('20')
    const rects = Array.from(svg.querySelectorAll('rect'))
    expect(rects.map((r) => r.getAttribute('x'))).toEqual(['6', '14'])
    for (const r of rects) {
      expect(r.getAttribute('y')).toBe('5')
      expect(r.getAttribute('width')).toBe('4')
      expect(r.getAttribute('height')).toBe('14')
      expect(r.getAttribute('rx')).toBe('1')
      expect(r.getAttribute('fill')).toBeNull()
      expect(r.getAttribute('stroke')).toBeNull()
      expect(r.getAttribute('stroke-width')).toBeNull()
    }
    expect(svg.getAttribute('fill')).toBe('none')
    expect(svg.getAttribute('stroke')).toBe('currentColor')
    expect(svg.getAttribute('stroke-width')).toBe('2')
  })
})
