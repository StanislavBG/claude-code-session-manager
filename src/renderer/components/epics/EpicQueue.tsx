/**
 * The session list — grouped, collapsible, selectable, one line per session.
 * It sets no width of its own (it must work from 180px) and owns only the
 * list: the hot keys bar and the surrounding column belong to the caller.
 * Everything a row has no room for lives in its tooltip (`rowTooltip`).
 *
 * Search/filter/sort/pin/paging/keyboard controls are wired in by
 * `EpicQueueControls.tsx`. The default (status-only, unpaged) grouping runs
 * when the `sections` prop is omitted.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { Z } from '../../lib/zLayers'
import { copyText } from '../../lib/clipboard'
import { usePromptSessions, type PromptSession, type PromptSessionEvent } from '../../state/promptSessions'
import { useEpicTerminal } from '../../state/epicTerminal'
import { toast } from '../../state/toast'
import {
  epicContextUse,
  epicDisplayStatus,
  epicQueuedDetail,
  splitTitleAndGoal,
  type ContextUse,
  type EpicDisplayStatus,
  type EpicSnapshots,
} from '../../lib/epicDerive'
import { CONTEXT_TONE, EpicInboundTag, EpicStartedByTag, WORKTREE_TONE, epicKindLabel, epicStatusDotClass, epicStatusLabel } from './epic-primitives'
import { useCompleteSession } from './useCompleteSession'
import { inboundFeedbackOrigin } from '../../lib/epicOrigin'
import { EmptyState } from '../ui/EmptyState'
import { formatAgeShort, formatAgo } from '../../lib/formatTime'
import { formatCompactCount } from '../../lib/formatCompactCount'
import { agentCliLabel } from '../../lib/agentCliCatalog'

const STATUS_ORDER: EpicDisplayStatus[] = ['proposed', 'refuted', 'failed', 'attention', 'running', 'needs', 'queued', 'active', 'completed']

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={11}
      height={11}
      aria-hidden="true"
      className={`shrink-0 text-fg-faint transition-transform duration-100 ${open ? 'rotate-90' : ''}`}
    >
      <path d="M5 3l6 5-6 5" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function PinIcon({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width={11} height={11} aria-hidden="true" fill={filled ? 'currentColor' : 'none'}>
      <path d="M8 2l1.5 3.2L13 6l-2.5 2.4L11 12l-3-1.8L5 12l.5-3.6L3 6l3.5-.8L8 2z" stroke="currentColor" strokeWidth={1.2} strokeLinejoin="round" />
    </svg>
  )
}

function DotsIcon() {
  return (
    <svg viewBox="0 0 16 16" width={13} height={13} aria-hidden="true" fill="currentColor">
      <circle cx="3.5" cy="8" r="1.4" />
      <circle cx="8" cy="8" r="1.4" />
      <circle cx="12.5" cy="8" r="1.4" />
    </svg>
  )
}

interface MenuItem {
  label: string
  onSelect: () => void
  danger?: boolean
  /** Requires a second click within 3s to actually fire — the item's label
   *  flips to `confirmLabel` in between. Used for Delete Epic instead of a
   *  native window.confirm popup. */
  confirm?: boolean
  confirmLabel?: string
  /** Greys the item out and blocks its onSelect — for entry points that
   *  genuinely can't act right now (e.g. Build with no publish target). */
  disabled?: boolean
  /** Optional hover tooltip, e.g. explaining why an item is disabled. */
  title?: string
  testId?: string
}

const CONFIRM_WINDOW_MS = 3000

/** Fixed-position dropdown anchored to a trigger button — mirrors the
 *  design's RowMenu (epics.jsx), reflowing above the anchor when there's
 *  more room up than down and closing on outside click / Escape. */
