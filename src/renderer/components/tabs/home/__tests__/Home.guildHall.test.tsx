// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

vi.mock('../../../../lib/useKnownProjects', async (orig) => {
  const actual = await orig<typeof import('../../../../lib/useKnownProjects')>()
  return { ...actual, useKnownProjects: () => ({ projects: [], recentSessions: [], loading: false }) }
})

vi.mock('../../../../lib/useOutsideNeedsYou', () => ({
  useOutsideNeedsYou: () => ({
    items: [{ app: 'portfolio', id: 'i1', title: 'Ship it?', why: 'Green.', link: null, options: ['Yes', 'No'], status: 'open', createdAt: '2026-11-20T10:00:00.000Z' }],
    answer: async () => ({ ok: true }),
    reload: () => {},
  }),
}))

const chatSignals = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('../../../../lib/useChatSignals', () => ({ useChatSignals: () => chatSignals.value }))

vi.mock('../../../../lib/useSessionSlots', () => ({
  useSessionSlots: () => ({ total: 5, inUse: slotHolders.value.length, holders: slotHolders.value, min: 0, max: 10, default: 5, envOverride: false }),
}))

import { Home } from '../../Home'
import { PanelFocusProvider } from '../../../../lib/panelFocus'
import { useLayout } from '../../../../state/layout'
import { useSessions } from '../../../../state/sessions'
import { useLive } from '../../../../state/live'
import { useScheduleState } from '../../../../state/scheduleState'
import { takePendingPromptSessionId } from '../../../../lib/promptSessionDeepLink'

const slotHolders = vi.hoisted(() => ({ value: [{ owner: 'scheduler:a', at: '2026-08-02T20:00:00.000Z' }] as { owner: string; at: string }[] }))

let seededSnap: any = null
let container: HTMLDivElement | null = null
let root: Root | null = null

beforeEach(() => {
  const holders = slotHolders.value
  ;(window as unknown as { api: unknown }).api = new Proxy({}, {
    get: (_t, ns) => new Proxy(() => Promise.resolve(null), {
      get: (_t2, m) => (ns === 'schedule' && m === 'sessionSlots'
        ? () => Promise.resolve({ total: 5, inUse: 1, holders, min: 0, max: 10, default: 5, envOverride: false })
        : () => Promise.resolve(null)),
    }),
  })
})

afterEach(async () => {
  await act(async () => { root?.unmount() })
  container?.remove()
  container = null
  root = null
})

async function mount(props: Record<string, unknown> = {}) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(createElement(Home, props))
    await new Promise((r) => setTimeout(r, 0))
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
  if (seededSnap) await act(async () => { useScheduleState.setState({ snapshot: seededSnap }) })
  return container
}

describe('Home — Guild Hall rooms', () => {
  it('3 open project tabs + 1 running job in the 2nd project -> 3 rooms; blur unsubscribes', async () => {
    const tab = (id: string, cwd: string) => ({ id, sessionId: `s-${id}`, label: id, cwd, pid: null, status: 'dormant', exitCode: null, startupCommand: null }) as any
    useSessions.setState({ tabs: [tab('t1', '/p/a'), tab('t2', '/p/b'), tab('t3', '/p/c')] })
    const snap = { config: { utilizationThreshold: 90 }, jobs: [{ slug: 'a', cwd: '/p/b', status: 'running', agentType: 'dev-lead' }] } as any
    useScheduleState.setState({ snapshot: snap })
    const subscribe = vi.fn()
    const unsubscribe = vi.fn()
    const orig = useLive.getState()
    useLive.setState({ subscribe, unsubscribe })
    useLayout.setState({ focusedPanelId: 'overview' } as any)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(PanelFocusProvider, { panelId: 'overview', children: createElement(Home, {}) }))
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => { useScheduleState.setState({ snapshot: snap }) })
    expect(subscribe).toHaveBeenCalledTimes(3)
    expect(subscribe).toHaveBeenCalledWith('t2', '/p/b', 's-t2')
    await act(async () => { useLayout.setState({ focusedPanelId: 'elsewhere' } as any) })
    expect(unsubscribe).toHaveBeenCalledTimes(3)
    useLive.setState({ subscribe: orig.subscribe, unsubscribe: orig.unsubscribe })
    useSessions.setState({ tabs: [] })
    useScheduleState.setState({ snapshot: null } as any)
  })
})

const tab = (id: string, cwd: string) => ({ id, sessionId: `s-${id}`, label: id, cwd, pid: null, status: 'dormant', exitCode: null, startupCommand: null }) as any
const click = async (el: Element | null) => { await act(async () => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true })) }) }
const q = (el: Element, id: string) => el.querySelector(`[data-testid="${id}"]`)
const all = (el: Element, id: string) => Array.from(el.querySelectorAll(`[data-testid="${id}"]`))

