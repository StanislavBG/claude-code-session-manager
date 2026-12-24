// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { EpicQueue } from '../EpicQueue'
import { usePromptSessions } from '../../../state/promptSessions'
import { useSessions } from '../../../state/sessions'
import { useChat } from '../../../state/chat'
import { useUiChromePrefs } from '../../../state/uiChromePrefs'
import type { EpicSnapshots } from '../../../lib/epicDerive'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'

const createPromptSessionSpy = vi.fn(usePromptSessions.getState().createPromptSession)
const approveProposedSpy = vi.fn()
const sendSpy = vi.fn()

;(globalThis as any).window.api = {
  agents: { listPersonas: vi.fn().mockResolvedValue([]) },
  promptSessions: { create: fakePromptSessionsCreate(), onEventAppended: vi.fn() },
}

let container: HTMLDivElement | null = null
let root: Root | null = null

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

const emptySnapshots: EpicSnapshots = { sessions: {}, chats: {}, jobs: [], prds: [] }

function baseProps() {
  return {
    epics: [],
    snapshots: emptySnapshots,
    events: {},
    selectedId: null,
    onSelect: vi.fn(),
    onNew: vi.fn(),
  }
}

beforeEach(() => {
  usePromptSessions.setState({ sessions: {}, events: {} })
  usePromptSessions.setState({ createPromptSession: createPromptSessionSpy, approveProposed: approveProposedSpy })
  createPromptSessionSpy.mockClear()
  approveProposedSpy.mockClear()
  useChat.setState({ send: sendSpy })
  sendSpy.mockClear()
  useSessions.setState({ tabs: [{ id: 'tab-1', cwd: '/home/bilko/Projects/alpha' } as any], activeTabId: 'tab-1' })
})

afterEach(() => {
  useUiChromePrefs.setState({ collapsedColumns: [] })
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

describe('EpicQueue — Actions toolbar', () => {
  it('renders "+ New Session" as a button in the hot keys bar — no dropdown trigger', async () => {
    const el = mount(<EpicQueue {...baseProps()} />)
    await act(async () => {})
    expect(el.querySelector('[data-testid="epic-queue-actions"]')).toBeNull()
    const bar = el.querySelector('[data-testid="session-actions-bar"]') as HTMLDivElement
    expect(bar).not.toBeNull()
    const labels = Array.from(bar.querySelectorAll('button')).map((b) => b.getAttribute('aria-label') ?? b.textContent)
    expect(labels).toEqual(['+ New Session', 'Hot keys 0', 'New Macro'])
    expect((el.querySelector('[data-testid="epic-queue-new"]') as HTMLButtonElement).className).toContain('bg-accent')
  })

  it('renders no Build button in any state', async () => {
    const el = mount(<EpicQueue {...baseProps()} />)
    await act(async () => {})
    expect(el.querySelector('[data-testid="epic-queue-build"]')).toBeNull()
    expect(el.textContent).not.toMatch(/Set Up Build|Run Build|Open Build/)
    expect(el.querySelector('[data-testid="epic-queue-new"]')).not.toBeNull()
  })

  it('New Session button calls onNew', async () => {
    const onNew = vi.fn()
    const el = mount(<EpicQueue {...baseProps()} onNew={onNew} />)
    await act(async () => {})
    const btn = el.querySelector('[data-testid="epic-queue-new"]') as HTMLButtonElement
    act(() => btn.click())
    expect(onNew).toHaveBeenCalledTimes(1)
  })
})

describe('EpicQueue — agent CLI chip (PRD 3017)', () => {
  function epic(id: string, extra: Record<string, unknown> = {}) {
    return {
      id,
      goalText: `Epic ${id}`,
      cwd: '/home/bilko/Projects/alpha',
      claudeSessionId: `sess-${id}`,
      status: 'active',
      createdAt: '2026-11-13T00:00:00.000Z',
      completedAt: null,
      tag: 'feature',
      ...extra,
    } as any
  }

  it('shows the CLI chip on a codex Epic row and none on a Claude Epic row', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[epic('codex-1', { agentCli: 'codex' }), epic('claude-1')]} />)
    await act(async () => {})
    const rows = Array.from(el.querySelectorAll('[data-testid="epic-queue-row"]'))
    const codexRow = rows.find((r) => r.getAttribute('data-epic-id') === 'codex-1')!
    const claudeRow = rows.find((r) => r.getAttribute('data-epic-id') === 'claude-1')!
    expect(codexRow).toBeDefined()
    expect(claudeRow).toBeDefined()
    expect(codexRow.querySelector('[data-testid="epic-agent-cli-chip"]')?.textContent).toBe('Codex')
    expect(claudeRow.querySelector('[data-testid="epic-agent-cli-chip"]')).toBeNull()
  })
})

