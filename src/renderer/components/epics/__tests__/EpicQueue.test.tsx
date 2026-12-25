// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { EpicQueue } from '../EpicQueue'
import { usePromptSessions } from '../../../state/promptSessions'
import { useSessions } from '../../../state/sessions'
import { useChat } from '../../../state/chat'
import type { EpicSnapshots } from '../../../lib/epicDerive'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'

const createPromptSessionSpy = vi.fn(usePromptSessions.getState().createPromptSession)
const approveProposedSpy = vi.fn()
const sendSpy = vi.fn()

;(globalThis as any).window.api = {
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
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

describe('EpicQueue — owns only the list', () => {
  it('renders no hot keys bar, no collapsible rail and no fixed width', async () => {
    const el = mount(<EpicQueue {...baseProps()} />)
    await act(async () => {})
    for (const id of ['session-actions-bar', 'epic-queue-new', 'epic-queue-hotkeys', 'sessions-rail', 'sessions-rail-collapse', 'epic-queue-build']) {
      expect(el.querySelector(`[data-testid="${id}"]`)).toBeNull()
    }
    expect(el.innerHTML).not.toMatch(/w-\[\d+px\]/)
  })

  it('the empty state New Session button calls onNew', async () => {
    const onNew = vi.fn()
    const el = mount(<EpicQueue {...baseProps()} onNew={onNew} />)
    await act(async () => {})
    const btn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '+ New Session')!
    act(() => btn.click())
    expect(onNew).toHaveBeenCalledTimes(1)
  })
})

describe('EpicQueue — row tooltip', () => {
  function epic(id: string, extra: Record<string, unknown> = {}) {
    return {
      id,
      goalText: `Epic ${id}\n\nthe goal`,
      cwd: '/home/bilko/Projects/alpha',
      claudeSessionId: `sess-${id}`,
      status: 'active',
      createdAt: '2026-11-13T00:00:00.000Z',
      completedAt: null,
      tag: 'feature',
      ...extra,
    } as any
  }
  const tip = (el: HTMLElement, id: string) => (el.querySelector(`[data-epic-id="${id}"]`) as HTMLElement).title.split('\n')

  it('names the agent CLI on a codex Epic row and nothing on a Claude Epic row (PRD 3017)', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[epic('codex-1', { agentCli: 'codex' }), epic('claude-1')]} />)
    await act(async () => {})
    expect(tip(el, 'codex-1')).toContain('Agent CLI: Codex')
    expect(tip(el, 'claude-1').join('\n')).not.toContain('Agent CLI')
  })

  it('carries title, status with queued detail, mission, worktree, PRDs, turns and tokens', async () => {
    const a = epic('a', { worktree: { dir: '/wt', branch: 'sm-epic/a', baseCwd: '/p', status: 'active' } })
    const prd = (slug: string) => ({ slug, title: slug, cwd: '/p', sourcePromptId: 'a' })
    const snaps = {
      sessions: { a },
      chats: { a: { turns: [{}, {}], running: true, queuedPosition: 2 } },
      jobs: [],
      prds: [prd('p1'), prd('p2')],
      usage: { a: { inputTokens: 1000, outputTokens: 500 } },
    } as any
    const el = mount(<EpicQueue {...baseProps()} snapshots={snaps} epics={[a]} now={Date.parse('2026-11-13T11:05:00.000Z')} />)
    await act(async () => {})
    expect(tip(el, 'a')).toEqual([
      'Epic a',
      'queued — waiting on a session slot (position 2)',
      'Last activity: 11h 5m ago',
      'Mission: Feature',
      'Worktree: isolated · sm-epic/a',
      '2 PRDs · 2 turns · 2k tok',
    ])
  })

  it('omits every absent value', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[epic('a', { tag: undefined, createdAt: '' })]} />)
    await act(async () => {})
    expect(tip(el, 'a')).toEqual(['Epic a', 'active', 'Worktree: shared tree'])
  })
})

