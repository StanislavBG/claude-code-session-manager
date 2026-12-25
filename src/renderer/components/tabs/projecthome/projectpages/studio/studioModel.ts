/**
 * The Video Studio's pure model: the Kind cards, which review record the studio is working on, and
 * the derived Script / Build states — all from that one record, never from the macro-wide job, because
 * several videos can be in the queue at once. No React, no preload bridge — VideoStudio and its tests read it.
 */
import { VIDEO_KINDS, VIDEO_TEMPLATES, type VideoCfg, type VideoKind } from '../composerTemplates'
import type { ProjectVideoEntry } from '../../../../../lib/projectPages/useProjectPagesOutput'
import type { VideoReview } from '../../../../../../preload/api'
import type { ScriptState } from './videoScript'

export const DEMO_VIDEO_ID = 'builtin-demo-video'

export type StudioStageId = 'brief' | 'script' | 'look' | 'voice' | 'build' | 'library'

export interface KindCard {
  kind: VideoKind
  /** The template whose defaults (style, length, character, chips) a pick starts from. */
  tplId: string
  blurb: string
  /** What the builder's playbook fixes for this kind. */
  shape: string
  chips: readonly string[]
}

const KIND_SHAPE: Record<VideoKind, string> = {
  'Project demo': '16:9 · 30 s–5 min · any style',
  'Real content': '16:9 · filmed from the live product · style = captions only',
  'Blog post': '16:9 · narrated from one post',
  Feature: '16:9 · one feature, step by step',
  TikTok: '9:16 · 15–60 s · MP4 + poster + caption',
  Marketing: '16:9 · 30–60 s · MP4 + poster · ends on a call to action',
}

/** One card per Kind (the six VIDEO_KINDS), from the first template of that kind. */
export const KIND_CARDS: readonly KindCard[] = VIDEO_KINDS.map((kind) => {
  const t = VIDEO_TEMPLATES.find((v) => v.kind === kind) ?? VIDEO_TEMPLATES[0]
  return { kind, tplId: t.id, blurb: t.blurb, shape: KIND_SHAPE[kind], chips: t.chips }
})

export function kindCard(kind: VideoKind): KindCard {
  return KIND_CARDS.find((c) => c.kind === kind) ?? KIND_CARDS[0]
}

/** What the Look stage tells the human the kind's playbook overrides. */
export function lookOverride(kind: VideoKind): string | null {
  switch (kind) {
    case 'Real content':
      return 'Real content films the live product: the style only changes the captions.'
    case 'TikTok':
      return 'TikTok’s playbook sets a vertical frame and a fast pace; the style sets type and colour.'
    case 'Marketing':
      return 'Marketing’s playbook sets the pace and the closing call to action; the style sets the look.'
    default:
      return null
  }
}

/** The brief fields a drafted script depends on. Changing any of them after a draft marks it stale. */
export function briefKey(cfg: VideoCfg): string {
  return JSON.stringify([cfg.kind, cfg.target.trim(), cfg.length, cfg.mascot, cfg.focus.trim()])
}

/** One Draft script press, remembered until its review record appears. */
export interface DraftPress {
  /** When it was pressed (ms). */
  at: number
  /** The prompt lines it sent. */
  lines: readonly string[]
  /** The entry it rebuilds in place; null for a new video. */
  replaceEntryId: string | null
  /** The entries that already had a review record when it was pressed. */
  knownIds: readonly string[]
}

const textLines = (text: string) => text.split(/\r?\n/).map((l) => l.trim())

/** The pressed `Video kind:` / `Video target:` lines (each only when sent) — what tells two presses apart. */
function identityLines(lines: readonly string[]): string[] {
  const sent = textLines(lines.join('\n'))
  return ['Video kind:', 'Video target:'].flatMap((key) => sent.find((l) => l.startsWith(key)) ?? [])
}

/**
 * The review record this studio view works on: the named entry's, else the one `press` created. A
 * press that replaces an entry follows only that entry, once it was dispatched again; any other press
 * follows only a Demo Video review that is new since the press and carries its kind and target.
 */
export function studioReview(reviews: readonly VideoReview[], entryId: string | null, press: DraftPress | null): VideoReview | null {
  if (entryId) return reviews.find((r) => r.entryId === entryId) ?? null
  if (!press) return null
  const sincePress = (r: VideoReview) => Date.parse(r.dispatch?.dispatchedAt ?? '') >= press.at
  if (press.replaceEntryId) return reviews.find((r) => r.entryId === press.replaceEntryId && sincePress(r)) ?? null
  const wanted = identityLines(press.lines)
  return (
    reviews.find((r) => {
      if (r.dispatch?.macroId !== DEMO_VIDEO_ID || press.knownIds.includes(r.entryId) || !sincePress(r)) return false
      const sent = textLines(r.dispatch.extraInstructions)
      return wanted.every((l) => sent.includes(l))
    }) ?? null
  )
}