function RowMenu({ anchor, items, onClose }: { anchor: HTMLElement; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [confirmingLabel, setConfirmingLabel] = useState<string | null>(null)
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useLayoutEffect(() => {
    const menu = ref.current
    if (!menu) return
    const r = anchor.getBoundingClientRect()
    const h = menu.offsetHeight
    const w = menu.offsetWidth
    const pad = 8
    const below = window.innerHeight - r.bottom - pad
    const above = r.top - pad
    const up = below < h && above > below
    setPos({
      left: Math.max(pad, Math.min(r.right - w, window.innerWidth - w - pad)),
      top: up ? Math.max(pad, r.top - 2 - h) : r.bottom + 2,
    })
  }, [anchor])

  useEffect(() => {
    const away = (ev: MouseEvent) => {
      if (ref.current && !ref.current.contains(ev.target as Node) && !anchor.contains(ev.target as Node)) onClose()
    }
    const esc = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', esc)
      if (confirmTimer.current) clearTimeout(confirmTimer.current)
    }
  }, [anchor, onClose])

  return (
    <div
      ref={ref}
      data-testid="epic-queue-row-menu"
      className={`fixed ${Z.contextMenu} min-w-[180px] grid gap-0.5 rounded-lg border border-rule bg-bg-elev p-1 shadow-lg`}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, visibility: pos ? 'visible' : 'hidden' }}
    >
      {items.map((it) => {
        const confirming = Boolean(it.confirm) && confirmingLabel === it.label
        return (
          <button
            key={it.label}
            type="button"
            onClick={(ev) => {
              ev.stopPropagation()
              if (it.disabled) return
              if (it.confirm && !confirming) {
                setConfirmingLabel(it.label)
                if (confirmTimer.current) clearTimeout(confirmTimer.current)
                confirmTimer.current = setTimeout(() => setConfirmingLabel(null), CONFIRM_WINDOW_MS)
                return
              }
              if (confirmTimer.current) clearTimeout(confirmTimer.current)
              onClose()
              it.onSelect()
            }}
            disabled={it.disabled}
            title={it.title}
            data-testid={confirming ? 'epic-queue-row-menu-confirm' : it.testId}
            className={`rounded-md px-2.5 py-1.5 text-left text-[12.5px] font-medium hover:bg-bg-hi disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${
              it.danger ? 'text-delta-bad' : 'text-fg'
            }`}
          >
            {confirming ? (it.confirmLabel ?? 'Click again to confirm…') : it.label}
          </button>
        )
      })}
    </div>
  )
}

/** Replaces a QueueRow in place while renaming it — a TITLE input only, Save
 *  disabled until dirty + title non-empty, ⌘/Ctrl+Enter saves, Escape
 *  cancels. Save calls promptSessions' renameEpic(id, title, goal) with the
 *  Epic's existing goal passed straight through: the goal IS the session's
 *  first prompt, already sent to the agent, so it is never editable here. */
function RowEditor({ epic, onCancel }: { epic: PromptSession; onCancel: () => void }) {
  const initial = useMemo(() => splitTitleAndGoal(epic.goalText), [epic.goalText])
  const [title, setTitle] = useState(initial.title)
  const [saving, setSaving] = useState(false)
  const titleRef = useRef<HTMLInputElement | null>(null)
  // Cancel unmounts this RowEditor before an in-flight save() settles — guard
  // the post-await state updates so a stale save from a since-abandoned edit
  // can't clobber a freshly reopened editor for the same epic.
  const liveRef = useRef(true)
  useEffect(() => () => {
    liveRef.current = false
  }, [])

  useEffect(() => {
    titleRef.current?.focus()
  }, [])

  const dirty = title.trim() !== initial.title.trim()
  const canSave = title.trim().length > 0 && dirty && !saving

  const save = async () => {
    if (!canSave) return
    setSaving(true)
    try {
      await usePromptSessions.getState().renameEpic(epic.id, title, initial.goal)
      if (liveRef.current) onCancel()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      if (liveRef.current) setSaving(false)
    }
  }

  return (
    <div
      data-testid="epic-queue-row-editor"
      onClick={(ev) => ev.stopPropagation()}
      onKeyDown={(ev) => {
        if (ev.key === 'Escape') {
          ev.stopPropagation()
          onCancel()
        } else if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
          ev.stopPropagation()
          void save()
        }
      }}
      className="rounded-lg border border-line bg-bg p-2.5 grid gap-1.5"
    >
      <input
        ref={titleRef}
        type="text"
        value={title}
        onChange={(ev) => setTitle(ev.target.value)}
        placeholder="Title"
        data-testid="epic-queue-row-editor-title"
        className="w-full rounded-md border border-rule bg-bg-elev px-2 py-1 text-[12.5px] font-semibold text-fg outline-none focus:border-accent"
      />
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          data-testid="epic-queue-row-editor-cancel"
          className="rounded-md px-2.5 py-1 text-[11.5px] font-semibold text-fg-faint hover:text-fg disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => void save()}
          disabled={!canSave}
          data-testid="epic-queue-row-editor-save"
          className="rounded-md bg-accent px-2.5 py-1 text-[11.5px] font-semibold text-white disabled:opacity-40"
        >
          Save
        </button>
      </div>
    </div>
  )
}

