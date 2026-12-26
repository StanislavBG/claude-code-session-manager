// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import type { NavKey } from '../../../lib/navKey'

const slots = vi.hoisted(() => ({ holders: [] as { owner: string; at: string }[] }))
vi.mock('../../../lib/useSessionSlots', () => ({
  useSessionSlots: () => ({ total: 5, inUse: slots.holders.length, holders: slots.holders, min: 0, max: 10, default: 5, envOverride: false }),
}))
vi.mock('../../../lib/useChatSignals', () => ({ useChatSignals: () => ({ 'epic-beta': { running: true } }) }))
vi.mock('../../../lib/useOutsideNeedsYou', () => ({
  useOutsideNeedsYou: () => ({ items: [], answer: async () => ({ ok: true }), reload: () => {} }),
}))
vi.mock('../../../lib/useKnownProjects', async (orig) => ({
  ...(await orig<typeof import('../../../lib/useKnownProjects')>()),
  useKnownProjects: () => ({ projects: [], recentSessions: [], loading: false }),
}))
// The real workspace owns the deep-link listener under test; its panes do not matter here.
vi.mock('../../layout/SidebarSessions', () => ({ SidebarSessions: () => null }))
vi.mock('../../epics/EpicDetail', () => ({ EpicDetail: () => null, liveWorktreeDir: () => undefined }))
vi.mock('../../epics/EpicComposer', () => ({ EpicComposer: () => null, canCompose: () => false }))
vi.mock('../../epics/EpicApprovalBar', () => ({ EpicApprovalBar: () => null }))
vi.mock('../../epics/NewEpicCard', () => ({ NewEpicCard: () => null }))
vi.mock('../../../lib/useEpicList', () => ({
  useEpicSync: () => {},
  useEpicListData: () => ({ epics: [], snapshots: {}, events: {} }),
}))

import { Home } from '../Home'
import { EpicsWorkspace } from '../../epics/EpicsWorkspace'
import { takePendingPromptSessionId } from '../../../lib/promptSessionDeepLink'
import { useLive } from '../../../state/live'
import { usePromptSessions, type PromptSession } from '../../../state/promptSessions'
import { useScheduleState } from '../../../state/scheduleState'
import { useSessionSelection } from '../../../state/sessionSelection'
import { useSessions, type SessionTab } from '../../../state/sessions'

const ALPHA = '/home/user/Projects/alpha'
const BETA = '/home/user/Projects/beta'
const EPIC = 'epic-beta'
const JOB = '10-beta-job'

const tab = (id: string, cwd: string): SessionTab => ({
  id, sessionId: id, label: id, cwd, pid: null,
  status: 'dormant', exitCode: null, startupCommand: null, presetId: null, generation: 0,
})
const alphaTab = tab('tab-alpha', ALPHA)
const betaTab = tab('tab-beta', BETA)

const setJobs = (jobs: unknown[]) =>
  useScheduleState.setState({ snapshot: { config: {}, jobs } } as unknown as Partial<ReturnType<typeof useScheduleState.getState>>)
const betaJob = (cwd: string | null = BETA) => ({ slug: JOB, cwd, status: 'running', agentType: 'dev-lead' })

/** Mounts the active tab's workspace the way TerminalStage does while Home is on top. */
function Stage() {
  const active = useSessions((s) => s.tabs.find((t) => t.id === s.activeTabId))
  return active ? <EpicsWorkspace key={active.id} cwd={active.cwd} /> : null
}

const liveOrig = useLive.getState()
let container: HTMLDivElement
let root: Root
let onNavigate: ReturnType<typeof vi.fn<(k: NavKey) => void>>
/** Active project folder at the moment Home navigated. */
let cwdAtNavigate: string | undefined

const tabCwds = () => useSessions.getState().tabs.map((t) => t.cwd)
const activeCwd = () => {
  const { tabs, activeTabId } = useSessions.getState()
  return tabs.find((t) => t.id === activeTabId)?.cwd
}

