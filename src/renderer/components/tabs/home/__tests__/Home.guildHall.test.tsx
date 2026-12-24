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
import { toast } from '../../../../state/toast'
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
  it('matches the mock structurally (grid, surface token, compact Open, header icons)', async () => {
    seed()
    const el = await mount()
    const cards = [...all(el, 'guild-room'), ...all(el, 'guild-idle-card'), ...all(el, 'guild-agent-card')]
    expect(cards.length).toBeGreaterThan(0)
    for (const c of cards) expect(c.className).not.toMatch(/w-\[(240|260)px\]/)
    for (const c of [...all(el, 'guild-room'), ...all(el, 'guild-agent-card')]) expect(c.classList.contains('bg-surface')).toBe(true)
    for (const b of all(el, 'guild-agent-open')) expect(b.classList.contains('w-full')).toBe(false)
    for (const c of all(el, 'guild-agent-card')) {
      expect(c.className).not.toMatch(/\bp-\d/)
      const first = c.firstElementChild!
      expect(first.classList.contains('rounded-t-guild')).toBe(true)
      expect(first.querySelector('[data-testid="agent-sprite"]')).toBeTruthy()
    }
    const idle = all(el, 'guild-idle-start')
    expect(idle.length).toBeGreaterThan(0)
    for (const b of idle) {
      expect(b.classList.contains('border-line-warm')).toBe(true)
      expect(b.classList.contains('bg-surface')).toBe(true)
      expect(b.classList.contains('bg-bg')).toBe(false)
    }
    const search = q(el, 'guild-search')!
    expect(search.parentElement!.querySelector('svg')).toBeTruthy()
    expect(search.parentElement!.textContent).toContain('⌘K')
    expect(q(el, 'guild-quest-toggle')!.querySelector('svg')).toBeTruthy()
    expect(q(el, 'guild-start-agent')!.querySelector('svg')).toBeTruthy()
    expect(q(el, 'guild-start-agent')!.textContent!.trim()).toBe('Start agent')
    expect(q(el, 'home-refresh')).toBeNull()
    expect(q(el, 'home-updated-at')).toBeNull()
  })

  it('uses the mock type scale and square room marker', async () => {
    seed()
    const el = await mount()
    const markers = all(el, 'guild-room-marker')
    expect(markers.length).toBeGreaterThan(0)
    for (const m of markers) {
      expect(m.classList.contains('rounded-[3px]')).toBe(true)
      expect(m.classList.contains('rounded-full')).toBe(false)
      expect(m.classList.contains('h-2.5') && m.classList.contains('w-2.5')).toBe(true)
    }
    const h1 = el.querySelector('h1')!
    for (const c of ['text-[28px]', 'font-bold', 'leading-[1.2]']) expect(h1.classList.contains(c)).toBe(true)
    const missions = all(el, 'guild-agent-mission')
    expect(missions.length).toBeGreaterThan(0)
    for (const m of missions) for (const c of ['text-[14px]', 'font-semibold', 'rounded-full', 'truncate']) expect(m.classList.contains(c)).toBe(true)
    for (const r of all(el, 'guild-agent-role')) expect(r.classList.contains('text-[13px]')).toBe(true)
    const opens = all(el, 'guild-agent-open')
    expect(opens.length).toBeGreaterThan(0)
    for (const o of opens) for (const c of ['text-[13px]', 'font-medium', 'min-h-[36px]', 'px-3', 'rounded-lg', 'self-end']) expect(o.classList.contains(c)).toBe(true)
  })

  it('renders header, cards, board and no world canvas', async () => {
    seed()
    const el = await mount()
    expect(el.querySelector('h1')?.textContent).toBe('Guild Hall')
    expect(q(el, 'world-canvas')).toBeNull()
    expect(q(el, 'guild-subtitle')?.textContent).toBe('1 agents on the board · 2 projects idle')
    expect((q(el, 'guild-search') as HTMLInputElement).placeholder).toBe('Mission, agent, project')
    expect(q(el, 'guild-card-slots')).toBeTruthy()
    expect(all(el, 'guild-room')).toHaveLength(1)
    expect(all(el, 'guild-agent-card')).toHaveLength(1)
    expect(q(el, 'guild-agent-status')?.textContent).toBe('Working')
    expect(q(el, 'guild-filter-all')?.textContent).toBe('All · 1')
    expect(q(el, 'guild-filter-needs')?.textContent).toBe('Needs me · 0')
    expect(q(el, 'guild-idle')?.textContent).toContain('Idle projects 2 · no agents running')
  })

  it('idle count reads "<K> · no agents running" with mock header sizes', async () => {
    seed()
    useSessions.setState({ tabs: [tab('t1', '/p/a'), tab('t2', '/p/b'), tab('t3', '/p/c'), tab('t4', '/p/d'), tab('t5', '/p/e')] })
    const el = await mount()
    const c = q(el, 'guild-idle-count')!
    expect(c.textContent).toBe('4 · no agents running')
    expect(c.textContent!.startsWith('·')).toBe(false)
    expect(q(el, 'guild-idle')!.textContent).toContain('Idle projects 4 · no agents running')
    for (const k of ['text-[14px]', 'font-medium', 'px-[14px]']) expect(q(el, 'guild-quest-toggle')!.classList.contains(k)).toBe(true)
    for (const k of ['text-[14px]', 'font-semibold', 'px-4']) expect(q(el, 'guild-start-agent')!.classList.contains(k)).toBe(true)
    const search = q(el, 'guild-search')!
    expect(search.classList.contains('text-[14px]')).toBe(true)
    expect(search.closest('label')!.classList.contains('w-[260px]')).toBe(true)
    const meta = el.querySelector('[data-testid="guild-board"] h2')!.nextElementSibling!
    expect(meta.classList.contains('text-[13px]')).toBe(true)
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
    expect(q(el, 'guild-board')!.textContent).toContain('No missions, agents or projects match')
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

  it('idle Start agent requests the New Session card for that project', async () => {
    seed()
    useLayout.setState({ newSessionRequest: null, epicsWorkspaceOpen: false } as any)
    const onNewSession = vi.fn()
    const onNavigate = vi.fn()
    const el = await mount({ onNewSession, onNavigate })
    await click(all(el, 'guild-idle-start')[0])
    const cwd = useLayout.getState().newSessionRequest?.cwd
    expect(['/p/a', '/p/c']).toContain(cwd)
    const t = useSessions.getState().tabs.find((x) => x.cwd === cwd)!
    expect(useSessions.getState().activeTabId).toBe(t.id)
    expect(useLayout.getState().epicsWorkspaceOpen).toBe(true)
    expect(onNavigate).toHaveBeenCalledWith('terminal')
    expect(onNewSession).not.toHaveBeenCalled()
    useLayout.setState({ newSessionRequest: null } as any)
  })

  it('header Start agent requests the card for the active project tab', async () => {
    seed()
    useSessions.setState({ activeTabId: 't2' })
    useLayout.setState({ newSessionRequest: null } as any)
    const onNewSession = vi.fn()
    const onNavigate = vi.fn()
    const el = await mount({ onNewSession, onNavigate })
    await click(q(el, 'guild-start-agent'))
    expect(useLayout.getState().newSessionRequest).toEqual({ cwd: '/p/b' })
    expect(onNavigate).toHaveBeenCalledWith('terminal')
    expect(onNewSession).not.toHaveBeenCalled()
    useLayout.setState({ newSessionRequest: null } as any)
  })

  it('header Start agent with no project tabs opens the Start Project dialog', async () => {
    useSessions.setState({ tabs: [], activeTabId: null })
    useLayout.setState({ newSessionRequest: null } as any)
    const onNewSession = vi.fn()
    const el = await mount({ onNewSession })
    await click(q(el, 'guild-start-agent'))
    expect(onNewSession).toHaveBeenCalledTimes(1)
    expect(useLayout.getState().newSessionRequest).toBeNull()
  })

  it('idle Start agent whose tab vanished falls back to onNewSession + toast.error', async () => {
    seed()
    useLayout.setState({ newSessionRequest: null } as any)
    const err = vi.spyOn(toast, 'error').mockImplementation(() => undefined as any)
    const onNewSession = vi.fn()
    const el = await mount({ onNewSession })
    const btn = all(el, 'guild-idle-start')[0]
    // Tab closed between render and press.
    useSessions.setState({ tabs: [] })
    await click(btn)
    expect(onNewSession).toHaveBeenCalledTimes(1)
    expect(err).toHaveBeenCalledTimes(1)
    expect(useLayout.getState().newSessionRequest).toBeNull()
    err.mockRestore()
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

describe('Home — Guild Hall steps and Open', () => {
  const liveTab = (tabId: string, cwd: string, extra: Record<string, unknown> = {}) => ({
    tabId, sessionUuid: `u-${tabId}`, cwd, path: null, todos: [], lastToolUses: [], plans: [], agents: [],
    usage: {}, lastEventAt: Date.now(), activityRing: [], activitySeq: 0, ...extra,
  }) as any
  const steps = (el: Element) => all(el, 'guild-agent-card').map((c) => q(c, 'guild-agent-step')?.textContent)

  it('scheduler step = job title', async () => {
    seed()
    seededSnap = { config: {}, jobs: [{ slug: 'a', cwd: '/p/b', status: 'running', agentType: 'dev-lead', title: 'Fix the board' }] }
    const el = await mount()
    expect(steps(el)).toEqual(['Fix the board'])
  })

  it('scheduler job with no title falls back to Starting…', async () => {
    seed()
    const el = await mount()
    expect(steps(el)).toEqual(['Starting…'])
  })

  it('live step = newest activityRing label, else in_progress todo; Open activates the tab', async () => {
    seed()
    slotHolders.value = []
    useLive.setState({ tabs: { t2: liveTab('t2', '/p/b', { activityRing: [{ id: 1, kind: 'tool', at: 1, label: 'old' }, { id: 2, kind: 'tool', at: 2, label: 'Bash · npm test' }] }) } })
    const onNavigate = vi.fn()
    const el = await mount({ onNavigate })
    expect(steps(el)).toEqual(['Bash · npm test'])
    await click(q(el, 'guild-agent-open'))
    expect(onNavigate).toHaveBeenCalledWith('terminal')
    expect(useSessions.getState().activeTabId).toBe('t2')
    useLive.setState({ tabs: {} })
  })

  it('live todo fallback and empty live entry -> Starting…', async () => {
    seed()
    slotHolders.value = []
    useLive.setState({ tabs: {
      t1: liveTab('t1', '/p/a', { todos: [{ content: 'a', status: 'completed' }, { content: 'Write tests', status: 'in_progress' }] }),
      t3: liveTab('t3', '/p/c'),
    } })
    const el = await mount()
    expect(steps(el).sort()).toEqual(['Starting…', 'Write tests'])
    useLive.setState({ tabs: {} })
  })

  it('guildSteps leaves a live owner with no useLive entry out (board shows Starting…)', async () => {
    const { guildSteps } = await import('../../Home')
    expect(guildSteps(['live:gone'], { jobs: [], live: {}, chats: {} })).toEqual({})
  })

  it('chat step = last assistant turn; multi-line collapsed with ellipsis at 80', async () => {
    seed()
    useSessions.setState({ tabs: [tab('t1', '/p/a')] })
    seededSnap = { config: {}, jobs: [] }
    const long = `Line one\n\nline two ${'x'.repeat(120)}`
    const { useChat } = await import('../../../../state/chat')
    const chat = { running: true, queuedPosition: 0, stream: '', liveToolUses: [], ticketHistory: [], turns: [
      { id: '1', role: 'assistant', text: 'earlier', at: 1 }, { id: '2', role: 'user', text: 'hi', at: 2 }, { id: '3', role: 'assistant', text: long, at: 3 },
    ] } as any
    useChat.setState({ chats: { e1: chat } } as any)
    chatSignals.value = { e1: chat }
    slotHolders.value = [{ owner: 'chat:e1', at: '2026-08-02T20:00:00.000Z' }]
    const { usePromptSessions } = await import('../../../../state/promptSessions')
    usePromptSessions.setState({ sessions: { e1: { id: 'e1', cwd: '/p/a', status: 'active', goalText: 'g', agentType: 'architect' } } } as any)
    const el = await mount()
    const s = steps(el)[0]!
    expect(s).not.toContain('\n')
    expect(s.length).toBe(80)
    expect(s.endsWith('…')).toBe(true)
    expect(s.startsWith('Line one line two x')).toBe(true)
    usePromptSessions.setState({ sessions: {} } as any)
    useChat.setState({ chats: {} } as any)
  })

  it('Open on a scheduler owner navigates to scheduler; Working label shows its count', async () => {
    seed()
    const onNavigate = vi.fn()
    const el = await mount({ onNavigate })
    expect(q(el, 'guild-filter-working')?.textContent).toBe('Working · 1')
    await click(q(el, 'guild-agent-open'))
    expect(onNavigate).toHaveBeenCalledWith('scheduler')
  })
})

describe('Home — Guild Hall mission tag', () => {
  const seedChat = async (epic: Record<string, unknown>) => {
    seed()
    useSessions.setState({ tabs: [tab('t1', '/p/a')] })
    seededSnap = { config: {}, jobs: [] }
    chatSignals.value = { e1: { running: true } }
    slotHolders.value = [{ owner: 'chat:e1', at: '2026-08-02T20:00:00.000Z' }]
    const { usePromptSessions } = await import('../../../../state/promptSessions')
    const set = (e: Record<string, unknown>) =>
      usePromptSessions.setState({ sessions: { e1: { id: 'e1', cwd: '/p/a', status: 'active', goalText: 'g', ...e } } } as any)
    set(epic)
    return { set, clear: () => usePromptSessions.setState({ sessions: {} } as any) }
  }

  it('a running validator job shows Validator, with "job" as the name below', async () => {
    seed()
    seededSnap = { config: {}, jobs: [{ slug: 'a', cwd: '/p/b', status: 'running', agentType: 'validator' }] }
    const el = await mount()
    const tag = q(el, 'guild-agent-mission')!
    expect(tag.textContent).toBe('Validator')
    expect(tag.getAttribute('title')).toBe('Validator')
    for (const c of ['bg-sage-dark', 'text-white']) expect(tag.classList.contains(c)).toBe(true)
    expect(tag.parentElement!.firstElementChild).toBe(tag)
    expect(tag.parentElement!.lastElementChild).toBe(q(el, 'guild-agent-status'))
    expect(q(el, 'guild-agent-role')!.textContent).toBe('job')
  })

  it('a dev-lead job shows Dev lead, with "job" below', async () => {
    seed()
    const el = await mount()
    expect(q(el, 'guild-agent-mission')!.textContent).toBe('Dev lead')
    expect(q(el, 'guild-agent-role')!.textContent).toBe('job')
  })

  it('a job run by a named agent shows its Epic mission, with "sm job" below', async () => {
    seed()
    seededSnap = { config: {}, jobs: [{ slug: 'a', cwd: '/p/b', status: 'running', agentType: 'sm', sourcePromptId: 'e1' }] }
    const { usePromptSessions } = await import('../../../../state/promptSessions')
    usePromptSessions.setState({ sessions: { e1: { id: 'e1', cwd: '/p/b', status: 'active', goalText: 'g', agentType: 'sm', tag: 'bug' } } } as any)
    const el = await mount()
    expect(q(el, 'guild-agent-mission')!.textContent).toBe('Bug')
    const role = q(el, 'guild-agent-role')!
    expect(role.textContent).toBe('sm job')
    expect(role.getAttribute('title')).toBe('sm job')
    usePromptSessions.setState({ sessions: {} } as any)
  })

  it('a chat shows its Epic tag with the agent below, and follows a tag change with no remount', async () => {
    const { set, clear } = await seedChat({ agentType: 'sm', tag: 'bug' })
    const el = await mount()
    const card = q(el, 'guild-agent-card')
    expect(q(el, 'guild-agent-mission')!.textContent).toBe('Bug')
    expect(q(el, 'guild-agent-role')!.textContent).toBe('sm')
    expect(q(el, 'guild-agent-role')!.parentElement).toBe(q(el, 'guild-agent-step')!.parentElement)
    await act(async () => { set({ agentType: 'sm', tag: 'feature' }) })
    expect(q(el, 'guild-agent-mission')!.textContent).toBe('Feature')
    expect(q(el, 'guild-agent-card')).toBe(card)
    clear()
  })

  it('an Epic with no tag shows No mission', async () => {
    const { clear } = await seedChat({ agentType: 'sm' })
    const el = await mount()
    expect(q(el, 'guild-agent-mission')!.textContent).toBe('No mission')
    clear()
  })

  it('an unknown agent keeps its role on top and only the step below', async () => {
    seed()
    slotHolders.value = [{ owner: 'scheduler:orphan', at: '2026-08-02T20:00:00.000Z' }]
    const el = await mount()
    expect(q(el, 'guild-agent-mission')).toBeNull()
    const role = q(el, 'guild-agent-role')!
    expect(role.textContent).toBe('unknown')
    expect(role.parentElement).toBe(q(el, 'guild-agent-status')!.parentElement)
    expect(q(el, 'guild-agent-step')!.parentElement!.textContent).toBe('Not linked to a known project')
  })
})
