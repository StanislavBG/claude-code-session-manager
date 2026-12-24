/**
 * Project Home's Videos tab (Project Home v2 DESIGN_SPEC §1 + §5, render 03-videos) — the Pages
 * layout, so the list sits in the same place on both tabs. List column (252px): `Generate video`,
 * `VIDEOS` + count, one row per video — an 86px 16:9 thumbnail in the entry's style colours (title,
 * `m:ss` duration), the title, `<kind> · <len>s · <ago>` and `LUFS <x> · grade <y>` — with
 * Rename · Delete under the selected row only. Content column (scrolls on its own): a title bar
 * (serif title, `<kind> · <len>s · <style> · <ago>`, `Regenerate…`), the real VideoPlayer, then the
 * SOURCES and QUALITY REPORT cards from the entry's meta. No SCENES chips (§8.2).
 *
 * Generate video opens the Video Studio (studio/VideoStudio) at its Brief stage; Regenerate… opens it
 * at Brief pre-filled from the entry (`videoCfgFromEntry`, §8.3 — an entry with unreadable meta starts
 * from the Project demo defaults). The studio takes over the whole tab; its Library stage returns
 * here. Its Draft script press is a review-stage press (`reviewStage: true`): every Demo Video press
 * drafts a script first and builds only after it is approved. The studio's prompt lines reach `onLaunch` as the builtin-demo-video
 * macro's extraInstructions — Regenerate adds `Replace entry: <id>` last, so the job rebuilds that
 * entry in place (§7) — fitted under the IPC cap by PagesPane's `fitInstructions` — and `onLaunched`
 * hands ProjectHome the launch (title, sent lines, entry replaced) to keep.
 *
 * Building (§4, render 04-video-building): while the video job is queued / running, a building row
 * (`· · ·` thumbnail) sits at the top of the list (or the regenerated video's own row turns
 * building) and is selected after a launch or when nothing else is picked; selected, BuildingPanel
 * takes the player's place and the title bar offers Open session. A failed job shows its reason in
 * the building row's place until the next launch.
 *
 * Empty (§4): no videos and nothing building shows LibraryEmptyState — one starter card per video
 * template, previewed in its style's colours. Generate and Customize both open the studio at Brief
 * pre-filled with that template's defaults (no video without a script). A failed job's reason shows above the cards; the TIP link calls `onGoTools`.
 *
 * Video tools (`tools`): this project's `project-video` macros, one button each (`video-tool-<id>`, the
 * macro label) under Generate video — and above the empty state's cards. A tool with inputs opens the
 * HOT KEYS strip's MacroInputsForm (defaults, options, required checks); Start / a no-input press
 * calls `onLaunch(tool, undefined, values)`, the same `useMacroLaunch` path Demo Video takes. Its job
 * (`toolJobStatus`) queued / running disables it as `Building…`; a failed run shows its reason line
 * beside it until this window launches it again (`toolLaunches`).
 *
 * Voice (`press-voice-select`, VoiceSelect, filled once per cwd from `voices:list`): each tool button has
 * one, preselected with the tool's default `voiceId` (else Default); the Demo Video composer has one too.
 * A job tool's press (and its Regenerate…) sends the pick as the dispatch's `voiceId`; Default sends none
 * (main then uses the tool default, else the persona voice, else the kit default). A tool without a job
 * gets a `Voice: <id>` line as its additional instructions instead, as Demo Video does.
 *
 * Review step (VideoReviewPanel, above the library): every tool entry waiting on the human gets a
 * `Waiting for your OK` card; the panel reloads its list when any tool's job status changes and
 * reports it back here. Each tool entry — a review record whose dispatch names a macro — carries a
 * badge (`video-tool-badge`): `Building` (review building, or the tool's job queued / running),
 * `Waiting for review`, `Failed: <reason>` (the tool's failed job for that entry) or `Done`. Tool
 * entries not yet in the library list under it with the same badge. Regenerate… on a tool entry
 * re-runs that tool (never Demo Video) with its recorded input values and `Replace entry: <id>`.
 * A review record naming `builtin-demo-video` (a TikTok / Marketing Demo Video that went through the
 * review stage) is badged from the Demo Video job (`jobStatus`), and its Regenerate… opens the Demo
 * Video composer pre-filled from its meta, like any Demo Video entry. `personaName` (the library
 * read's saved persona) reaches the composer.
 *
 * Outcomes (`outcomes`, the library read's videos/<id>/outcome.json with no index.html): a run that
 * ended without a video by design shows above the library as a neutral notice
 * (`video-outcome-<id>`: 'Season complete' + its saved text), and a review entry with an outcome
 * gets the badge 'Season complete' instead of Building / Failed.
 *
 * Scripts (ScriptPressSwitch, below the library / empty state): a collapsed disclosure holding this
 * project's 'Scripts may run Demo Video' switch and who changed it last; its IPC errors go to the toast.
 *
 * Presentational: entries, macro, launch state, job status and the last launch come from ProjectHome
 * through ProjectPagesSection; rename / delete go through ProjectLibraryList's `v2` layout.
 */
