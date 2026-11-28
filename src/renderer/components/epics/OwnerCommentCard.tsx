import type { PromptSessionEvent } from '../../state/promptSessions'

/**
 * The owner's comment on a proposed Epic lands as a 'response' event with
 * `notice: 'owner-comment'` + `ownerComment` metadata. Rendered verbatim as
 * plain pre-wrapped text — never markdown or HTML — so it reads as the
 * owner's words, distinct from agent prose.
 */
export function OwnerCommentCard({ event }: { event: PromptSessionEvent }) {
  const mode = event.ownerComment?.mode
  const heading =
    mode === 'send-back' ? 'Your comment — sent back to the sender' : 'Your comment — approved with it'
  return (
    <div
      data-testid="owner-comment-card"
      data-notice={event.notice}
      data-mode={mode ?? 'approve'}
      aria-label={`${heading}: ${event.text ?? ''}`}
      className="break-words rounded-lg border border-rule bg-bg px-3 py-2 text-left text-[12px] text-fg"
    >
      <div
        data-testid="owner-comment-heading"
        className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-wide text-fg-dim"
      >
        {heading}
      </div>
      <div data-testid="owner-comment-text" className="whitespace-pre-wrap">
        {event.text ?? ''}
      </div>
    </div>
  )
}
