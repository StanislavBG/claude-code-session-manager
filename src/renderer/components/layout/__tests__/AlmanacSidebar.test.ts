// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest'

vi.mock('../../../lib/useKnownProjects', () => ({
  useKnownProjects: () => ({ projects: [], rows: [], enriched: {}, loading: false, resolving: false }),
}))

import { AlmanacSidebar } from '../AlmanacSidebar'
import { usePromptSessions } from '../../../state/promptSessions'
import { useSessionSelection } from '../../../state/sessionSelection'
import { useEpicsPrefs } from '../../../state/epicsPrefs'
import { useScheduleState } from '../../../state/scheduleState'
import { useSessions } from '../../../state/sessions'
import { useLayout } from '../../../state/layout'
import { useUiChromePrefs } from '../../../state/uiChromePrefs'

const UI_CHROME_PREFS_DEFAULTS = {
  sidebarWidth: 252,
  sidebarCollapsed: false,
  collapsedGroups: [] as string[],
  learningPanelCollapsed: false,
  tourCompletedAt: null as number | null,
  density: 'roomy' as const,
  hydrated: false,
}

// AlmanacSidebar persists rail/collapse state through the disk-backed
// uiChromePrefs store (window.api.config.readJson/writeJson), not
// localStorage — mock the IPC bridge and reset the store between tests so
// one test's rail toggle doesn't leak into the next.
beforeEach(() => {
  Element.prototype.scrollBy = vi.fn() as any // jsdom has none; j/k scroll the list
  ;(globalThis as any).window.api = {
    config: {
      readJson: vi.fn().mockResolvedValue({ exists: false }),
      writeJson: vi.fn().mockResolvedValue(undefined),
    },
    // The project face also mounts the session list and its hot keys.
    schedule: { listPrds: vi.fn().mockResolvedValue([]) },
    promptSessions: { onEventAppended: vi.fn(() => () => {}) },
  }
  usePromptSessions.setState({
    sessions: {},
    events: {},
    // The real hydrate would replace seeded sessions with the empty stub's.
    hydrate: vi.fn().mockResolvedValue(undefined),
    hydrateArchived: vi.fn().mockResolvedValue(undefined),
  })
  useSessionSelection.setState({ selectedByCwd: {}, newOpenByCwd: {} })
  useEpicsPrefs.setState({ pins: {}, group: 'status', sort: 'recent', hydrated: true, pinsCwd: null })
})

afterEach(() => {
  delete (globalThis as any).window?.api
  useUiChromePrefs.setState({ ...UI_CHROME_PREFS_DEFAULTS })
  useScheduleState.setState({ snapshot: null, loaded: false })
  useSessions.setState({ tabs: [], activeTabId: null })
  useLayout.setState({ navFace: 'home', epicsWorkspaceOpen: false })
})

/** Seed a scheduler snapshot with one running job per given cwd. */
function seedRunningJobs(cwds: string[]) {
  const jobs = cwds.map((cwd, i) => ({
    slug: `job-${i}`,
    title: `Job ${i}`,
    cwd,
    status: 'running',
    parallelGroup: 0,
    estimateMinutes: null,
    bodyPreview: '',
    runId: null,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    error: null,
  }))
  useScheduleState.setState({ snapshot: { jobs } as never, loaded: true })
}

function seedActiveTab(cwd: string | null, status: 'dormant' | 'running' = 'dormant') {
  if (cwd === null) {
    useSessions.setState({ tabs: [], activeTabId: null })
    return
  }
  useSessions.setState({
    tabs: [{ id: 'tab-1', cwd, status } as never],
    activeTabId: 'tab-1',
  })
}

function schedulerDotCount(container: HTMLElement): number {
  return container.querySelectorAll('[title="live activity"]').length
}

function mount(active: 'overview' | 'scheduler' | 'terminal' = 'overview', onNavigate: (k: string) => void = () => {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      createElement(AlmanacSidebar, {
        active,
        onNavigate,
        onNewSession: () => {},
      }),
    )
  })
  return { container, root }
}

