// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

vi.mock('../../lib/useKnownProjects', () => ({
  useKnownProjects: () => ({ projects: [], rows: [], enriched: {}, loading: false, resolving: false }),
}))

import { EpicsWorkspace } from '../epics/EpicsWorkspace'
import { usePromptSessions } from '../../state/promptSessions'
import { useEpicUsage } from '../../state/epicUsage'
import { useSessionSelection } from '../../state/sessionSelection'
import { useSessions } from '../../state/sessions'
import { useLayout } from '../../state/layout'
import { fakePromptSessionsCreate } from '../../testUtils/fakePromptSessionsCreate'

const CWD = '/home/bilko/Projects/alpha'
const fetchSpy = vi.fn().mockResolvedValue([])
let container: HTMLDivElement
let root: Root

const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}
const render = () => act(async () => { root.render(<EpicsWorkspace cwd={CWD} />) })
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

beforeEach(async () => {
  vi.useFakeTimers()
  useLayout.setState({ focusedPanelId: 'terminal' })
  setVisibility('visible')
  fetchSpy.mockClear()
  ;(window as unknown as { api: unknown }).api = {
    app: { homeDir: vi.fn().mockResolvedValue('/home/bilko') },
    pty: { kill: vi.fn() },
    transcripts: { pathFor: vi.fn().mockResolvedValue('/tmp/t.jsonl'), usageFor: vi.fn().mockResolvedValue({}) },
    epicDelegationStats: { get: vi.fn().mockResolvedValue({ prdsQueued: 0, inlineEdits: 0 }) },
    config: {
      readText: vi.fn().mockResolvedValue({ exists: true, text: '', mtimeMs: 0, error: null }),
      readJson: vi.fn().mockResolvedValue({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: 'nf' }),
      writeJson: vi.fn().mockResolvedValue({ ok: true, mtimeMs: 0 }),
      watch: vi.fn(),
      unwatch: vi.fn(),
    },
    schedule: { listPrds: vi.fn().mockResolvedValue([]) },
    promptSessions: { create: fakePromptSessionsCreate(), onEventAppended: vi.fn() },
  }
  usePromptSessions.setState({ sessions: {}, events: {} })
  useSessionSelection.setState({ selectedByCwd: {}, newOpenByCwd: {} })
  useSessions.setState({ tabs: [], activeTabId: null })
  useEpicUsage.setState({ usage: {}, fetch: fetchSpy })
  await act(async () => { await usePromptSessions.getState().createPromptSession(CWD, 'ship the widget') })
  // hydrate() would replace the seeded Epic with the (empty) mocked index.
  usePromptSessions.setState({ hydrate: vi.fn().mockResolvedValue(undefined), hydrateArchived: vi.fn().mockResolvedValue(undefined) })
  expect(Object.keys(usePromptSessions.getState().sessions).length).toBe(1)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  delete (window as unknown as { api?: unknown }).api
})

describe('EpicsWorkspace usage poll gating (real panel focus)', () => {
  it('makes 0 fetchUsage calls over 60s while another panel is focused', async () => {
    useLayout.setState({ focusedPanelId: 'scheduler' })
    await render()
    await advance(60_000)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('loads immediately on regaining terminal focus, then every 30s', async () => {
    useLayout.setState({ focusedPanelId: 'scheduler' })
    await render()
    await act(async () => { useLayout.setState({ focusedPanelId: 'terminal' }) })
    const initial = fetchSpy.mock.calls.length
    expect(initial).toBeGreaterThanOrEqual(1)
    await advance(60_000)
    expect(fetchSpy.mock.calls.length).toBe(initial + 2)
  })

  it('makes 0 fetchUsage calls over 60s while the document is hidden', async () => {
    setVisibility('hidden')
    await render()
    await advance(60_000)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('EpicsWorkspace usage poll scope', () => {
  const idsOf = (calls: unknown[][]) => calls.flatMap(([rows]) => (rows as { id: string }[]).map((r) => r.id))
  const readsOf = (id: string) => idsOf(fetchSpy.mock.calls).filter((x) => x === id).length
  const select = (id: string) => act(async () => { useSessionSelection.getState().select(CWD, id) })
  let openId: string

  beforeEach(async () => {
    const { sessions } = usePromptSessions.getState()
    const seed = Object.values(sessions)[0]
    openId = seed.id
    const done = (id: string) => ({ ...seed, id, claudeSessionId: `sess-${id}`, status: 'completed' as const, completedAt: new Date().toISOString() })
    usePromptSessions.setState({ sessions: { ...sessions, 'done-a': done('done-a'), 'done-b': done('done-b') } })
    await select(openId)
  })

  it('polls only the open sessions plus the selected one', async () => {
    await render()
    fetchSpy.mockClear()
    await advance(30_000)
    expect(idsOf(fetchSpy.mock.calls)).toEqual([openId])

    await select('done-a')
    fetchSpy.mockClear()
    await advance(30_000)
    expect(idsOf(fetchSpy.mock.calls).sort()).toEqual([openId, 'done-a'].sort())
  })

  it('reads each other completed session once per mount', async () => {
    await render()
    expect(readsOf('done-a')).toBe(1)
    expect(readsOf('done-b')).toBe(1)

    await advance(60_000)
    await act(async () => { useLayout.setState({ focusedPanelId: 'scheduler' }) })
    await act(async () => { useLayout.setState({ focusedPanelId: 'terminal' }) })
    await select('done-a')
    await select(openId)
    expect(readsOf('done-b')).toBe(1)
  })

  it('reads a completed session again after its read failed, until one succeeds', async () => {
    fetchSpy.mockImplementation(async (rows: { id: string }[]) =>
      readsOf('done-b') <= 2 ? rows.map((r) => r.id).filter((id) => id === 'done-b') : [])
    await render()
    expect(readsOf('done-b')).toBe(1)
    await advance(30_000)
    expect(readsOf('done-b')).toBe(2)
    await advance(120_000)
    expect(readsOf('done-b')).toBe(3)
    expect(readsOf('done-a')).toBe(1)
    fetchSpy.mockReset().mockResolvedValue([])
  })

  it('does not read a completed session again when it stops being the selected one', async () => {
    await select('done-a')
    await render()
    expect(readsOf('done-a')).toBe(1)
    await select(openId)
    expect(readsOf('done-a')).toBe(1)
  })

  it('reads a session once more when it completes, then stops polling it', async () => {
    await select('done-a')
    await render()
    fetchSpy.mockClear()
    await act(async () => {
      usePromptSessions.setState((s) => ({ sessions: { ...s.sessions, [openId]: { ...s.sessions[openId], status: 'completed' } } }))
    })
    expect(readsOf(openId)).toBe(1)
    await advance(60_000)
    expect(readsOf(openId)).toBe(1)
  })

  it('makes no fetch call when there are no sessions', async () => {
    usePromptSessions.setState({ sessions: {} })
    await render()
    await advance(30_000)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