/** Epoch ms of the session's last event, else of its creation; NaN when unreadable. */
function lastActivityMs(epic: PromptSession, events: Record<string, PromptSessionEvent[]>): number {
  return Date.parse(events[epic.id]?.slice(-1)[0]?.at ?? epic.createdAt)
}

function worktreeLine(worktree: PromptSession['worktree']): string {
  if (!worktree) return 'shared tree'
  const parts = [WORKTREE_TONE[worktree.status].label, worktree.branch]
  if (worktree.status === 'needs_merge_resolution') parts.push(worktree.conflictReason ?? '')
  return parts.filter(Boolean).join(' · ')
}

/** Everything the one-line row has no room for; absent values are left out.
 *  Reads only counters already in `snapshots`, so it is cheap per row. */
function rowTooltip(
  epic: PromptSession,
  title: string,
  status: EpicDisplayStatus,
  prdCount: number,
  snapshots: EpicSnapshots,
  activityMs: number,
  now: number,
  contextUse: ContextUse | null,
): string {
  const label = epicStatusLabel(status)
  const detail =
    status === 'queued' || status === 'failed' || status === 'attention' || status === 'active'
      ? epicQueuedDetail(epic.id, snapshots)
      : undefined
  const cli = agentCliLabel(epic.agentCli)
  const chat = snapshots.chats[epic.id]
  const usage = snapshots.usage?.[epic.id]
  const tokens = usage ? usage.inputTokens + usage.outputTokens : 0
  const counts = [
    prdCount > 0 && `${prdCount} ${prdCount === 1 ? 'PRD' : 'PRDs'}`,
    chat && `${chat.turns.length} ${chat.turns.length === 1 ? 'turn' : 'turns'}`,
    tokens > 0 && `${formatCompactCount(tokens)} tok`,
  ].filter(Boolean)
  return [
    title,
    // Most details already open with the status word ("queued — waiting…").
    !detail ? label : detail.startsWith(label) ? detail : `${label} — ${detail}`,
    !Number.isNaN(activityMs) && `Last activity: ${formatAgo(activityMs, now)}`,
    epic.tag && `Mission: ${epicKindLabel(epic.tag)}`,
    cli && `Agent CLI: ${cli}`,
    status !== 'completed' && `Worktree: ${worktreeLine(epic.worktree)}`,
    contextUse &&
      `Context: ${contextUse.pct}% used (${contextUse.used} of ${contextUse.window})${
        contextUse.level === 'high' ? ' — start new work in a New Session' : ''
      }`,
    counts.join(' · '),
  ]
    .filter(Boolean)
    .join('\n')
}

/** How full the session's context is: fill height = percentage, colour = level.
 *  Decorative — the row's hidden text and tooltip carry the number. */
