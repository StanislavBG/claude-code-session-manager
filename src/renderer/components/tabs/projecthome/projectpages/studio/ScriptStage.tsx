/**
 * Studio stage 2 — Script, the centre of the studio. The agent's draft (`video-script/v1`) as ordered,
 * directly editable lines: each with its keystone, estimated seconds and the claim it traces to; a
 * live words-vs-budget meter (over budget warns, never blocks); per-line flags (an unsourced line is
 * allowed but flagged); hear any line in the chosen voice; ask the agent for a redraft with a note.
 *
 * Presentational over a `VideoScript` the studio owns. The meter, lines, claims, caption and redraft
 * note live in ScriptParts.tsx; this file owns the stage's state banner and layout.
 */
import { useState } from 'react'
import { SCRIPT_STATE_LABEL, type ScriptState, type VideoScript } from './videoScript'
import { ScriptCaption, ScriptClaims, ScriptLineList, ScriptMeter, ScriptRedraftNote } from './ScriptParts'
import { STUDIO_LABEL } from './StudioShell'

const STATE_TONE: Record<ScriptState, string> = {
  none: 'border-rule-structural bg-bg-hi text-fg-dim',
  drafting: 'border-accent-dark/40 bg-bg-hi text-accent-dark',
  ready: 'border-accent bg-bg-hi text-fg',
  edited: 'border-accent bg-bg-hi text-fg',
  redraft: 'border-accent-dark/40 bg-bg-hi text-accent-dark',
  approved: 'border-sage-dark bg-bg-hi text-sage-dark',
  stale: 'border-butter bg-butter/20 text-fg',
}

function stateNote(state: ScriptState, legacy: boolean, approvedBy: string | null): string {
  switch (state) {
    case 'none':
      return 'No script yet. Fill in the Brief and press Draft script — the agent reads the project and writes one, then stops for you.'
    case 'drafting':
      return 'The agent is reading the project and drafting the script. It stops here for your OK — nothing is built yet.'
    case 'redraft':
      return 'Redraft requested — the agent is rewriting the script with your note.'
    case 'ready':
      return legacy
        ? 'This draft came back as free text, not a structured script: each paragraph became one unsourced line.'
        : 'Read it, edit any line, then approve. The build uses exactly the approved text.'
    case 'edited':
      return 'You edited the script. Approving locks your version — the build uses it verbatim.'
    case 'approved':
      return approvedBy ? `Approved ${approvedBy}. The build pass is using this text.` : 'Approved. The build pass is using this text.'
    case 'stale':
      return 'The Brief changed after this draft. Redraft it from the new Brief, or keep it and approve as is.'
  }
}

export function ScriptStage({
  state,
  script,
  legacy,
  lengthS,
  showCaption,
  approvedBy,
  approvedByScript = null,
  onChange,
  onHear,
  hearingId,
  canHear,
  redraftOpen,
  onRedraftOpen,
  note,
  onNote,
  images,
}: {
  state: ScriptState
  script: VideoScript | null
  legacy: boolean
  lengthS: number
  showCaption: boolean
  /** `by you at …` / `by the script at …` once approved. */
  approvedBy: string | null
  /** Set when a scripted press auto-approved the script; `pipeline` is the caller's, when known. */
  approvedByScript?: { pipeline: string | null } | null
  onChange: (script: VideoScript) => void
  onHear: (lineId: string, text: string) => void
  hearingId: string | null
  canHear: boolean
  redraftOpen: boolean
  onRedraftOpen: (open: boolean) => void
  note: string
  onNote: (note: string) => void
  /** The draft's contact sheet / reference images (review material). */
  images: { name: string; src: string }[]
}) {
  const [focusClaim, setFocusClaim] = useState<string | null>(null)
  const readOnly = state === 'approved' || state === 'drafting' || state === 'redraft'
  return (
    <div className="flex max-w-[1100px] flex-col gap-4">
      <div className="flex flex-col gap-1">
        <span className={STUDIO_LABEL}>STAGE 2 · SCRIPT</span>
        <div data-testid="script-state" data-state={state} className={`rounded-lg border px-3 py-2 text-[12.5px] ${STATE_TONE[state]}`}>
          {state === 'approved' && approvedByScript ? (
            <span data-testid="script-approved-by-script">
              <span className="font-semibold">Approved by script{approvedByScript.pipeline ? ` (${approvedByScript.pipeline})` : ''}.</span> No one reviewed it by hand; the build pass is using this text.
            </span>
          ) : (
            <>
              <span className="font-semibold">{SCRIPT_STATE_LABEL[state]}.</span> {stateNote(state, legacy, approvedBy)}
            </>
          )}
        </div>
      </div>

      {(state === 'drafting' || state === 'redraft') && !script && (
        <div data-testid="script-skeleton" className="flex flex-col gap-2">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-[62px] animate-pulse rounded-xl bg-rule-inner" />
          ))}
        </div>
      )}

      {script && (
        <>
          <ScriptMeter script={script} lengthS={lengthS} />

          {redraftOpen && <ScriptRedraftNote note={note} onNote={onNote} onCancel={() => onRedraftOpen(false)} />}

          <div className="grid gap-4" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(220px,300px)' }}>
            <ScriptLineList
              script={script}
              readOnly={readOnly}
              size="stage"
              focusClaim={focusClaim}
              onChange={onChange}
              onHear={onHear}
              hearingId={hearingId}
              canHear={canHear}
            />

            <div className="flex min-w-0 flex-col gap-3">
              {showCaption && <ScriptCaption script={script} readOnly={readOnly} onChange={onChange} />}
              <ScriptClaims script={script} focusClaim={focusClaim} onFocusClaim={setFocusClaim} />
              {images.length > 0 && (
                <section className="flex flex-col gap-2 rounded-xl border border-rule-structural bg-bg-hi px-3.5 py-3">
                  <span className={STUDIO_LABEL}>STORYBOARD SKETCH</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {images.map((img) => (
                      <img key={img.src} data-testid="script-image" src={img.src} alt={img.name} onError={(e) => (e.currentTarget.style.display = "none")} className="w-full rounded-md border border-rule-structural object-cover" />
                    ))}
                  </div>
                </section>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
