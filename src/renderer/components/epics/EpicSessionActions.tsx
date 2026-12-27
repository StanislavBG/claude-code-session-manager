/**
 * EpicSessionActions — "Update agent" and "Purge" for the open session, shown
 * in EpicDetail's header.
 *
 * Purge is offered for a completed session only, and stays disabled until the
 * human has typed the exact session id AND a dry-run count for that same
 * session has arrived. Its confirm panel is portaled into `confirmSlot` (a
 * full-width row below the header row); without a slot it renders in place.
 */
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useToast } from '../../state/toast'
import { usePromptSessions } from '../../state/promptSessions'

/** Same look as the header's "Mark completed" button. */
const HEADER_BTN =
  'rounded-md border border-line bg-bg-hi px-2 py-1.5 text-xs font-semibold text-fg-dim hover:bg-hi disabled:cursor-not-allowed disabled:opacity-50'
const BTN =
  'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11.5px] font-semibold border transition-colors disabled:opacity-40 disabled:cursor-not-allowed'
const SECONDARY = `${BTN} bg-bg-hi text-fg-dim border-line hover:text-fg`

export interface EpicSessionActionsProps {
  epicId: string | null
  /** Element the Purge confirm panel is portaled into. */
  confirmSlot?: HTMLElement | null
}

/** Human labels for epicPurge.cjs's artifact kinds, in purge order. */
const PURGE_KIND_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['cli-transcript', 'transcript'],
  ['chat-folder', 'chat folder'],
  ['job-transcript', 'job transcript'],
  ['job-folder', 'job folder'],
  ['run-log', 'run log'],
  ['history-rows', 'history file'],
  ['exchange-rows', 'chat log'],
  ['home-note', 'note on Home'],
  ['prompt-history', 'prompt history file'],
  ['pasted-text', 'pasted text'],
  ['scheduler-messages', 'scheduler message file'],
  ['held-replies', 'file of replies to other projects'],
  ['prd-sources', 'PRD folder'],
  ['plan-records', 'plan record'],
  ['mission-record', 'mission record'],
  ['artifacts', 'published file folder'],
  ['event-log', 'event log'],
  ['agent-snapshot', 'agent snapshot'],
  ['pasted-image', 'pasted image'],
  ['conversation', 'conversation file'],
  ['archived-transcript', 'archived transcript'],
  ['epic-json', 'session file'],
  ['index-row', 'index row'],
]

/** " (2 transcripts, 1 run log)" from a dry run's counts; "" when all zero. */
function purgeCountBreakdown(counts: Record<string, number>): string {
  const parts = PURGE_KIND_LABELS.filter(([k]) => (counts[k] ?? 0) > 0).map(
    ([k, label]) => `${counts[k]} ${label}${counts[k] === 1 ? '' : 's'}`,
  )
  return parts.length ? ` (${parts.join(', ')})` : ''
}