function ContextGauge({ use }: { use: ContextUse }) {
  return (
    <span
      data-testid="epic-queue-row-context"
      data-level={use.level}
      aria-hidden="true"
      className="relative ml-auto shrink-0 w-[3px] h-3 rounded-full overflow-hidden bg-rule/50"
    >
      <span
        className={`absolute inset-x-0 bottom-0 ${CONTEXT_TONE[use.level].bg} ${use.level === 'good' ? 'opacity-60' : ''}`}
        style={{ height: `${use.pct}%`, minHeight: 2 }}
      />
    </span>
  )
}

interface QueueRowProps {
  epic: PromptSession
  snapshots: EpicSnapshots
  events: Record<string, PromptSessionEvent[]>
  status: EpicDisplayStatus
  selected: boolean
  /** PRDs filed under this session — counted once for the whole list. */
  prdCount: number
  now: number
  onSelect: (id: string) => void
  pinned?: boolean
  onPin?: (id: string) => void
}

/** Row actions available from every Epic's overflow menu — built from store
 *  actions that already exist: copy the claude session id, mark completed
 *  (mirrors EpicDetail's own button), jump straight into the Epic's Terminal
 *  view, rename the title (opens the in-place RowEditor — title only; the
 *  goal is the already-sent first prompt and is never editable), duplicate as
 *  a new Epic, reopen a completed Epic, and delete (in-menu confirm step). */
function useRowMenuItems(
  epic: PromptSession,
  status: EpicDisplayStatus,
  onSelect: (id: string) => void,
  onEdit: () => void,
  onMarkCompleted: () => void,
): MenuItem[] {
  const items: MenuItem[] = [
    {
      label: 'Copy session ID',
      onSelect: () => {
        void copyText(epic.id).then((ok) => {
          if (ok) toast.info('Session id copied')
          else toast.error('Copy failed')
        })
      },
    },
    { label: 'Rename title', onSelect: () => onEdit() },
  ]
  if (epic.status === 'active') {
    items.push({
      label: 'Resume in terminal',
      onSelect: () => {
        onSelect(epic.id)
        useEpicTerminal.getState().setMode(epic.id, 'terminal')
      },
    })
    if (status !== 'completed') {
      items.push({
        label: 'Mark completed',
        onSelect: onMarkCompleted,
      })
    }
  }
  if (epic.status === 'completed') {
    items.push({
      label: 'Reopen',
      onSelect: () => {
        usePromptSessions
          .getState()
          .reopenEpic(epic.id, 'EpicQueue row menu')
          .then(() => onSelect(epic.id))
          .catch((err: unknown) => {
            toast.error(err instanceof Error ? err.message : String(err))
          })
      },
    })
  }
  items.push({
    label: 'Duplicate as new session',
    onSelect: () => {
      usePromptSessions
        .getState()
        .duplicateEpic(epic.id, 'EpicQueue row menu')
        .then((dup) => onSelect(dup.id))
        .catch((err: unknown) => {
          toast.error(err instanceof Error ? err.message : String(err))
        })
    },
  })
  items.push({
    label: 'Delete session',
    danger: true,
    confirm: true,
    confirmLabel: 'Click again to delete…',
    onSelect: () => {
      usePromptSessions
        .getState()
        .deleteEpic(epic.id, 'EpicQueue row menu')
        .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)))
    },
  })
  return items
}