import { bareSlug } from '../../../../lib/depSlugResolve'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useToast } from '../../../../state/toast'
import type { SavedStyle } from './studio/LookStage'
import { AlmanacIcon } from '../../../layout/AlmanacIcon'
import { VideoPlayer } from './VideoPlayer'
import { createdLabel, fitInstructions } from './PagesPane'
import { ProjectLibraryList, type LibraryRow } from './ProjectLibraryList'
import { VideoStudio, type StudioOpen } from './studio/VideoStudio'
import { cfgFromDispatch } from './studio/studioModel'
import { coerceScript } from './studio/videoScript'
import { LibraryEmptyState } from './LibraryEmptyState'
import { VideoReviewPanel } from './VideoReviewPanel'
import { ScriptPressSwitch } from './ScriptPressSwitch'
import { MacroInputsForm } from '../../../epics/MacroInputsForm'
import { VoiceSelect, useVoiceOptions } from './VoiceSelect'
import {
  VIDEO_STYLES,
  VIDEO_TEMPLATES,
  videoCfgFromEntry,
  videoDefaults,
  voiceLine,
  type VideoStyle,
} from './composerTemplates'
import {
  BUILDING_ROW_ID,
  BuildFailedRow,
  BuildingMeta,
  BuildingPanel,
  IndeterminateBar,
  JobStatusLine,
  failureShown,
  isBuilding,
  sentValue,
  type BuildLaunch,
} from './BuildingPanel'
import type { ProjectVideoEntry } from '../../../../lib/projectPages/useProjectPagesOutput'
import type { Macro, MacroJobStatus, ProjectVideoMeta, ProjectVideoOutcome, SavedVideoStyleBase, VideoReview } from '../../../../../preload/api'

const NO_SAVED: readonly SavedStyle[] = []
import type { LaunchFn } from './ToolsPane'

const GENERATE_CLASS =
  'flex h-[38px] flex-none items-center justify-center gap-2 rounded-lg bg-accent text-[13px] font-semibold text-bg-hi cursor-pointer enabled:hover:bg-accent-dark disabled:opacity-40 disabled:cursor-not-allowed'

const REGENERATE_CLASS =
  'inline-flex h-8 flex-none items-center gap-[7px] whitespace-nowrap rounded-lg border border-rule-structural bg-bg-hi px-3 text-[12.5px] font-semibold text-fg cursor-pointer enabled:hover:border-fg-faint disabled:opacity-40 disabled:cursor-not-allowed'

const CARD_CLASS = 'flex min-w-0 flex-col rounded-xl border border-rule-structural bg-bg-hi px-4 py-3.5'

const LABEL_CLASS = 'font-mono text-[10.5px] tracking-[.1em] text-fg-faint'

/** The thumbnail's `m:ss` badge; the resets keep a style's uppercase / italic / weight off it. */
const DURATION_CLASS =
  'absolute bottom-[3px] right-[3px] rounded-[3px] bg-fg/80 px-1 font-mono text-[9.5px] font-normal normal-case not-italic leading-[1.4] tracking-normal text-bg'

/** Composer template Regenerate starts from when an entry's meta is unreadable (it records no settings). */
const FALLBACK_TEMPLATE = 'demo'

const NO_MACRO_TITLE = 'The built-in Demo Video macro is not available for this project'

/** QUALITY REPORT's four numbers (§5), in display order. */
const REPORT_STATS = [
  { key: 'lufs', label: 'LUFS', unit: '' },
  { key: 'truePeakDb', label: 'true peak dB', unit: '' },
  { key: 'speechS', label: 'speech', unit: 's' },
  { key: 'readingGrade', label: 'reading grade', unit: '' },
] as const

/** `n` (+ `unit`), or `-` for a missing or non-finite number. */
function fmt(n: number | null | undefined, unit = ''): string {
  return typeof n === 'number' && Number.isFinite(n) ? `${n}${unit}` : '-'
}

/** `m:ss` — the thumbnail's duration badge (prototype `clock`). */
function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** The `VIDEO_STYLES` swatch for a recorded `meta.style`, matched case-insensitively; anything else shows as Auto. */
function videoStyle(style: string | undefined): VideoStyle {
  const id = (style ?? '').trim().toLowerCase()
  return VIDEO_STYLES.find((s) => s.id.toLowerCase() === id) ?? VIDEO_STYLES[0]
}

/** `videoPromptLines` always ends its fixed lines with `Character: on|off`; whatever follows is the Focus text. */
function splitFocus(lines: string[]): { fixed: string[]; focus: string } {
  const at = lines.findIndex((line) => line.startsWith('Character: '))
  return at < 0 ? { fixed: lines, focus: '' } : { fixed: lines.slice(0, at + 1), focus: lines.slice(at + 1).join('\n') }
}