describe('AlmanacSidebar', () => {
  it('renders project rows on one line, with the hint as the tooltip', () => {
    // Project face (navFace is real state now, not derived from `active` —
    // see state/layout.ts).
    seedActiveTab('/tmp/project')
    useLayout.setState({ navFace: 'project' })
    const { container, root } = mount('scheduler')
    try {
      const row = container.querySelector('[data-testid="tour-scheduler"]') as HTMLElement
      expect(row.textContent).toBe('Scheduler')
      expect(row.title).toBe("This project's live PRD queue + scheduler policy")
      expect(row.className.split(' ')).toContain('h-[30px]')
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  // The Project face is a short flat list — three section headers over a
  // handful of rows was more chrome than signal. Grouping still exists in
  // navGroups.ts (it drives the page eyebrow), it just isn't rendered here.
  it('renders the project face flat — no section headers or descriptions', () => {
    seedActiveTab('/tmp/project')
    useLayout.setState({ navFace: 'project' })
    const { container, root } = mount('scheduler')
    try {
      const nav = container.querySelector('[data-testid="tour-leftnav"]')
      const text = nav?.textContent ?? ''

      const menu = nav?.querySelector('[data-testid="sidebar-menu"]')
      expect(menu?.querySelectorAll('[aria-expanded]').length).toBe(0)
      expect(text).not.toContain('Where you do the work')
      expect(text).not.toContain('How Claude behaves')
      expect(text).not.toContain('One-off utilities')

      // …but every project-face row is still there, in NAV_ITEMS order.
      for (const label of ['Project Home', 'Sessions', 'File Explorer', 'Scheduler', 'Claude config']) {
        expect(text).toContain(label)
      }
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  // History is the machine-wide analytics screen; it lives on Home only.
  it('omits History from the project face and keeps it on the home face', () => {
    seedActiveTab('/tmp/project')
    useLayout.setState({ navFace: 'project' })
    const projectMount = mount('scheduler')
    try {
      const text = projectMount.container.querySelector('[data-testid="tour-leftnav"]')?.textContent ?? ''
      expect(text).not.toContain('History')
      expect(text).not.toContain('Spend, tokens and time across every project')
    } finally {
      act(() => projectMount.root.unmount())
      projectMount.container.remove()
    }

    useLayout.setState({ navFace: 'home' })
    const homeMount = mount()
    try {
      const text = homeMount.container.querySelector('[data-testid="tour-leftnav"]')?.textContent ?? ''
      expect(text).toContain('History')
      expect(text).toContain('Spend, tokens and time across every project')
    } finally {
      act(() => homeMount.root.unmount())
      homeMount.container.remove()
    }
  })

  // Scheduler is cwd-scoped end to end (per-project PRD dirs + queue shards),
  // so it lives on the Project face only — the Home face would have needed a
  // federated all-projects view we've postponed.
  it('omits Scheduler from the home face and keeps it on the project face', () => {
    useLayout.setState({ navFace: 'home' })
    const homeMount = mount()
    try {
      const text = homeMount.container.querySelector('[data-testid="tour-leftnav"]')?.textContent ?? ''
      expect(text).not.toContain('Scheduler')
      expect(text).not.toContain('live PRD queue')
      expect(homeMount.container.querySelector('[data-testid="tour-scheduler"]')).toBeNull()
    } finally {
      act(() => homeMount.root.unmount())
      homeMount.container.remove()
    }

    seedActiveTab('/tmp/project')
    useLayout.setState({ navFace: 'project' })
    const projectMount = mount('scheduler')
    try {
      const text = projectMount.container.querySelector('[data-testid="tour-leftnav"]')?.textContent ?? ''
      expect(text).toContain('Scheduler')
      expect(projectMount.container.querySelector('[data-testid="tour-scheduler"]')).not.toBeNull()
    } finally {
      act(() => projectMount.root.unmount())
      projectMount.container.remove()
    }
  })

  it('keeps section headers on the home face', () => {
    useLayout.setState({ navFace: 'home' })
    const { container, root } = mount()
    try {
      const text = container.querySelector('[data-testid="tour-leftnav"]')?.textContent ?? ''
      expect(text).toContain('Workspace')
      expect(text).toContain('Where you do the work — sessions, files, and everything currently running.')
      expect(text).toContain('Claude Code')
      expect(text).toContain('How Claude behaves — changes here apply to every session you start.')
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it('shows the Session Manager group with App Settings on the home face', () => {
    useLayout.setState({ navFace: 'home' })
    const { container, root } = mount()
    try {
      const nav = container.querySelector('[data-testid="tour-leftnav"]')
      expect(nav).not.toBeNull()
      const text = nav?.textContent ?? ''

      expect(text).toContain('Session Manager')
      expect(text).toContain('App Settings')
      expect(text).toContain('Voice, appearance, telemetry, web remote, updates, storage map')
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it('renders icon-only rows with no visible label/hint text in rail (collapsed) mode', () => {
    useUiChromePrefs.setState({ sidebarCollapsed: true, hydrated: true })
    const { container, root } = mount()
    try {
      const nav = container.querySelector('[data-testid="tour-leftnav"]')
      expect(nav).not.toBeNull()
      const text = (nav?.textContent ?? '').trim()

      // Rail mode renders icons (SVGs) only — no row label/hint/group-header text.
      expect(text).not.toContain('Scheduler')
      expect(text).not.toContain('Author PRDs')
      expect(text).not.toContain('Workspace')
      expect(text).not.toContain('Where you do the work')

      // But the icon-bearing buttons are still present.
      expect(nav?.querySelectorAll('svg').length).toBeGreaterThan(0)
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  describe('sessions under the project menu', () => {
    const CWD = '/tmp/project'
    const all = (el: HTMLElement, id: string) => [...el.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)]
    const one = (el: HTMLElement, id: string) => all(el, id)[0] ?? null
    const classes = (el: Element | null) => (el?.className ?? '').split(' ')
    let mounted: ReturnType<typeof mount> | null = null
    const show = (...args: Parameters<typeof mount>) => (mounted = mount(...args)).container

    beforeEach(() => {
      useLayout.setState({ navFace: 'project' })
      seedActiveTab(CWD)
      const epic = (id: string) => ({
        id, cwd: CWD, goalText: `Goal ${id}`, claudeSessionId: `c-${id}`, status: 'active',
        createdAt: '2026-01-01T00:00:00.000Z', completedAt: null, tag: 'feature',
      })
      usePromptSessions.setState({ sessions: { a: epic('a'), b: epic('b') } as never, events: { a: [], b: [] } })
    })
    afterEach(() => {
      act(() => mounted?.root.unmount())
      mounted?.container.remove()
      mounted = null
    })

    it('lists every row but Sessions, then a divider, then the session list', () => {
      const el = show('terminal')
      const menu = one(el, 'sidebar-menu')
      expect([...menu.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
        'Project Home', 'File Explorer', 'Scheduler', 'Claude config',
      ])
      const divider = one(el, 'sidebar-sessions-divider')
      const list = one(el, 'sidebar-sessions')
      expect(menu.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(divider.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(all(el, 'tour-sessions')).toHaveLength(1)
      expect(all(el, 'epic-queue-row')).toHaveLength(2)
    })

    it('keeps the menu fixed and gives the list the rest, never under 160px', () => {
      const el = show('terminal')
      expect(classes(one(el, 'sidebar-body'))).toEqual(expect.arrayContaining(['flex', 'flex-col', 'overflow-auto', 'min-h-0']))
      expect(classes(one(el, 'sidebar-menu'))).toContain('shrink-0')
      expect(classes(one(el, 'sidebar-sessions').parentElement)).toEqual(expect.arrayContaining(['flex-1', 'min-h-[160px]']))
      // The hot keys sit above the list, so the list needs its own floor too.
      expect(classes(one(el, 'tour-sessions'))).toContain('min-h-[160px]')
    })

    it('a session press selects it and opens the Sessions page', () => {
      const onNavigate = vi.fn()
      const el = show('scheduler', onNavigate)
      act(() => one(el, 'epic-queue-row').click())
      expect(useSessionSelection.getState().selectedByCwd[CWD]).toBeTruthy()
      expect(onNavigate).toHaveBeenCalledWith('terminal')
    })

    it('rail mode swaps the list for the Sessions icon, which unfolds the sidebar', () => {
      useUiChromePrefs.setState({ sidebarCollapsed: true, hydrated: true })
      const onNavigate = vi.fn()
      const el = show('scheduler', onNavigate)
      expect(one(el, 'sidebar-sessions')).toBeNull()
      expect(all(el, 'tour-sessions')).toHaveLength(1)
      act(() => one(el, 'tour-sessions').click())
      expect(onNavigate).toHaveBeenCalledWith('terminal')
      expect(useUiChromePrefs.getState().sidebarCollapsed).toBe(false)
      expect(one(el, 'sidebar-sessions')).not.toBeNull()
      expect(all(el, 'tour-sessions')).toHaveLength(1)
    })

    it('the other rail icons leave the sidebar folded', () => {
      useUiChromePrefs.setState({ sidebarCollapsed: true, hydrated: true })
      const el = show('terminal')
      act(() => one(el, 'tour-scheduler').click())
      expect(useUiChromePrefs.getState().sidebarCollapsed).toBe(true)
    })

    it('the home face has no session list', () => {
      useLayout.setState({ navFace: 'home' })
      const el = show('overview')
      expect(one(el, 'sidebar-sessions')).toBeNull()
      expect(one(el, 'tour-sessions')).toBeNull()
    })

    it('with no open tab the plain Sessions row stays', () => {
      seedActiveTab(null)
      const el = show('terminal')
      expect(one(el, 'sidebar-sessions')).toBeNull()
      expect(all(el, 'tour-sessions')).toHaveLength(1)
      expect(one(el, 'tour-sessions').textContent).toBe('Sessions')
    })

    describe('highlight and keys follow what is on screen', () => {
      const press = (key: string) =>
        act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })) })
      const highlighted = (el: HTMLElement) =>
        all(el, 'epic-queue-row').filter((r) => r.classList.contains('border-l-accent')).map((r) => r.dataset.epicId)
      const selected = () => useSessionSelection.getState().selectedByCwd[CWD]
      const KEYS = ['j', 'k', 'ArrowDown', 'ArrowUp']

      beforeEach(() => useSessionSelection.setState({ selectedByCwd: { [CWD]: 'a' } }))

      it("a running tab's raw terminal: nothing highlighted, keys do nothing", () => {
        seedActiveTab(CWD, 'running')
        const onNavigate = vi.fn()
        const el = show('terminal', onNavigate)
        expect(highlighted(el)).toEqual([])
        KEYS.forEach(press)
        expect(selected()).toBe('a')
        expect(onNavigate).not.toHaveBeenCalled()
      })

      it('a running tab with the workspace open: highlighted, keys move', () => {
        seedActiveTab(CWD, 'running')
        useLayout.setState({ epicsWorkspaceOpen: true })
        const el = show('terminal')
        expect(highlighted(el)).toEqual(['a'])
        press('j')
        press('k')
        const order = all(el, 'epic-queue-row').map((r) => r.dataset.epicId)
        press('j')
        expect(selected()).toBe(order[1])
      })

      it('a dormant tab on the Sessions page is highlighted; on another page it is not', () => {
        const el = show('terminal')
        expect(highlighted(el)).toEqual(['a'])
        act(() => mounted!.root.render(createElement(AlmanacSidebar, { active: 'scheduler', onNavigate: () => {}, onNewSession: () => {} })))
        expect(highlighted(el)).toEqual([])
      })
    })
  })

  // The Scheduler nav dot is scoped to the active TAB's project (TAB → EPIC →
  // PRD domain model) — a job running in a different project must not light up
  // this project's row.
  describe('scheduler live dot project scoping', () => {
    // The Scheduler row is PROJECT-face-only now, so every case here mounts
    // the project face — on Home there is no row to light up at all.
    beforeEach(() => {
      useLayout.setState({ navFace: 'project' })
    })

    it('lights up when a running job belongs to the active tab\'s project', () => {
      seedActiveTab('/home/u/Projects/alpha')
      seedRunningJobs(['/home/u/Projects/alpha'])
      const { container, root } = mount()
      try {
        expect(schedulerDotCount(container)).toBe(1)
      } finally {
        act(() => root.unmount())
        container.remove()
      }
    })

    it('stays dark when the only running job belongs to another project', () => {
      seedActiveTab('/home/u/Projects/alpha')
      seedRunningJobs(['/home/u/Projects/beta'])
      const { container, root } = mount()
      try {
        expect(schedulerDotCount(container)).toBe(0)
      } finally {
        act(() => root.unmount())
        container.remove()
      }
    })

    it('falls back to machine-wide when there is no active tab', () => {
      seedActiveTab(null)
      seedRunningJobs(['/home/u/Projects/beta'])
      const { container, root } = mount()
      try {
        expect(schedulerDotCount(container)).toBe(1)
      } finally {
        act(() => root.unmount())
        container.remove()
      }
    })

    it('ignores running jobs with a null cwd when a project is scoped', () => {
      seedActiveTab('/home/u/Projects/alpha')
      useScheduleState.setState({
        snapshot: { jobs: [{ slug: 'j', status: 'running', cwd: null }] } as never,
        loaded: true,
      })
      const { container, root } = mount()
      try {
        expect(schedulerDotCount(container)).toBe(0)
      } finally {
        act(() => root.unmount())
        container.remove()
      }
    })
  })
})