function RowMenuButton({
  epic,
  status,
  onSelect,
  onEdit,
  open,
  setOpen,
  className,
}: {
  epic: PromptSession
  status: EpicDisplayStatus
  onSelect: (id: string) => void
  onEdit: () => void
  /** Held by the row, which keeps its hover actions shown while the menu is open. */
  open: boolean
  setOpen: (open: boolean) => void
  className: string
}) {
  const btnRef = useRef<HTMLButtonElement | null>(null)
  // Held here, not in RowMenu: the menu unmounts before its item's action runs.
  const { request, dialog } = useCompleteSession({
    cwd: epic.cwd,
    epicId: epic.id,
    // markCompleted toasts and rolls its own state back on a rejected write.
    complete: () => {
      usePromptSessions.getState().markCompleted(epic.id, 'EpicQueue row menu').catch(() => {})
    },
  })
  const items = useRowMenuItems(epic, status, onSelect, onEdit, request)
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          setOpen(!open)
        }}
        aria-expanded={open}
        title="Session actions"
        aria-label={`Actions for ${splitTitleAndGoal(epic.goalText).title}`}
        data-testid="epic-queue-row-menu-trigger"
        className={className}
      >
        <DotsIcon />
      </button>
      {open && btnRef.current && <RowMenu anchor={btnRef.current} items={items} onClose={() => setOpen(false)} />}
      {dialog}
    </>
  )
}

function QueueRow({ epic, snapshots, events, status, selected, prdCount, now, onSelect, pinned = false, onPin }: QueueRowProps) {
  const [editing, setEditing] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  // The row shows the TITLE only. goalText is `${title}\n\n${goal}` and the
  // goal half is the session's whole first prompt, read in full in EpicDetail.
  const { title } = splitTitleAndGoal(epic.goalText)
  const activityMs = lastActivityMs(epic, events)
  const contextUse = epicContextUse(snapshots.usage?.[epic.id])

  if (editing) {
    return <RowEditor epic={epic} onCancel={() => setEditing(false)} />
  }

  // Opacity, not display: the buttons must stay reachable by Tab.
  const reveal = menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
  const action = 'absolute top-1/2 -translate-y-1/2 p-0.5'

  return (
    <div className="group relative">
      <button
        type="button"
        onClick={() => onSelect(epic.id)}
        data-testid="epic-queue-row"
        data-epic-id={epic.id}
        title={rowTooltip(epic, title, status, prdCount, snapshots, activityMs, now, contextUse)}
        className={`w-full h-7 grid grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-1 rounded-md pl-1 text-left border-l-2 ${
          selected ? 'bg-bg-hi border-l-accent' : 'border-l-transparent hover:bg-bg-hi/60'
        } ${pinned && onPin ? 'pr-6' : 'pr-1'}`}
      >
        <span className={`w-1.5 h-1.5 rounded-full ${epicStatusDotClass(status)} ${status === 'completed' ? 'opacity-45' : ''}`} aria-hidden="true" />
        <span className="min-w-0 flex items-center gap-1 overflow-hidden">
          <span className={`min-w-0 truncate text-[12.5px] ${selected ? 'font-semibold text-fg' : 'text-fg-dim'}`}>{title}</span>
          {/* Inbound: another project proposed this — worth seeing before Approve & start. */}
          <EpicInboundTag origin={inboundFeedbackOrigin(epic)} small iconOnly />
          <EpicStartedByTag epic={epic} small iconOnly />
          {contextUse && status !== 'completed' && (
            <>
              <span className="sr-only">, context {contextUse.pct}% used</span>
              <ContextGauge use={contextUse} />
            </>
          )}
        </span>
        {/* As narrow as its text; widens to hold the two hover actions that take its place.
            A pinned row keeps its pin outside this cell, so there only the menu needs room. */}
        <span
          data-testid="epic-queue-row-age"
          className={`text-right whitespace-nowrap font-mono text-[10px] text-fg-faint ${
            pinned || !onPin
              ? 'min-w-[18px]'
              : menuOpen ? 'min-w-[36px]' : 'min-w-[18px] group-hover:min-w-[36px] group-focus-within:min-w-[36px]'
          } ${menuOpen ? 'invisible' : 'group-hover:invisible group-focus-within:invisible'}`}
        >
          {formatAgeShort(activityMs, now)}
        </span>
      </button>
      <RowMenuButton
        epic={epic}
        status={status}
        onSelect={onSelect}
        onEdit={() => setEditing(true)}
        open={menuOpen}
        setOpen={setMenuOpen}
        className={`${action} ${onPin ? 'right-6' : 'right-1'} text-fg-faint hover:text-fg ${reveal}`}
      />
      {/* Right-most, so a pinned row's pin sits beside its age and never moves. */}
      {onPin && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onPin(epic.id)
          }}
          title={pinned ? 'Unpin' : 'Pin to top'}
          aria-label={pinned ? `Unpin ${title}` : `Pin ${title} to top`}
          data-testid="epic-queue-row-pin"
          className={`${action} right-1 ${pinned ? 'text-accent' : `text-fg-faint hover:text-fg ${reveal}`}`}
        >
          <PinIcon filled={pinned} />
        </button>
      )}
    </div>
  )
}

