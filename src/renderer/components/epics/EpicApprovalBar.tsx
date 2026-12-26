/**
 * EpicApprovalBar — the human gate in front of a 'proposed' Epic.
 *
 * This is what replaced the feedback-folder intake. An agent that wants work
 * done files an Epic in status 'proposed' instead of writing a markdown file
 * into session-manager-operations/feedback/ for a separate skill to parse,
 * triage and re-queue later. Nothing runs and nothing is spent until someone
 * presses Approve here, at which point the Epic's own goalText becomes the
 * opening prompt of its session — the same start path a hand-created Epic
 * takes (lib/epicIntake), so there is one way an Epic begins, not two.
 *
 * Discard archives the proposal (markCompleted) rather than deleting it, so a
 * rejected proposal stays auditable instead of vanishing.
 */
import { useEffect, useRef, useState } from 'react'
import { usePromptSessions, type PromptSession } from '../../state/promptSessions'
import { approveAndStart } from '../../lib/inboundAutoApprove'
import { EpicKindTag, EpicInboundTag } from './epic-primitives'
import { SESSION_COLUMN_CLASS, SESSION_GUTTER_CLASS } from './feedColumn'
import { inboundFeedbackOrigin } from '../../lib/epicOrigin'
import { composeApprovalOpening } from '../../lib/inboundOpeningPrompt'
import { useToast } from '../../state/toast'
import { splitTitleAndGoal } from '../../lib/epicDerive'
import type { ChatQuestionReply } from '../../state/chat'

/** Per-question limit of the chat:run schema (src/main/ipcSchemas.cjs). */
const MAX_ASK_CHARS = 4000

/**
 * The owner's press, as an answer to the request's Ask. Only the one line the card
 * shows first: the rest is another agent's text and must not become the owner's words.
 * A title with no goal below it can be the whole text, so only its first line counts.
 */
function approveReply(epic: PromptSession, note?: string): ChatQuestionReply | undefined {
  const title = splitTitleAndGoal(epic.goalText.trim()).title.split('\n')[0]
  const ask = (epic.source?.proposal?.ask?.trim() || title.trim()).slice(0, MAX_ASK_CHARS)
  if (!ask) return undefined
  return { questions: [ask], answers: [note ? { kind: 'approve', note } : { kind: 'approve' }] }
}

