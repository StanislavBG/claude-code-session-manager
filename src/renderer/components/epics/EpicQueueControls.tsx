/**
 * Control layer on top of `EpicQueue` — search, the show/group/sort dropdowns,
 * per-section paging, pin-to-top, and j/k keyboard navigation. The
 * filtering/sorting/paging/grouping logic lives in `lib/epicQueueControls.ts`
 * (pure, unit-testable); this is the thin wiring layer + persistence
 * (`state/epicsPrefs.ts`).
 *
 * It renders the list's one-row head bar, handed to EpicQueue as `filters`.
 * Search and the three dropdowns each sit behind their own icon button, so the
 * list keeps its height in a narrow column.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PromptSession, PromptSessionEvent } from '../../state/promptSessions'
import type { EpicDisplayStatus, EpicSnapshots } from '../../lib/epicDerive'
import { epicKindDotClass, epicKindLabel, epicStatusDotClass, epicStatusLabel } from './epic-primitives'
import { AlmanacIcon } from '../layout/AlmanacIcon'
import { EpicQueue, type EpicQueueSection } from './EpicQueue'
import { scrollWithin } from '../../lib/scrollWithin'
import { useEpicsPrefs } from '../../state/epicsPrefs'
import {
  PAGE,
  PAGE_INCREMENT,
  epicCounts,
  filterEpics,
  groupEpics,
  sortEpics,
  visibleOrder,
  NO_MISSION_GROUP_KEY,
  NO_MISSION_GROUP_LABEL,
  type EpicFilterKey,
  type EpicGroupKey,
  type EpicSortKey,
} from '../../lib/epicQueueControls'

const FILTER_OPTIONS: ReadonlyArray<{ value: EpicFilterKey; label: string }> = [
  { value: 'open', label: 'Open' },
  { value: 'needs', label: 'Needs you' },
  { value: 'running', label: 'Running' },
  { value: 'pinned', label: 'Pinned' },
  { value: 'all', label: 'All' },
]

const GROUP_OPTIONS: ReadonlyArray<{ value: EpicGroupKey; label: string }> = [
  { value: 'status', label: 'status' },
  { value: 'tag', label: 'tag' },
  { value: 'recency', label: 'recency' },
]

const SORT_OPTIONS: ReadonlyArray<{ value: EpicSortKey; label: string }> = [
  { value: 'recent', label: 'last activity' },
  { value: 'title', label: 'title' },
  { value: 'prdCount', label: 'PRD count' },
  { value: 'tokens', label: 'tokens' },
  { value: 'turns', label: 'turns' },
]

function sectionPresentation(groupBy: EpicGroupKey, key: string): { label: string; dotClass: string } {
  if (groupBy === 'status') {
    const status = key as EpicDisplayStatus
    return { label: epicStatusLabel(status), dotClass: epicStatusDotClass(status) }
  }
  if (groupBy === 'tag' && key === NO_MISSION_GROUP_KEY) {
    return { label: NO_MISSION_GROUP_LABEL, dotClass: 'bg-fg-faint' }
  }
  if (groupBy === 'tag') {
    const kind = key as NonNullable<PromptSession['tag']>
    return { label: epicKindLabel(kind), dotClass: epicKindDotClass(kind) }
  }
  return { label: key, dotClass: 'bg-fg-faint' }
}

function MiniSelect<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string
  value: T
  onChange: (v: T) => void
  options: ReadonlyArray<{ value: T; label: string }>
}) {
  return (
    <label className="flex min-w-0 max-w-full flex-auto items-center gap-1 bg-bg-hi border border-line rounded-md px-1 py-1">
      <span className="font-mono text-[10px] uppercase tracking-wide text-fg-faint">{label}</span>
      {/* Own small caret: the native arrow is too wide for two of these on a 252px line. */}
      <span className="relative flex min-w-0 flex-1">
        <select
          value={value}
          onChange={(e) => onChange(e.target.value as T)}
          className="min-w-0 flex-1 appearance-none bg-transparent pr-3 outline-none cursor-pointer text-[11.5px] font-semibold text-fg"
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <AlmanacIcon name="caret" size={10} className="pointer-events-none absolute right-0 top-1/2 -translate-y-1/2 text-fg-faint" />
      </span>
    </label>
  )
}