/** A precomputed, already-grouped-and-paged section — PRD 828's control layer owns this shape. */
export interface EpicQueueSection {
  key: string
  label: string
  dotClass: string
  /** Rows to render — already sliced to the current page limit. */
  items: PromptSession[]
  /** Full (unpaged) count, for the "N hidden" paging button. */
  total: number
}

export interface EpicQueueProps {
  /** Already-filtered, already-sorted epic list — PRD 828 owns search/sort/pin. */
  epics: PromptSession[]
  snapshots: EpicSnapshots
  events: Record<string, PromptSessionEvent[]>
  selectedId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  /** Injectable for tests; defaults to Date.now(). */
  now?: number
  /** Precomputed grouped+paged sections, overriding the default status-only grouping. */
  sections?: EpicQueueSection[]
  /** Rows pinned to a sticky "pinned" section above the groups. */
  pinnedEpics?: PromptSession[]
  onPin?: (id: string) => void
  /** Reveal the next page of a section (id === section.key). */
  onShowMore?: (key: string) => void
  /** Overrides the zero-epics empty state — e.g. a "no search match" state. */
  emptyState?: { title: string; hint?: ReactNode }
  /** Controlled collapse state, keyed by section key — lets a caller (e.g. keyboard nav) read it. Falls back to internal state when omitted. */
  closedKeys?: ReadonlySet<string>
  onToggleSection?: (key: string) => void
  /** The list's head bar (title, count, search, filters), drawn above the rows. */
  filters?: ReactNode
  /** The list's own scroll container — lets a caller (keyboard nav) scroll a row into view. */
  scrollerRef?: Ref<HTMLDivElement>
}