export type ScriptApproval = { kind: 'approved-by-script'; pipeline: string | null } | { kind: 'approved-by-human' } | null

/** Who approved the script: 'approved-by-script' when a scripted press auto-approved it. */
export function scriptApproval(review: VideoReview | null): ScriptApproval {
  const d = review?.decision
  if (!d || d.decision !== 'approve') return null
  if (d.by?.via === 'script') return { kind: 'approved-by-script', pipeline: d.by.caller?.pipeline ?? null }
  return { kind: 'approved-by-human' }
}

/** The Script stage's state from the review record and the local edit / brief state. */
export function scriptState(input: {
  review: VideoReview | null
  /** A Draft script press from this view whose review record has not appeared yet. */
  pending: boolean
  edited: boolean
  stale: boolean
}): ScriptState {
  const { review, pending, edited, stale } = input
  if (!review) return pending ? 'drafting' : 'none'
  // A script-approved review never shows a waiting-for-your-OK row.
  if (scriptApproval(review)?.kind === 'approved-by-script' && review.status === 'waiting') return 'approved'
  switch (review.status) {
    case 'building':
      if (review.dispatch?.stage === 'final') return 'approved'
      return review.decision?.decision === 'changes' ? 'redraft' : 'drafting'
    case 'changes-requested':
      return 'redraft'
    case 'approved':
      return 'approved'
    case 'waiting':
      if (stale) return 'stale'
      return edited ? 'edited' : 'ready'
    default:
      return pending ? 'drafting' : 'none'
  }
}

export type BuildPhase = 'idle' | 'queued' | 'building' | 'failed' | 'saved'

/**
 * The build pass's phase, from this entry's own review record: only once the script is approved. A
 * final run whose queue row is not there yet is queued, unless the entry was saved after its dispatch
 * (a rebuild starts with the old video still saved).
 */
export function buildPhase(review: VideoReview | null, entries: readonly ProjectVideoEntry[]): BuildPhase {
  if (!review || review.status !== 'approved' && !(review.status === 'building' && review.dispatch?.stage === 'final')) return 'idle'
  if (review.canRetry || review.job?.state === 'failed') return 'failed'
  if (review.job?.state === 'queued') return 'queued'
  if (review.job?.state === 'running') return 'building'
  if (review.job?.state === 'done') return 'saved'
  const saved = entries.find((e) => e.id === review.entryId && e.meta)
  if (!saved) return 'queued'
  if (review.dispatch?.stage === 'final' && !(saved.mtimeMs >= Date.parse(review.dispatch.dispatchedAt))) return 'queued'
  return 'saved'
}

export const BUILD_STEPS = [
  { id: 'storyboard', label: 'Storyboard', detail: 'Keystones ≥ 5 s each, timings sum to the length' },
  { id: 'voice', label: 'Voice timing', detail: 'Each line synthesized; scenes sized to speech (≤ 1.2×)' },
  { id: 'build', label: 'Build', detail: 'One HTML document; TikTok / Marketing also MP4 + poster' },
  { id: 'checks', label: 'Checks', detail: 'Loudness, true peak, reading grade, claims' },
  { id: 'saved', label: 'Saved', detail: 'Lands in the Library' },
] as const

/**
 * The brief a review's recorded dispatch was pressed with (its `Video kind:` / `Video target:` /
 * `Video style:` / `Voice:` / `Video length:` / `Character:` lines; the rest is Focus). Unknown or
 * missing values fall back to the Project demo defaults.
 */
export function cfgFromDispatch(extra: string | undefined, fallback: VideoCfg): VideoCfg {
  const cfg: VideoCfg = { ...fallback, focus: '' }
  const focus: string[] = []
  for (const raw of (extra ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    const m = /^(Video kind|Video target|Video style|Voice|Video length|Character|Script format|Replace entry):\s*(.*)$/i.exec(line)
    if (!m) {
      if (line) focus.push(line)
      continue
    }
    const [, key, value] = m
    switch (key.toLowerCase()) {
      case 'video kind':
        if ((VIDEO_KINDS as readonly string[]).includes(value)) cfg.kind = value as VideoKind
        break
      case 'video target':
        cfg.target = value
        break
      case 'video style':
        cfg.style = value
        break
      case 'voice':
        cfg.voice = value
        break
      case 'video length': {
        const n = Number(value)
        if (n === 15 || n === 30 || n === 60 || n === 120 || n === 180 || n === 300) cfg.length = n
        break
      }
      case 'character':
        cfg.mascot = value.toLowerCase() === 'on'
        break
    }
  }
  cfg.focus = focus.join('\n')
  if (cfg.kind === 'Real content') cfg.mascot = false
  return cfg
}
