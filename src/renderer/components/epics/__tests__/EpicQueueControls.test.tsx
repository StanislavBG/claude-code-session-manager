// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { EpicQueueControls } from '../EpicQueueControls'
import { useEpicsPrefs } from '../../../state/epicsPrefs'
import type { PromptSession, PromptSessionEvent } from '../../../state/promptSessions'
import type { EpicSnapshots } from '../../../lib/epicDerive'
import type { TabChat } from '../../../state/chat'

let container: HTMLDivElement | null = null
let root: Root | null = null

const NOW = Date.parse('2026-07-31T12:00:00.000Z')

function installWindowApiMock() {
  ;(window as unknown as { api: unknown }).api = {
    config: {
      readJson: vi.fn().mockResolvedValue({ exists: false, data: null }),
      writeJson: vi.fn().mockResolvedValue({ ok: true }),
    },
  }
}

beforeEach(() => {
  installWindowApiMock()
  useEpicsPrefs.setState({ pins: {}, group: 'status', sort: 'recent', hydrated: true, pinsCwd: '/proj' })
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!

function setInputValue(input: HTMLInputElement, value: string) {
  nativeInputValueSetter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

function makeEpic(overrides: Partial<PromptSession>): PromptSession {
  return {
    id: overrides.id ?? 'epic-1',
    cwd: '/proj',
    goalText: 'A test epic',
    claudeSessionId: 'claude-1',
    status: 'active',
    createdAt: new Date(NOW - 60_000).toISOString(),
    completedAt: null,
    tag: 'feature',
    ...overrides,
  }
}

function emptySnapshots(overrides: Partial<EpicSnapshots> = {}): EpicSnapshots {
  return { sessions: {}, chats: {}, jobs: [], prds: [], ...overrides }
}

function baseProps(epics: PromptSession[], snapshots: EpicSnapshots, extra: Partial<React.ComponentProps<typeof EpicQueueControls>> = {}) {
  return {
    cwd: '/proj',
    epics,
    snapshots,
    events: {} as Record<string, PromptSessionEvent[]>,
    selectedId: null,
    onSelect: vi.fn(),
    onNew: vi.fn(),
    now: NOW,
    ...extra,
  }
}

/** The search box is behind its own toggle. */
function openSearch(el: HTMLElement): HTMLInputElement {
  const toggle = el.querySelector('[data-testid="epic-queue-search-toggle"]') as HTMLButtonElement
  act(() => toggle.click())
  return el.querySelector('input[aria-label="Search sessions"]') as HTMLInputElement
}

const filterToggle = (el: HTMLElement) => el.querySelector('[data-testid="epic-queue-filter-toggle"]') as HTMLButtonElement
const openFilters = (el: HTMLElement) => act(() => filterToggle(el).click())

describe('EpicQueueControls', () => {
  it('renders chip counts derived from the full epic list', () => {
    const epics = [
      makeEpic({ id: 'e-completed', status: 'completed' }),
      makeEpic({ id: 'e-running' }),
      makeEpic({ id: 'e-needs' }),
    ]
    const chats: Record<string, TabChat> = {
      'e-needs': { turns: [], running: false, queuedPosition: 0, ticketHistory: [{ status: 'needs-input' }] } as unknown as TabChat,
      'e-running': { turns: [], running: true, queuedPosition: 0 } as unknown as TabChat,
    }
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])), chats })
    const el = mount(<EpicQueueControls {...baseProps(epics, snapshots)} />)
    expect(el.querySelector('[data-testid="epic-queue-needs-count"]')?.textContent).toBe('1 need you')
    openFilters(el)

    expect(el.textContent).toContain('Open 2')
    expect(el.textContent).toContain('Needs you 1')
    expect(el.textContent).toContain('Running 1')
    expect(el.textContent).toContain('Pinned 0')
    expect(el.textContent).toContain('All 3')
  })

  it('shows a "No Epics match" empty state on a search miss, and Clear filters restores the list', () => {
    const epics = [makeEpic({ id: 'e-a', goalText: 'alpha epic' })]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const el = mount(<EpicQueueControls {...baseProps(epics, snapshots)} />)

    const input = openSearch(el)
    act(() => setInputValue(input, 'zzz-nomatch'))
    expect(el.textContent).toContain('No sessions match')
    expect(el.querySelectorAll('[data-testid="epic-queue-row"]')).toHaveLength(0)

    const clearBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Clear filters') as HTMLButtonElement
    act(() => clearBtn.click())
    expect(el.querySelector('[data-epic-id="e-a"]')).not.toBeNull()
  })

  it('pages a section: shows first PAGE rows, then reveals the remainder on "Show more"', () => {
    const epics = Array.from({ length: 25 }, (_, i) => makeEpic({ id: `e-${i}`, status: 'active' }))
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const el = mount(<EpicQueueControls {...baseProps(epics, snapshots)} />)

    expect(el.querySelectorAll('[data-testid="epic-queue-row"]')).toHaveLength(18)
    expect(el.textContent).toContain('Show 7 more · 7 hidden')

    const showMore = el.querySelector('[data-testid="epic-queue-show-more"]') as HTMLButtonElement
    act(() => showMore.click())
    expect(el.querySelectorAll('[data-testid="epic-queue-row"]')).toHaveLength(25)
  })

  it('pins a row to a sticky top section and persists via the epicsPrefs store', async () => {
    const epics = [makeEpic({ id: 'e-a' }), makeEpic({ id: 'e-b' })]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const el = mount(<EpicQueueControls {...baseProps(epics, snapshots)} />)

    const findPinBtn = () => el.querySelector('[data-epic-id="e-b"] ~ [data-testid="epic-queue-row-pin"]') as HTMLButtonElement
    expect(findPinBtn()).not.toBeNull()
    act(() => findPinBtn().click())

    expect(useEpicsPrefs.getState().pins['e-b']).toBe(true)
    expect(el.textContent).toContain('pinned')
    // writeUiPrefsPatch reads-then-writes (read-modify-write, per lib/uiPrefs.ts),
    // so the actual writeJson call lands a microtask after the synchronous click.
    const write = (window as unknown as { api: { config: { writeJson: ReturnType<typeof vi.fn> } } }).api.config.writeJson
    await vi.waitFor(() => expect(write).toHaveBeenCalled())

    // Unpinning returns the row to its regular section (no longer duplicated).
    // Re-query: pinning moved the row into a new sticky section, so the DOM
    // node backing the earlier reference is no longer attached.
    act(() => findPinBtn().click())
    expect(useEpicsPrefs.getState().pins['e-b']).toBe(false)
  })

  it('j/k keyboard nav follows pinned-first order and skips collapsed sections', () => {
    const epics = [
      makeEpic({ id: 'e-completed', status: 'completed' }),
      makeEpic({ id: 'e-second' }),
      makeEpic({ id: 'e-third' }),
    ]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    useEpicsPrefs.setState({ pins: { 'e-completed': true } })
    const onSelect = vi.fn()
    mount(<EpicQueueControls {...baseProps(epics, snapshots, { selectedId: 'e-completed', onSelect })} />)

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' })))
    // Pinning excludes "e-completed" from the (now-empty, so absent) completed
    // section — it floats pinned-first — so "j" moves to the next visible
    // row, the first item of the one remaining open, non-collapsed section.
    expect(onSelect).toHaveBeenCalledWith('e-second')
  })

  it('ignores j/k and the arrows while a modal is open', () => {
    const epics = [makeEpic({ id: 'e-a' }), makeEpic({ id: 'e-b' })]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const onSelect = vi.fn()
    mount(<EpicQueueControls {...baseProps(epics, snapshots, { selectedId: 'e-a', onSelect })} />)
    const backdrop = document.createElement('div')
    backdrop.setAttribute('data-testid', 'modal-backdrop')
    document.body.appendChild(backdrop)
    for (const key of ['j', 'k', 'ArrowDown', 'ArrowUp']) {
      const ev = new KeyboardEvent('keydown', { key, cancelable: true })
      act(() => { window.dispatchEvent(ev) })
      expect(ev.defaultPrevented).toBe(false)
    }
    expect(onSelect).not.toHaveBeenCalled()
    backdrop.remove()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' })) })
    expect(onSelect).toHaveBeenCalledWith('e-b')
  })

  it('ignores j/k and the arrows while keyboardActive is false', () => {
    const epics = [makeEpic({ id: 'e-a' }), makeEpic({ id: 'e-b' })]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const onSelect = vi.fn()
    const props = baseProps(epics, snapshots, { selectedId: 'e-a', onSelect })
    mount(<EpicQueueControls {...props} keyboardActive={false} />)
    const press = (key: string) => {
      const ev = new KeyboardEvent('keydown', { key, cancelable: true })
      act(() => { window.dispatchEvent(ev) })
      return ev
    }
    for (const key of ['j', 'k', 'ArrowDown', 'ArrowUp']) expect(press(key).defaultPrevented).toBe(false)
    expect(onSelect).not.toHaveBeenCalled()

    act(() => root!.render(<EpicQueueControls {...props} keyboardActive />))
    press('ArrowDown')
    expect(onSelect).toHaveBeenCalledWith('e-b')
  })

  it('head bar is one row: Sessions button (calls onOpen), count, search, filter', () => {
    const epics = [makeEpic({ id: 'e-a' })]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const onOpen = vi.fn()
    const el = mount(<EpicQueueControls {...baseProps(epics, snapshots, { onOpen })} />)
    const heading = el.querySelector('[data-testid="epic-queue-heading"]') as HTMLButtonElement
    expect(heading.tagName).toBe('BUTTON')
    expect(heading.textContent).toBe('Sessions')
    act(() => heading.click())
    expect(onOpen).toHaveBeenCalledTimes(1)
    const bar = heading.parentElement!
    expect(bar.textContent).toBe('Sessions1')
    expect(Array.from(bar.querySelectorAll('button')).map((b) => b.dataset.testid)).toEqual([
      'epic-queue-heading', 'epic-queue-search-toggle', 'epic-queue-filter-toggle',
    ])
    // No "need you" count at zero, no density toggle, no hot keys, no width of its own.
    for (const id of ['epic-queue-needs-count', 'epic-queue-density-toggle', 'session-actions-bar']) {
      expect(el.querySelector(`[data-testid="${id}"]`)).toBeNull()
    }
    expect(el.innerHTML).not.toContain('w-[352px]')
  })

  it('the filter button hides and reveals show/group/sort, and is active whenever show is not Open', () => {
    const epics = [makeEpic({ id: 'e-a' })]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const el = mount(<EpicQueueControls {...baseProps(epics, snapshots)} />)
    expect(el.querySelectorAll('select')).toHaveLength(0)
    expect(filterToggle(el).getAttribute('aria-expanded')).toBe('false')
    expect(filterToggle(el).dataset.active).toBeUndefined()

    openFilters(el)
    expect(filterToggle(el).getAttribute('aria-expanded')).toBe('true')
    expect(filterToggle(el).dataset.active).toBeUndefined()
    const show = el.querySelector('select')!
    act(() => {
      show.value = 'all'
      show.dispatchEvent(new Event('change', { bubbles: true }))
    })
    openFilters(el) // closes the panel; the active state must survive it
    expect(el.querySelectorAll('select')).toHaveLength(0)
    expect(filterToggle(el).dataset.active).toBe('true')
    expect(filterToggle(el).className).toContain('text-accent')
    expect(filterToggle(el).title).toContain('All')
  })

  it('makes the filter strip the widget\'s head bar — inside it, above the tiles', () => {
    const epics = [makeEpic({ id: 'e-a' })]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const el = mount(<EpicQueueControls {...baseProps(epics, snapshots)} />)

    const widget = el.querySelector('[data-testid="epic-queue-widget"]') as HTMLElement
    const filters = el.querySelector('[data-testid="epic-queue-filters"]') as HTMLElement
    expect(widget.contains(filters)).toBe(true)
    // ...and it precedes the tiles it governs.
    const firstRow = el.querySelector('[data-testid="epic-queue-row"]') as HTMLElement
    expect(filters.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(filters.textContent).toContain('Sessions')
  })

  it('collapses the five status pills into ONE dropdown defaulting to Open, peer to group and sort', () => {
    const epics = [makeEpic({ id: 'e-a' }), makeEpic({ id: 'e-done', status: 'completed' })]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const el = mount(<EpicQueueControls {...baseProps(epics, snapshots)} />)
    openFilters(el)

    const filters = el.querySelector('[data-testid="epic-queue-filters"]') as HTMLElement
    const selects = Array.from(filters.querySelectorAll('select')) as HTMLSelectElement[]
    // Three peer dropdowns — show / group / sort — and no pill row.
    expect(selects).toHaveLength(3)
    expect(filters.textContent).toContain('show')
    expect(filters.textContent).toContain('group')
    expect(filters.textContent).toContain('sort')

    const status = selects[0]
    expect(status.value).toBe('open')
    // Every status is still reachable, and still counted.
    expect(Array.from(status.options).map((o) => o.value)).toEqual(['open', 'needs', 'running', 'pinned', 'all'])
    expect(Array.from(status.options).map((o) => o.textContent)).toContain('All 2')

    // Switching it actually filters: under Open the completed session has no
    // section at all; under All its (collapsed-by-default) section appears.
    const completedSection = () => el.querySelector('[data-section-key="completed"]')
    expect(completedSection()).toBeNull()
    act(() => {
      status.value = 'all'
      status.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(completedSection()).not.toBeNull()
  })

  it('suppresses j/k when focus is inside a text input', () => {
    const epics = [makeEpic({ id: 'e-a' }), makeEpic({ id: 'e-b' })]
    const snapshots = emptySnapshots({ sessions: Object.fromEntries(epics.map((e) => [e.id, e])) })
    const onSelect = vi.fn()
    const el = mount(<EpicQueueControls {...baseProps(epics, snapshots, { selectedId: 'e-a', onSelect })} />)

    const input = openSearch(el)
    input.focus()
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true })))
    expect(onSelect).not.toHaveBeenCalled()
  })
})
