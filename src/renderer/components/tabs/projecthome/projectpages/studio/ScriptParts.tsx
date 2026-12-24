/**
 * The pieces of the Script stage — word meter, redraft note, line list, caption, claims — kept apart
 * from the stage so another script view can reuse them. Presentational: each edit goes out through
 * `onChange` as a whole new `VideoScript`, built by the pure helpers in videoScript.ts.
 */
import { AlmanacIcon } from '../../../../layout/AlmanacIcon'
import {
  CAPTION_MAX,
  budgetReading,
  deleteLine,
  insertLine,
  keystones,
  lineFlags,
  maxKeystones,
  moveLine,
  retimeLine,
  scriptSeconds,
  updateLine,
  type VideoScript,
} from './videoScript'
import { STUDIO_LABEL, STUDIO_SECONDARY } from './StudioShell'

const REDRAFT_NOTE_MAX = 2000

export function ScriptMeter({ script, lengthS }: { script: VideoScript; lengthS: number }) {
  const b = budgetReading(script, lengthS)
  const secs = scriptSeconds(script)
  const keys = keystones(script).length
  const maxKeys = maxKeystones(lengthS)
  const pct = Math.min(100, Math.round(b.ratio * 100))
  const bar = b.level === 'over' ? 'bg-accent' : b.level === 'under' ? 'bg-butter' : 'bg-sage-dark'
  return (
    <div data-testid="script-meter" data-level={b.level} className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-rule-structural bg-bg-hi px-4 py-3">
      <div className="flex min-w-[220px] flex-1 flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[12.5px] font-semibold text-fg">
            <span data-testid="script-words">{b.words}</span>
            <span className="font-normal text-fg-faint">{` / ${b.budget} words`}</span>
          </span>
          <span className={`font-mono text-[10.5px] ${b.level === 'over' ? 'text-accent' : 'text-fg-faint'}`}>
            {b.level === 'over' ? 'Over budget — it will be sped up or trimmed' : b.level === 'under' ? 'Room to spare' : 'On budget'}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-rule-inner">
          <div className={`h-full rounded-full ${bar}`} style={{ width: `${pct}%` }} />
        </div>
      </div>
      <Stat label="seconds" value={`${secs} / ${lengthS}`} warn={secs > lengthS * 1.2} />
      <Stat label="keystones" value={`${keys} / ${maxKeys}`} warn={keys > maxKeys} />
      <Stat label="claims" value={String(script.claims.length)} />
    </div>
  )
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="flex flex-col">
      <span className={`text-[15px] font-semibold ${warn ? 'text-accent' : 'text-fg'}`}>{value}</span>
      <span className="font-mono text-[10px] text-fg-faint">{label}</span>
    </div>
  )
}

export function ScriptRedraftNote({ note, onNote, onCancel }: { note: string; onNote: (note: string) => void; onCancel: () => void }) {
  return (
    <div data-testid="script-redraft" className="flex flex-col gap-2 rounded-xl border border-accent bg-bg-hi px-4 py-3">
      <span className="text-[12.5px] font-semibold text-fg">What should the redraft change?</span>
      <textarea
        data-testid="script-redraft-note"
        aria-label="What should the redraft change"
        maxLength={REDRAFT_NOTE_MAX}
        value={note}
        onChange={(e) => onNote(e.target.value.slice(0, REDRAFT_NOTE_MAX))}
        placeholder="e.g. Lead with the scheduler, drop the pricing line"
        className="min-h-[64px] w-full rounded-lg border border-rule-structural bg-bg px-2.5 py-2 text-[13px] text-fg"
      />
      <div className="flex items-center gap-2">
        <button type="button" data-testid="script-redraft-cancel" onClick={onCancel} className={STUDIO_SECONDARY}>
          Cancel
        </button>
        <span className="font-mono text-[10.5px] text-fg-faint">{`${note.length}/${REDRAFT_NOTE_MAX} · send it with Ask for a redraft below`}</span>
      </div>
    </div>
  )
}

const ICON_BTN =
  'flex h-7 w-7 flex-none items-center justify-center rounded-md text-fg-faint hover:bg-bg-elev hover:text-fg disabled:opacity-30 disabled:hover:bg-transparent'

/** `stage` = the studio's Script stage; `review` = larger type for reading the whole script. */
export type ScriptLineSize = 'stage' | 'review'