const liveOrig = useLive.getState()
function seed() {
  useLive.setState({ subscribe: vi.fn(), unsubscribe: vi.fn() })
  useSessions.setState({ tabs: [tab('t1', '/p/a'), tab('t2', '/p/b'), tab('t3', '/p/c')] })
  const snap = { config: { utilizationThreshold: 90 }, jobs: [{ slug: 'a', cwd: '/p/b', status: 'running', agentType: 'dev-lead' }] } as any
  useScheduleState.setState({ snapshot: snap })
  seededSnap = snap
}

afterEach(() => {
  useSessions.setState({ tabs: [] })
  useScheduleState.setState({ snapshot: null } as any)
  seededSnap = null
  chatSignals.value = {}
  slotHolders.value = [{ owner: 'scheduler:a', at: '2026-08-02T20:00:00.000Z' }]
  useLive.setState({ subscribe: liveOrig.subscribe, unsubscribe: liveOrig.unsubscribe })
})

describe('Home — Guild Hall page', () => {
  it('renders header, cards, board and no world canvas', async () => {
    seed()
    const el = await mount()
    expect(el.querySelector('h1')?.textContent).toBe('Guild Hall')
    expect(q(el, 'world-canvas')).toBeNull()
    expect(q(el, 'guild-subtitle')?.textContent).toBe('1 agents on the board · 2 projects idle')
    expect((q(el, 'guild-search') as HTMLInputElement).placeholder).toBe('Search agents or projects')
    expect(q(el, 'guild-card-slots')).toBeTruthy()
    expect(all(el, 'guild-room')).toHaveLength(1)
    expect(all(el, 'guild-agent-card')).toHaveLength(1)
    expect(q(el, 'guild-agent-status')?.textContent).toBe('Working')
    expect(q(el, 'guild-filter-all')?.textContent).toBe('All · 1')
    expect(q(el, 'guild-filter-needs')?.textContent).toBe('Needs me · 0')
    expect(q(el, 'guild-idle')?.textContent).toContain('Idle projects · 2 · no agents running')
  })

  it('filter Needs me hides working agents', async () => {
    seed()
    const el = await mount()
    await click(q(el, 'guild-filter-needs'))
    expect(all(el, 'guild-agent-card')).toHaveLength(0)
    await click(q(el, 'guild-filter-working'))
    expect(all(el, 'guild-agent-card')).toHaveLength(1)
  })

  it('search narrows rooms and idle projects', async () => {
    seed()
    const el = await mount()
    const input = q(el, 'guild-search') as HTMLInputElement
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      set.call(input, 'zzz')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(all(el, 'guild-agent-card')).toHaveLength(0)
    expect(q(el, 'guild-idle')).toBeNull()
  })

  it('Open on a job navigates to the scheduler', async () => {
    seed()
    const onNavigate = vi.fn()
    const el = await mount({ onNavigate })
    await click(q(el, 'guild-agent-open'))
    expect(onNavigate).toHaveBeenCalledWith('scheduler')
  })

  it('Open on a chat holder sets the pending Epic and goes to terminal', async () => {
    seed()
    useSessions.setState({ tabs: [tab('t1', '/p/a')] })
    seededSnap = { config: {}, jobs: [] }
    chatSignals.value = { e1: { running: true } }
    slotHolders.value = [{ owner: 'chat:e1', at: '2026-08-02T20:00:00.000Z' }]
    const { usePromptSessions } = await import('../../../../state/promptSessions')
    usePromptSessions.setState({ sessions: { e1: { id: 'e1', cwd: '/p/a', status: 'active', goalText: 'g', agentType: 'architect' } } } as any)
    const onNavigate = vi.fn()
    const el = await mount({ onNavigate })
    const open = q(el, 'guild-agent-open')
    await click(open)
    expect(onNavigate).toHaveBeenCalledWith('terminal')
    expect(takePendingPromptSessionId()).toBe('e1')
    usePromptSessions.setState({ sessions: {} } as any)
  })

  it('Start agent buttons call onNewSession; idle Start activates that project tab', async () => {
    seed()
    const onNewSession = vi.fn()
    const el = await mount({ onNewSession })
    await click(q(el, 'guild-start-agent'))
    expect(onNewSession).toHaveBeenCalledTimes(1)
    await click(all(el, 'guild-idle-start')[0])
    expect(onNewSession).toHaveBeenCalledTimes(2)
    expect(['t1', 't3']).toContain(useSessions.getState().activeTabId)
  })

  it('empty board shows the empty state and hides idle row when none', async () => {
    slotHolders.value = []
    const el = await mount()
    expect(q(el, 'guild-board-empty')?.textContent).toBe('No agents on the board')
    expect(q(el, 'guild-idle')).toBeNull()
  })

  it('Quest board is closed by default and toggles the needs-you rows', async () => {
    const el = await mount()
    const toggle = q(el, 'guild-quest-toggle')!
    expect(toggle.textContent).toBe('Quest board 1')
    expect(q(el, 'quest-board')).toBeNull()
    await click(toggle)
    const board = q(el, 'quest-board')!
    expect(board.textContent).toContain('Needs you')
    expect(board.textContent).toContain('Ship it?')
  })
})