export function EpicSessionActions({ epicId, confirmSlot = null }: EpicSessionActionsProps) {
  const epicCwd = usePromptSessions((s) => (epicId ? s.sessions[epicId]?.cwd ?? null : null))
  const [refreshing, setRefreshing] = useState(false)
  const epicCompleted = usePromptSessions((s) => (epicId ? s.sessions[epicId]?.status === 'completed' : false))
  // Purge confirm: the id this confirm was opened for (so switching Epics resets it) + the typed text.
  const [purgeFor, setPurgeFor] = useState<string | null>(null)
  const [purgeTyped, setPurgeTyped] = useState('')
  const [purging, setPurging] = useState(false)
  const purgeOpen = purgeFor !== null && purgeFor === epicId
  // The dry run's artifact count for the open confirm (keyed by Epic id so a late reply for
  // another Epic is ignored). Confirm stays disabled until a count for THIS Epic has arrived.
  const [purgePreview, setPurgePreview] = useState<
    { for: string; total: number; counts: Record<string, number> } | { for: string; error: string } | null
  >(null)
  const preview = purgePreview && purgePreview.for === epicId ? purgePreview : null
  const previewCounted = preview !== null && 'total' in preview

  // Open the confirm and ask main what a purge WOULD remove (read-only dry run).
  const openPurge = async () => {
    if (!epicId || !epicCwd) return
    setPurgeFor(epicId)
    setPurgeTyped('')
    setPurgePreview(null)
    try {
      const r = await window.api.promptSessions.purge({ cwd: epicCwd, epicId, dryRun: true })
      if (!r.ok) {
        setPurgePreview({ for: epicId, error: r.error })
        useToast.getState().show('error', r.error)
        return
      }
      setPurgePreview({ for: epicId, total: r.total, counts: r.counts })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setPurgePreview({ for: epicId, error: msg })
      useToast.getState().show('error', msg)
    }
  }

  // The one human action that moves an existing Epic onto the current persona
  // version (lib/epic/epicAgentRefresh.cjs re-snapshots + audits main-side).
  const refreshAgent = async () => {
    if (!epicId || !epicCwd) return
    const show = useToast.getState().show
    setRefreshing(true)
    try {
      const r = await window.api.promptSessions.refreshAgentSnapshot({ cwd: epicCwd, epicId })
      if (!r.ok) {
        show('error', r.message)
        return
      }
      usePromptSessions.setState((st) => ({
        sessions: { ...st.sessions, [epicId]: r.session as unknown as (typeof st.sessions)[string] },
      }))
      show('info', r.changed ? 'Agent updated to its current version.' : 'Agent is already on its current version.')
    } catch (err) {
      show('error', err instanceof Error ? err.message : String(err))
    } finally {
      setRefreshing(false)
    }
  }

  // The one human action that deletes a completed Epic's data (lib/epic/epicPurge.cjs
  // via epic:purge). Gated on typing the Epic id; never reachable from a script.
  const purge = async () => {
    if (!epicId || !epicCwd || purgeTyped !== epicId || !previewCounted) return
    const show = useToast.getState().show
    setPurging(true)
    try {
      const r = await window.api.promptSessions.purge({ cwd: epicCwd, epicId })
      if (!r.ok) {
        show('error', r.error)
        return
      }
      // Main already rewrote active-index.json (row gone, tombstone kept) — drop it in memory only.
      usePromptSessions.setState((st) => {
        const sessions = { ...st.sessions }
        const events = { ...st.events }
        delete sessions[epicId]
        delete events[epicId]
        return { sessions, events }
      })
      setPurgeFor(null)
      setPurgeTyped('')
      setPurgePreview(null)
      show('info', `Session ${epicId} purged (${r.total} artifact${r.total === 1 ? '' : 's'} removed).`)
    } catch (err) {
      show('error', err instanceof Error ? err.message : String(err))
    } finally {
      setPurging(false)
    }
  }

  const confirmPanel = epicId && epicCompleted && purgeOpen && (
    <div data-testid="epic-purge-confirm-panel" className="mt-3 flex w-full flex-col gap-1.5 rounded-lg border border-red-500/40 bg-bg-hi p-2 text-[11.5px]">
      <span className="text-fg-dim">
        This permanently deletes the session&apos;s transcripts, run logs, PRDs, events and history. Type{' '}
        <code className="font-mono text-fg">{epicId}</code> to confirm.
      </span>
      <span data-testid="epic-purge-count" className={preview && 'error' in preview ? 'text-red-500' : 'text-fg'}>
        {preview === null
          ? 'Counting what will be deleted…'
          : 'error' in preview
            ? `Could not count what will be deleted: ${preview.error}`
            : `${preview.total} artifact${preview.total === 1 ? '' : 's'} will be deleted${purgeCountBreakdown(preview.counts)}.`}
      </span>
      <input
        type="text"
        data-testid="epic-purge-input"
        value={purgeTyped}
        onChange={(e) => setPurgeTyped(e.target.value)}
        aria-label="Type the session id to confirm purge"
        autoComplete="off"
        spellCheck={false}
        className="rounded-md border border-line bg-bg px-2 py-1 font-mono text-[11.5px] text-fg"
      />
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          data-testid="epic-purge-confirm"
          onClick={() => void purge()}
          disabled={purgeTyped !== epicId || purging || !previewCounted}
          className={`${BTN} bg-red-600 text-white border-transparent`}
        >
          {purging ? 'Purging…' : 'Purge forever'}
        </button>
        <button
          type="button"
          data-testid="epic-purge-cancel"
          onClick={() => {
            setPurgeFor(null)
            setPurgeTyped('')
            setPurgePreview(null)
          }}
          disabled={purging}
          className={SECONDARY}
        >
          Cancel
        </button>
      </div>
    </div>
  )

  return (
    <>
      {epicId && (
        <button
          type="button"
          onClick={() => void refreshAgent()}
          disabled={!epicCwd || refreshing}
          title="Move this session onto its agent's current version"
          data-testid="epic-refresh-agent"
          className={HEADER_BTN}
        >
          {refreshing ? 'Updating…' : 'Update agent'}
        </button>
      )}
      {epicId && epicCompleted && (
        <button
          type="button"
          onClick={() => void openPurge()}
          disabled={!epicCwd || purging || purgeOpen}
          title="Permanently delete this completed session's transcripts, logs, PRDs and history"
          data-testid="epic-purge"
          className={`${HEADER_BTN} hover:text-red-500`}
        >
          Purge
        </button>
      )}
      {confirmPanel && (confirmSlot ? createPortal(confirmPanel, confirmSlot) : confirmPanel)}
    </>
  )
}
