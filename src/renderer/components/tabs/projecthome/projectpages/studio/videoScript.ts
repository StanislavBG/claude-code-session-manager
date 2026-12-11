/**
 * The Video Studio's script contract (`video-script/v1`): the structured, per-line script the
 * demo-video-builder drafts in pass 1, the human edits in the Script stage, and the build pass builds
 * verbatim once approved. It replaces the review step's one `material.text` blob.
 *
 * Shape (twin of the JSON the builder writes as its review material text):
 *
 *   { "contract": "video-script/v1", "claims": [...], "lines": [...], "caption"?: "..." }
 *
 * - `claims` — the bounded project read's claims list; every claim names its source.
 * - `lines`  — the narration in play order; each line names the keystone it plays over, its estimated
 *              seconds and the claim it traces to (`claimId: null` = unsourced, allowed but flagged).
 * - `caption` — TikTok only: the post caption.
 *
 * Pure: no React, no preload bridge, no store. The Script stage, its budget meter and the preview
 * harness all read from here, so the rules (budget, flags, states) live in one place.
 */
import type { VideoKind } from '../composerTemplates'

export const VIDEO_SCRIPT_CONTRACT = 'video-script/v1' as const

/** The builder's speaking rate: ~2.5 words per second (demo-video-builder's word budget). */
export const WORDS_PER_SECOND = 2.5
/** The hook must land in the first 4 seconds. */
export const HOOK_MAX_S = 4
/** A keystone holds for at least 5 seconds. */
export const KEYSTONE_MIN_S = 5
/** TikTok caption cap (meta.post.caption). */
export const CAPTION_MAX = 150

export interface ScriptClaim {
  /** Stable within one script: `c1`, `c2`, … */
  id: string
  /** The claim in plain words. */
  text: string
  /** Where it was read: a file path, URL or `git log`. */
  source: string
  /** A line range, heading or commit inside the source; may be empty. */
  ref: string
}

export interface ScriptLine {
  /** Stable within one script (`l1`, `l2`, … or `h<n>` for a human-added line). */
  id: string
  /** What the narrator says. Plain text. */
  text: string
  /** The claim the line traces to; null = unsourced (allowed, flagged — the claims rule would drop it). */
  claimId: string | null
  /** The scene / keystone this line plays over, e.g. `Title`, `Problem`, `Reveal`. */
  keystone: string
  /** Estimated seconds on screen; the builder resizes scenes to the synthesized speech (≤ 1.2× speed-up). */
  seconds: number
}

/** Who wrote the text the build will use. */
export type ScriptAuthor = 'agent' | 'human'

/** Who approved it: the human in the Script stage, or a scripted press (POST /admin/project-home/videos/run). */
export interface ScriptApproval {
  by: 'human' | 'script'
  /** Local-time stamp, as decision.json records it. */
  at: string
}

export interface VideoScript {
  contract: typeof VIDEO_SCRIPT_CONTRACT
  claims: ScriptClaim[]
  lines: ScriptLine[]
  /** TikTok post caption; absent on other kinds. */
  caption?: string
}

/** Script stage states (brief §2). `none` = no draft yet. */
export type ScriptState = 'none' | 'drafting' | 'ready' | 'edited' | 'redraft' | 'approved' | 'stale'

export const SCRIPT_STATE_LABEL: Record<ScriptState, string> = {
  none: 'No draft yet',
  drafting: 'Drafting…',
  ready: 'Ready to edit',
  edited: 'Edited',
  redraft: 'Redraft requested',
  approved: 'Approved',
  stale: 'Stale — the brief changed',
}

// ──────────────────────────────────────────────────────────── counting

export function wordCount(text: string): number {
  const t = text.trim()
  return t ? t.split(/\s+/).length : 0
}

/** Seconds a line takes at the builder's speaking rate, one decimal. */
export function speechSeconds(text: string): number {
  return Math.round((wordCount(text) / WORDS_PER_SECOND) * 10) / 10
}

/** The word budget for a length: ~2.5 words per second. */
export function wordBudget(lengthS: number): number {
  return Math.round(lengthS * WORDS_PER_SECOND)
}

