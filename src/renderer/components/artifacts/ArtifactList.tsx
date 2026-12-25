import { memo, useCallback, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { ArtifactEntry, ArtifactKind } from '../../../preload/api'
import { formatBytes } from '../../lib/formatBytes'
import { formatAgo, formatTurnTimeFull } from '../../lib/formatTime'
import { scrollWithin } from '../../lib/scrollWithin'
import { groupArtifacts, type ArtifactGroup } from '../../lib/useArtifacts'
import { AlmanacIcon, type AlmanacIconName } from '../layout/AlmanacIcon'
import { FilterPills } from '../ui/FilterPills'

/**
 * Compact artifact list for the side panel: one 28px line per artifact, scoped
 * to a session or grouped across the project. Presentational — rows and
 * callbacks come in as props; it holds only the search, kind and page state.
 */

export type ArtifactScope = 'session' | 'project'

const PAGE = 100

const KINDS: readonly { kind: ArtifactKind; label: string; icon: AlmanacIconName }[] = [
  { kind: 'doc', label: 'HTML and docs', icon: 'file' },
  { kind: 'video', label: 'Video', icon: 'play' },
  { kind: 'audio', label: 'Audio', icon: 'mic' },
  { kind: 'image', label: 'Image', icon: 'eye' },
  { kind: 'data', label: 'Data', icon: 'usage' },
  { kind: 'other', label: 'Other', icon: 'paperclip' },
]
const OTHER = KINDS[KINDS.length - 1]

/** A row's identity: `ownerId/name`. */
export function artifactKey(a: Pick<ArtifactEntry, 'ownerId' | 'name'>): string {
  return `${a.ownerId}/${a.name}`
}

/** The row's kind; a missing or unknown one counts as Other. */
function kindOf(a: ArtifactEntry) {
  return KINDS.find((k) => k.kind === a.kind) ?? OTHER
}

function createdMs(a: ArtifactEntry): number | null {
  const ms = a.createdAt ? Date.parse(a.createdAt) : NaN
  return Number.isFinite(ms) ? ms : null
}

function producerLabel(a: ArtifactEntry): string | null {
  const p = a.producer
  if (!p) return null
  return p.prdSlug ?? (p.taskId ? `task ${p.taskId}` : null) ?? (p.sessionId ? `session ${p.sessionId.slice(0, 8)}` : null) ?? p.epicId
}

function tooltip(a: ArtifactEntry): string {
  const ms = createdMs(a)
  return [
    a.name,
    typeof a.size === 'number' ? formatBytes(a.size) : null,
    producerLabel(a),
    ms === null ? null : formatTurnTimeFull(ms),
  ].filter(Boolean).join('\n')
}

/** The first `limit` rows, keeping group order; groups past the limit drop out. */
function takeRows(groups: ArtifactGroup[], limit: number): ArtifactGroup[] {
  const out: ArtifactGroup[] = []
  let left = limit
  for (const g of groups) {
    if (left <= 0) break
    out.push(g.rows.length > left ? { ...g, rows: g.rows.slice(0, left) } : g)
    left -= g.rows.length
  }
  return out
}

export type KindPick = ArtifactKind | 'all'

function inScope(artifacts: ArtifactEntry[], sessionId: string | null, scope: ArtifactScope): ArtifactEntry[] {
  return sessionId !== null && scope === 'session' ? artifacts.filter((a) => a.ownerId === sessionId) : artifacts
}

/** A picked kind with no rows in this scope has no chip to undo it, so it is ignored. */
function effectiveKind(scoped: ArtifactEntry[], picked: KindPick): KindPick {
  return picked === 'all' || scoped.some((a) => kindOf(a).kind === picked) ? picked : 'all'
}

function matchRows(scoped: ArtifactEntry[], kind: KindPick, needle: string): ArtifactEntry[] {
  return scoped.filter((a) =>
    (kind === 'all' || kindOf(a).kind === kind) &&
    (!needle || a.name.toLowerCase().includes(needle) || !!a.title?.toLowerCase().includes(needle)))
}

/** The rows the list shows, flat, in the order it shows them (scope, chip and search applied). */
export function visibleArtifacts(
  artifacts: ArtifactEntry[],
  sessionId: string | null,
  scope: ArtifactScope,
  pickedKind: KindPick,
  query: string,
): ArtifactEntry[] {
  const scoped = inScope(artifacts, sessionId, scope)
  const matches = matchRows(scoped, effectiveKind(scoped, pickedKind), query.trim().toLowerCase())
  return groupArtifacts(matches).flatMap((g) => g.rows)
}

interface RowProps {
  artifact: ArtifactEntry
  age: string
  selected: boolean
  tabbable: boolean
  onOpen: (artifact: ArtifactEntry) => void
  onFocusRow: (key: string) => void
}

const ArtifactRow = memo(function ArtifactRow({ artifact, age, selected, tabbable, onOpen, onFocusRow }: RowProps) {
  return (
    <button
      type="button"
      data-testid="artifact-row"
      data-kind={kindOf(artifact).kind}
      title={tooltip(artifact)}
      aria-current={selected ? 'true' : undefined}
      tabIndex={tabbable ? 0 : -1}
      onClick={() => onOpen(artifact)}
      onFocus={() => onFocusRow(artifactKey(artifact))}
      className={`w-full h-7 shrink-0 flex items-center gap-2 px-3 text-left text-[12px] whitespace-nowrap transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent ${
        selected ? 'bg-bg-hi text-fg font-semibold' : 'text-fg-dim hover:bg-bg-hi hover:text-fg'
      }`}
    >
      <AlmanacIcon name={kindOf(artifact).icon} size={14} className="shrink-0 text-fg-faint" />
      <span data-testid="artifact-row-title" className="flex-1 min-w-0 truncate">{artifact.title || artifact.name}</span>
      {age && <span className="shrink-0 font-mono text-[10px] font-normal text-fg-faint">{age}</span>}
    </button>
  )
})

const LINK = 'font-semibold text-accent hover:underline'

interface Props {
  artifacts: ArtifactEntry[]
  /** The owning session (Epic) id; null = no session, project scope only. */
  sessionId: string | null
  scope: ArtifactScope
  onScopeChange: (scope: ArtifactScope) => void
  /** `artifactKey` of the open artifact. */
  selectedKey: string | null
  onOpen: (artifact: ArtifactEntry) => void
  query: string
  onQueryChange: (query: string) => void
  pickedKind: KindPick
  onPickedKindChange: (kind: KindPick) => void
}

export function ArtifactList({
  artifacts, sessionId, scope, onScopeChange, selectedKey, onOpen, query, onQueryChange, pickedKind, onPickedKindChange,
}: Props) {
  const setQuery = onQueryChange
  const setPickedKind = onPickedKindChange
  const [page, setPage] = useState({ view: '', limit: PAGE })
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const inSession = sessionId !== null && scope === 'session'

  const scoped = useMemo(() => inScope(artifacts, sessionId, scope), [artifacts, sessionId, scope])

  const kind = effectiveKind(scoped, pickedKind)
  const needle = query.trim().toLowerCase()

  // The scope decides which chips show; the search only changes their counts.
  const kindOptions = useMemo(() => {
    const present = new Set(scoped.map((a) => kindOf(a).kind))
    const matches = matchRows(scoped, 'all', needle)
    const counts = new Map<ArtifactKind, number>()
    for (const a of matches) {
      const { kind: k } = kindOf(a)
      counts.set(k, (counts.get(k) ?? 0) + 1)
    }
    return [
      { value: 'all' as const, label: 'All', count: matches.length },
      ...KINDS.filter((k) => present.has(k.kind)).map((k) => ({ value: k.kind, label: k.label, count: counts.get(k.kind) ?? 0 })),
    ]
  }, [scoped, needle])

  const { groups, total } = useMemo(() => {
    const matches = matchRows(scoped, kind, needle)
    return { groups: groupArtifacts(matches), total: matches.length }
  }, [scoped, kind, needle])

  // The extra pages belong to one view; another scope, chip or search starts at the first page.
  const view = JSON.stringify([inSession ? sessionId : null, kind, needle])
  if (page.view !== view) setPage({ view, limit: PAGE })
  const limit = page.view === view ? page.limit : PAGE
  const shown = useMemo(() => takeRows(groups, limit), [groups, limit])

  // One Tab stop: the last focused row, else the open one, else the first.
  const tabKey = useMemo(() => {
    const keys = shown.flatMap((g) => g.rows.map(artifactKey))
    return [focusKey, selectedKey].find((k) => k !== null && keys.includes(k)) ?? keys[0]
  }, [shown, focusKey, selectedKey])

  const onListKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const list = listRef.current
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-testid="artifact-row"]')
    if (!list || !row) return
    if (e.key === 'Enter') {
      e.preventDefault() // the button's own Enter click would open it twice
      if (!e.repeat) row.click()
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const rows = [...list.querySelectorAll<HTMLElement>('[data-testid="artifact-row"]')]
    const next = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]
    if (!next) return
    next.focus({ preventScroll: true })
    scrollWithin(list, next, { block: 'nearest' })
  }, [])

  const clear = () => { setQuery(''); setPickedKind('all') }
  const now = Date.now()

  let empty = null
  if (scoped.length === 0 && inSession) {
    empty = (
      <div data-testid="artifact-empty-session">
        No artifacts in this session.
        {artifacts.length > 0 && (
          <>
            {' '}
            <button type="button" data-testid="artifact-empty-show-project" onClick={() => onScopeChange('project')} className={LINK}>
              Show the project’s {artifacts.length}
            </button>
          </>
        )}
      </div>
    )
  } else if (scoped.length === 0) {
    empty = <div data-testid="artifact-empty-project">No artifacts in this project.</div>
  } else if (total === 0) {
    empty = (
      <div data-testid="artifact-empty-match">
        No artifacts match.{' '}
        <button type="button" data-testid="artifact-empty-clear" onClick={clear} className={LINK}>Clear</button>
      </div>
    )
  }

  return (
    <div data-testid="artifact-list" className="h-full min-h-0 flex flex-col">
      {(sessionId !== null || scoped.length > 0) && (
        <div className="shrink-0 flex flex-col gap-1.5 px-3 py-2 border-b border-line">
          {sessionId !== null && (
            <div data-testid="artifact-scope" role="group" aria-label="Artifact scope" className="flex gap-3 text-[12px]">
              {(['session', 'project'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  data-testid={`artifact-scope-${s}`}
                  aria-pressed={scope === s}
                  onClick={() => onScopeChange(s)}
                  className={scope === s ? 'font-semibold text-fg' : 'text-fg-faint hover:text-fg'}
                >
                  {s === 'session' ? 'This session' : 'Project'}
                </button>
              ))}
            </div>
          )}
          {scoped.length > 0 && (
            <>
              <input
                type="search"
                aria-label="Search artifacts"
                placeholder="Search artifacts"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="w-full h-7 px-2 rounded-md bg-bg-hi border border-line text-[12px] text-fg placeholder:text-fg-faint outline-none focus:border-accent"
              />
              <div data-testid="artifact-kinds">
                <FilterPills options={kindOptions} value={kind} onChange={setPickedKind} pillPadding="px-2 py-0" singleLine />
              </div>
            </>
          )}
        </div>
      )}
      {empty ? (
        <div className="px-3 py-4 text-[12px] text-fg-faint">{empty}</div>
      ) : (
        <div ref={listRef} onKeyDown={onListKeyDown} data-testid="artifact-rows" className="flex-1 min-h-0 overflow-y-auto py-1">
          {shown.map((g) => (
            <div key={g.ownerId}>
              {!inSession && (
                <div data-testid="artifact-group-title" title={g.label} className="px-3 pt-1.5 pb-0.5 text-[11px] text-fg-faint truncate">
                  {g.label}
                </div>
              )}
              {g.rows.map((a) => {
                const key = artifactKey(a)
                const ms = createdMs(a)
                return (
                  <ArtifactRow
                    key={key}
                    artifact={a}
                    age={ms === null ? '' : formatAgo(Math.min(ms, now), now)}
                    selected={key === selectedKey}
                    tabbable={key === tabKey}
                    onOpen={onOpen}
                    onFocusRow={setFocusKey}
                  />
                )
              })}
            </div>
          ))}
          {total > limit && (
            <button
              type="button"
              data-testid="artifact-show-more"
              onClick={() => setPage({ view, limit: limit + PAGE })}
              className="w-full h-7 px-3 text-left text-[11.5px] font-semibold text-fg-faint hover:text-fg"
            >
              Show {Math.min(PAGE, total - limit)} more · {total - limit} hidden
            </button>
          )}
        </div>
      )}
    </div>
  )
}
