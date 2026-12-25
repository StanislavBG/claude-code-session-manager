/**
 * Project Home ▸ Video's human review step for project Video tools: one `Waiting for your OK` card
 * per review whose status is 'waiting' (`window.api.projectPages.reviewList`), with the saved
 * material's text (plain text — never HTML) and images (loaded via `smfileUrl`, as VideoPlayer
 * loads videos), and Approve / Ask for changes buttons calling the desktop-only
 * `projectPages.reviewDecide`. Ask for changes needs a non-blank note (at most 2000 chars).
 *
 * The list loads on mount and whenever `reloadKey` changes (VideosPane derives it from the tools'
 * job statuses) — no polling of its own — and after every successful decision. Every loaded list
 * is reported through `onReviews` so VideosPane can badge tool entries and regenerate them.
 * A failed load or decision shows an error toast.
 *
 * Each review with `canRetry` (approved, final-stage run failed) gets a `Final run failed` card with
 * job.reason, the approved material, and a Retry final run button calling `projectPages.reviewRetry`
 * once per click; success toasts and reloads, failure toasts the error.
 *
 * Every draft waiting for an OK also has `CancelDraftButton` (shared with the Video Studio): an inline
 * confirm, then `reviewDecide` with 'cancel'. The list reloads after a refusal too, because a refused
 * draft may no longer be waiting.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { smfileUrl } from '../../../../state/editor'
import { useToast } from '../../../../state/toast'
import type { VideoReview } from '../../../../../preload/api'

/** reviewDecide's note cap. */
export const REVIEW_NOTE_MAX = 2000

const BUTTON_CLASS =
  'inline-flex h-8 flex-none items-center justify-center rounded-lg border border-rule-structural bg-bg-hi px-3 text-[12.5px] font-semibold text-fg cursor-pointer enabled:hover:border-fg-faint disabled:opacity-40 disabled:cursor-not-allowed'

const APPROVE_CLASS =
  'inline-flex h-8 flex-none items-center justify-center rounded-lg bg-accent px-3 text-[12.5px] font-semibold text-bg-hi cursor-pointer enabled:hover:bg-accent-dark disabled:opacity-40 disabled:cursor-not-allowed'

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Cancel draft with its inline confirm: only `Yes, cancel draft` calls `onCancel`, once until it
 * settles; then the confirm closes. The caller toasts, reloads or closes.
 */
export function CancelDraftButton({
  disabled,
  onCancel,
  className = BUTTON_CLASS,
}: {
  disabled: boolean
  onCancel: () => Promise<void>
  className?: string
}) {
  const [asking, setAsking] = useState(false)
  // Synchronous, so a double click never cancels twice.
  const sending = useRef(false)
  const confirm = async () => {
    if (sending.current) return
    sending.current = true
    try {
      await onCancel()
    } finally {
      sending.current = false
      setAsking(false)
    }
  }
  if (!asking) {
    return (
      <button type="button" data-testid="video-draft-cancel" disabled={disabled} onClick={() => setAsking(true)} className={className}>
        Cancel draft
      </button>
    )
  }
  return (
    <span role="group" aria-label="Cancel this draft?" className="inline-flex flex-wrap items-center gap-2">
      <span className="text-[12.5px] text-fg">Cancel this draft? It will not be built.</span>
      <button type="button" data-testid="video-draft-cancel-yes" disabled={disabled} onClick={() => void confirm()} className={className}>
        Yes, cancel draft
      </button>
      <button type="button" data-testid="video-draft-cancel-no" disabled={disabled} onClick={() => setAsking(false)} className={className}>
        Keep it
      </button>
    </span>
  )
}

/** A review's saved material: text as plain text (never HTML), images via smfileUrl. */
function ReviewMaterial({ material }: { material: VideoReview['material'] }) {
  if (!material) return null
  return (
    <>
      {material.text !== '' && (
        <p data-testid="video-review-text" className="m-0 whitespace-pre-wrap break-words text-[13px] text-fg">
          {material.text}
        </p>
      )}
      {material.images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {material.images.map((img) => (
            <img
              key={img.path}
              data-testid="video-review-image"
              src={smfileUrl(img.path)}
              alt={img.name}
              className="max-h-[220px] max-w-full rounded-md border border-rule-structural object-contain"
            />
          ))}
        </div>
      )}
    </>
  )
}