describe('EpicQueue — started-by-script tag', () => {
  function epic(id: string, source?: unknown) {
    return {
      id,
      goalText: `Epic ${id}`,
      cwd: '/home/bilko/Projects/alpha',
      claudeSessionId: `sess-${id}`,
      status: 'active',
      createdAt: '2026-11-13T00:00:00.000Z',
      completedAt: null,
      tag: 'feature',
      source,
    } as any
  }
  it('names the script, with and without a caller; nothing for a human Epic', async () => {
    const withCaller = epic('a', { startedBy: { kind: 'script', route: 'macro_press', caller: { pipeline: 'blog_publish', runId: 'r1' }, fromEpicId: 'e9' } })
    const noCaller = epic('b', { startedBy: { kind: 'script', route: 'macro_press' } })
    const human = epic('c')
    const el = mount(<EpicQueue {...baseProps()} epics={[withCaller, noCaller, human]} />)
    await act(async () => {})
    const tagOf = (id: string) =>
      Array.from(el.querySelectorAll('[data-testid="epic-queue-row"]'))
        .find((r) => r.getAttribute('data-epic-id') === id)!
        .querySelector('[data-testid="epic-started-by"]')
    expect(tagOf('a')?.textContent).toBe('Started by script: blog_publish')
    expect(tagOf('a')?.getAttribute('title')).toContain('r1')
    expect(tagOf('b')?.textContent).toBe('Started by script')
    expect(tagOf('c')).toBeNull()
  })
  it('uses its own sky tone and keeps the full long label in the tooltip', async () => {
    const pipeline = 'p'.repeat(40)
    const long = epic('a', { startedBy: { kind: 'script', route: 'macro_press', caller: { pipeline, runId: 'r1' } } })
    const el = mount(<EpicQueue {...baseProps()} epics={[long]} />)
    await act(async () => {})
    const tag = el.querySelector('[data-testid="epic-started-by"]')!
    expect(tag.className).toContain('text-sky-700')
    expect(tag.className).not.toContain('text-honey-dark')
    expect(tag.getAttribute('title')!.split('\n')[0]).toBe(`Started by script: ${pipeline}`)
  })
})

describe('EpicQueue — compact rows render tags icon-only', () => {
  const both = {
    id: 'x', goalText: 'Both tags', cwd: '/home/bilko/Projects/alpha', claudeSessionId: 'sess-x', status: 'proposed',
    createdAt: '2026-11-13T00:00:00.000Z', completedAt: null, tag: 'bug',
    source: { producer: 'cross-project-feedback', fromCwd: '/home/bilko/Projects/beta', fromEpicId: 'e1', startedBy: { kind: 'script', route: 'macro_press', caller: { pipeline: 'blog_publish' } } },
  } as any
  it('compact: glyph-only chips with aria-label + full title', async () => {
    const el = mount(<EpicQueue {...baseProps()} compact epics={[both]} />)
    await act(async () => {})
    const inb = el.querySelector('[data-testid="epic-inbound-tag"]')!
    const sb = el.querySelector('[data-testid="epic-started-by"]')!
    expect(inb.getAttribute('aria-label')).toBeTruthy()
    expect(inb.getAttribute('title')).toBeTruthy()
    expect(inb.textContent).toBe('↘')
    expect(inb.className).toContain('shrink-0')
    expect(sb.getAttribute('aria-label')).toBe('Started by script: blog_publish')
    expect(sb.getAttribute('title')).toContain('Started by script: blog_publish')
    expect(sb.textContent).toBe('⚙')
  })
  it('comfortable: text labels stay', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[both]} />)
    await act(async () => {})
    expect(el.querySelector('[data-testid="epic-started-by"]')!.textContent).toBe('Started by script: blog_publish')
    const inb = el.querySelector('[data-testid="epic-inbound-tag"]')!
    expect(inb.textContent!.length).toBeGreaterThan(1)
    expect(inb.hasAttribute('aria-label')).toBe(false)
  })
  for (const compact of [true, false]) {
    it(`${compact ? 'compact' : 'comfortable'}: chips use dark readable tones`, async () => {
      const el = mount(<EpicQueue {...baseProps()} compact={compact} epics={[both]} />)
      await act(async () => {})
      const inb = el.querySelector('[data-testid="epic-inbound-tag"]')!
      const sb = el.querySelector('[data-testid="epic-started-by"]')!
      expect(inb.className.split(' ')).toContain('text-honey-dark')
      expect(sb.className.split(' ')).toContain('text-sky-700')
      for (const c of [inb, sb]) expect(c.className).not.toMatch(/text-[a-z]+-300/)
    })
  }
})