/** At most one keystone per 5 seconds. */
export function maxKeystones(lengthS: number): number {
  return Math.max(1, Math.floor(lengthS / KEYSTONE_MIN_S))
}

export function scriptWords(script: VideoScript): number {
  return script.lines.reduce((n, l) => n + wordCount(l.text), 0)
}

export function scriptSeconds(script: VideoScript): number {
  return Math.round(script.lines.reduce((n, l) => n + l.seconds, 0) * 10) / 10
}

/** Distinct keystones, in first-use order. */
export function keystones(script: VideoScript): string[] {
  const out: string[] = []
  for (const l of script.lines) {
    const k = l.keystone.trim()
    if (k && !out.includes(k)) out.push(k)
  }
  return out
}

export interface BudgetReading {
  words: number
  budget: number
  /** words / budget, unclamped. */
  ratio: number
  /** Over budget is a warning, never a block. */
  level: 'under' | 'ok' | 'over'
}

/** The live words-vs-budget meter: `under` below 70 %, `over` above 105 %. */
export function budgetReading(script: VideoScript, lengthS: number): BudgetReading {
  const words = scriptWords(script)
  const budget = wordBudget(lengthS)
  const ratio = budget > 0 ? words / budget : 0
  return { words, budget, ratio, level: ratio > 1.05 ? 'over' : ratio < 0.7 ? 'under' : 'ok' }
}

// ──────────────────────────────────────────────────────────── flags

export type LineFlag =
  | { kind: 'unsourced'; text: string }
  | { kind: 'empty'; text: string }
  | { kind: 'slow-hook'; text: string }
  | { kind: 'unknown-claim'; text: string }

/** Per-line warnings. None blocks approval; `unsourced` tells the human the claims rule would drop it. */
export function lineFlags(script: VideoScript, line: ScriptLine, index: number): LineFlag[] {
  const flags: LineFlag[] = []
  if (!line.text.trim()) flags.push({ kind: 'empty', text: 'Empty line — it will be skipped' })
  if (line.claimId === null) {
    flags.push({ kind: 'unsourced', text: 'No claim behind this line — kept because you approve it, flagged in the build' })
  } else if (!script.claims.some((c) => c.id === line.claimId)) {
    flags.push({ kind: 'unknown-claim', text: `Claim ${line.claimId} is not in the claims list` })
  }
  if (index === 0 && speechSeconds(line.text) > HOOK_MAX_S) {
    flags.push({ kind: 'slow-hook', text: `The hook takes ~${speechSeconds(line.text)} s to say — aim for ${HOOK_MAX_S} s` })
  }
  return flags
}

export function flaggedLineCount(script: VideoScript): number {
  return script.lines.filter((l, i) => lineFlags(script, l, i).length > 0).length
}

// ──────────────────────────────────────────────────────────── edits (pure)

function nextHumanId(script: VideoScript): string {
  let n = 1
  while (script.lines.some((l) => l.id === `h${n}`)) n++
  return `h${n}`
}

export function updateLine(script: VideoScript, id: string, patch: Partial<Omit<ScriptLine, 'id'>>): VideoScript {
  return { ...script, lines: script.lines.map((l) => (l.id === id ? { ...l, ...patch } : l)) }
}

/** A blank, unsourced line after `afterId` (or at the end), on the same keystone as its neighbour. */
export function insertLine(script: VideoScript, afterId: string | null): VideoScript {
  const at = afterId === null ? script.lines.length - 1 : script.lines.findIndex((l) => l.id === afterId)
  const prev = script.lines[at]
  const line: ScriptLine = { id: nextHumanId(script), text: '', claimId: null, keystone: prev?.keystone ?? 'Scene', seconds: 2 }
  const lines = [...script.lines]
  lines.splice(at + 1, 0, line)
  return { ...script, lines }
}

export function deleteLine(script: VideoScript, id: string): VideoScript {
  return { ...script, lines: script.lines.filter((l) => l.id !== id) }
}