/** An approved entry whose final-stage run failed (canRetry): reason, approved material, Retry. */
function RetryCard({
  review,
  busy,
  onRetry,
}: {
  review: VideoReview
  busy: boolean
  onRetry: (entryId: string) => void
}) {
  const reason = review.job?.reason ?? null
  return (
    <section
      data-testid="video-review-retry-card"
      data-entry={review.entryId}
      aria-label={`Final run failed: ${review.entryId}`}
      className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-red-400 bg-bg-hi px-4 py-3.5"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="m-0 text-[14px] font-semibold text-fg">Final run failed</h3>
        <span data-col="entry" className="truncate font-mono text-[10.5px] text-fg-faint">
          {review.entryId}
        </span>
      </div>
      {reason && (
        <p data-testid="video-review-retry-reason" className="m-0 whitespace-pre-wrap break-words text-[12.5px] text-red-400">
          {reason}
        </p>
      )}
      <ReviewMaterial material={review.material} />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="video-review-retry"
          disabled={busy}
          onClick={() => onRetry(review.entryId)}
          className={APPROVE_CLASS}
        >
          Retry final run
        </button>
      </div>
    </section>
  )
}

function ReviewCard({
  review,
  busy,
  onDecide,
}: {
  review: VideoReview
  busy: boolean
  onDecide: (entryId: string, decision: 'approve' | 'changes' | 'cancel', note?: string) => Promise<void>
}) {
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNote] = useState('')
  const blank = note.trim() === ''
  return (
    <section
      data-testid="video-review-card"
      data-entry={review.entryId}
      aria-label={`Waiting for your OK: ${review.entryId}`}
      className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-accent bg-bg-hi px-4 py-3.5"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="m-0 text-[14px] font-semibold text-fg">Waiting for your OK</h3>
        <span data-col="entry" className="truncate font-mono text-[10.5px] text-fg-faint">
          {review.entryId}
        </span>
      </div>
      <ReviewMaterial material={review.material} />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="video-review-approve"
          disabled={busy}
          onClick={() => void onDecide(review.entryId, 'approve')}
          className={APPROVE_CLASS}
        >
          Approve
        </button>
        <button
          type="button"
          data-testid="video-review-changes"
          disabled={busy}
          onClick={() => setNoteOpen(true)}
          className={BUTTON_CLASS}
        >
          Ask for changes
        </button>
        <CancelDraftButton disabled={busy} onCancel={() => onDecide(review.entryId, 'cancel')} />
      </div>
      {noteOpen && (
        <div className="flex flex-col gap-2">
          <textarea
            data-testid="video-review-note"
            aria-label="What should change"
            required
            maxLength={REVIEW_NOTE_MAX}
            value={note}
            onChange={(e) => setNote(e.target.value.slice(0, REVIEW_NOTE_MAX))}
            placeholder="What should change?"
            className="min-h-[70px] w-full rounded-lg border border-rule-structural bg-bg px-2.5 py-2 text-[13px] text-fg"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="video-review-send"
              disabled={busy || blank}
              onClick={() => void onDecide(review.entryId, 'changes', note.trim())}
              className={BUTTON_CLASS}
            >
              Send changes
            </button>
            <button
              type="button"
              data-testid="video-review-cancel"
              disabled={busy}
              onClick={() => {
                setNoteOpen(false)
                setNote('')
              }}
              className={BUTTON_CLASS}
            >
              Cancel
            </button>
            <span className="font-mono text-[10.5px] text-fg-faint">{`${note.length}/${REVIEW_NOTE_MAX}`}</span>
          </div>
        </div>
      )}
    </section>
  )
}

export interface VideoReviewPanelProps {
  cwd?: string | null
  /** Changes whenever a tool's job status changes; each change reloads the list. */
  reloadKey?: string
  /** Every loaded list (all statuses), for VideosPane's badges and tool Regenerate. */
  onReviews?: (reviews: VideoReview[]) => void
  /**
   * Demo Video scripts are decided in the Video Studio: with this set, a waiting or retryable
   * builtin-demo-video review shows a compact `Script waiting for your OK` / `Build failed` row with
   * an open button, and Cancel draft while it waits, instead of the Approve / Retry card. A draft
   * the app approves itself (`autoApproves`) says so instead of asking.
   */
  onOpenStudio?: (entryId: string) => void
}

/** Shown for a waiting draft the app approves itself (VideoReview.autoApproves). */
export const AUTO_APPROVES_TEXT = 'Script ready, building starts by itself'

const STUDIO_MACRO_ID = 'builtin-demo-video'