/** Renders the board with one card, then clicks Open. `beforeClick` changes a store after the last render. */
async function openCard(owner: string, opts: { withStage?: boolean; beforeClick?: () => void } = {}) {
  slots.holders = owner.startsWith('live:') ? [] : [{ owner, at: '2026-12-25T20:00:00.000Z' }]
  await act(async () => {
    root.render(<><Home onNavigate={onNavigate} />{opts.withStage && <Stage />}</>)
  })
  await act(async () => { setJobs([betaJob()]) })
  const open = container.querySelectorAll<HTMLButtonElement>('[data-testid="guild-agent-open"]')
  expect(open).toHaveLength(1)
  await act(async () => {
    opts.beforeClick?.()
    open[0].click()
  })
}

beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = new Proxy({}, {
    get: () => new Proxy({}, { get: () => () => Promise.resolve(null) }),
  })
  takePendingPromptSessionId()
  cwdAtNavigate = undefined
  onNavigate = vi.fn(() => { cwdAtNavigate = activeCwd() })
  useLive.setState({ tabs: {}, subscribe: vi.fn(), unsubscribe: vi.fn() })
  useSessionSelection.setState({ selectedByCwd: {}, newOpenByCwd: {} })
  usePromptSessions.setState({
    sessions: { [EPIC]: { id: EPIC, cwd: BETA, goalText: 'Score signals', status: 'active', agentType: 'sm' } as PromptSession },
    events: {},
  })
  setJobs([betaJob()])
  useSessions.setState({ tabs: [alphaTab, betaTab], activeTabId: 'tab-alpha' })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  takePendingPromptSessionId()
  usePromptSessions.setState({ sessions: {}, events: {} })
  useScheduleState.setState({ snapshot: null })
  useSessions.setState({ tabs: [], activeTabId: null })
  useLive.setState({ tabs: {}, subscribe: liveOrig.subscribe, unsubscribe: liveOrig.unsubscribe })
  delete (window as unknown as { api?: unknown }).api
})

describe.each([
  ['chat', `chat:${EPIC}`, 'terminal'],
  ['job', `scheduler:${JOB}`, 'scheduler'],
] as const)('Guild board > Open on a %s card of another project', (_kind, owner, nav) => {
  it("activates the project's existing tab, then navigates", async () => {
    await openCard(owner)
    expect(useSessions.getState().activeTabId).toBe('tab-beta')
    expect(tabCwds()).toEqual([ALPHA, BETA])
    expect(onNavigate).toHaveBeenCalledTimes(1)
    expect(onNavigate).toHaveBeenCalledWith(nav)
    expect(cwdAtNavigate).toBe(BETA)
  })

  it('adds one tab when the project has none, then navigates', async () => {
    // Tab closed between render and press.
    await openCard(owner, { beforeClick: () => useSessions.setState({ tabs: [alphaTab] }) })
    expect(tabCwds()).toEqual([ALPHA, BETA])
    expect(activeCwd()).toBe(BETA)
    expect(onNavigate).toHaveBeenCalledWith(nav)
    expect(cwdAtNavigate).toBe(BETA)
  })

  it('adds one tab for a project that never had one, then navigates', async () => {
    useSessions.setState({ tabs: [alphaTab] })
    await openCard(owner)
    expect(tabCwds()).toEqual([ALPHA, BETA])
    expect(activeCwd()).toBe(BETA)
    expect(onNavigate).toHaveBeenCalledTimes(1)
    expect(onNavigate).toHaveBeenCalledWith(nav)
    expect(cwdAtNavigate).toBe(BETA)
  })

  it('names the project on the card only in the Other projects room', async () => {
    useSessions.setState({ tabs: [alphaTab] })
    slots.holders = [{ owner, at: '2026-12-25T20:00:00.000Z' }, { owner: 'scheduler:gone', at: '2026-12-25T20:00:00.000Z' }]
    await act(async () => { root.render(<Home onNavigate={onNavigate} />) })
    await act(async () => { setJobs([betaJob()]) })
    const texts = (id: string) => [...container.querySelectorAll(`[data-testid="${id}"]`)].map((e) => e.textContent)
    const cards = () => [...container.querySelectorAll<HTMLElement>('[data-testid="guild-agent-card"]')]
    const known = cards().find((c) => c.dataset.status === 'working')!
    const unknown = cards().find((c) => c.dataset.status === 'unassigned')!
    expect(cards()).toHaveLength(2)
    expect(known.querySelector('[data-testid="guild-agent-project"]')?.textContent).toBe('beta')
    expect(known.querySelector('[data-testid="guild-agent-open"]')).not.toBeNull()
    expect(unknown.textContent).toContain('Unassigned')
    expect(unknown.textContent).toContain('Not linked to a known project')
    expect(unknown.querySelector('[data-testid="guild-agent-project"]')).toBeNull()
    expect(unknown.querySelector('[data-testid="guild-agent-open"]')).toBeNull()
    expect(texts('guild-filter-working')).toEqual(['Working · 1'])

    // Its project gets a tab: the card moves to that room, which already carries the name.
    await act(async () => { useSessions.setState({ tabs: [alphaTab, betaTab] }) })
    expect(cards()).toHaveLength(2)
    expect(texts('guild-agent-project')).toEqual([])
  })

  it('matches a tab whose folder ends in a slash, as the rooms do', async () => {
    useSessions.setState({ tabs: [alphaTab, tab('tab-beta', `${BETA}/`)] })
    await openCard(owner)
    expect(useSessions.getState().activeTabId).toBe('tab-beta')
    expect(useSessions.getState().tabs).toHaveLength(2)
  })

  it('keeps the active tab when it already belongs to the project', async () => {
    useSessions.setState({ tabs: [alphaTab, betaTab, tab('tab-beta-2', BETA)], activeTabId: 'tab-beta-2' })
    await openCard(owner)
    expect(useSessions.getState().activeTabId).toBe('tab-beta-2')
    expect(onNavigate).toHaveBeenCalledWith(nav)
  })
})