function FilterIcon() {
  return (
    <svg viewBox="0 0 16 16" width={13} height={13} aria-hidden="true">
      <path d="M2 4h12M4.5 8h7M6.5 12h3" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" fill="none" />
    </svg>
  )
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" width={13} height={13} aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth={1.4} fill="none" />
      <path d="M13 13l-2.3-2.3" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" />
    </svg>
  )
}

function XIcon() {
  return (
    <svg viewBox="0 0 16 16" width={12} height={12} aria-hidden="true">
      <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" />
    </svg>
  )
}

/** Is focus currently in something that should absorb j/k/arrow keys instead of driving selection? */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return true
  return target.isContentEditable
}

/** Height of the list's sticky section headers (EpicQueue's `h-[22px]`). */
const SECTION_HEADER_PX = 22

/** Bring a row into view: the list scrolls first, then — on a short window, where
 *  the sidebar body scrolls too — that body, only if the row is still outside it. */
function revealRow(scroller: HTMLElement | null, id: string) {
  const row = Array.from(scroller?.querySelectorAll<HTMLElement>('[data-epic-id]') ?? []).find((r) => r.dataset.epicId === id)
  if (!scroller || !row) return
  scrollWithin(scroller, row, { block: 'nearest', offset: SECTION_HEADER_PX })
  let outer = scroller.parentElement
  while (outer && !/auto|scroll/.test(getComputedStyle(outer).overflowY)) outer = outer.parentElement
  if (outer) scrollWithin(outer, row, { block: 'nearest' })
}

function inSidePanel(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-testid="side-panel"]') !== null
}

function isCommandPaletteOpen(): boolean {
  return document.querySelector('[data-testid="command-palette-backdrop"]') !== null
}

function isModalOpen(): boolean {
  return document.querySelector('[data-testid="modal-backdrop"]') !== null
}

export interface EpicQueueControlsProps {
  /** Active project's cwd — scopes which project's `ui-prefs/prefs.json` pins persist to. */
  cwd: string
  epics: PromptSession[]
  snapshots: EpicSnapshots
  events: Record<string, PromptSessionEvent[]>
  selectedId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  /** Injectable for tests; defaults to Date.now(). */
  now?: number
  /** Called when the "Sessions" heading is pressed. */
  onOpen?: () => void
  /** Whether j/k and the arrows move the selection. Off when the list is on
   *  screen beside a page that needs those keys itself. */
  keyboardActive?: boolean
}

