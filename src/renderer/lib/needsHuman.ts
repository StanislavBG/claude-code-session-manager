/**
 * needsHuman — the single definition of "needs you" for every surface.
 *
 * Needs you = an open question from a chat run: the Epic's chat has a ticket
 * with status 'needs-input'. A needs_review park, a failed job or a running
 * fix is never shown as a question.
 *
 * Pure: no window access, no React.
 */
import type { ChatTurn } from '../state/chat'
import { questionCardStates } from './questionCardState'

/** True only when a ticket history holds a ticket with status 'needs-input'. */
export function hasOpenQuestion(ticketHistory: ReadonlyArray<{ status: string }> | undefined | null): boolean {
  return (ticketHistory ?? []).some((t) => t.status === 'needs-input')
}

/**
 * True when the chat feed holds a question turn whose card is still open
 * (lib/questionCardState.ts). Only EpicDetail's header reads this; other
 * needs-you surfaces stay on ticket history.
 */
export function hasOpenFeedQuestion(turns: ChatTurn[] | undefined | null): boolean {
  if (!turns?.some((t) => t.role === 'question')) return false
  for (const state of questionCardStates(turns).values()) if (state === 'open') return true
  return false
}

/** True only when this Epic's chat has a ticket with status 'needs-input'. */
export function epicHasOpenQuestion(
  epicId: string,
  chats: Record<string, { ticketHistory?: { status: string }[] }>,
): boolean {
  return hasOpenQuestion(chats[epicId]?.ticketHistory)
}

/** Case-insensitive substrings of job.error → one plain cause sentence. First match wins. */
const PARK_CAUSES: ReadonlyArray<{ needles: readonly string[]; cause: string }> = [
  { needles: ['worktree_integration_failed', 'refusing to integrate'], cause: 'Its commit could not be merged yet.' },
  { needles: ['sentinel_fail'], cause: 'Its checks did not pass.' },
  { needles: ['no_verdict', 'no verdict'], cause: 'It ended without a verdict.' },
]

/** One calm line for a parked (needs_review) PRD — it is the scheduler's job, never the human's. */
export function parkedJobLine(job: { slug: string; error?: string | null }): string {
  const base = `PRD ${job.slug} is parked and the scheduler is fixing it — nothing is needed from you.`
  const error = (job.error ?? '').toLowerCase()
  if (!error) return base
  const hit = PARK_CAUSES.find((c) => c.needles.some((n) => error.includes(n)))
  return hit ? `${base} ${hit.cause}` : base
}
