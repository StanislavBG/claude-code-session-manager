import type { EpicDisplayStatus } from '../../lib/epicDerive'

/** The chat kit's one status word — every chat surface maps onto these five tones. */
export type ChatTone = 'needs' | 'working' | 'waiting' | 'done' | 'problem'

export const CHAT_TONE_LABEL: Record<ChatTone, string> = {
  needs: 'Needs you',
  working: 'Working',
  waiting: 'Waiting',
  done: 'Done',
  problem: 'Problem',
}

// Class-name literals only (Tailwind JIT).
const TONE_CLASS: Record<ChatTone, string> = {
  needs: 'bg-accent text-white',
  working: 'bg-elev text-fg',
  waiting: 'border border-line bg-hi text-fg-dim',
  done: 'bg-sage/20 text-sage-dark',
  problem: 'bg-accent-muted/30 text-accent-dark',
}

export type ChatLiveState = 'running' | 'needs-input' | 'idle'

/** Pure mapper: live chat state overrides the Epic's display status. */
export function chatToneFor(status: EpicDisplayStatus, live?: ChatLiveState): ChatTone {
  if (live === 'needs-input' || status === 'needs') return 'needs'
  if (live === 'running') return 'working'
  switch (status) {
    case 'running':
    case 'attention':
    case 'queued':
      return 'working'
    case 'refuted':
    case 'failed':
      return 'problem'
    case 'completed':
      return 'done'
    case 'proposed':
    case 'active':
      return 'waiting'
  }
}

export function StatusPill({ tone }: { tone: ChatTone }) {
  return (
    <span
      data-testid={`chat-status-pill-${tone}`}
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-xs font-semibold leading-none ${TONE_CLASS[tone]}`}
    >
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
      {CHAT_TONE_LABEL[tone]}
    </span>
  )
}