// Whole class literals per size: Tailwind cannot see interpolated names.
const LINE_TEXT: Record<ScriptLineSize, string> = {
  stage: 'w-full resize-none border-0 bg-transparent p-0 text-[14px] leading-[1.45] text-fg outline-none [field-sizing:content] placeholder:text-fg-faint',
  review: 'w-full resize-none border-0 bg-transparent p-0 text-[18px] leading-[1.5] text-fg outline-none [field-sizing:content] placeholder:text-fg-faint',
}
const LINE_META: Record<ScriptLineSize, string> = {
  stage: 'flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10.5px] text-fg-faint',
  review: 'flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[12px] text-fg-faint',
}

export function ScriptLineList({
  script,
  readOnly,
  size,
  focusClaim,
  onChange,
  onHear,
  hearingId,
  canHear,
}: {
  script: VideoScript
  readOnly: boolean
  size: ScriptLineSize
  /** Lines that trace to this claim are highlighted. */
  focusClaim: string | null
  onChange: (script: VideoScript) => void
  onHear: (lineId: string, text: string) => void
  hearingId: string | null
  canHear: boolean
}) {
  return (
    <ol data-testid="script-lines" className="m-0 flex list-none flex-col gap-2 p-0">
      {script.lines.map((line, i) => {
        const flags = lineFlags(script, line, i)
        const newKey = i === 0 || script.lines[i - 1].keystone !== line.keystone
        const claim = script.claims.find((c) => c.id === line.claimId)
        const lit = focusClaim !== null && line.claimId === focusClaim
        return (
          <li key={line.id} className="flex flex-col gap-1.5">
            {newKey && (
              <span className="flex items-center gap-2 pt-1">
                <span className="rounded bg-fg px-1.5 py-px font-mono text-[10px] uppercase tracking-[.08em] text-bg">{line.keystone}</span>
                <span className="h-px flex-1 bg-rule-structural" />
              </span>
            )}
            <div
              data-testid="script-line"
              data-line={line.id}
              data-flagged={flags.length > 0 ? 'true' : 'false'}
              className={`group flex gap-2 rounded-xl border bg-bg-hi px-3 py-2.5 ${
                lit ? 'border-accent ring-1 ring-accent' : flags.some((f) => f.kind !== 'slow-hook') ? 'border-butter' : 'border-rule-structural'
              }`}
            >
              <span className="w-5 flex-none pt-1 text-right font-mono text-[11px] text-fg-faint">{i + 1}</span>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <textarea
                  data-testid="script-line-text"
                  aria-label={`Line ${i + 1}`}
                  readOnly={readOnly}
                  rows={1}
                  value={line.text}
                  onChange={(e) => onChange(retimeLine(script, line.id, e.target.value))}
                  placeholder="Write the line…"
                  className={LINE_TEXT[size]}
                />
                <div className={LINE_META[size]}>
                  <label className="flex items-center gap-1">
                    <span>scene</span>
                    <input
                      data-testid="script-line-keystone"
                      aria-label={`Line ${i + 1} keystone`}
                      readOnly={readOnly}
                      value={line.keystone}
                      onChange={(e) => onChange(updateLine(script, line.id, { keystone: e.target.value }))}
                      className="w-[110px] rounded border border-transparent bg-transparent px-1 text-fg-dim outline-none hover:border-rule-structural focus:border-accent"
                    />
                  </label>
                  <span data-testid="script-line-seconds">{`${line.seconds}s`}</span>
                  <label className="flex min-w-0 items-center gap-1">
                    <span>claim</span>
                    <select
                      data-testid="script-line-claim"
                      aria-label={`Line ${i + 1} claim`}
                      disabled={readOnly}
                      value={line.claimId ?? ''}
                      onChange={(e) => onChange(updateLine(script, line.id, { claimId: e.target.value || null }))}
                      className="max-w-[260px] truncate rounded border border-transparent bg-transparent px-0.5 text-fg-dim outline-none hover:border-rule-structural"
                    >
                      <option value="">— none (unsourced) —</option>
                      {script.claims.map((c) => (
                        <option key={c.id} value={c.id}>{`${c.id} · ${c.text.slice(0, 60)}`}</option>
                      ))}
                      {line.claimId && !claim && <option value={line.claimId}>{line.claimId}</option>}
                    </select>
                  </label>
                </div>
                {flags.length > 0 && (
                  <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                    {flags.map((f) => (
                      <li key={f.kind} data-testid="script-line-flag" data-flag={f.kind} className="text-[11.5px] text-accent-dark">
                        ⚠ {f.text}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="flex flex-none items-start gap-0.5 self-start opacity-60 group-hover:opacity-100">
                <button
                  type="button"
                  data-testid="script-line-hear"
                  aria-label={`Hear line ${i + 1}`}
                  title={canHear ? 'Hear this line in the chosen voice' : 'Pick a voice to hear lines'}
                  disabled={!canHear || !line.text.trim() || hearingId !== null}
                  onClick={() => onHear(line.id, line.text)}
                  className={ICON_BTN}
                >
                  <AlmanacIcon name={hearingId === line.id ? 'pause' : 'play'} size={12} />
                </button>
                {!readOnly && (
                  <>
                    <button type="button" aria-label={`Move line ${i + 1} up`} data-testid="script-line-up" disabled={i === 0} onClick={() => onChange(moveLine(script, line.id, -1))} className={ICON_BTN}>
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={`Move line ${i + 1} down`}
                      data-testid="script-line-down"
                      disabled={i === script.lines.length - 1}
                      onClick={() => onChange(moveLine(script, line.id, 1))}
                      className={ICON_BTN}
                    >
                      ↓
                    </button>
                    <button type="button" aria-label={`Delete line ${i + 1}`} data-testid="script-line-delete" onClick={() => onChange(deleteLine(script, line.id))} className={ICON_BTN}>
                      <AlmanacIcon name="x" size={12} />
                    </button>
                  </>
                )}
              </div>
            </div>
            {!readOnly && (
              <button
                type="button"
                data-testid="script-line-add"
                aria-label={`Add a line after line ${i + 1}`}
                onClick={() => onChange(insertLine(script, line.id))}
                className="mx-auto -my-1 h-4 rounded px-2 font-mono text-[10px] text-fg-faint opacity-40 hover:bg-bg-elev hover:text-fg hover:opacity-100 focus:opacity-100"
              >
                + line
              </button>
            )}
          </li>
        )
      })}
      {!readOnly && script.lines.length === 0 && (
        <button type="button" data-testid="script-line-add" onClick={() => onChange(insertLine(script, null))} className={STUDIO_SECONDARY}>
          + Add the first line
        </button>
      )}
    </ol>
  )
}

export function ScriptCaption({ script, readOnly, onChange }: { script: VideoScript; readOnly: boolean; onChange: (script: VideoScript) => void }) {
  return (
    <label className="flex flex-col gap-1.5 rounded-xl border border-rule-structural bg-bg-hi px-3.5 py-3">
      <span className={STUDIO_LABEL}>POST CAPTION</span>
      <textarea
        data-testid="script-caption"
        readOnly={readOnly}
        rows={3}
        maxLength={CAPTION_MAX}
        value={script.caption ?? ''}
        onChange={(e) => onChange({ ...script, caption: e.target.value })}
        className="w-full resize-none rounded-md border border-rule-structural bg-bg px-2 py-1.5 text-[12.5px] text-fg"
      />
      <span className="font-mono text-[10px] text-fg-faint">{`${(script.caption ?? '').length}/${CAPTION_MAX}`}</span>
    </label>
  )
}

export function ScriptClaims({
  script,
  focusClaim,
  onFocusClaim,
}: {
  script: VideoScript
  focusClaim: string | null
  onFocusClaim: (claimId: string | null) => void
}) {
  return (
    <section data-testid="script-claims" aria-label="Claims" className="flex flex-col gap-2 rounded-xl border border-rule-structural bg-bg-hi px-3.5 py-3">
      <div className="flex items-baseline justify-between">
        <span className={STUDIO_LABEL}>CLAIMS</span>
        <span className="font-mono text-[10px] text-fg-faint">every line traces to one</span>
      </div>
      {script.claims.length === 0 && <span className="text-[12px] text-fg-faint">No claims in this draft.</span>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {script.claims.map((c) => {
          const uses = script.lines.filter((l) => l.claimId === c.id).length
          return (
            <li key={c.id}>
              <button
                type="button"
                data-testid="script-claim"
                data-claim={c.id}
                aria-pressed={focusClaim === c.id}
                onClick={() => onFocusClaim(focusClaim === c.id ? null : c.id)}
                className={`flex w-full flex-col gap-0.5 rounded-lg border px-2.5 py-2 text-left ${
                  focusClaim === c.id ? 'border-accent bg-bg' : 'border-transparent hover:border-rule-structural'
                }`}
              >
                <span className="flex items-baseline gap-1.5">
                  <span className="font-mono text-[10px] text-accent-dark">{c.id}</span>
                  <span className="text-[12.5px] leading-[1.35] text-fg">{c.text}</span>
                </span>
                <span className="break-words font-mono text-[10px] text-fg-faint">{[c.source, c.ref].filter(Boolean).join(' › ')}</span>
                <span className={`font-mono text-[10px] ${uses ? 'text-fg-faint' : 'text-accent-dark'}`}>{uses ? `${uses} line${uses > 1 ? 's' : ''}` : 'unused'}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