export function EpicQueueControls({ cwd, epics, snapshots, events, selectedId, onSelect, onNew, now, onOpen, keyboardActive = true }: EpicQueueControlsProps) {
  // A per-render Date.now() in the grouping memo's deps would defeat every
  // memo below on every render (PRD 833 I6) — recency buckets only need
  // ~30s resolution, so tick a stable timestamp instead.
  const [autoNow, setAutoNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setAutoNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  const nowMs = now ?? autoNow
  const [search, setSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [filter, setFilter] = useState<EpicFilterKey>('open')
  const [closedKeys, setClosedKeys] = useState<Set<string>>(() => new Set(['completed']))
  const [limits, setLimits] = useState<Record<string, number>>({})

  const pins = useEpicsPrefs((s) => s.pins)
  const hydrate = useEpicsPrefs((s) => s.hydrate)
  const togglePinRaw = useEpicsPrefs((s) => s.togglePin)
  const group = useEpicsPrefs((s) => s.group)
  const setGroup = useEpicsPrefs((s) => s.setGroup)
  const sort = useEpicsPrefs((s) => s.sort)
  const setSort = useEpicsPrefs((s) => s.setSort)

  useEffect(() => {
    void hydrate(cwd)
  }, [cwd, hydrate])

  const togglePin = (epicId: string) => togglePinRaw(cwd, epicId)

  const pinSet = useMemo(() => new Set(Object.keys(pins).filter((id) => pins[id])), [pins])

  const counts = useMemo(() => epicCounts(epics, snapshots, pinSet), [epics, snapshots, pinSet])

  const matches = useMemo(
    () => filterEpics(epics, snapshots, filter, pinSet, search),
    [epics, snapshots, filter, pinSet, search],
  )
  const sorted = useMemo(() => sortEpics(matches, sort, snapshots, events), [matches, sort, snapshots, events])

  const pinnedRows = useMemo(() => sorted.filter((e) => pinSet.has(e.id)), [sorted, pinSet])
  const unpinnedRows = useMemo(() => sorted.filter((e) => !pinSet.has(e.id)), [sorted, pinSet])

  const groups = useMemo(
    () => groupEpics(unpinnedRows, group, snapshots, events, nowMs),
    [unpinnedRows, group, snapshots, events, nowMs],
  )

  const sections = useMemo<EpicQueueSection[]>(
    () =>
      groups.map((g) => {
        const limit = limits[g.key] ?? PAGE
        const { label, dotClass } = sectionPresentation(group, g.key)
        return { key: g.key, label, dotClass, items: g.items.slice(0, limit), total: g.items.length }
      }),
    [groups, limits, group],
  )

  const onShowMore = (key: string) => {
    setLimits((prev) => ({ ...prev, [key]: (prev[key] ?? PAGE) + PAGE_INCREMENT }))
  }

  const flatOrder = useMemo(
    () => visibleOrder(pinnedRows, sections, closedKeys, limits),
    [pinnedRows, sections, closedKeys, limits],
  )

  const scrollerRef = useRef<HTMLDivElement>(null)
  /** The row a key press just moved to; a click leaves it null, so a click never scrolls. */
  const keyMove = useRef<string | null>(null)
  useLayoutEffect(() => {
    const id = keyMove.current
    keyMove.current = null
    if (id && id === selectedId) revealRow(scrollerRef.current, id)
  }, [selectedId])

  useEffect(() => {
    if (!keyboardActive) return
    const handler = (e: KeyboardEvent) => {
      // Something nearer already used the key, or it belongs to the right-hand panel.
      if (e.defaultPrevented || inSidePanel(e.target)) return
      if (isTypingTarget(e.target) || isCommandPaletteOpen() || isModalOpen()) return
      if (e.key !== 'j' && e.key !== 'k' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      if (flatOrder.length === 0) return
      e.preventDefault()
      const delta = e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1
      const i = flatOrder.findIndex((ep) => ep.id === selectedId)
      const nextIndex = Math.min(flatOrder.length - 1, Math.max(0, i < 0 ? 0 : i + delta))
      const next = flatOrder[nextIndex]
      if (!next) return
      // Already at the end: nothing re-renders, but the row may be scrolled out of view.
      if (next.id === selectedId) revealRow(scrollerRef.current, next.id)
      else keyMove.current = next.id
      onSelect(next.id)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [flatOrder, selectedId, onSelect, keyboardActive])

  const clearFilters = () => {
    setSearch('')
    setFilter('all')
  }

  // Distinguish "no sessions exist at all" (EpicQueue's own default empty
  // state — "No sessions yet" + New Epic CTA) from "the current search/filter
  // matched nothing" (this component's job — offer Clear filters).
  const searchNoMatch = epics.length > 0 && sections.length === 0 && pinnedRows.length === 0
  const emptyState = searchNoMatch
    ? {
        title: search ? `No sessions match "${search}".` : 'No sessions match these filters.',
        hint: (
          <button type="button" onClick={clearFilters} className="mt-1.5 text-accent font-semibold text-xs">
            Clear filters
          </button>
        ),
      }
    : undefined

  // `showSearch` is forced on while a query is active, and the filter button
  // stays lit while `show` is not Open, so a narrowed list never looks whole.
  const showSearch = searchOpen || !!search
  const filterOptionsWithCounts = FILTER_OPTIONS.map((o) => ({
    value: o.value,
    label: `${o.label} ${
      o.value === 'open' ? counts.open
      : o.value === 'needs' ? counts.needs
      : o.value === 'running' ? counts.running
      : o.value === 'pinned' ? counts.pinned
      : counts.all
    }`,
  }))
  const filterActive = filter !== 'open'
  const filterLabel = FILTER_OPTIONS.find((o) => o.value === filter)!.label
  const filters = (
    <div className="[container-type:inline-size] px-2 py-1 border-b border-line bg-bg-elev flex flex-col gap-1.5" data-testid="epic-queue-filters">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => onOpen?.()}
          data-testid="epic-queue-heading"
          className={`shrink-0 text-[11.5px] font-semibold text-fg-dim ${onOpen ? 'hover:text-fg' : 'cursor-default'}`}
        >
          Sessions
        </button>
        <span className="shrink-0 font-mono text-[10.5px] text-fg-faint">{epics.length}</span>
        {counts.needs > 0 && (
          // A bare number in a narrow column; the words join it once they fit whole.
          <span
            role="img"
            title={`${counts.needs} need you`}
            aria-label={`${counts.needs} need you`}
            data-testid="epic-queue-needs-count"
            className="shrink-0 whitespace-nowrap rounded-full border border-delta-bad px-1.5 font-mono text-[10.5px] leading-[14px] text-delta-bad"
          >
            {counts.needs}
            <span className="hidden [@container(min-width:215px)]:inline"> need you</span>
          </span>
        )}
        <button
          type="button"
          onClick={() => setSearchOpen((v) => !v)}
          title="Search sessions"
          aria-label="Search sessions"
          aria-pressed={showSearch}
          data-testid="epic-queue-search-toggle"
          className={`ml-auto shrink-0 w-6 h-6 grid place-items-center rounded border ${
            showSearch ? 'border-line bg-bg-hi text-accent' : 'border-transparent text-fg-faint hover:text-fg'
          }`}
        >
          <SearchIcon />
        </button>
        <button
          type="button"
          onClick={() => setFiltersOpen((v) => !v)}
          title={filterActive ? `Filter, group and sort (showing ${filterLabel})` : 'Filter, group and sort'}
          aria-label="Filter, group and sort"
          aria-expanded={filtersOpen}
          data-active={filterActive || undefined}
          data-testid="epic-queue-filter-toggle"
          className={`shrink-0 w-6 h-6 grid place-items-center rounded border ${
            filterActive
              ? 'border-line bg-bg-hi text-accent'
              : filtersOpen
                ? 'border-line bg-bg-hi text-fg'
                : 'border-transparent text-fg-faint hover:text-fg'
          }`}
        >
          <FilterIcon />
        </button>
      </div>

      {filtersOpen && (
        <div className="flex flex-wrap items-center gap-1">
          <MiniSelect label="show" value={filter} onChange={setFilter} options={filterOptionsWithCounts} />
          <MiniSelect label="group" value={group} onChange={setGroup} options={GROUP_OPTIONS} />
          <MiniSelect label="sort" value={sort} onChange={setSort} options={SORT_OPTIONS} />
        </div>
      )}

      {showSearch && (
        <div className="relative">
          <span className="absolute left-2 top-1/2 -translate-y-1/2 text-fg-faint pointer-events-none">
            <SearchIcon />
          </span>
          <input
            type="text"
            value={search}
            autoFocus
            onChange={(e) => setSearch(e.target.value)}
            placeholder={`Search ${epics.length} sessions`}
            aria-label="Search sessions"
            className={`w-full bg-bg border border-line rounded-md py-1 pl-7 text-[12.5px] text-fg outline-none focus:border-fg-faint ${search ? 'pr-7' : 'pr-1.5'}`}
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-faint hover:text-fg"
            >
              <XIcon />
            </button>
          )}
        </div>
      )}
    </div>
  )

  return (
    <EpicQueue
      epics={epics}
      snapshots={snapshots}
      events={events}
      selectedId={selectedId}
      onSelect={onSelect}
      onNew={onNew}
      now={nowMs}
      sections={sections}
      pinnedEpics={pinnedRows}
      onPin={togglePin}
      onShowMore={onShowMore}
      emptyState={emptyState}
      closedKeys={closedKeys}
      onToggleSection={(key) =>
        setClosedKeys((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }
      filters={filters}
      scrollerRef={scrollerRef}
    />
  )
}