/** Move a line up (-1) or down (+1); out of range is a no-op. */
export function moveLine(script: VideoScript, id: string, delta: -1 | 1): VideoScript {
  const i = script.lines.findIndex((l) => l.id === id)
  const j = i + delta
  if (i < 0 || j < 0 || j >= script.lines.length) return script
  const lines = [...script.lines]
  ;[lines[i], lines[j]] = [lines[j], lines[i]]
  return { ...script, lines }
}

/** A line's text changed: re-estimate its seconds from the speaking rate (never below 1 s). */
export function retimeLine(script: VideoScript, id: string, text: string): VideoScript {
  return updateLine(script, id, { text, seconds: Math.max(1, speechSeconds(text)) })
}

export function sameScript(a: VideoScript | null, b: VideoScript | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

// ──────────────────────────────────────────────────────────── parsing

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, max = 2000): string => (typeof v === 'string' ? v.slice(0, max) : '')

/** The first JSON object in `text` (raw, or inside a ```json fence). */
function jsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const body = (fenced ? fenced[1] : text).trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(body.slice(start, end + 1))
  } catch {
    return null
  }
}

/** A `video-script/v1` object, validated and normalized; null when it is not one. */
export function coerceScript(raw: unknown): VideoScript | null {
  if (!isObj(raw) || raw.contract !== VIDEO_SCRIPT_CONTRACT || !Array.isArray(raw.lines)) return null
  const claims: ScriptClaim[] = (Array.isArray(raw.claims) ? raw.claims : [])
    .filter(isObj)
    .map((c, i) => ({ id: str(c.id, 40) || `c${i + 1}`, text: str(c.text), source: str(c.source, 400), ref: str(c.ref, 400) }))
  const lines: ScriptLine[] = raw.lines.filter(isObj).map((l, i) => {
    const text = str(l.text)
    const secs = typeof l.seconds === 'number' && Number.isFinite(l.seconds) && l.seconds > 0 ? l.seconds : speechSeconds(text)
    return {
      id: str(l.id, 40) || `l${i + 1}`,
      text,
      claimId: typeof l.claimId === 'string' && l.claimId ? l.claimId : null,
      keystone: str(l.keystone, 80) || 'Scene',
      seconds: Math.round(secs * 10) / 10,
    }
  })
  const caption = str(raw.caption, CAPTION_MAX)
  return { contract: VIDEO_SCRIPT_CONTRACT, claims, lines, ...(caption ? { caption } : {}) }
}

/**
 * The script inside a review's material text. A `video-script/v1` JSON object (raw or fenced) parses
 * exactly; any older free-text material becomes one unsourced line per paragraph so it is still
 * editable (`legacy: true` — the Script stage says it was not drafted as a structured script).
 */
export function parseMaterialScript(text: string | null | undefined): { script: VideoScript; legacy: boolean } | null {
  if (!text || !text.trim()) return null
  const structured = coerceScript(jsonObject(text))
  if (structured) return { script: structured, legacy: false }
  const paras = text
    .split(/\n\s*\n|\n(?=\s*(?:[-*•]|\d+[.)])\s)/)
    .map((p) => p.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  return {
    legacy: true,
    script: {
      contract: VIDEO_SCRIPT_CONTRACT,
      claims: [],
      lines: paras.map((p, i) => ({ id: `l${i + 1}`, text: p, claimId: null, keystone: `Scene ${i + 1}`, seconds: Math.max(1, speechSeconds(p)) })),
    },
  }
}

/** The JSON the build pass receives for an approved script (stable key order). */
export function serializeScript(script: VideoScript): string {
  return JSON.stringify(
    {
      contract: script.contract,
      claims: script.claims.map(({ id, text, source, ref }) => ({ id, text, source, ref })),
      lines: script.lines
        .filter((l) => l.text.trim())
        .map(({ id, text, claimId, keystone, seconds }) => ({ id, text: text.trim(), claimId, keystone, seconds })),
      ...(script.caption ? { caption: script.caption } : {}),
    },
    null,
    2,
  )
}

/** Whether the kind's playbook writes a post caption. */
export function kindHasCaption(kind: VideoKind): boolean {
  return kind === 'TikTok'
}
