/**
 * Studio stage 3 — Look: the style gallery from REAL thumbnails — this project's past videos grouped
 * by their recorded `meta.style` (poster.png when exported, else the entry's title card in the style)
 * — with the kit's sample for a style never used yet. Saved styles sit in the same gallery. The
 * Character look is read-only here, and the kind's playbook override is named.
 *
 * Sent to the builder as `Video style: <id>`. A build-pass input only — settable before or after the script.
 */
import { useState } from 'react'
import { smfileUrl } from '../../../../../state/editor'
import { VIDEO_STYLES, type VideoKind } from '../composerTemplates'
import type { ProjectVideoEntry } from '../../../../../lib/projectPages/useProjectPagesOutput'
import { lookOverride } from './studioModel'
import { STUDIO_LABEL } from './StudioShell'

export interface SavedStyle {
  id: string
  name: string
  base: string
  /** The finished video the look was saved from. */
  referenceEntryId: string
}

const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase()

/** Library entries by recorded style id (VIDEO_STYLES id, case-insensitive), newest first. */
export function entriesByStyle(entries: readonly ProjectVideoEntry[]): Map<string, ProjectVideoEntry[]> {
  const out = new Map<string, ProjectVideoEntry[]>()
  for (const s of VIDEO_STYLES) out.set(s.id, [])
  for (const e of entries) {
    if (!e.meta) continue
    const s = VIDEO_STYLES.find((v) => norm(v.id) === norm(e.meta?.style))
    if (s) out.get(s.id)!.push(e)
  }
  return out
}

function Thumb({ entry, className, sample }: { entry: ProjectVideoEntry | undefined; className: string; sample: string }) {
  const poster = entry?.exports?.poster
  if (poster) {
    return <img data-testid="look-thumb" data-real="poster" src={smfileUrl(poster)} alt="" className="aspect-video w-full rounded-lg border border-rule-structural object-cover" />
  }
  return (
    <span
      data-testid="look-thumb"
      data-real={entry ? 'title' : 'sample'}
      aria-hidden="true"
      className={`relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-lg border border-rule-structural px-3 text-center ${className}`}
    >
      <span className="line-clamp-3 text-[15px] leading-[1.15]">{entry?.meta?.title ?? sample}</span>
      {!entry && (
        <span className="absolute left-1.5 top-1.5 rounded bg-fg/70 px-1 font-mono text-[9px] font-normal normal-case not-italic tracking-normal text-bg">
          kit sample
        </span>
      )}
    </span>
  )
}

