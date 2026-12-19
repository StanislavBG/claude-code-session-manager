/**
 * Compact read-only panel making an Epic's chat.ts prompt queue visible:
 * a classifying active ticket (a running one is hidden), each queued ticket in
 * FIFO order as a right-aligned dashed bubble, and a short
 * tail of recent terminal ticketHistory entries. Pure presentation over
 * TabChat, plus a remove (×) button on each queued (not active) ticket.
 */
import { PrdStatusPill, type PrdDisplayStatus } from '../tabs/scheduler/sched-primitives'
import { useChat, type PromptTicket, type TabChat } from '../../state/chat'

const HISTORY_TAIL = 5
const PREVIEW_MAX = 80

function truncate(text: string, max: number): string {
  const trimmed = text.trim().replace(/\s+/g, ' ')
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
}

/** Maps a PromptTicket's status to the STATUS_TONE key sched-primitives already styles. */
function ticketDisplayStatus(ticket: PromptTicket): PrdDisplayStatus {
  switch (ticket.status) {
    case 'queued':
      return 'queued'
    case 'running':
      return 'running'
    case 'dispatched-to-prd':
      return 'dispatched'
    case 'done':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'needs-input':
      return 'needs_input'
  }
}

interface Props {
  chat: TabChat | undefined
}

const BUBBLE_CLASS =
  'ml-auto flex w-fit min-w-0 max-w-[520px] items-start gap-2 rounded-[12px] border border-dashed border-line px-3 py-2'
const BUBBLE_LABEL_CLASS = 'text-[12px] font-medium text-fg-faint'

export function EpicQueuePanel({ chat }: Props) {
  // Classification round-trip: chat.ts keeps activeTicket.status 'queued' while
  // classifyPromptTicket is in flight. A running ticket is hidden — status lives in the header.
  const classifying = chat?.activeTicket?.status === 'queued' ? chat.activeTicket : null
  const queue = chat?.queue ?? []
  const history = chat?.ticketHistory ?? []

  if (!classifying && queue.length === 0 && history.length === 0) return null

  const recentHistory = [...history].reverse().slice(0, HISTORY_TAIL)

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2 text-xs" data-testid="epic-queue-panel">
      {(classifying || queue.length > 0) && (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          {classifying && (
            <div className={BUBBLE_CLASS} data-testid="epic-queue-panel-active">
              <div className="min-w-0 flex-1">
                <div className={BUBBLE_LABEL_CLASS}>Sending…</div>
                <span className="mt-0.5 block min-w-0 truncate text-fg-dim">{truncate(classifying.text, PREVIEW_MAX)}</span>
              </div>
            </div>
          )}
          {queue.map((ticket) => (
            <div key={ticket.id} className={BUBBLE_CLASS} data-testid="epic-queue-panel-item">
              <div className="min-w-0 flex-1">
                <div className={BUBBLE_LABEL_CLASS}>Queued · sends when this step ends</div>
                <span className="mt-0.5 block min-w-0 truncate text-sm text-fg-dim">{truncate(ticket.text, PREVIEW_MAX)}</span>
              </div>
              <button
                type="button"
                aria-label="Remove queued prompt"
                title="Remove queued prompt"
                data-testid={`epic-queue-remove-${ticket.id}`}
                onClick={() => useChat.getState().removeQueued(ticket.tabId, ticket.id)}
                className="shrink-0 rounded px-1 leading-none text-fg-faint hover:bg-bg-hi hover:text-fg"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {recentHistory.length > 0 && (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1">
          {recentHistory.map((ticket) => (
            <div key={ticket.id} className="flex min-w-0 items-center gap-2" data-testid="epic-queue-panel-history-item">
              <PrdStatusPill status={ticketDisplayStatus(ticket)} />
              <span className="min-w-0 truncate text-fg-faint">{truncate(ticket.text, PREVIEW_MAX)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