function StudioRow({
  review,
  busy,
  onOpen,
  onCancel,
}: {
  review: VideoReview
  busy: boolean
  onOpen: (entryId: string) => void
  onCancel: (entryId: string) => Promise<void>
}) {
  const failed = review.canRetry
  const building = !failed && review.status !== 'waiting'
  const needsOk = !failed && !building && !review.autoApproves
  const head = failed ? 'Build failed' : building ? (review.dispatch?.stage === 'final' ? 'Building from the approved script' : 'Drafting the script') : needsOk ? 'Script waiting for your OK' : AUTO_APPROVES_TEXT
  return (
    <section
      data-testid="video-studio-row"
      data-entry={review.entryId}
      className={`flex min-w-0 flex-wrap items-center gap-3 rounded-xl border bg-bg-hi px-4 py-2.5 ${failed ? 'border-red-400' : needsOk ? 'border-accent' : 'border-rule-structural'}`}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[13.5px] font-semibold text-fg">{head}</span>
        <span className="truncate font-mono text-[10.5px] text-fg-faint">{review.entryId}</span>
      </span>
      <button type="button" data-testid="video-studio-open" onClick={() => onOpen(review.entryId)} className={APPROVE_CLASS}>
        {failed || (building && review.dispatch?.stage === 'final') ? 'Open the build' : 'Open the script'}
      </button>
      {!failed && !building && <CancelDraftButton disabled={busy} onCancel={() => onCancel(review.entryId)} />}
    </section>
  )
}

export function VideoReviewPanel({ cwd, reloadKey, onReviews, onOpenStudio }: VideoReviewPanelProps) {
  const showToast = useToast((s) => s.show)
  const [reviews, setReviews] = useState<VideoReview[]>([])
  const [busyId, setBusyId] = useState<string | null>(null)
  // Synchronous in-flight guard so a second click before re-render never calls twice.
  const busyRef = useRef(false)
  const onReviewsRef = useRef(onReviews)
  onReviewsRef.current = onReviews
  // Drops a slower, older load that lands after a newer one.
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    if (!cwd) {
      setReviews([])
      onReviewsRef.current?.([])
      return
    }
    try {
      const list = await window.api.projectPages.reviewList({ cwd })
      if (seq !== loadSeq.current) return
      const all = Array.isArray(list) ? list : []
      setReviews(all)
      onReviewsRef.current?.(all)
    } catch (err) {
      if (seq === loadSeq.current) showToast('error', `Could not load video reviews: ${errorText(err)}`)
    }
  }, [cwd, showToast])

  useEffect(() => {
    void load()
  }, [load, reloadKey])

  const decide = async (entryId: string, decision: 'approve' | 'changes' | 'cancel', note?: string) => {
    if (!cwd || busyId !== null) return
    setBusyId(entryId)
    try {
      const res = await window.api.projectPages.reviewDecide(
        decision === 'changes' ? { cwd, entryId, decision, note } : { cwd, entryId, decision },
      )
      if (res && res.ok) {
        if (decision === 'cancel') showToast('info', 'Draft cancelled')
        await load()
      } else {
        showToast('error', res && !res.ok ? res.error : 'Review decision failed')
        if (decision === 'cancel') await load()
      }
    } catch (err) {
      showToast('error', errorText(err))
      if (decision === 'cancel') await load()
    } finally {
      setBusyId(null)
    }
  }

  const retry = async (entryId: string) => {
    if (!cwd || busyRef.current) return
    busyRef.current = true
    setBusyId(entryId)
    try {
      const res = await window.api.projectPages.reviewRetry({ cwd, entryId })
      if (res && res.ok) {
        showToast('info', `Retry queued for ${entryId}`)
        await load()
      } else {
        showToast('error', res && !res.ok ? res.error : 'Retry failed')
      }
    } catch (err) {
      showToast('error', errorText(err))
    } finally {
      busyRef.current = false
      setBusyId(null)
    }
  }

  const inStudio = (r: VideoReview) => onOpenStudio !== undefined && r.dispatch?.macroId === STUDIO_MACRO_ID
  // In progress in the studio: waiting on the human, failed, or a pass still running.
  const studio = reviews.filter(
    (r) => inStudio(r) && (r.status === 'waiting' || r.canRetry || r.status === 'building' || (r.status === 'approved' && (r.job?.state === 'queued' || r.job?.state === 'running'))),
  )
  const waiting = reviews.filter((r) => r.status === 'waiting' && !inStudio(r))
  const failed = reviews.filter((r) => r.canRetry && !inStudio(r))
  if (waiting.length === 0 && failed.length === 0 && studio.length === 0) return null
  return (
    <div data-testid="video-review-panel" className="flex flex-none flex-col gap-2.5">
      {onOpenStudio &&
        studio.map((r) => (
          <StudioRow key={`studio-${r.entryId}`} review={r} busy={busyId !== null} onOpen={onOpenStudio} onCancel={(id) => decide(id, 'cancel')} />
        ))}
      {waiting.map((r) => (
        <ReviewCard key={r.entryId} review={r} busy={busyId !== null} onDecide={decide} />
      ))}
      {failed.map((r) => (
        <RetryCard key={`retry-${r.entryId}`} review={r} busy={busyId !== null} onRetry={(id) => void retry(id)} />
      ))}
    </div>
  )
}