export function EpicApprovalBar({ epic }: { epic: PromptSession }) {
  const [busy, setBusy] = useState(false)
  const [comment, setComment] = useState('')
  const show = useToast((s) => s.show)
  // The trimmed comment already recorded for this Epic, so a retry after a failed
  // approve does not append a second identical owner-comment card.
  const recordedRef = useRef<string | null>(null)
  useEffect(() => {
    recordedRef.current = null
  }, [epic.id])
  // A proposal from ANOTHER project (src/main/lib/feedback-remote/crossProjectFeedback.cjs).
  // This is the exact moment that fact matters: the sender's agent has never
  // read this codebase, so the claim below is unverified here.
  const inbound = inboundFeedbackOrigin(epic)
  const canSendBack = !!inbound && !!epic.source?.replyTo
  const trimmed = comment.trim()
  const commentDisabled = busy || trimmed.length === 0

  // Record the comment BEFORE approving: main appends to the Epic's chain while
  // it is still proposed, so the renderer's approve merge cannot race the append.
  const onApproveWithComment = async () => {
    if (busy || !trimmed) return
    setBusy(true)
    try {
      if (recordedRef.current !== trimmed) {
        const res = await window.api.promptSessions.ownerComment({ cwd: epic.cwd, epicId: epic.id, comment: trimmed, mode: 'approve' })
        if (!res.ok) {
          show('error', `Could not record the comment: ${res.error}`)
          return
        }
        recordedRef.current = trimmed
      }
      const intake = await composeApprovalOpening(epic, trimmed)
      const fresh = usePromptSessions.getState().sessions[epic.id] ?? epic
      const reply = inbound ? approveReply(epic, trimmed) : undefined
      if (approveAndStart(fresh, 'EpicApprovalBar', inbound ? 'inbound-proposal' : 'human', intake, reply)) setComment('')
    } catch (err) {
      show('error', `Could not approve with comment: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const onSendBack = async () => {
    if (busy || !trimmed || !canSendBack) return
    setBusy(true)
    try {
      const res = await window.api.promptSessions.sendBack({ cwd: epic.cwd, epicId: epic.id, comment: trimmed })
      if (!res.ok) {
        show('error', res.error)
        return
      }
      show('info', `Sent back to ${inbound?.label ?? 'the sending project'}.`)
      if (res.recorded && !res.recorded.ok) {
        show('error', `The comment was sent but not saved to Discussion: ${res.recorded.error ?? 'unknown error'}`)
      }
      setComment('')
    } catch (err) {
      show('error', `Could not send back: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const onApprove = () => {
    if (busy) return
    setBusy(true)
    try {
      approveAndStart(epic, 'EpicApprovalBar', inbound ? 'inbound-proposal' : 'human', undefined, inbound ? approveReply(epic) : undefined)
    } finally {
      setBusy(false)
    }
  }

  const onDiscard = () => {
    if (busy) return
    setBusy(true)
    // markCompleted toasts and rolls its own state back on a rejected write.
    void usePromptSessions
      .getState()
      .markCompleted(epic.id, 'EpicApprovalBar discard')
      .catch(() => {})
      .finally(() => setBusy(false))
  }

  return (
    <div data-testid="epic-approval-bar" className={`border-t border-butter/40 bg-butter/10 ${SESSION_GUTTER_CLASS} py-3`}>
      <div data-testid="epic-approval-column" className={SESSION_COLUMN_CLASS}>
        <div className="mb-1.5 flex items-center gap-2">
          <span className="font-mono text-[10.5px] font-semibold uppercase tracking-wide text-fg-dim">
            proposed — not started
          </span>
          <EpicKindTag kind={epic.tag} small />
          <EpicInboundTag origin={inbound} small />
        </div>
        <p className="mb-2.5 text-[12.5px] leading-relaxed text-fg-dim">
          Filed for you to decide on. Nothing has run and nothing has been spent. Approving sends the objective
          above as this Epic&apos;s first prompt. You can add a comment below as a correction to approve with, or
          send it back to the sender.
        </p>
        {inbound && (
          <p
            data-testid="epic-approval-inbound-note"
            className="mb-2.5 text-[12.5px] leading-relaxed text-honey-dark"
          >
            Proposed by project <span className="font-mono">{inbound.label}</span>
            {inbound.seriesLabel ? <> ({inbound.seriesLabel})</> : null} — <span className="font-mono">{inbound.fromCwd}</span>.
            Review the Why, Plan and Acceptance criteria above before approving. That agent has not read this
            codebase, so verify the claim here before approving.
          </p>
        )}
        <textarea
          data-testid="epic-approval-comment"
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          maxLength={4000}
          rows={3}
          placeholder="Comment (optional): a correction, or what the sender should change"
          className="mb-2.5 w-full rounded-md border border-line bg-bg-hi px-3 py-2 text-[12.5px] text-fg"
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="epic-approve"
            onClick={onApprove}
            disabled={busy}
            className="rounded-md bg-accent px-4 py-2 text-[12.5px] font-semibold text-bg-hi hover:bg-accent-dark disabled:opacity-50"
          >
            Approve &amp; start
          </button>
          <button
            type="button"
            data-testid="epic-discard"
            onClick={onDiscard}
            disabled={busy}
            className="rounded-md border border-line bg-bg-hi px-3.5 py-2 text-[12.5px] font-semibold text-fg-dim hover:bg-bg-elev disabled:opacity-50"
          >
            Discard
          </button>
          <button
            type="button"
            data-testid="epic-approve-with-comment"
            onClick={() => void onApproveWithComment()}
            disabled={commentDisabled}
            className="rounded-md border border-accent px-3.5 py-2 text-[12.5px] font-semibold text-accent hover:bg-bg-elev disabled:opacity-50"
          >
            Approve with comment
          </button>
          {canSendBack && (
            <button
              type="button"
              data-testid="epic-send-back"
              onClick={() => void onSendBack()}
              disabled={commentDisabled}
              className="rounded-md border border-line bg-bg-hi px-3.5 py-2 text-[12.5px] font-semibold text-fg-dim hover:bg-bg-elev disabled:opacity-50"
            >
              Send back with comment
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