describe('EpicQueue — hover actions', () => {
  const mk = (id: string) => ({
    id, goalText: `Epic ${id}`, cwd: '/home/bilko/Projects/alpha', claudeSessionId: `sess-${id}`,
    status: 'active', createdAt: '2026-11-13T00:00:00.000Z', completedAt: null, tag: 'feature',
  }) as any
  const cls = (n: Element) => n.className.split(' ')

  it('pin and menu replace the age on hover or focus, and stay in the DOM and focusable', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[mk('a')]} onPin={vi.fn()} />)
    await act(async () => {})
    const row = el.querySelector('[data-testid="epic-queue-row"]')!
    expect(cls(row.parentElement!)).toContain('group')
    for (const id of ['epic-queue-row-pin', 'epic-queue-row-menu-trigger']) {
      const btn = el.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement
      expect(cls(btn)).toEqual(expect.arrayContaining(['opacity-0', 'group-hover:opacity-100', 'group-focus-within:opacity-100']))
      expect(btn.tabIndex).toBe(0)
      act(() => btn.focus())
      expect(document.activeElement).toBe(btn)
    }
    const age = el.querySelector('[data-testid="epic-queue-row-age"]')!
    expect(cls(age)).toEqual(expect.arrayContaining(['group-hover:invisible', 'group-focus-within:invisible']))
    expect(cls(age)).not.toContain('invisible')
  })

  it('stay shown, and the age hidden, while the menu is open', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[mk('a')]} onPin={vi.fn()} />)
    await act(async () => {})
    const menu = el.querySelector('[data-testid="epic-queue-row-menu-trigger"]') as HTMLButtonElement
    const pin = el.querySelector('[data-testid="epic-queue-row-pin"]')!
    const age = el.querySelector('[data-testid="epic-queue-row-age"]')!
    act(() => menu.click())
    expect(menu.getAttribute('aria-expanded')).toBe('true')
    for (const b of [menu, pin]) {
      expect(cls(b)).toContain('opacity-100')
      expect(cls(b)).not.toContain('opacity-0')
    }
    expect(cls(age)).toContain('invisible')
    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(cls(menu)).toContain('opacity-0')
    expect(cls(age)).not.toContain('invisible')
  })

  it('a pinned row always shows its pin, next to its age', async () => {
    const el = mount(<EpicQueue {...baseProps()} pinnedEpics={[mk('a')]} onPin={vi.fn()} />)
    await act(async () => {})
    expect(cls(el.querySelector('[data-testid="epic-queue-row-pin"]')!)).not.toContain('opacity-0')
    expect(cls(el.querySelector('[data-testid="epic-queue-row-menu-trigger"]')!)).toContain('opacity-0')
    expect(cls(el.querySelector('[data-testid="epic-queue-row-age"]')!)).not.toContain('invisible')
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
    expect(tagOf('a')?.getAttribute('aria-label')).toBe('Started by script: blog_publish')
    expect(tagOf('a')?.getAttribute('title')).toContain('r1')
    expect(tagOf('b')?.getAttribute('aria-label')).toBe('Started by script')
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

describe('EpicQueue — rows render tags icon-only', () => {
  const both = {
    id: 'x', goalText: 'Both tags', cwd: '/home/bilko/Projects/alpha', claudeSessionId: 'sess-x', status: 'proposed',
    createdAt: '2026-11-13T00:00:00.000Z', completedAt: null, tag: 'bug',
    source: { producer: 'cross-project-feedback', fromCwd: '/home/bilko/Projects/beta', fromEpicId: 'e1', startedBy: { kind: 'script', route: 'macro_press', caller: { pipeline: 'blog_publish' } } },
  } as any
  it('glyph-only chips with aria-label + full title', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[both]} />)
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
  it('chips use dark readable tones', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[both]} />)
    await act(async () => {})
    const inb = el.querySelector('[data-testid="epic-inbound-tag"]')!
    const sb = el.querySelector('[data-testid="epic-started-by"]')!
    expect(inb.className.split(' ')).toContain('text-honey-dark')
    expect(sb.className.split(' ')).toContain('text-sky-700')
    for (const c of [inb, sb]) expect(c.className).not.toMatch(/text-[a-z]+-300/)
  })
})