it("a chat card selects the session under its own project while another project's workspace is mounted", async () => {
  await openCard(`chat:${EPIC}`, { withStage: true })
  expect(useSessionSelection.getState().selectedByCwd[BETA]).toBe(EPIC)
  expect(useSessionSelection.getState().selectedByCwd[ALPHA] ?? null).toBeNull()
})

it('a live card activates its own tab and goes to Sessions', async () => {
  useLive.setState({
    tabs: { 'tab-beta': { tabId: 'tab-beta', cwd: BETA, sessionUuid: 'other', lastEventAt: Date.now(), activityRing: [], todos: [] } },
  } as unknown as Partial<ReturnType<typeof useLive.getState>>)
  await openCard('live:tab-beta')
  expect(useSessions.getState().activeTabId).toBe('tab-beta')
  expect(tabCwds()).toEqual([ALPHA, BETA])
  expect(onNavigate).toHaveBeenCalledWith('terminal')
  expect(takePendingPromptSessionId()).toBeNull()
})

describe('Guild board > Open when the project is not known', () => {
  const setEpics = (sessions: Record<string, PromptSession>) => usePromptSessions.setState({ sessions })
  it.each([
    ['chat with an unknown session', `chat:${EPIC}`, 'terminal', () => setEpics({})],
    ['chat with no folder', `chat:${EPIC}`, 'terminal', () => setEpics({ [EPIC]: { id: EPIC, goalText: 'g' } as PromptSession })],
    ['unknown job', `scheduler:${JOB}`, 'scheduler', () => setJobs([])],
    ['job with no folder', `scheduler:${JOB}`, 'scheduler', () => setJobs([betaJob(null)])],
    ['job with no queue loaded', `scheduler:${JOB}`, 'scheduler', () => useScheduleState.setState({ snapshot: null })],
  ] as const)('%s: navigates and leaves the tabs alone', async (_name, owner, nav, beforeClick) => {
    await openCard(owner, { beforeClick })
    expect(tabCwds()).toEqual([ALPHA, BETA])
    expect(useSessions.getState().activeTabId).toBe('tab-alpha')
    expect(onNavigate).toHaveBeenCalledTimes(1)
    expect(onNavigate).toHaveBeenCalledWith(nav)
    expect(takePendingPromptSessionId()).toBe(nav === 'terminal' ? EPIC : null)
  })
})