/** `Video length: <n>` from the sent lines, in seconds; null when unknown (no launch from this window). */
function sentLength(lines: readonly string[] | undefined): number | null {
  const n = Number(sentValue(lines, 'Video length'))
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * A new video's building title (prototype `create`): `<target> spotlight` for a Feature, a Blog
 * post's file name, else the name of the kind's template.
 */
function videoBuildTitle(lines: readonly string[]): string {
  const kind = sentValue(lines, 'Video kind') ?? ''
  const target = (sentValue(lines, 'Video target') ?? '').trim()
  if (target && kind === 'Feature') return `${target} spotlight`
  if (target && kind === 'Blog post') {
    const file = target.split('/').pop() ?? target
    return file.replace(/\.[a-z]+$/i, '').replace(/[-_]+/g, ' ').trim() || target
  }
  return VIDEO_TEMPLATES.find((t) => t.kind === kind)?.name ?? (kind || 'New video')
}

/** A building video's title-bar sub (prototype): `<kind> · <len>s · <style>` from the sent lines. */
function videoBuildSub(lines: readonly string[] | undefined): string {
  const len = sentLength(lines)
  return [
    sentValue(lines, 'Video kind')?.toLowerCase().replace(/\s+/g, '-'),
    len === null ? null : `${len}s`,
    sentValue(lines, 'Video style')?.toLowerCase(),
  ]
    .filter(Boolean)
    .join(' · ')
}

const KIND_LABELS: Partial<Record<ProjectVideoMeta['kind'], string>> = {
  episode: 'Episode',
  tiktok: 'TikTok',
  marketing: 'Marketing',
  'real-content': 'Real content',
}

/** A video kind as the library shows it: 'episode' / 'tiktok' / 'marketing' read 'Episode' / 'TikTok' / 'Marketing'; the others keep their slug. */
export function kindLabel(kind: ProjectVideoMeta['kind']): string {
  return KIND_LABELS[kind] ?? kind
}

/**
 * Title-bar sub: `<kind> · <target> · <len>s · <style> · <ago>` (the target only when recorded and
 * non-blank); just `<ago>` for an entry with unreadable meta.
 */
function videoSub(entry: ProjectVideoEntry): string {
  const m = entry.meta
  const parts = m ? [kindLabel(m.kind), videoTarget(m), `${m.lengthS}s`, m.style.trim().toLowerCase()] : []
  return [...parts, createdLabel(entry)].filter(Boolean).join(' · ')
}

function Thumbnail({ entry }: { entry: ProjectVideoEntry }) {
  const m = entry.meta
  const style = videoStyle(m?.style)
  // Decorative: the row text already carries the title and length.
  return (
    <span
      data-testid="video-thumb"
      data-style={style.id}
      aria-hidden="true"
      className={`relative flex aspect-video w-[86px] flex-none items-center justify-center overflow-hidden rounded-md px-1.5 py-1 ${style.className}`}
    >
      <span data-col="thumb-title" className="line-clamp-3 break-words text-center text-[10.5px] leading-[1.1]">
        {m?.title || entry.id}
      </span>
      {m && (
        <span data-testid="video-duration" className={DURATION_CLASS}>
          {clock(m.lengthS)}
        </span>
      )}
    </span>
  )
}

/** A building row's content (§1, render 04): `· · ·` thumbnail, title, accent build state, a 3px bar. */
function VideoBuildingRow({ title, lengthS, status }: { title: string; lengthS: number | null; status: MacroJobStatus }) {
  return (
    <span data-testid="project-home-building-row" data-state={status.state} className="flex items-start gap-[11px]">
      <span
        data-testid="video-thumb"
        data-style="building"
        aria-hidden="true"
        className="relative flex aspect-video w-[86px] flex-none items-center justify-center overflow-hidden rounded-md bg-rule-inner px-1.5 py-1 text-fg-faint"
      >
        <span data-col="thumb-title" className="text-center text-[10.5px] leading-[1.1]">
          · · ·
        </span>
        {lengthS !== null && (
          <span data-testid="video-duration" className={DURATION_CLASS}>
            {clock(lengthS)}
          </span>
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <span data-col="title" className="truncate text-[13px] font-semibold">
          {title}
        </span>
        <BuildingMeta status={status} />
        <span className="block pt-[3px]">
          <IndeterminateBar size="row" />
        </span>
      </span>
    </span>
  )
}

/** The trimmed `meta.target`, or null when missing or blank. */
function videoTarget(m: ProjectVideoMeta): string | null {
  const t = typeof m.target === 'string' ? m.target.trim() : ''
  return t || null
}

function videoRow(e: ProjectVideoEntry, badge: ToolBadge | null = null): LibraryRow {
  const m = e.meta
  const target = m ? videoTarget(m) : null
  return {
    id: e.id,
    title: m?.title,
    content: (
      <span className="flex items-start gap-[11px]">
        <Thumbnail entry={e} />
        <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
          {m ? (
            <span data-col="title" className="truncate text-[13px] font-semibold">
              {m.title}
            </span>
          ) : (
            <span data-col="title" className="break-words text-xs text-red-400">
              {`${e.id}: ${e.error ?? 'unreadable meta'}`}
            </span>
          )}
          {target && (
            <span data-col="target" title={target} className="truncate font-mono text-[10.5px] text-fg-faint">
              {target}
            </span>
          )}
          <span data-col="meta" className="font-mono text-[10.5px] text-fg-faint">
            {m && (
              <>
                <span data-col="kind">{kindLabel(m.kind)}</span>
                {' · '}
                <span data-col="length">{`${m.lengthS}s`}</span>
                {' · '}
              </>
            )}
            <span data-col="created">{createdLabel(e)}</span>
          </span>
          {m && (
            <span data-col="report" className="font-mono text-[10.5px] text-fg-faint">
              {'LUFS '}
              <span data-col="lufs">{fmt(m.report.lufs)}</span>
              {' · grade '}
              <span data-col="grade">{fmt(m.report.readingGrade)}</span>
            </span>
          )}
          {badge && <ToolBadgeChip badge={badge} />}
        </span>
      </span>
    ),
  }
}

function SourcesCard({ sources }: { sources: ProjectVideoMeta['sources'] }) {
  return (
    <section data-testid="video-sources" aria-label="Sources" className={`${CARD_CLASS} gap-2.5`}>
      <div className="flex items-baseline justify-between gap-3">
        <span className={LABEL_CLASS}>SOURCES</span>
        <span data-testid="video-sources-count" className="font-mono text-[10.5px] text-fg-faint">
          {sources.length === 1 ? '1 claim' : `${sources.length} claims`}
        </span>
      </div>
      {sources.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
          {sources.map((s, i) => (
            <li key={i} data-testid="video-source" className="flex flex-col gap-0.5 border-t border-bg-elev pt-[9px]">
              <span data-col="claim" className="break-words text-[13px] text-fg">
                {s.claim}
              </span>
              <span data-col="ref" className="break-words font-mono text-[10.5px] text-fg-faint">
                {[s.source, s.ref].filter(Boolean).join(' › ')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function QualityCard({ report }: { report: ProjectVideoMeta['report'] }) {
  return (
    <section data-testid="video-report" aria-label="Quality report" className={`${CARD_CLASS} gap-3`}>
      <span className={LABEL_CLASS}>QUALITY REPORT</span>
      <div className="grid grid-cols-4 gap-2">
        {REPORT_STATS.map((s) => (
          <div key={s.key} data-stat={s.key} className="flex min-w-0 flex-col gap-0.5">
            <span data-col="value" className="text-[17px] font-semibold text-fg">
              {fmt(report[s.key], s.unit)}
            </span>
            <span data-col="label" className="font-mono text-[10px] text-fg-faint">
              {s.label}
            </span>
          </div>
        ))}
      </div>
      {report.checks.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {report.checks.map((c, i) => (
            <li
              key={`${c.id}-${i}`}
              data-testid="video-check"
              data-ok={c.ok ? 'true' : 'false'}
              className="flex items-center gap-2 text-[12.5px] text-fg-dim"
            >
              <span
                data-testid="video-check-icon"
                role="img"
                aria-label={c.ok ? 'Passed' : 'Failed'}
                className={c.ok ? 'flex flex-none text-sage-dark' : 'flex flex-none text-accent'}
              >
                <AlmanacIcon name={c.ok ? 'check' : 'x'} size={13} stroke={2.4} />
              </span>
              <span className="min-w-0 break-words">{c.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

type ToolBadge = { kind: 'building' | 'waiting' | 'failed' | 'done' | 'outcome'; text: string }

/** The label a 'season-complete' outcome reads in its notice and badge. */
const OUTCOME_LABEL = 'Season complete'
const OUTCOME_BADGE: ToolBadge = { kind: 'outcome', text: OUTCOME_LABEL }

/** The tool's job when it belongs to this review's entry (by entryId, else the dispatched slug). */
function jobForReview(review: VideoReview, status: MacroJobStatus | undefined): MacroJobStatus | undefined {
  if (!status) return undefined
  if (status.entryId) return status.entryId === review.entryId ? status : undefined
  return review.dispatch && bareSlug(status.slug ?? '') === bareSlug(review.dispatch.slug) ? status : undefined
}

/** A tool entry's badge; null when the review record names no tool. */
export function toolEntryBadge(
  review: VideoReview,
  toolJobStatus: Record<string, MacroJobStatus | undefined> | undefined,
): ToolBadge | null {
  const macroId = review.dispatch?.macroId
  if (!macroId) return null
  const job = jobForReview(review, toolJobStatus?.[macroId])
  if (job?.state === 'failed') return { kind: 'failed', text: `Failed: ${job.reason ?? job.status}` }
  if (review.status === 'building' || isBuilding(job)) return { kind: 'building', text: 'Building' }
  if (review.status === 'waiting') return { kind: 'waiting', text: 'Waiting for review' }
  return { kind: 'done', text: 'Done' }
}

const BADGE_CLASS: Record<ToolBadge['kind'], string> = {
  building: 'self-start rounded-full bg-bg-elev px-2 py-px font-mono text-[10px] text-accent-dark',
  waiting: 'self-start rounded-full bg-bg-elev px-2 py-px font-mono text-[10px] text-accent',
  failed: 'self-start break-words rounded-full bg-bg-elev px-2 py-px font-mono text-[10px] text-red-400',
  done: 'self-start rounded-full bg-bg-elev px-2 py-px font-mono text-[10px] text-sage-dark',
  outcome: 'self-start rounded-full bg-bg-elev px-2 py-px font-mono text-[10px] text-fg-dim',
}

/** One neutral notice per saved outcome — a run that ended without a video on purpose. */
function VideoOutcomeNotices({ outcomes }: { outcomes: ProjectVideoOutcome[] }) {
  if (outcomes.length === 0) return null
  return (
    <ul data-testid="video-outcomes" aria-label="Video outcomes" className="m-0 flex flex-none list-none flex-col gap-1.5 p-0">
      {outcomes.map((o) => (
        <li
          key={o.id}
          data-testid={`video-outcome-${o.id}`}
          role="status"
          className="flex flex-col gap-0.5 rounded-[9px] border border-rule-structural bg-bg-hi px-3 py-2"
        >
          <span className="text-[12.5px] font-semibold text-fg">{OUTCOME_LABEL}</span>
          <span className="break-words text-[12px] text-fg-dim">{o.text}</span>
        </li>
      ))}
    </ul>
  )
}

function ToolBadgeChip({ badge }: { badge: ToolBadge }) {
  return (
    <span data-testid="video-tool-badge" data-kind={badge.kind} className={BADGE_CLASS[badge.kind]}>
      {badge.text}
    </span>
  )
}

const NO_REVIEWS: VideoReview[] = []
const NO_OUTCOMES: ProjectVideoOutcome[] = []

/** The Demo Video macro; a review record naming it is a Demo Video entry, regenerated through the composer. */
const DEMO_VIDEO_ID = 'builtin-demo-video'

export interface VideosPaneProps {
  cwd?: string | null
  /** Videos, newest first (ProjectHome's `useProjectPagesOutput`). */
  entries: ProjectVideoEntry[]
  /** `builtin-demo-video`; without it Generate video and Regenerate… stay disabled. */
  macro: Macro | undefined
  launching: string | null
  onLaunch: LaunchFn
  /** The video macro's job. Queued / running disables both buttons and shows the building row; failed shows its reason. */
  jobStatus?: MacroJobStatus
  onOpenSession?: (epicId: string) => void
  /** Controlled selection — ProjectPagesSection keeps it across key-button switches. Without `onSelect` the pane keeps its own. */
  selectedId?: string | null
  onSelect?: (id: string) => void
  /** This window's last launch of the video macro (ProjectHome); absent after an app reload. */
  lastLaunch?: BuildLaunch
  /** Reports each launch so ProjectHome can keep it as the macro's `lastLaunch`. */
  onLaunched?: (macroId: string, launch: BuildLaunch) => void
  /** Switches Project Home to Tools — the empty state's `Review MD network` link. */
  onGoTools?: () => void
  /** This project's `project-video` macros with a job (ProjectPagesSection), one button each. */
  tools?: Macro[]
  /** Each tool's job status by macro id. */
  toolJobStatus?: Record<string, MacroJobStatus | undefined>
  /** This window's last launch of each tool by macro id. */
  toolLaunches?: Record<string, BuildLaunch | undefined>
  /** The project's saved persona name (the library read's `persona.name`), passed to GenerateComposer. */
  personaName?: string
  /** Video runs that ended without a video by design (the library read's `outcomes`), newest first. */
  outcomes?: ProjectVideoOutcome[]
}

const TOOL_CLASS =
  'inline-flex h-8 min-w-0 items-center justify-center rounded-lg border border-rule-structural bg-bg-hi px-3 text-[12.5px] font-semibold text-fg cursor-pointer enabled:hover:border-fg-faint disabled:opacity-40 disabled:cursor-not-allowed'

/** One project Video tool button, with its failed run's reason line beside it. */
function VideoToolButton({
  tool,
  launching,
  status,
  launch,
  onPress,
  onOpenSession,
  voiceSelect,
}: {
  tool: Macro
  launching: string | null
  status: MacroJobStatus | undefined
  launch: BuildLaunch | undefined
  onPress: (tool: Macro) => void
  onOpenSession?: (epicId: string) => void
  /** The tool's Voice select (VoiceSelect). */
  voiceSelect: ReactNode
}) {
  const building = isBuilding(status)
  const failed = failureShown(status, launch) ? status : undefined
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        data-testid={`video-tool-${tool.id}`}
        disabled={building || launching !== null}
        onClick={() => onPress(tool)}
        className={TOOL_CLASS}
      >
        {building ? 'Building…' : launching === tool.id ? 'Starting…' : tool.label}
      </button>
      {voiceSelect}
      {failed && (
        <span data-testid={`video-tool-status-${tool.id}`} className="min-w-0">
          <JobStatusLine status={failed} onOpenSession={onOpenSession} />
        </span>
      )}
    </div>
  )
}

export function VideosPane({
  cwd,
  entries,
  macro,
  launching,
  onLaunch,
  jobStatus,
  onOpenSession,
  selectedId,
  onSelect,
  lastLaunch,
  onLaunched,
  onGoTools,
  tools,
  toolJobStatus,
  toolLaunches,
  personaName,
  outcomes = NO_OUTCOMES,
}: VideosPaneProps) {
  const [ownId, setOwnId] = useState<string | null>(null)
  // The tool whose inputs form is open.
  const [pendingTool, setPendingTool] = useState<Macro | null>(null)
  // Each tool's Voice pick by macro id ('' = Default); unset = the tool's own default voiceId.
  const [toolVoices, setToolVoices] = useState<Record<string, string>>({})
  const voices = useVoiceOptions(cwd)
  const toolVoice = (tool: Macro): string => toolVoices[tool.id] ?? tool.voiceId ?? ''
  // The open studio (mounted per open — it reads `open` once): Generate video / an empty-state card at
  // Brief, Regenerate… at Brief pre-filled from the entry.
  const [studio, setStudio] = useState<StudioOpen | null>(null)
  const showToast = useToast((s) => s.show)
  // This project's saved looks (LookStage gallery), reloaded on mount and after each save.
  const [savedStyles, setSavedStyles] = useState<readonly SavedStyle[]>(NO_SAVED)
  const reloadStyles = useCallback(async () => {
    const listFn = window.api?.projectPages?.stylesList
    if (!cwd || typeof listFn !== 'function') return
    try {
      const list = await listFn({ cwd })
      setSavedStyles((list ?? []).map((s) => ({ id: s.id, name: s.name, base: s.base, referenceEntryId: s.referenceEntryId })))
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err))
    }
  }, [cwd, showToast])
  useEffect(() => {
    void reloadStyles()
  }, [reloadStyles])
  /** Delete one saved style; toasts a failure and reloads the list either way. True = deleted. */
  const deleteStyle = useCallback(
    async (id: string): Promise<boolean> => {
      const delFn = window.api?.projectPages?.stylesDelete
      if (!cwd || typeof delFn !== 'function') return false
      let ok = false
      try {
        const res = await delFn({ cwd, id })
        ok = !!res && res.ok
        if (!ok) showToast('error', res && !res.ok ? res.error : 'Deleting the style failed')
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : String(err))
      }
      await reloadStyles()
      return ok
    },
    [cwd, showToast, reloadStyles],
  )
  // The inline 'Save this look as a style' name field; null = closed.
  const [styleName, setStyleName] = useState<string | null>(null)
  const [savingStyle, setSavingStyle] = useState(false)
  // VideoReviewPanel's last loaded list (every status).
  const [reviews, setReviews] = useState<VideoReview[]>(NO_REVIEWS)
  // Badge job status by macro id: each tool's job plus Demo Video's own (its reviewed entries).
  const badgeJobStatus = useMemo(
    (): Record<string, MacroJobStatus | undefined> => ({ ...toolJobStatus, [DEMO_VIDEO_ID]: jobStatus }),
    [toolJobStatus, jobStatus],
  )
  // Any tool (or Demo Video) job change reloads the review list.
  const reviewReloadKey = useMemo(
    () =>
      Object.keys(badgeJobStatus)
        .sort()
        .map((id) => {
          const s = badgeJobStatus[id]
          return `${id}:${s?.slug ?? ''}:${s?.state ?? ''}:${s?.status ?? ''}:${s?.entryId ?? ''}`
        })
        .join('|'),
    [badgeJobStatus],
  )
  const reviewById = useMemo(() => new Map(reviews.map((r) => [r.entryId, r])), [reviews])
  const select = onSelect ?? setOwnId
  const pickedId = onSelect ? (selectedId ?? null) : ownId
  const build = isBuilding(jobStatus) ? jobStatus : undefined
  // A Regenerate… from this window rebuilds its video in place; any other build gets a new row on top.
  const replaceId = lastLaunch?.replaceEntryId
  const replacingId = build && replaceId && entries.some((e) => e.id === replaceId) ? replaceId : null
  const buildRowId = build ? (replacingId ?? BUILDING_ROW_ID) : null
  // A pick survives list refreshes while its row still exists; else the building row, else the newest (first) entry.
  const shownId =
    pickedId !== null && (pickedId === buildRowId || entries.some((e) => e.id === pickedId))
      ? pickedId
      : (buildRowId ?? entries[0]?.id ?? null)
  const buildingShown = build !== undefined && shownId === buildRowId
  const selected = buildingShown ? null : (entries.find((e) => e.id === shownId) ?? null)
  // After an app reload there is no launch from this window: the macro label stands in.
  const buildTitle = lastLaunch?.title ?? macro?.label ?? 'New video'
  const buildLength = sentLength(lastLaunch?.lines)
  const failed = failureShown(jobStatus, lastLaunch) ? jobStatus : undefined
  const busy = !macro || launching !== null || build !== undefined

  /** Draft script: the studio's review-stage press (the script pass); the build pass follows its approval. */
  const launch = (lines: string[], replaceEntryId?: string) => {
    if (!macro) return
    const { fixed, focus } = splitFocus(lines)
    const extra = fitInstructions(fixed, focus, replaceEntryId ? [`Replace entry: ${replaceEntryId}`] : [])
    const entry = replaceEntryId ? entries.find((e) => e.id === replaceEntryId) : undefined
    onLaunched?.(macro.id, {
      title: entry ? entry.meta?.title || entry.id : videoBuildTitle(lines),
      lines: extra.split('\n'),
      ...(replaceEntryId ? { replaceEntryId } : {}),
      at: Date.now(),
    })
    // The build shows in this row once its job is queued.
    select(replaceEntryId ?? BUILDING_ROW_ID)
    onLaunch(macro, extra, undefined, { reviewStage: true })
  }

  /** The project tool an entry's review record names (null for Demo Video entries, reviewed or not). */
  const toolFor = (entry: ProjectVideoEntry): { review: VideoReview; tool: Macro | undefined } | null => {
    const review = reviewById.get(entry.id)
    const macroId = review?.dispatch?.macroId
    if (!review || !macroId || macroId === DEMO_VIDEO_ID) return null
    return { review, tool: tools?.find((t) => t.id === macroId) }
  }

  const regenerate = (entry: ProjectVideoEntry) => {
    const named = toolFor(entry)
    if (named) {
      // A tool entry re-runs its own tool with the recorded inputs, never Demo Video.
      if (!named.tool) return
      const inputValues = named.review.dispatch?.inputValues ?? {}
      const extra = `Replace entry: ${entry.id}`
      onLaunched?.(named.tool.id, {
        title: entry.meta?.title || entry.id,
        lines: [extra],
        replaceEntryId: entry.id,
        at: Date.now(),
      })
      pressTool(named.tool, extra, inputValues)
      return
    }
    const { cfg } = entry.meta ? videoCfgFromEntry(entry.meta) : { cfg: videoDefaults(FALLBACK_TEMPLATE) }
    setStudio({ stage: 'brief', cfg, entryId: entry.id, title: `Rebuild “${entry.meta?.title || entry.id}”` })
  }

  /** A finished Demo Video's saved script, editable and rebuilt in place (null for tool entries / no script). */
  const savedScriptFor = (entry: ProjectVideoEntry) => (toolFor(entry) ? null : coerceScript(reviewById.get(entry.id)?.script ?? null))
  const editScript = (entry: ProjectVideoEntry) => {
    const script = savedScriptFor(entry)
    if (!script) return
    const { cfg } = entry.meta ? videoCfgFromEntry(entry.meta) : { cfg: videoDefaults(FALLBACK_TEMPLATE) }
    setStudio({ stage: 'script', cfg, entryId: entry.id, title: `Edit script of “${entry.meta?.title || entry.id}”`, script })
  }

  const generateButton = (
    <button
      type="button"
      data-testid="project-home-generate"
      data-kind="video"
      disabled={busy}
      title={macro ? undefined : NO_MACRO_TITLE}
      onClick={() => setStudio({ stage: 'brief' })}
      className={`${GENERATE_CLASS} w-full`}
    >
      <AlmanacIcon name="plus" size={14} stroke={2} />
      {macro && launching === macro.id ? 'Starting…' : 'Generate video'}
    </button>
  )

  /** A tool press with its Voice pick: a job tool's `voiceId`, else a `Voice: <id>` line before `extra`. */
  function pressTool(tool: Macro, extra?: string, values?: Record<string, string>) {
    const voiceId = toolVoice(tool)
    if (!voiceId) onLaunch(tool, extra, values)
    else if (tool.job) onLaunch(tool, extra, values, { voiceId })
    else onLaunch(tool, [voiceLine(voiceId), extra].filter(Boolean).join('\n'), values)
  }
  const launchTool = (tool: Macro, values?: Record<string, string>) => {
    setPendingTool(null)
    onLaunched?.(tool.id, { title: tool.label, lines: [], at: Date.now() })
    pressTool(tool, undefined, values)
  }
  const toolsNode = tools && tools.length > 0 && (
    <div data-testid="video-tools" className="flex flex-none flex-col gap-1.5">
      {tools.map((t) => (
        <VideoToolButton
          key={t.id}
          tool={t}
          launching={launching}
          status={toolJobStatus?.[t.id]}
          launch={toolLaunches?.[t.id]}
          onOpenSession={onOpenSession}
          onPress={(m) => (m.inputs && m.inputs.length > 0 ? setPendingTool(m) : launchTool(m))}
          voiceSelect={
            <VoiceSelect
              voices={voices}
              value={toolVoice(t)}
              onChange={(voiceId) => setToolVoices((v) => ({ ...v, [t.id]: voiceId }))}
              label={`Voice for ${t.label}`}
              macroId={t.id}
            />
          }
        />
      ))}
      {pendingTool && (
        <MacroInputsForm
          key={pendingTool.id}
          macro={pendingTool}
          onCancel={() => setPendingTool(null)}
          onSubmit={(values) => launchTool(pendingTool, values)}
        />
      )}
    </div>
  )

  // A review entry with a saved outcome reads 'Season complete', never Building / Failed.
  const outcomeIds = new Set(outcomes.map((o) => o.id))
  const reviewBadge = (r: VideoReview): ToolBadge | null =>
    outcomeIds.has(r.entryId) ? OUTCOME_BADGE : toolEntryBadge(r, badgeJobStatus)
  const rows: LibraryRow[] = entries.map((e) => {
    if (build && e.id === replacingId) {
      return {
        id: e.id,
        title: e.meta?.title,
        content: <VideoBuildingRow title={buildTitle} lengthS={buildLength ?? e.meta?.lengthS ?? null} status={build} />,
      }
    }
    const review = reviewById.get(e.id)
    return videoRow(e, review ? reviewBadge(review) : null)
  })
  // Tool entries with a review record but no saved library entry yet (still building, waiting or failed).
  // Demo Video reviews in progress show as studio rows (VideoReviewPanel) instead.
  const pendingToolEntries = reviews.filter((r) => r.dispatch?.macroId && r.dispatch.macroId !== DEMO_VIDEO_ID && !entries.some((e) => e.id === r.entryId))
  const pendingNode = pendingToolEntries.length > 0 && (
    <ul data-testid="video-tool-entries" aria-label="Tool entries" className="m-0 flex flex-none list-none flex-col gap-1.5 p-0">
      {pendingToolEntries.map((r) => {
        const badge = reviewBadge(r)
        const tool = r.dispatch?.macroId === DEMO_VIDEO_ID ? macro : tools?.find((t) => t.id === r.dispatch?.macroId)
        return (
          <li
            key={r.entryId}
            data-testid={`video-tool-entry-${r.entryId}`}
            className="flex flex-col gap-1 rounded-[9px] border border-rule-structural px-3 py-2"
          >
            <span className="truncate text-[12.5px] font-semibold text-fg">{r.entryId}</span>
            <span className="truncate font-mono text-[10.5px] text-fg-faint">{tool?.label ?? r.dispatch?.macroId}</span>
            {badge && <ToolBadgeChip badge={badge} />}
          </li>
        )
      })}
    </ul>
  )
  const openStudioOn = (entryId: string) => {
    const entry = entries.find((e) => e.id === entryId)
    const review = reviewById.get(entryId)
    const base = entry?.meta ? videoCfgFromEntry(entry.meta).cfg : videoDefaults(FALLBACK_TEMPLATE)
    const cfg = cfgFromDispatch(review?.dispatch?.extraInstructions, base)
    setStudio({ stage: review?.canRetry || review?.dispatch?.stage === 'final' ? 'build' : 'script', cfg, entryId, title: entry?.meta?.title || entryId })
  }
  const reviewPanel = <VideoReviewPanel cwd={cwd} reloadKey={reviewReloadKey} onReviews={setReviews} onOpenStudio={openStudioOn} />
  const selectedTool = selected ? toolFor(selected) : null
  const regenDisabled = selectedTool
    ? !selectedTool.tool || launching !== null || isBuilding(toolJobStatus?.[selectedTool.tool.id])
    : busy
  if (build && !replacingId) {
    rows.unshift({ id: BUILDING_ROW_ID, content: <VideoBuildingRow title={buildTitle} lengthS={buildLength} status={build} /> })
  }
  const title = buildingShown ? buildTitle : selected ? selected.meta?.title || selected.id : ''
  const sub = buildingShown ? videoBuildSub(lastLaunch?.lines) : selected ? videoSub(selected) : ''
  const epicId = build?.epicId ?? null

  const saveBase = selected && !buildingShown && !selectedTool ? videoStyle(selected.meta?.style).id : 'Auto'
  const canSaveLook = !!cwd && !!selected?.meta && saveBase !== 'Auto'
  const saveLook = async () => {
    const name = (styleName ?? '').trim()
    const saveFn = window.api?.projectPages?.stylesSave
    if (!cwd || !selected || !name || savingStyle || typeof saveFn !== 'function') return
    setSavingStyle(true)
    try {
      const res = await saveFn({ cwd, name, base: saveBase as SavedVideoStyleBase, referenceEntryId: selected.id })
      if (res && res.ok) {
        setStyleName(null)
        await reloadStyles()
      } else {
        showToast('error', res && !res.ok ? res.error : 'Saving the style failed')
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err))
    } finally {
      setSavingStyle(false)
    }
  }

  if (studio) {
    return (
      <VideoStudio
        cwd={cwd}
        open={studio}
        entries={entries}
        macro={macro}
        launching={launching}
        jobStatus={jobStatus}
        personaName={personaName}
        savedStyles={savedStyles}
        onDeleteStyle={deleteStyle}
        reloadKey={reviewReloadKey}
        onDraft={launch}
        onClose={() => setStudio(null)}
        onOpenEntry={(id) => {
          setStudio(null)
          select(id)
        }}
        onOpenSession={onOpenSession}
      />
    )
  }

  return (
    <>
      {reviewPanel}
      <VideoOutcomeNotices outcomes={outcomes} />
      {shownId !== null ? (
        <div
          data-testid="project-home-library"
          className="grid min-h-0 flex-1 gap-[20px]"
          style={{ gridTemplateColumns: '252px minmax(0,1fr)', gridTemplateRows: 'minmax(0,1fr)' }}
        >
          <div className="flex min-h-0 flex-col gap-3">
            {generateButton}
            {toolsNode}
            {pendingNode}
            <div
              data-testid="project-home-videos-header"
              className="flex flex-none items-baseline justify-between px-0.5 pt-0.5 font-mono text-[10.5px] text-fg-faint"
            >
              <span className="tracking-[.1em]">VIDEOS</span>
              <span data-testid="project-home-videos-count">{rows.length}</span>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-auto p-px">
              {failed && <BuildFailedRow status={failed} onOpenSession={onOpenSession} />}
              {/* No cwd while the building row is shown: Rename · Delete sit under a selected, non-building row only (§1). */}
              <ProjectLibraryList
                layout="v2"
                label="Videos"
                itemTestId="video-item"
                cwd={buildingShown ? null : cwd}
                kind="video"
                rows={rows}
                selectedId={shownId}
                onSelect={select}
              />
            </div>
          </div>
          <div data-testid="project-home-content" className="flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto pr-0.5">
            <div className="flex flex-none flex-wrap items-center gap-3">
              <div className="flex min-w-[200px] flex-1 flex-col gap-[3px]">
                <h2
                  data-testid="project-home-video-title"
                  className="m-0 break-words font-serif text-[22px] font-semibold leading-[1.15] text-fg"
                >
                  {title}
                </h2>
                <span data-testid="project-home-video-sub" className="font-mono text-[11px] text-fg-faint">
                  {sub}
                </span>
              </div>
              {buildingShown ? (
                <button
                  type="button"
                  data-testid="project-home-open-session"
                  disabled={!epicId || !onOpenSession}
                  onClick={() => {
                    if (epicId) onOpenSession?.(epicId)
                  }}
                  className={REGENERATE_CLASS}
                >
                  Open session
                </button>
              ) : (
                selected && (
                  <button
                    type="button"
                    data-testid="project-home-regenerate"
                    disabled={regenDisabled}
                    title={selectedTool && !selectedTool.tool ? 'This video tool is no longer available' : undefined}
                    onClick={() => regenerate(selected)}
                    className={REGENERATE_CLASS}
                  >
                    <AlmanacIcon name="reload" size={14} />
                    Regenerate…
                  </button>
                )
              )}
              {!buildingShown && selected && savedScriptFor(selected) && (
                <button type="button" data-testid="edit-script-rebuild" disabled={busy} onClick={() => editScript(selected)} className={REGENERATE_CLASS}>
                  Edit script &amp; rebuild
                </button>
              )}
              {canSaveLook &&
                (styleName === null ? (
                  <button type="button" data-testid="save-look-as-style" onClick={() => setStyleName('')} className={REGENERATE_CLASS}>
                    Save this look as a style
                  </button>
                ) : (
                  <span className="flex items-center gap-2">
                    <input
                      data-testid="save-look-name"
                      aria-label="Style name"
                      autoFocus
                      value={styleName}
                      onChange={(e) => setStyleName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveLook()
                        if (e.key === 'Escape') setStyleName(null)
                      }}
                      className="rounded-md border border-rule-structural bg-bg-hi px-2 py-1 text-[13px] text-fg"
                    />
                    <button
                      type="button"
                      data-testid="save-look-save"
                      disabled={!styleName.trim() || savingStyle}
                      onClick={() => void saveLook()}
                      className={REGENERATE_CLASS}
                    >
                      Save
                    </button>
                    <button type="button" data-testid="save-look-cancel" onClick={() => setStyleName(null)} className={REGENERATE_CLASS}>
                      Cancel
                    </button>
                  </span>
                ))}
            </div>
            {build && buildingShown ? (
              <BuildingPanel
                kind="video"
                title={buildTitle}
                lines={lastLaunch?.lines}
                agentName={macro?.agentName}
                jobStatus={build}
                onOpenSession={onOpenSession}
              />
            ) : selected?.meta ? (
              <>
                <div className="flex-none overflow-hidden rounded-xl border border-rule-structural bg-bg-hi">
                  <VideoPlayer path={selected.path} mtimeMs={selected.mtimeMs} aspect={selected.meta.aspect} />
                </div>
                <div
                  data-testid="video-cards"
                  className="grid flex-none gap-3"
                  style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(260px,1fr))' }}
                >
                  <SourcesCard sources={selected.meta.sources} />
                  <QualityCard report={selected.meta.report} />
                </div>
              </>
            ) : (
              selected && (
                <p
                  data-testid="project-home-video-error"
                  className="m-0 flex-none rounded-xl border border-rule-structural bg-bg-hi p-4 text-xs text-red-400"
                >
                  {selected.error ?? 'unreadable meta'}
                </p>
              )
            )}
          </div>
        </div>
      ) : (
        <>
        {toolsNode}
        {pendingNode}
        <LibraryEmptyState
          kind="video"
          onQuick={(tplId) => setStudio({ stage: 'brief', cfg: videoDefaults(tplId, { hasPersona: !!personaName }) })}
          onCustomize={(tplId) => setStudio({ stage: 'brief', cfg: videoDefaults(tplId, { hasPersona: !!personaName }) })}
          onGoTools={onGoTools}
          disabled={busy}
          disabledTitle={macro ? undefined : NO_MACRO_TITLE}
          starting={macro !== undefined && launching === macro.id}
          notice={failed && <JobStatusLine status={failed} onOpenSession={onOpenSession} />}
        />
        </>
      )}
      {/* The 'Scripts may run Demo Video' switch, once, below the Demo Video controls in both branches; IPC errors toast inside it. */}
      <ScriptPressSwitch cwd={cwd} />
    </>
  )
}