export function LookStage({
  kind,
  style,
  onStyle,
  entries,
  savedStyles,
  onDeleteStyle,
  personaName,
  mascot,
}: {
  onDeleteStyle?: (id: string) => void | Promise<void>
  kind: VideoKind
  style: string
  onStyle: (style: string) => void
  entries: readonly ProjectVideoEntry[]
  savedStyles: readonly SavedStyle[]
  personaName?: string
  mascot: boolean
}) {
  const byStyle = entriesByStyle(entries)
  const override = lookOverride(kind)
  const persona = personaName?.trim() ?? ''
  const [confirmId, setConfirmId] = useState<string | null>(null)
  return (
    <div className="flex max-w-[1000px] flex-col gap-5">
      <div className="flex flex-col gap-1">
        <span className={STUDIO_LABEL}>STAGE 3 · LOOK</span>
        <p className="m-0 text-[13.5px] text-fg-dim">
          Pick the look from what this project has really made. Set it now or after the script — it only shapes the build.
        </p>
      </div>
      {override && (
        <div data-testid="look-override" className="rounded-lg border border-butter bg-butter/20 px-3 py-2 text-[12.5px] text-fg">
          {override}
        </div>
      )}

      <div role="radiogroup" aria-label="Style" className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill,minmax(210px,1fr))' }}>
        {VIDEO_STYLES.map((s) => {
          const used = byStyle.get(s.id) ?? []
          const on = norm(style) === norm(s.id)
          return (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={on}
              data-testid="look-style"
              data-style={s.id}
              onClick={() => onStyle(s.id)}
              className={`flex flex-col gap-2 rounded-xl border p-2.5 text-left ${on ? 'border-accent bg-bg-hi ring-1 ring-accent' : 'border-rule-structural bg-bg-hi/50 hover:border-fg-faint'}`}
            >
              <Thumb entry={used[0]} className={s.className} sample={s.sample} />
              <span className="flex items-baseline justify-between gap-2 px-0.5">
                <span className={`text-[13px] text-fg ${on ? 'font-bold' : 'font-semibold'}`}>{s.id}</span>
                <span className="font-mono text-[10px] text-fg-faint">{used.length ? `${used.length} video${used.length > 1 ? 's' : ''}` : 'not used yet'}</span>
              </span>
              <span className="px-0.5 text-[11.5px] leading-[1.3] text-fg-faint">{s.note}</span>
              {used.length > 1 && (
                <span className="flex gap-1 px-0.5" aria-hidden="true">
                  {used.slice(1, 4).map((e) => (
                    <span key={e.id} className={`flex h-6 flex-1 items-center justify-center overflow-hidden rounded px-1 text-[8px] leading-none ${s.className}`}>
                      <span className="truncate">{e.meta?.title}</span>
                    </span>
                  ))}
                </span>
              )}
            </button>
          )
        })}
      </div>

      <section data-testid="look-saved" className="flex flex-col gap-2">
        <span className={STUDIO_LABEL}>SAVED STYLES</span>
        {savedStyles.length === 0 ? (
          <p className="m-0 rounded-lg border border-dashed border-rule-structural px-3 py-2.5 text-[12.5px] text-fg-faint">
            None yet. <span className="font-semibold text-fg-dim">Save this look as a style</span> (from a finished video in the Library) will
            keep its base style, palette and the video as the reference, and list it here next to the built-ins.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {savedStyles.map((s) => {
              const on = style === `saved:${s.id}`
              return (
                <div key={s.id} data-testid="look-saved-style-item" className="flex items-stretch gap-1">
                <button
                  type="button"
                  data-testid="look-saved-style"
                  aria-pressed={on}
                  onClick={() => onStyle(`saved:${s.id}`)}
                  className={`flex flex-col rounded-lg border px-3 py-2 text-left ${on ? 'border-accent bg-bg-hi' : 'border-rule-structural'}`}
                >
                  <span className="text-[12.5px] font-semibold text-fg">{s.name}</span>
                  <span className="font-mono text-[10px] text-fg-faint">{`${s.base} · from ${s.referenceEntryId}`}</span>
                </button>
                {onDeleteStyle &&
                  (confirmId === s.id ? (
                    <span className="flex items-center gap-1 text-[11.5px]">
                      <button
                        type="button"
                        data-testid="look-saved-style-delete-confirm"
                        onClick={() => {
                          setConfirmId(null)
                          void onDeleteStyle(s.id)
                        }}
                        className="rounded border border-rule-structural px-2 py-1 text-fg"
                      >
                        Confirm
                      </button>
                      <button type="button" data-testid="look-saved-style-delete-cancel" onClick={() => setConfirmId(null)} className="rounded px-2 py-1 text-fg-faint">
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-testid="look-saved-style-delete"
                      aria-label={`Delete saved style ${s.name}`}
                      onClick={() => setConfirmId(s.id)}
                      className="rounded px-2 text-[11.5px] text-fg-faint hover:text-fg"
                    >
                      Delete
                    </button>
                  ))}
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section data-testid="look-character" className="flex items-center gap-3 rounded-xl border border-rule-structural bg-bg-hi px-4 py-3">
        <span aria-hidden="true" className="flex h-11 w-11 flex-none items-center justify-center rounded-full bg-butter text-[18px]">
          {persona ? persona.slice(0, 1).toUpperCase() : '☺'}
        </span>
        <div className="flex min-w-0 flex-col">
          <span className="text-[13px] font-semibold text-fg">{persona ? `Character: ${persona}` : 'Character: the project’s mascot'}</span>
          <span className="text-[12px] text-fg-faint">
            {kind === 'Real content'
              ? 'Real content has no on-screen character; the voice still applies.'
              : mascot
                ? 'Its drawing and palette are applied on top of the style. Edit it on the Voices tab’s persona.'
                : 'Off for this video (Brief ▸ Character).'}
          </span>
        </div>
        <span className="ml-auto font-mono text-[10px] text-fg-faint">read-only</span>
      </section>
    </div>
  )
}
