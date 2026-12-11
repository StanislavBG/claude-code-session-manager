/**
 * Studio stage 4 — Voice & sound: the voice library (moved in from the Voices tab view: preview,
 * approved badge), which voice Default resolves to, and any script line played in the picked voice.
 *
 * Sent to the builder as `Voice: <id>`; Default sends none (persona voice, then the kit default).
 * Previews go through `voices:preview` (arbitrary text, 1-300 chars).
 */
import { AlmanacIcon } from '../../../../layout/AlmanacIcon'
import type { VoiceLibraryEntry } from '../../../../../../preload/api'
import type { VideoScript } from './videoScript'
import { STUDIO_LABEL, STUDIO_SECONDARY } from './StudioShell'

export function VoiceStage({
  voices,
  voice,
  onVoice,
  personaName,
  script,
  hearingId,
  onHear,
}: {
  voices: readonly VoiceLibraryEntry[] | null
  voice: string
  onVoice: (id: string) => void
  personaName?: string
  script: VideoScript | null
  hearingId: string | null
  /** Plays `text` in `voiceId` (Default = the first approved voice); `key` marks what is playing. */
  onHear: (key: string, text: string, voiceId?: string) => void
}) {
  const persona = personaName?.trim() ?? ''
  const defaultNote = persona ? `${persona}’s voice, else the kit default` : 'The kit default voice'
  return (
    <div className="flex max-w-[960px] flex-col gap-5">
      <div className="flex flex-col gap-1">
        <span className={STUDIO_LABEL}>STAGE 4 · VOICE & SOUND</span>
        <p className="m-0 text-[13.5px] text-fg-dim">Who narrates. Hear any approved script line before you build.</p>
      </div>

      <div role="radiogroup" aria-label="Voice" className="flex flex-col gap-1.5">
        <VoiceRow
          id=""
          label="Default"
          sub={defaultNote}
          on={voice === ''}
          onPick={onVoice}
          badge={null}
          onPreview={null}
          playing={false}
        />
        {voices === null && <span className="px-2 text-[12px] text-fg-faint">Loading the voice library…</span>}
        {voices?.map((v) => (
          <VoiceRow
            key={v.id}
            id={v.id}
            label={v.label || v.id}
            sub={`${v.id} · ${v.engine} · ${v.scope}`}
            on={voice === v.id}
            onPick={onVoice}
            badge={v.approved ? (v.pinOk ? 'approved' : 'changed') : 'not approved'}
            onPreview={() => onHear(`voice:${v.id}`, v.sampleText || 'This is how I sound.', v.id)}
            playing={hearingId === `voice:${v.id}`}
          />
        ))}
      </div>

      {script && script.lines.length > 0 && (
        <section data-testid="voice-lines" className="flex flex-col gap-2 rounded-xl border border-rule-structural bg-bg-hi px-4 py-3">
          <span className={STUDIO_LABEL}>HEAR THE SCRIPT</span>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {script.lines
              .filter((l) => l.text.trim())
              .slice(0, 12)
              .map((l) => (
                <li key={l.id} className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="voice-hear-line"
                    disabled={hearingId !== null}
                    onClick={() => onHear(l.id, l.text)}
                    className="flex h-7 w-7 flex-none items-center justify-center rounded-md border border-rule-structural text-fg-dim hover:text-fg disabled:opacity-40"
                    aria-label={`Hear: ${l.text}`}
                  >
                    <AlmanacIcon name={hearingId === l.id ? 'pause' : 'play'} size={11} />
                  </button>
                  <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg">{l.text}</span>
                  <span className="font-mono text-[10px] text-fg-faint">{`${l.seconds}s`}</span>
                </li>
              ))}
          </ul>
        </section>
      )}

      <section className="flex flex-col gap-1 rounded-xl border border-dashed border-rule-structural px-4 py-3">
        <span className={STUDIO_LABEL}>SOUND</span>
        <span className="text-[12.5px] text-fg-dim">
          {persona
            ? `${persona}’s sound beds and effects are used when Character is on.`
            : 'The kit’s default bed is used. A persona brings its own beds and effects.'}
        </span>
      </section>
    </div>
  )
}

function VoiceRow({
  id,
  label,
  sub,
  on,
  onPick,
  badge,
  onPreview,
  playing,
}: {
  id: string
  label: string
  sub: string
  on: boolean
  onPick: (id: string) => void
  badge: 'approved' | 'changed' | 'not approved' | null
  onPreview: (() => void) | null
  playing: boolean
}) {
  return (
    <div
      data-testid="voice-row"
      data-voice={id}
      className={`flex items-center gap-3 rounded-xl border px-3 py-2 ${on ? 'border-accent bg-bg-hi ring-1 ring-accent' : 'border-rule-structural bg-bg-hi/50'}`}
    >
      <button type="button" role="radio" aria-checked={on} onClick={() => onPick(id)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
        <span aria-hidden="true" className={`h-4 w-4 flex-none rounded-full border-2 ${on ? 'border-accent bg-accent shadow-[inset_0_0_0_2px_var(--tw-shadow-color)] shadow-bg-hi' : 'border-rule-structural'}`} />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-[13px] font-semibold text-fg">{label}</span>
          <span className="truncate font-mono text-[10.5px] text-fg-faint">{sub}</span>
        </span>
      </button>
      {badge && (
        <span
          data-testid="voice-badge"
          className={`flex-none rounded-full px-2 py-px font-mono text-[10px] ${
            badge === 'approved' ? 'bg-sage-dark text-bg-hi' : badge === 'changed' ? 'bg-butter text-fg' : 'bg-rule-inner text-fg-faint'
          }`}
        >
          {badge}
        </span>
      )}
      {onPreview && (
        <button type="button" data-testid="voice-preview" onClick={onPreview} className={`${STUDIO_SECONDARY} h-8 px-2.5 text-[12px]`}>
          <AlmanacIcon name={playing ? 'pause' : 'play'} size={11} />
          Preview
        </button>
      )}
    </div>
  )
}