describe('EpicQueue — list fits its width (no side scroll)', () => {
  const longTitle = 'A very long session title that would never fit inside a 180px list without truncation'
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

  it('scroller hides horizontal overflow; the title truncates and its full text is in the tooltip', async () => {
    const el = mount(<EpicQueue {...baseProps()} epics={[epic('a')]} />)
    await act(async () => {})
    const row = el.querySelector('[data-testid="epic-queue-row"]') as HTMLElement
    expect(row.className).toContain('grid-cols-[8px_minmax(0,1fr)_auto]')
    expect(el.querySelector('[data-testid="epic-queue-scroller"]')!.className).toContain('overflow-x-hidden')
    expect(row.title.split('\n')[0]).toBe(longTitle)
    const titleSpan = Array.from(row.querySelectorAll('span.truncate')).find((n) => n.textContent === longTitle)!
    expect(titleSpan.className.split(' ')).toContain('min-w-0')
    expect(titleSpan.hasAttribute('title')).toBe(false)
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

describe('EpicQueue — section headers', () => {
  it('are one 22px sticky line that opens and closes the section', async () => {
    const c = {
      id: 'c', goalText: 'Epic c', cwd: '/home/bilko/Projects/alpha', claudeSessionId: 'sess-c',
      status: 'completed', createdAt: '2026-11-13T00:00:00.000Z', completedAt: null, tag: 'feature',
    } as any
    const el = mount(<EpicQueue {...baseProps()} snapshots={{ ...emptySnapshots, sessions: { c } }} epics={[c]} />)
    await act(async () => {})
    const header = el.querySelector('[data-section-key="completed"] button') as HTMLButtonElement
    expect(header.className.split(' ')).toEqual(expect.arrayContaining(['sticky', 'h-[22px]']))
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(el.querySelector('[data-epic-id="c"]')).toBeNull()
    act(() => header.click())
    expect(el.querySelector('[data-epic-id="c"]')).not.toBeNull()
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

describe('EpicQueue — row age', () => {
  const NOW = Date.parse('2026-11-13T12:00:00.000Z')
  const row = (createdAt: string) => {
    const epic = { id: 'a', cwd: '/proj', goalText: 'Row a', claudeSessionId: 'c-a', status: 'active', createdAt, completedAt: null, tag: 'feature' } as any
    const el = mount(<EpicQueue {...baseProps()} epics={[epic]} now={NOW} />)
    return {
      age: el.querySelector('[data-testid="epic-queue-row-age"]')!.textContent,
      tooltip: el.querySelector('[data-testid="epic-queue-row"]')!.getAttribute('title')!,
    }
  }

  it('is short in the row and in full in the tooltip', () => {
    const { age, tooltip } = row('2026-11-13T00:55:00.000Z')
    expect(age).toBe('11h')
    expect(tooltip).toContain('Last activity: 11h 5m ago')
  })

  it('is left out of both when the date is unreadable', () => {
    const { age, tooltip } = row('not a date')
    expect(age).toBe('')
    expect(tooltip).not.toContain('Last activity')
  })
})

describe('EpicQueue — context gauge', () => {
  const mk = (id: string, status = 'active') => ({
    id, goalText: `Epic ${id}`, cwd: '/home/bilko/Projects/alpha', claudeSessionId: `sess-${id}`,
    status, createdAt: '2026-11-13T00:00:00.000Z', completedAt: null, tag: 'feature',
  }) as any
  const use = (lastContext: number | null, contextWindow: number | null = 400_000) => ({ inputTokens: 1000, outputTokens: 500, lastContext, contextWindow })
  const mountRow = (usage: ReturnType<typeof use> | undefined, status = 'active') => {
    const a = mk('a', status)
    // Pinned, so a completed row is not inside its closed section.
    const el = mount(<EpicQueue {...baseProps()} pinnedEpics={[a]} onPin={vi.fn()} snapshots={{ ...emptySnapshots, sessions: { a }, usage: usage ? { a: usage } : {} }} />)
    const row = el.querySelector('[data-testid="epic-queue-row"]') as HTMLElement
    const gauge = row.querySelector('[data-testid="epic-queue-row-context"]') as HTMLElement | null
    return { el, row, gauge, fill: gauge?.firstElementChild as HTMLElement | undefined, lines: row.title.split('\n') }
  }

  it.each([
    { tokens: 80_000, level: 'good', pct: 20, bg: 'bg-sage', line: 'Context: 20% used (80K of 400K)' },
    { tokens: 168_000, level: 'caution', pct: 42, bg: 'bg-butter', line: 'Context: 42% used (168K of 400K)' },
    { tokens: 340_000, level: 'high', pct: 85, bg: 'bg-delta-bad', line: 'Context: 85% used (340K of 400K) — start new work in a New Session' },
  ])('draws the $level level, names it and explains it in the tooltip', ({ tokens, level, pct, bg, line }) => {
    const { row, gauge, fill, lines } = mountRow(use(tokens))
    expect(gauge!.dataset.level).toBe(level)
    expect(gauge!.className.split(' ')).toEqual(expect.arrayContaining(['w-[3px]', 'h-3', 'shrink-0']))
    expect(gauge!.getAttribute('aria-hidden')).toBe('true')
    expect(fill!.style.height).toBe(`${pct}%`)
    expect(fill!.style.minHeight).toBe('2px')
    expect(fill!.className.split(' ')).toContain(bg)
    expect(fill!.className.split(' ').includes('opacity-60')).toBe(level === 'good')
    expect(row.querySelector('.sr-only')!.textContent).toBe(`, context ${pct}% used`)
    // Just before the counts line.
    expect(lines.slice(-2)).toEqual([line, '2k tok'])
  })

  it.each([
    ['no usage', undefined],
    ['no context', use(null)],
    ['no window', use(168_000, null)],
  ])('draws nothing and says nothing when unknown: %s', (_name, usage) => {
    const { row, gauge } = mountRow(usage)
    expect(gauge).toBeNull()
    expect(row.querySelector('.sr-only')).toBeNull()
    expect(row.title).not.toContain('Context:')
  })

  it('a completed row has no gauge but keeps the tooltip line', () => {
    const { row, gauge, lines } = mountRow(use(168_000), 'completed')
    expect(gauge).toBeNull()
    expect(row.querySelector('.sr-only')).toBeNull()
    expect(lines).toContain('Context: 42% used (168K of 400K)')
  })

  it('stays visible on hover and while the menu is open', () => {
    const { el, gauge } = mountRow(use(168_000))
    act(() => (el.querySelector('[data-testid="epic-queue-row-menu-trigger"]') as HTMLButtonElement).click())
    expect(el.querySelector('[data-testid="epic-queue-row-context"]')).toBe(gauge)
    for (let n: HTMLElement = gauge!; n.dataset.testid !== 'epic-queue-row'; n = n.parentElement!) {
      expect(n.className).not.toMatch(/invisible|group-hover|opacity-0/)
    }
  })
})