export function EpicQueue({
  epics,
  snapshots,
  events,
  selectedId,
  onSelect,
  onNew,
  now,
  sections: sectionsProp,
  pinnedEpics = [],
  onPin,
  onShowMore,
  emptyState,
  closedKeys,
  onToggleSection,
  filters,
  scrollerRef,
}: EpicQueueProps) {
  const [internalClosed, setInternalClosed] = useState<Set<string>>(() => new Set(['completed']))
  const closedSections = closedKeys ?? internalClosed
  const nowMs = now ?? Date.now()

  const defaultSections = useMemo<EpicQueueSection[]>(() => {
    const buckets = new Map<EpicDisplayStatus, PromptSession[]>()
    for (const epic of epics) {
      const status = epicDisplayStatus(epic.id, snapshots)
      if (!buckets.has(status)) buckets.set(status, [])
      buckets.get(status)!.push(epic)
    }
    return STATUS_ORDER.filter((s) => buckets.has(s)).map((s) => {
      const items = buckets.get(s)!
      return { key: s, label: epicStatusLabel(s), dotClass: epicStatusDotClass(s), items, total: items.length }
    })
  }, [epics, snapshots])

  const sections = sectionsProp ?? defaultSections

  const prdCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const { sourcePromptId: id } of snapshots.prds) {
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    return counts
  }, [snapshots.prds])

  const toggleSection = (key: string) => {
    if (onToggleSection) {
      onToggleSection(key)
      return
    }
    setInternalClosed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const isEmpty = sectionsProp
    ? sectionsProp.length === 0 && pinnedEpics.length === 0
    : epics.length === 0 && pinnedEpics.length === 0

  return (
    <aside className="flex-1 min-w-0 min-h-0 flex flex-col bg-bg-elev" data-testid="epic-queue-widget">
      {filters}

      {/* The rows keep 160px whatever the head bar takes; a short window scrolls the caller instead. */}
      <div ref={scrollerRef} className="flex-1 overflow-y-auto overflow-x-hidden min-h-[160px] px-1.5 pb-1.5" data-testid="epic-queue-scroller">
        {isEmpty ? (
          <EmptyState
            title={emptyState?.title ?? 'No sessions yet'}
            hint={
              emptyState?.hint ?? (
                <button type="button" onClick={onNew} className="mt-2 text-accent font-semibold text-xs">
                  + New Session
                </button>
              )
            }
          />
        ) : (
          <>
            {pinnedEpics.length > 0 && (
              <div className="mb-1">
                <div className="sticky top-0 z-10 flex h-[22px] items-center gap-1.5 bg-bg-elev px-1.5">
                  <span className="text-accent" aria-hidden="true">
                    <PinIcon filled />
                  </span>
                  <span className="font-mono text-[10px] font-semibold tracking-[0.9px] uppercase text-fg-dim">pinned</span>
                  <span className="font-mono text-[10px] text-fg-faint">{pinnedEpics.length}</span>
                </div>
                <div className="grid gap-px">
                  {pinnedEpics.map((epic) => (
                    <QueueRow
                      key={epic.id}
                      epic={epic}
                      snapshots={snapshots}
                      events={events}
                      status={epicDisplayStatus(epic.id, snapshots)}
                      selected={epic.id === selectedId}
                      prdCount={prdCounts.get(epic.id) ?? 0}
                      now={nowMs}
                      onSelect={onSelect}
                      pinned
                      onPin={onPin}
                    />
                  ))}
                </div>
              </div>
            )}

            {sections.map((section) => {
              const closed = closedSections.has(section.key)
              const hidden = section.total - section.items.length
              return (
                <div key={section.key} data-section-key={section.key} className="mb-1">
                  <button
                    type="button"
                    onClick={() => toggleSection(section.key)}
                    aria-expanded={!closed}
                    className="sticky top-0 z-10 w-full h-[22px] flex items-center gap-1.5 bg-bg-elev px-1.5 text-left"
                  >
                    <ChevronIcon open={!closed} />
                    <span className={`w-1.5 h-1.5 shrink-0 rounded-full ${section.dotClass}`} aria-hidden="true" />
                    <span className="min-w-0 truncate font-mono text-[10px] font-semibold tracking-[0.9px] uppercase text-fg-dim">
                      {section.label}
                    </span>
                    <span className="font-mono text-[10px] text-fg-faint">{section.total}</span>
                    <span className="ml-auto h-px flex-1 bg-rule opacity-70" />
                  </button>
                  {!closed && (
                    <div className="grid gap-px">
                      {section.items.map((epic) => (
                        <QueueRow
                          key={epic.id}
                          epic={epic}
                          snapshots={snapshots}
                          events={events}
                          status={epicDisplayStatus(epic.id, snapshots)}
                          selected={epic.id === selectedId}
                          prdCount={prdCounts.get(epic.id) ?? 0}
                          now={nowMs}
                          onSelect={onSelect}
                          onPin={onPin}
                        />
                      ))}
                      {hidden > 0 && onShowMore && (
                        <button
                          type="button"
                          onClick={() => onShowMore(section.key)}
                          data-testid="epic-queue-show-more"
                          className="text-left rounded-md border border-dashed border-rule px-2.5 py-1.5 my-0.5 text-[11.5px] font-semibold text-fg-faint"
                        >
                          Show {Math.min(40, hidden)} more · {hidden} hidden
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </>
        )}
      </div>
    </aside>
  )
}
