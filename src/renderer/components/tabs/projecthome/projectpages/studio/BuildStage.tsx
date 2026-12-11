/**
 * Studio stage 5 — Storyboard → Build. Shown, not a gate (the one human gate is the script): the build
 * pass's progress (queued / building / failed with reason / saved), the steps it runs, the storyboard
 * sketch from the draft, and Open session / Retry / open the saved video.
 */
import { BUILD_STEPS, type BuildPhase } from './studioModel'
import { STUDIO_LABEL, STUDIO_PRIMARY, STUDIO_SECONDARY } from './StudioShell'
import { IndeterminateBar } from '../BuildingPanel'

const PHASE_TEXT: Record<BuildPhase, string> = {
  idle: 'Waiting for an approved script',
  queued: 'Queued',
  building: 'Building',
  failed: 'Failed',
  saved: 'Saved to the Library',
}

export function BuildStage({
  phase,
  reason,
  images,
  epicId,
  onOpenSession,
  onRetry,
  onOpenVideo,
  approvedBy,
}: {
  phase: BuildPhase
  reason: string | null
  images: { name: string; src: string }[]
  epicId: string | null
  onOpenSession?: (epicId: string) => void
  onRetry?: () => void
  onOpenVideo?: () => void
  approvedBy: string | null
}) {
  const active = phase === 'queued' || phase === 'building'
  const doneUpTo = phase === 'saved' ? BUILD_STEPS.length : phase === 'building' ? 1 : 0
  return (
    <div className="flex max-w-[960px] flex-col gap-5">
      <div className="flex flex-col gap-1">
        <span className={STUDIO_LABEL}>STAGE 5 · STORYBOARD → BUILD</span>
        <p className="m-0 text-[13.5px] text-fg-dim">
          The build pass turns the approved script into keystones, times them to the voice, builds and checks the video.
        </p>
      </div>

      <section data-testid="build-status" data-phase={phase} className="flex flex-col gap-3 rounded-xl border border-rule-structural bg-bg-hi px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-3">
          <span
            className={`rounded-full px-2.5 py-0.5 text-[12px] font-semibold ${
              phase === 'failed' ? 'bg-accent text-bg-hi' : phase === 'saved' ? 'bg-sage-dark text-bg-hi' : active ? 'bg-accent-dark text-bg-hi' : 'bg-rule-inner text-fg-dim'
            }`}
          >
            {PHASE_TEXT[phase]}
          </span>
          {approvedBy && <span className="font-mono text-[10.5px] text-fg-faint">{`script approved ${approvedBy}`}</span>}
          <span className="flex-1" />
          {epicId && onOpenSession && (
            <button type="button" data-testid="build-open-session" onClick={() => onOpenSession(epicId)} className={STUDIO_SECONDARY}>
              Open session
            </button>
          )}
          {phase === 'failed' && onRetry && (
            <button type="button" data-testid="build-retry" onClick={onRetry} className={STUDIO_PRIMARY}>
              Retry build
            </button>
          )}
          {phase === 'saved' && onOpenVideo && (
            <button type="button" data-testid="build-open-video" onClick={onOpenVideo} className={STUDIO_PRIMARY}>
              Watch it in the Library
            </button>
          )}
        </div>
        {active && <IndeterminateBar size="panel" />}
        {phase === 'failed' && reason && (
          <p data-testid="build-reason" className="m-0 whitespace-pre-wrap break-words text-[12.5px] text-accent-dark">
            {reason}
          </p>
        )}
        <ol className="m-0 grid list-none gap-2 p-0" style={{ gridTemplateColumns: `repeat(${BUILD_STEPS.length},minmax(0,1fr))` }}>
          {BUILD_STEPS.map((s, i) => {
            const done = i < doneUpTo
            const now = active && i === doneUpTo
            return (
              <li
                key={s.id}
                data-testid="build-step"
                data-done={done ? 'true' : 'false'}
                className={`flex flex-col gap-0.5 rounded-lg border px-2.5 py-2 ${done ? 'border-sage-dark' : now ? 'border-accent' : 'border-rule-structural opacity-70'}`}
              >
                <span className={`text-[12px] font-semibold ${done ? 'text-sage-dark' : 'text-fg'}`}>{`${done ? '✓ ' : ''}${s.label}`}</span>
                <span className="text-[10.5px] leading-[1.3] text-fg-faint">{s.detail}</span>
              </li>
            )
          })}
        </ol>
      </section>

      {images.length > 0 && (
        <section className="flex flex-col gap-2">
          <span className={STUDIO_LABEL}>STORYBOARD · CONTACT SHEET</span>
          <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill,minmax(180px,1fr))' }}>
            {images.map((img) => (
              <img key={img.src} src={img.src} alt={img.name} onError={(e) => (e.currentTarget.style.display = "none")} className="w-full rounded-lg border border-rule-structural object-cover" />
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
