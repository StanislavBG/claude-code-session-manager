/**
 * Studio stage 1 — Brief: the Kind as large cards (one control: it replaces Start from + Kind), the
 * kind's target, Length (kind-limited), Character, Focus. Its primary action (in the studio footer)
 * is Draft script.
 */
import type { ReactNode } from 'react'
import {
  addChip,
  isRealContentUrl,
  videoLengthsFor,
  type VideoCfg,
  type VideoKind,
} from '../composerTemplates'
import { KIND_CARDS, kindCard } from './studioModel'
import { STUDIO_LABEL } from './StudioShell'

const INPUT =
  'h-[38px] w-full px-3 border border-rule-structural rounded-lg bg-bg-hi text-[13.5px] text-fg placeholder:text-fg-faint outline-none focus:border-accent'

/** Target field per kind (Project demo has none). TikTok and Marketing targets are optional. */
export function targetField(kind: VideoKind): { label: string; placeholder: string; required: boolean } | null {
  switch (kind) {
    case 'Project demo':
      return null
    case 'Real content':
      return { label: 'Product URL', placeholder: 'https://your-product.example', required: true }
    case 'Feature':
      return { label: 'Feature', placeholder: 'Name one feature, e.g. the search box', required: true }
    case 'TikTok':
      return { label: 'Series brief', placeholder: 'Series brief path (optional)', required: false }
    case 'Marketing':
      return { label: 'Landing page', placeholder: 'Landing page URL (optional)', required: false }
    default:
      return { label: 'Post', placeholder: 'Post path or URL', required: true }
  }
}

export const lengthLabel = (s: number) => (s < 60 ? `${s} s` : s === 60 ? '1 min' : `${s / 60} min`)

const KIND_GLYPH: Record<VideoKind, string> = {
  'Project demo': '▶',
  'Real content': '◉',
  'Blog post': '¶',
  Feature: '✦',
  TikTok: '▮',
  Marketing: '➚',
}

function Field({ label, note, required, children }: { label: string; note?: string; required?: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-[7px]">
      <span className="text-[12.5px] font-semibold text-fg">
        {label}
        {note && <span className={`font-normal ${required ? 'text-accent-dark' : 'text-fg-faint'}`}> · {note}</span>}
      </span>
      {children}
    </div>
  )
}

