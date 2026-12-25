import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEpicUsage, type EpicUsage } from '../epicUsage'

const CWD = '/proj'
const epics = Array.from({ length: 627 }, (_, i) => ({ id: `epic-${i}`, cwd: CWD, claudeSessionId: `sess-${i}` }))
const usageOf = (n: number): EpicUsage => ({ inputTokens: n, outputTokens: n })
const old = usageOf(1)
const fresh = usageOf(2)
const usageFor = vi.fn<(cwd: string, ids: string[]) => Promise<Record<string, EpicUsage | null>>>()
const answer = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, id === 'sess-0' ? null : fresh]))

beforeEach(() => {
  usageFor.mockReset()
  vi.stubGlobal('window', { api: { transcripts: { usageFor } } })
  useEpicUsage.setState({ usage: Object.fromEntries(epics.map((e) => [e.id, old])) })
})
afterEach(() => vi.unstubAllGlobals())

describe('useEpicUsage.fetch with 627 sessions in one cwd', () => {
  it('sends every id once, never over 500 per call, one call at a time', async () => {
    let open = 0
    let maxOpen = 0
    usageFor.mockImplementation(async (_cwd, ids) => {
      maxOpen = Math.max(maxOpen, ++open)
      await Promise.resolve()
      open--
      return answer(ids)
    })
    expect(await useEpicUsage.getState().fetch(epics)).toEqual([])

    const sent = usageFor.mock.calls.map(([, ids]) => ids)
    expect(Math.max(...sent.map((ids) => ids.length))).toBeLessThanOrEqual(500)
    expect(sent.flat()).toEqual(epics.map((e) => e.claudeSessionId))
    expect(maxOpen).toBe(1)
    const { usage } = useEpicUsage.getState()
    expect(usage['epic-0']).toBeUndefined() // answered with null
    expect(Object.keys(usage)).toHaveLength(626)
    expect(Object.values(usage).every((u) => u === fresh)).toBe(true)
  })

  it('a rejected chunk keeps its stored entries and the other chunks still land', async () => {
    let rejected: string[] = []
    usageFor.mockImplementation(async (_cwd, ids) => {
      if (usageFor.mock.calls.length === 2) {
        rejected = ids
        throw new Error('refused')
      }
      return answer(ids)
    })
    const failed = await useEpicUsage.getState().fetch(epics)

    expect(failed).toEqual(epics.filter((e) => rejected.includes(e.claudeSessionId)).map((e) => e.id))
    expect(rejected.length).toBeGreaterThan(0)
    const { usage } = useEpicUsage.getState()
    for (const e of epics.slice(1)) {
      expect(usage[e.id]).toBe(rejected.includes(e.claudeSessionId) ? old : fresh)
    }
  })
})
