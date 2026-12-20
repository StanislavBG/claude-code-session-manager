import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { chatTimeMarkerIds } from '../chatTimeMarkers'

const prevTz = process.env.TZ
beforeAll(() => { process.env.TZ = 'America/Los_Angeles' })
afterAll(() => { process.env.TZ = prevTz })

const T = (iso: string) => Date.parse(iso)
type R = 'user' | 'assistant' | 'event'
const turn = (id: string, role: R, iso: string) => ({ id, role, at: T(iso) })

describe('chatTimeMarkerIds', () => {
  it('marks the first user/assistant turn, skipping events', () => {
    const ids = chatTimeMarkerIds([turn('e', 'event', '2026-12-19T20:00:00Z'), turn('u', 'user', '2026-12-19T20:01:00Z'), turn('a', 'assistant', '2026-12-19T20:02:00Z')])
    expect([...ids]).toEqual(['u'])
  })
  it('30-minute rule: 29m gap no marker, 30m gap marker', () => {
    const ids = chatTimeMarkerIds([
      turn('1', 'user', '2026-12-19T20:00:00Z'),
      turn('2', 'assistant', '2026-12-19T20:29:00Z'),
      turn('3', 'user', '2026-12-19T20:59:00Z'),
    ])
    expect([...ids]).toEqual(['1', '3'])
  })
  it('new local day gets a marker even within 30 minutes', () => {
    // 23:50 PST and 00:05 PST next day
    const ids = chatTimeMarkerIds([turn('1', 'user', '2026-12-19T07:50:00Z'), turn('2', 'assistant', '2026-12-19T08:05:00Z')])
    expect([...ids]).toEqual(['1', '2'])
  })
})