export function BriefStage({
  cfg,
  onKind,
  onChange,
  personaName,
  locked,
}: {
  cfg: VideoCfg
  onKind: (kind: VideoKind) => void
  onChange: (patch: Partial<VideoCfg>) => void
  personaName?: string
  /** A rebuild of an existing entry keeps its kind. */
  locked?: boolean
}) {
  const target = targetField(cfg.kind)
  const persona = personaName?.trim() ?? ''
  const card = kindCard(cfg.kind)
  return (
    <div className="flex max-w-[860px] flex-col gap-6">
      <div className="flex flex-col gap-1">
        <span className={STUDIO_LABEL}>STAGE 1 · BRIEF</span>
        <p className="m-0 text-[13.5px] text-fg-dim">
          What kind of video, about what, how long. The agent reads the project and drafts a script from this — nothing is
          built until you approve that script.
        </p>
      </div>

      <div role="radiogroup" aria-label="Kind" className="grid gap-2.5" style={{ gridTemplateColumns: 'repeat(auto-fill,minmax(240px,1fr))' }}>
        {KIND_CARDS.map((k) => {
          const on = k.kind === cfg.kind
          return (
            <button
              key={k.kind}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={locked && !on}
              data-testid="studio-kind"
              data-kind={k.kind}
              onClick={() => onKind(k.kind)}
              className={`flex min-h-[112px] flex-col gap-1.5 rounded-xl border px-4 py-3.5 text-left transition-colors disabled:opacity-40 ${
                on ? 'border-accent bg-bg-hi ring-1 ring-accent' : 'border-rule-structural bg-bg-hi/50 enabled:hover:border-fg-faint'
              }`}
            >
              <span className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className={`flex h-7 w-7 items-center justify-center rounded-md text-[14px] ${on ? 'bg-accent text-bg-hi' : 'bg-rule-inner text-fg-dim'}`}
                >
                  {KIND_GLYPH[k.kind]}
                </span>
                <span className="text-[14.5px] font-semibold text-fg">{k.kind}</span>
              </span>
              <span className="text-[12.5px] leading-[1.4] text-fg-dim">{k.blurb}</span>
              <span className="mt-auto font-mono text-[10px] text-fg-faint">{k.shape}</span>
            </button>
          )
        })}
      </div>

      {target && (
        <Field label={target.label} note={target.required ? 'required' : 'optional'} required={target.required}>
          <input
            data-testid="studio-target"
            value={cfg.target}
            onChange={(e) => onChange({ target: e.target.value })}
            placeholder={target.placeholder}
            className={INPUT}
          />
          {cfg.kind === 'Real content' && (
            <span data-testid="studio-target-hint" className="text-[11.5px] text-fg-faint">
              {isRealContentUrl(cfg.target)
                ? 'Pages behind a login are recorded from Session Manager’s own browser profile, where you sign in once.'
                : 'Enter an http or https URL (no username or password, at most 300 characters).'}
            </span>
          )}
        </Field>
      )}

      <div className="flex flex-wrap gap-8">
        <Field label="Length">
          <div role="radiogroup" aria-label="Length" className="flex w-fit gap-0.5 rounded-[9px] bg-rule-inner p-[3px]">
            {videoLengthsFor(cfg.kind).map((l) => {
              const on = l === cfg.length
              return (
                <button
                  key={l}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  data-testid="studio-length"
                  data-length={l}
                  onClick={() => onChange({ length: l })}
                  className={`h-[30px] whitespace-nowrap rounded-[7px] px-[13px] text-[12.5px] ${
                    on ? 'bg-bg-hi font-semibold text-fg shadow-sm' : 'font-medium text-fg-faint hover:text-fg'
                  }`}
                >
                  {lengthLabel(l)}
                </button>
              )
            })}
          </div>
          <span className="font-mono text-[10.5px] text-fg-faint">{`≈ ${Math.round(cfg.length * 2.5)} words of narration`}</span>
        </Field>
        {cfg.kind !== 'Real content' && (
          <Field label="Character">
            <button
              type="button"
              role="switch"
              aria-checked={cfg.mascot}
              data-testid="studio-character"
              onClick={() => onChange({ mascot: !cfg.mascot })}
              className="flex h-[30px] items-center gap-2.5 text-[12.5px] text-fg"
            >
              <span aria-hidden="true" className={`relative h-5 w-9 rounded-[10px] transition-colors ${cfg.mascot ? 'bg-sage-dark' : 'bg-rule-structural'}`}>
                <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-bg-hi shadow transition-all ${cfg.mascot ? 'left-[18px]' : 'left-0.5'}`} />
              </span>
              {persona ? `Hosted by ${persona}` : 'Use the project’s mascot'}
            </button>
            <span className="font-mono text-[10.5px] text-fg-faint">
              {cfg.mascot ? 'Its personality shapes the script' : 'Narrator only'}
            </span>
          </Field>
        )}
      </div>

      <Field label={cfg.kind === 'Real content' ? 'Pages or flows to show' : 'Focus'} note="optional">
        <textarea
          data-testid="studio-focus"
          rows={3}
          value={cfg.focus}
          onChange={(e) => onChange({ focus: e.target.value })}
          placeholder={
            cfg.kind === 'Real content'
              ? 'Which pages or flows? e.g. home page, then the sign-up flow'
              : 'What should the video focus on? e.g. end on the install line'
          }
          className="w-full resize-y rounded-lg border border-rule-structural bg-bg-hi px-3 py-2.5 text-[13.5px] leading-normal text-fg outline-none placeholder:text-fg-faint focus:border-accent"
        />
        <div className="flex flex-wrap gap-1.5">
          {card.chips.map((c) => (
            <button
              key={c}
              type="button"
              data-testid="studio-chip"
              onClick={() => onChange({ focus: addChip(cfg.focus, c) })}
              className="h-7 rounded-[14px] border border-rule-structural px-2.5 text-xs text-fg-dim hover:bg-bg-elev"
            >
              + {c}
            </button>
          ))}
        </div>
      </Field>
    </div>
  )
}