describe('EpicQueue — rail fits its width (no side scroll)', () => {
  const longTitle = 'A very long session title that would never fit inside a 352px rail without truncation'
  function epic(id: string, extra: Record<string, unknown> = {}) {
    return {
      id,
      goalText: longTitle,
      cwd: '/home/bilko/Projects/alpha',
      claudeSessionId: `sess-${id}`,
      status: 'active',
      createdAt: '2026-11-13T00:00:00.000Z',
      completedAt: null,
      tag: 'project-home-builder',
      ...extra,
    } as any
  }

  it('scroller hides horizontal overflow; comfortable chip row wraps and reserves the buttons', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[epic('a')]} />)
    await act(async () => {})
    const row = el.querySelector('[data-testid="epic-queue-row"]')!
    expect(row.className).toContain('grid-cols-[minmax(0,1fr)]')
    let p: HTMLElement | null = row.parentElement
    while (p && !p.className.includes('overflow-y-auto')) p = p.parentElement
    expect(p!.className).toContain('overflow-x-hidden')
    const chips = row.querySelector('[data-testid="epic-queue-row-chips"]')!
    for (const c of ['flex-wrap', 'min-w-0', 'pr-9']) expect(chips.className.split(' ')).toContain(c)
    const titleSpan = row.querySelector(`span[title="${longTitle}"]`)!
    expect(titleSpan.className).toContain('truncate')
    const kind = row.querySelector('span[title="PROJECT HOME BUILDER"]')!
    expect(kind.className).toContain('min-w-0')
    expect(kind.querySelector('.truncate')!.textContent).toBe('PROJECT HOME BUILDER')
  })

  it('compact row title carries the full title', async () => {
    const el = mount(<EpicQueue {...baseProps()} compact epics={[epic('a')]} />)
    await act(async () => {})
    const row = el.querySelector('[data-testid="epic-queue-row"]')!
    const titleSpan = row.querySelector(`span[title="${longTitle}"]`)!
    expect(titleSpan.className).toContain('truncate')
    expect(titleSpan.parentElement!.className).toContain('overflow-hidden')
  })
})

describe('EpicStatusChip / EpicKindTag small titles', () => {
  it('refuted, queued with detail, and kind tag carry the full label as title', async () => {
    const { EpicStatusChip, EpicKindTag } = await import('../epic-primitives')
    const el = mount(
      <div>
        <EpicStatusChip status="refuted" small />
        <EpicStatusChip status="queued" small detail="waiting on a session slot" />
        <EpicStatusChip status="queued" detail="waiting on a session slot" />
        <EpicKindTag kind="project-home-builder" small />
      </div>,
    )
    const chips = el.querySelectorAll('[role="status"]')
    expect(chips[0].getAttribute('title')).toBe('refuted — claimed done, not delivered')
    expect(chips[0].className).toContain('max-w-full')
    expect(chips[0].querySelector('.truncate')).not.toBeNull()
    expect(chips[1].getAttribute('title')).toBe('queued — waiting on a session slot')
    expect(chips[2].getAttribute('title')).toBe('waiting on a session slot')
    expect(el.querySelector('span[title="PROJECT HOME BUILDER"]')).not.toBeNull()
  })
})

describe('EpicQueue — Sessions rail collapse', () => {
  it('collapses to a rail and expands with rows and section state intact', async () => {
    const mk = (id: string, status: string) => ({
      id, goalText: `Epic ${id}`, cwd: '/home/bilko/Projects/alpha', claudeSessionId: `sess-${id}`,
      status, createdAt: '2026-11-13T00:00:00.000Z', completedAt: null, tag: 'feature',
    }) as any
    const c = mk('c', 'completed')
    const snaps = { ...emptySnapshots, sessions: { c } } as any
    const el = mount(<EpicQueue {...baseProps()} snapshots={snaps} epics={[mk('a', 'active'), c]} />)
    await act(async () => {})
    const row = el.querySelector('[data-testid="epic-queue-row"]')!
    expect(row).not.toBeNull()
    const completedHeader = el.querySelector('[data-section-key="completed"] button') as HTMLButtonElement
    expect(el.querySelector('[data-epic-id="c"]')).toBeNull()
    act(() => completedHeader.click())
    expect(el.querySelector('[data-epic-id="c"]')).not.toBeNull()

    const railWrap = el.querySelector('[data-testid="sessions-rail"]') as HTMLElement
    expect(railWrap.className).toContain('border-r')
    expect((el.querySelector('[data-testid="sessions-rail-body"] > aside') as HTMLElement).className).not.toContain('border-r')
    act(() => (el.querySelector('[data-testid="sessions-rail-collapse"]') as HTMLButtonElement).click())
    expect(el.querySelector('[data-testid="sessions-rail-expand"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="epic-queue-widget"]')!.closest('.hidden')).not.toBeNull()

    act(() => (el.querySelector('[data-testid="sessions-rail-expand"]') as HTMLButtonElement).click())
    expect(el.querySelector('[data-testid="epic-queue-row"]')).toBe(row)
    expect(el.querySelector('[data-epic-id="c"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="epic-queue-widget"]')!.closest('.hidden')).toBeNull()
  })
})

describe('EpicQueue — refuted status group', () => {
  it('shows a refuted Epic under a refuted section header', async () => {
    const r = {
      id: 'r', goalText: 'Epic r', cwd: '/home/bilko/Projects/alpha', claudeSessionId: 'sess-r',
      status: 'active', createdAt: '2026-11-13T00:00:00.000Z', completedAt: null, tag: 'feature',
    } as any
    const snaps = { ...emptySnapshots, sessions: { r }, events: { r: [{ kind: 'response', validation: 'refuted' }] } } as any
    const el = mount(<EpicQueue {...baseProps()} snapshots={snaps} epics={[r]} />)
    await act(async () => {})
    const section = el.querySelector('[data-section-key="refuted"]')
    expect(section).not.toBeNull()
    expect(section!.querySelector('[data-epic-id="r"]')).not.toBeNull()
  })
})
