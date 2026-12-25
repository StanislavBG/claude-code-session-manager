/**
 * Project Home's Tools tab (Project Home v2 DESIGN_SPEC §6), in the same
 * 252px list | content layout as Pages and Videos. List column: `Add a tool`
 * (the existing MacroEditor with Surface preset to Project Home), `TOOLS` +
 * count, one row per tool — `builtin-review-md-network` first, then every
 * other `surface: 'project-home'` macro except the two library builtins and
 * `builtin-fix-md-network` (its buttons are on the FIX LIST card) — and a footnote. Content column, for the selected tool (first row by default):
 * Review MD network gets its Scope select, Mode segmented control and
 * `Run review`; any other macro gets a title bar plus its MacroInputsForm when
 * it declares inputs, else a primary `Run`. Competitor matrix gets
 * CompetitorMatrixView (its saved matrix, competitor slots, Run research).
 *
 * Every launch goes through `onLaunch` — ProjectHome's `useMacroLaunch`, the
 * path the Sessions hot keys use, which opens the Epic. Scope default and Mode
 * options/default are read from the live macro, never hardcoded.
 *
 * Review MD network's data is one `window.api.projectPages.mdNetwork` scan,
 * fetched once per cwd when its view first shows and again on `Refresh` —
 * never polled. The scan fills the info strip, the LINK MAP (MdLinkMap) and FIX LIST
 * (MdFixList) cards, the Scope options after the input's default, the row and title
 * findings count (fix-list rows), and `onFindingsCount` (ProjectHome's Tools key button).
 *
 * Fix and Fix all on that card launch `builtin-fix-md-network` with the picked findings and the
 * owner's comments (state/mdFixNotes) as its extra instructions. The sent comments
 * are cleared, and the findings that did not fit are named, only once that session has started.
 *
 * The one-line review history (MdLastReview) is one `window.api.projectPages.mdReview` read, on the
 * same schedule as the scan (first show per cwd, and `Refresh`; never polled) plus whenever the
 * listed review-run id list changes: the newest review record plus the validation records of this
 * project's Review MD network sessions. Those sessions (`runs`, newest first, each with a
 * reviewRunStatus label) give the line its runs count and `Open run`; the newest also feeds the row meta.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AlmanacIcon } from '../../../layout/AlmanacIcon'
import { MacroEditor } from '../../../epics/MacroEditor'
import { MacroInputsForm } from '../../../epics/MacroInputsForm'
import { useAgentPersonas } from '../../../../lib/useAgentPersonas'
import { toast } from '../../../../state/toast'
import { MdNetworkCards } from './MdLinkMap'
import { fixListCount, type MdFixActions, type MdFixRow } from './MdFixList'
import { FIX_MD_NETWORK_MACRO_ID, composeFixRequest, fixingSessions } from './mdFixRequest'
import { MdNetworkExplorer } from './MdNetworkExplorer'
import { MdDocPreview } from './MdDocPreview'
import { MdDocTable } from './MdDocTable'
import { CompetitorMatrixView } from './CompetitorMatrixView'
import { MdLastReview, localDate, pickValidationPath, type MdReviewState, type ReviewSessionLike } from './MdLastReview'
import { usePromptSessions, type PromptSession } from '../../../../state/promptSessions'
import { useMdFixNotes } from '../../../../state/mdFixNotes'
import { useChat } from '../../../../state/chat'
import { useScheduleState } from '../../../../state/scheduleState'
import { useScheduledPrds } from '../../../../lib/useScheduledPrds'
import { reviewRuns, reviewRunStatus, type ReviewRunStatus } from '../../../../lib/mdReviewRuns'
import type { ScheduleJob, Macro, MacroJobStatus, MdNetwork, MdNetworkResult, MdReviewResult } from '../../../../../preload/api'

/** `opts.voiceId`: a project Video job tool's picked library voice, sent as the dispatch's `voiceId`.
 *  `opts.epicId`: the session a video rebuild continues while it is active; `opts.sessionTitle`: a new job session's title.
 *  Resolves to true when a session or build was started. */
export type LaunchFn = (
  macro: Macro,
  extraInstructions?: string,
  inputValues?: Record<string, string>,
  opts?: { reviewStage?: boolean; voiceId?: string; epicId?: string; sessionTitle?: string },
) => void | Promise<boolean>
/** A finished scan's findings count for `cwd`; null when the scan failed. */
export type FindingsCountFn = (cwd: string, count: number | null) => void

const REVIEW_MD_NETWORK_ID = 'builtin-review-md-network'
const COMPETITOR_MATRIX_ID = 'builtin-competitor-matrix'
/** Launched elsewhere, so not tool rows: Pages and Videos have their own tabs; Fix MD network's buttons are on the fix list. */
const HIDDEN_MACRO_IDS: readonly string[] = ['builtin-project-home', 'builtin-demo-video', FIX_MD_NETWORK_MACRO_ID]
const NO_SCOPES: readonly string[] = []
const EMPTY_JOBS: ScheduleJob[] = []
const NO_NOTES: Record<string, string> = {}

const REVIEW_DESCRIPTION =
  'Maps CLAUDE.md and every doc it leads to, so agents start from one short entry map and find each fact in exactly one place — with nothing stale.'
const REVIEW_NOTE = 'A review reports first and changes no files until you approve. Fix starts a session that makes the change.'
const FIX_MACRO_MISSING = 'The Fix MD network hot key is missing. Restart Session Manager to restore it.'

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** One cwd's link-map scan; `loading` keeps the last map up while a refresh runs. */
type MdNetworkScan =
  | { cwd: string; status: 'loading'; result: MdNetwork | null }
  | { cwd: string; status: 'ready'; result: MdNetwork }
  | { cwd: string; status: 'error'; error: string }

/**
 * Scans `cwd` once `active` (the Review MD network view shows) first holds for it, and again on
 * `refresh` — never on a timer. A scan a newer one replaced is dropped. `{ ok:false }`
 * (nothing to map: not a git repo, no root CLAUDE.md) shows in the pane only; a rejected call
 * also toasts, once per scan.
 */
function useMdNetworkScan(
  cwd: string | null | undefined,
  active: boolean,
  onFindingsCount?: FindingsCountFn,
) {
  const [scan, setScan] = useState<MdNetworkScan | null>(null)
  // The cwd of the last scan started, so only a cwd change rescans.
  const requestedCwd = useRef<string | null>(null)
  const latest = useRef(0)

  const start = useCallback(
    (forCwd: string) => {
      requestedCwd.current = forCwd
      const id = ++latest.current
      setScan((prev) => ({
        cwd: forCwd,
        status: 'loading',
        result: prev?.cwd === forCwd && prev.status !== 'error' ? prev.result : null,
      }))
      let pending: Promise<MdNetworkResult>
      try {
        pending = window.api.projectPages.mdNetwork({ cwd: forCwd })
      } catch (err) {
        pending = Promise.reject(err)
      }
      pending.then(
        (res) => {
          if (id !== latest.current) return
          setScan(res.ok ? { cwd: forCwd, status: 'ready', result: res } : { cwd: forCwd, status: 'error', error: res.error })
          onFindingsCount?.(forCwd, res.ok ? fixListCount(res) : null)
        },
        (err: unknown) => {
          if (id !== latest.current) return
          const message = (err instanceof Error ? err.message : String(err)) || 'Unknown error'
          setScan({ cwd: forCwd, status: 'error', error: message })
          onFindingsCount?.(forCwd, null)
          toast.error(`Could not map docs: ${message}`)
        },
      )
    },
    [onFindingsCount],
  )

  useEffect(() => {
    if (!active || !cwd) return
    if (requestedCwd.current !== cwd) start(cwd)
  }, [active, cwd, start])

  const refresh = useCallback(() => {
    if (cwd) start(cwd)
  }, [cwd, start])

  return { scan: scan?.cwd === cwd ? scan : null, refresh }
}

/** mdReview's epicIds cap (ipcSchemas projectPagesMdReview) and id shape. */
const MD_REVIEW_MAX_IDS = 50
const EPIC_ID_RE = /^[a-z0-9][a-z0-9-]{0,127}$/

/**
 * Reads `cwd`'s last review record once `active` first holds for it, again whenever the `epicIds`
 * list changes while active, and on `refresh` — never on a timer. `{ ok:false }` shows in the
 * section only; a rejected call also toasts, once per read.
 */
function useMdReview(cwd: string | null | undefined, active: boolean, epicIds: readonly string[]) {
  const [state, setState] = useState<{ cwd: string; review: MdReviewState } | null>(null)
  const requestedCwd = useRef<string | null>(null)
  const latest = useRef(0)
  const idsRef = useRef(epicIds)
  idsRef.current = epicIds
  const idsKey = epicIds.join(',')
  const requestedIds = useRef<string | null>(null)

  const start = useCallback((forCwd: string) => {
    requestedCwd.current = forCwd
    requestedIds.current = idsRef.current.join(',')
    const id = ++latest.current
    setState((prev) => ({
      cwd: forCwd,
      review: {
        status: 'loading',
        result: prev?.cwd === forCwd && prev.review.status !== 'error' ? prev.review.result : null,
      },
    }))
    let pending: Promise<MdReviewResult>
    try {
      pending = window.api.projectPages.mdReview({ cwd: forCwd, epicIds: [...idsRef.current] })
    } catch (err) {
      pending = Promise.reject(err)
    }
    pending.then(
      (res) => {
        if (id !== latest.current) return
        setState({ cwd: forCwd, review: res.ok ? { status: 'ready', result: res } : { status: 'error', error: res.error } })
      },
      (err: unknown) => {
        if (id !== latest.current) return
        const message = (err instanceof Error ? err.message : String(err)) || 'Unknown error'
        setState({ cwd: forCwd, review: { status: 'error', error: message } })
        toast.error(`Could not read the review record: ${message}`)
      },
    )
  }, [])

  useEffect(() => {
    if (!active || !cwd) return
    if (requestedCwd.current !== cwd || requestedIds.current !== idsKey) start(cwd)
  }, [active, cwd, idsKey, start])

  const refresh = useCallback(() => {
    if (cwd) start(cwd)
  }, [cwd, start])

  return { review: state && state.cwd === cwd ? state.review : null, refresh }
}

const PRIMARY_CLASS =
  'inline-flex h-[34px] flex-none items-center gap-[7px] whitespace-nowrap rounded-lg bg-accent px-[15px] text-[13px] font-semibold text-bg-hi cursor-pointer hover:bg-accent-dark disabled:opacity-40 disabled:cursor-not-allowed'

/** Review MD network first, then the other project-home macros in the given order.
 *  Only `surface: 'project-home'` qualifies — a 'project-video' tool belongs to Project Home ▸ Video. */
function toolMacros(macros: readonly Macro[]): Macro[] {
  const tools = macros.filter((m) => m.surface === 'project-home' && !HIDDEN_MACRO_IDS.includes(m.id))
  return [...tools.filter((m) => m.id === REVIEW_MD_NETWORK_ID), ...tools.filter((m) => m.id !== REVIEW_MD_NETWORK_ID)]
}

function ToolRow({ macro, meta, selected, onSelect }: { macro: Macro; meta: string; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      data-testid="project-home-tool"
      data-macro-id={macro.id}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
      className={`flex w-full items-center gap-2.5 rounded-[9px] border px-3 py-2.5 text-left cursor-pointer transition-colors ${
        selected ? 'border-accent bg-bg-hi' : 'border-rule-structural hover:border-fg-faint'
      }`}
    >
      <span className="flex h-7 w-7 flex-none items-center justify-center rounded-[7px] bg-fg text-honey">
        <AlmanacIcon
          name={macro.id === REVIEW_MD_NETWORK_ID ? 'link' : macro.id === COMPETITOR_MATRIX_ID ? 'usage' : 'tool'}
          size={15}
          stroke={1.8}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <span className={`truncate text-[13.5px] font-semibold ${selected ? 'text-fg' : 'text-fg-dim'}`}>{macro.label}</span>
        <span data-testid="project-home-tool-meta" className="truncate font-mono text-[10.5px] text-fg-faint">
          {meta}
        </span>
      </span>
    </button>
  )
}

/** Serif title + mono sub on the left; `children` (controls) bottom-aligned on the right. */
function TitleBar({ title, sub, children }: { title: string; sub: string; children?: ReactNode }) {
  return (
    <div className="flex flex-none flex-wrap items-end gap-4">
      <div className="flex min-w-0 flex-[1_1_220px] flex-col gap-[3px]">
        <h2 data-testid="project-home-tool-title" className="m-0 font-serif text-[22px] font-semibold leading-[1.15] text-fg">
          {title}
        </h2>
        <span data-testid="project-home-tool-sub" className="font-mono text-[11px] text-fg-faint">
          {sub}
        </span>
      </div>
      {children && <div className="flex min-w-0 max-w-full flex-[0_1_auto] flex-wrap items-end gap-2.5">{children}</div>}
    </div>
  )
}

function GenericTool({ macro, launching, onLaunch }: { macro: Macro; launching: string | null; onLaunch: LaunchFn }) {
  // The form stays on screen, so Cancel resets it to the input defaults (remount).
  const [formKey, setFormKey] = useState(0)
  const hasInputs = (macro.inputs?.length ?? 0) > 0
  return (
    <>
      <TitleBar title={macro.label} sub={`${macro.agentName} · ${macro.tag}`}>
        {!hasInputs && (
          <button
            type="button"
            data-testid="project-home-run-tool"
            data-macro-id={macro.id}
            disabled={launching !== null}
            onClick={() => onLaunch(macro)}
            className={PRIMARY_CLASS}
          >
            <AlmanacIcon name="sparkle" size={14} />
            {launching === macro.id ? 'Starting…' : 'Run'}
          </button>
        )}
      </TitleBar>
      {hasInputs && (
        <div className="max-w-[420px] flex-none">
          <MacroInputsForm
            key={formKey}
            macro={macro}
            onCancel={() => setFormKey((k) => k + 1)}
            onSubmit={(values) => onLaunch(macro, undefined, values)}
          />
        </div>
      )}
    </>
  )
}

/** Scan state, counts and the review note, with a small Refresh on the right. */
function ReviewInfo({ cwd, scan, onRefresh }: { cwd?: string | null; scan: MdNetworkScan | null; onRefresh: () => void }) {
  // No scan yet for a cwd means the first one is about to start.
  const loading = scan ? scan.status === 'loading' : !!cwd
  let tone = 'bg-sage-dark'
  let text = REVIEW_NOTE
  if (loading) {
    tone = 'bg-honey animate-pulse'
    text = 'Scanning docs…'
  } else if (scan?.status === 'error') {
    tone = 'bg-accent'
    text = `Could not map docs: ${scan.error}`
  } else if (scan?.status === 'ready') {
    const { docs, links } = scan.result
    const accepted = scan.result.acceptedDuplicates ?? 0
    const findings = `${plural(fixListCount(scan.result), 'finding')}${accepted > 0 ? ` · ${accepted} kept on purpose` : ''}`
    // The census says what the tracked docs are; an older scan without one keeps the bare count.
    const counts = scan.result.census?.counts
    if (counts) {
      const parts = [plural(counts.tracked, 'tracked doc'), `${counts.network} in the network`]
      if (counts.records > 0) parts.push(plural(counts.records, 'record'))
      parts.push(`${counts.unlinked} unlinked`, plural(links, 'link'), findings)
      text = `${parts.join(' · ')}. ${REVIEW_NOTE}`
    } else {
      text = `${plural(docs, 'doc')} · ${plural(links, 'link')} · ${findings}. ${REVIEW_NOTE}`
    }
  }
  return (
    <div
      data-testid="project-home-review-info"
      className="flex flex-none flex-wrap items-center gap-2.5 rounded-[10px] bg-bg-elev px-3.5 py-2.5 text-[12.5px] leading-[1.5] text-fg-dim"
    >
      <span className={`h-[7px] w-[7px] flex-none rounded-full ${tone}`} />
      <span data-testid="project-home-review-info-text" className="min-w-[240px] flex-1">
        {text}
      </span>
      <button
        type="button"
        data-testid="project-home-review-refresh"
        disabled={!cwd || loading}
        onClick={onRefresh}
        className="inline-flex h-[26px] flex-none items-center gap-1.5 rounded-md border border-rule-structural bg-bg-hi px-2.5 text-[11.5px] font-semibold text-fg-dim cursor-pointer hover:border-fg-faint hover:text-fg disabled:opacity-40 disabled:cursor-not-allowed"
      >
        <AlmanacIcon name="reload" size={12} stroke={2} />
        Refresh
      </button>
    </div>
  )
}

/**
 * The explorer inspector for an id that is not a tracked doc (a missing target, an orphan group,
 * a folder) or no selection. MdNetworkExplorer only draws its own default inspector when no
 * renderInspector is given, so this short stand-in covers the ids MdDocPreview cannot.
 */
function ExplorerFallbackInspector({ network, id, select }: { network: MdNetwork; id: string | null; select: (id: string) => void }) {
  if (id === null) {
    return (
      <p data-testid="project-home-review-inspector-hint" className="m-0 text-[12.5px] text-fg-faint">
        Click a doc on the map, or pick one in List, to preview it.
      </p>
    )
  }
  const missing = id.startsWith('missing:') ? id.slice('missing:'.length) : null
  const from = Array.from(
    new Set(network.edges.filter((e) => (missing !== null ? e.broken === true && e.to === missing : e.to === id)).map((e) => e.from)),
  )
  return (
    <div data-testid="project-home-review-inspector-other" className="flex flex-col gap-3">
      <span className="break-all font-mono text-[12.5px] font-semibold text-fg">{missing ?? id}</span>
      <span className="font-mono text-[10.5px] tracking-[.1em] text-fg-faint">LINKED FROM · {from.length}</span>
      {from.map((f) => (
        <button
          key={f}
          type="button"
          onClick={() => select(f)}
          className="cursor-pointer break-all text-left font-mono text-[11.5px] text-accent-dark hover:underline"
        >
          {f}
        </button>
      ))}
    </div>
  )
}

/** Reports the explorer's selected id (seen by renderInspector) so the List view can mark it. */
function SelectionSync({ id, onChange }: { id: string | null; onChange: (id: string | null) => void }) {
  useEffect(() => {
    onChange(id)
  }, [id, onChange])
  return null
}

function ReviewTool({
  macro,
  fixMacro,
  fixing,
  cwd,
  scan,
  onRefresh,
  launching,
  onLaunch,
  review,
  reviewSessions,
  runs,
  onOpenSession,
}: {
  macro: Macro
  /** The live `builtin-fix-md-network` macro; undefined when the library has none. */
  fixMacro: Macro | undefined
  /** Finding id → the open session already fixing it. */
  fixing: ReadonlyMap<string, string>
  cwd?: string | null
  scan: MdNetworkScan | null
  onRefresh: () => void
  launching: string | null
  onLaunch: LaunchFn
  review: MdReviewState | null
  /** This project's Review MD network sessions, for the validation record. */
  reviewSessions: readonly ReviewSessionLike[]
  /** The same sessions with their derived status, newest first — the review line's count and Open run. */
  runs: readonly ReviewRunRow[]
  onOpenSession?: (epicId: string) => void
}) {
  const [scopePick, setScopePick] = useState<string | null>(null)
  const [modePick, setModePick] = useState<string | null>(null)
  const [explore, setExplore] = useState<{ open: boolean; id: string | null }>({ open: false, id: null })
  // The explorer's live selection, for the List view's selected row.
  const [explorerSel, setExplorerSel] = useState<string | null>(null)
  // The last good map stays up (and keeps feeding Scope) while a refresh runs.
  const network = scan && scan.status !== 'error' ? scan.result : null
  const scopes = network?.scopes ?? NO_SCOPES
  const scopeInput = macro.inputs?.find((i) => i.name === 'scope')
  const modeInput = macro.inputs?.find((i) => i.name === 'mode')
  const scopeOptions = Array.from(new Set([scopeInput?.default ?? '', ...scopes].filter((s) => s !== '')))
  const modeOptions = modeInput?.options ?? []
  const modeDefault =
    modeInput?.default !== undefined && modeOptions.includes(modeInput.default) ? modeInput.default : (modeOptions[0] ?? '')
  // A pick that left the options (scopes refreshed, macro reseeded) falls back to the default.
  const scope = scopePick !== null && scopeOptions.includes(scopePick) ? scopePick : (scopeOptions[0] ?? '')
  const mode = modePick !== null && modeOptions.includes(modePick) ? modePick : modeDefault
  const scopeLabel = scopeInput?.label ?? 'Scope'
  const modeLabel = modeInput?.label ?? 'Mode'
  const reviewResult = review && review.status !== 'error' ? review.result : null
  const validationPath = useMemo(
    () => (reviewResult ? pickValidationPath(reviewResult.record, reviewResult.validation, reviewSessions) : null),
    [reviewResult, reviewSessions],
  )
  const notes = useMdFixNotes((s) => (cwd ? s.notes[cwd] : undefined)) ?? NO_NOTES
  const setNote = useMdFixNotes((s) => s.setNote)
  const onFix = async (rows: MdFixRow[]) => {
    if (!fixMacro) return
    const { text, included, leftOut } = composeFixRequest(rows, notes)
    const sent: Record<string, string> = {}
    for (const { id } of included) if (notes[id] !== undefined) sent[id] = notes[id]
    let started = false
    try {
      started = (await onLaunch(fixMacro, text)) === true
    } catch {
      // Not started; useMacroLaunch already toasts its own failures.
    }
    if (!started) return
    // A start navigates away and unmounts this pane: only the store and the toast from here on.
    if (cwd) useMdFixNotes.getState().clearSent(cwd, sent)
    if (leftOut.length > 0) {
      toast.info(`This request holds ${included.length} of ${rows.length} findings. Press Fix all again for the rest.`)
    }
  }
  const actions: MdFixActions = {
    onFix: (rows) => void onFix(rows),
    notes,
    onNote: (id, text) => {
      if (cwd) setNote(cwd, id, text)
    },
    fixing,
    onOpenSession,
    busy: launching !== null,
    unavailable: fixMacro ? undefined : FIX_MACRO_MISSING,
  }
  const closeExplorer = () => {
    setExplore({ open: false, id: null })
    setExplorerSel(null)
  }

  return (
    <>
      <TitleBar
        title={macro.label}
        sub={`built-in macro · ${macro.agentName}${network ? ` · ${plural(fixListCount(network), 'finding')}` : ''}`}
      >
        <div className="flex min-w-0 max-w-full flex-col gap-[5px]">
          <span className="text-[11.5px] font-semibold text-fg-dim">{scopeLabel}</span>
          <select
            data-testid="project-home-review-scope"
            aria-label={scopeLabel}
            value={scope}
            onChange={(e) => setScopePick(e.target.value)}
            className="h-[34px] max-w-full rounded-lg border border-rule-structural bg-bg-hi px-2.5 text-[12.5px] text-fg cursor-pointer"
          >
            {scopeOptions.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </div>
        {modeOptions.length > 0 && (
          <div className="flex flex-col gap-[5px]">
            <span className="text-[11.5px] font-semibold text-fg-dim">{modeLabel}</span>
            <div role="group" aria-label={modeLabel} className="flex gap-0.5 rounded-[9px] bg-rule-inner p-[3px]">
              {modeOptions.map((o) => (
                <button
                  key={o}
                  type="button"
                  data-testid="project-home-review-mode"
                  data-mode={o}
                  aria-pressed={o === mode}
                  onClick={() => setModePick(o)}
                  className={`h-7 whitespace-nowrap rounded-[7px] px-3 text-[12.5px] cursor-pointer ${
                    o === mode ? 'bg-bg-hi font-semibold text-fg shadow-sm' : 'font-medium text-fg-faint hover:text-fg'
                  }`}
                >
                  {o}
                </button>
              ))}
            </div>
          </div>
        )}
        <button
          type="button"
          data-testid="project-home-run-review"
          disabled={launching !== null}
          onClick={() => onLaunch(macro, undefined, { scope, mode })}
          className={PRIMARY_CLASS}
        >
          <AlmanacIcon name="sparkle" size={14} />
          {launching === macro.id ? 'Starting…' : 'Run review'}
        </button>
      </TitleBar>
      <p data-testid="project-home-review-description" className="m-0 max-w-[72ch] flex-none text-[13.5px] leading-[1.55] text-fg-dim">
        {REVIEW_DESCRIPTION}
      </p>
      <ReviewInfo cwd={cwd} scan={scan} onRefresh={onRefresh} />
      <MdLastReview
        state={review}
        validationPath={validationPath}
        macro={macro}
        scope={scope}
        launching={launching}
        onLaunch={onLaunch}
        onOpen={(path) => setExplore({ open: true, id: path })}
        canOpen={!!network}
        runCount={runs.length}
        newestRunId={runs[0]?.epic.id ?? null}
        onOpenRun={onOpenSession}
      />
      {network && <MdNetworkCards cwd={cwd} network={network} onExplore={(id) => setExplore({ open: true, id })} actions={actions} />}
      {network && explore.open && (
        <MdNetworkExplorer
          network={network}
          cwd={cwd}
          initialPath={explore.id}
          onClose={closeExplorer}
          renderInspector={(id, select) => (
            <>
              <SelectionSync id={id} onChange={setExplorerSel} />
              {id !== null && network.census?.docs.some((d) => d.path === id) ? (
                <MdDocPreview
                  cwd={cwd}
                  path={id}
                  network={network}
                  onNavigate={select}
                />
              ) : (
                <ExplorerFallbackInspector network={network} id={id} select={select} />
              )}
            </>
          )}
          renderDocs={
            network.census
              ? (select) => (
                  <MdDocTable
                    census={network.census}
                    selectedPath={explorerSel}
                    onSelect={select}
                  />
                )
              : undefined
          }
        />
      )}
    </>
  )
}

export interface ReviewRunRow {
  epic: PromptSession
  status: ReviewRunStatus
}

/** Local YYYY-MM-DD of an ISO timestamp; the raw string when it does not parse. */
function runDate(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : localDate(d)
}

/** Mounted only while open, so personas are read on demand — the Sessions hot-key editor's agent source. */
function AddTool({ cwd, onClose }: { cwd: string; onClose: () => void }) {
  const agents = useAgentPersonas()
  return (
    <>
      <TitleBar title="Add a tool" sub="new macro" />
      <div data-testid="project-home-add-tool-editor" className="max-w-[460px] flex-none">
        <MacroEditor cwd={cwd} agents={agents} defaultSurface="project-home" onClose={onClose} />
      </div>
    </>
  )
}

export function ToolsPane({
  cwd,
  macros,
  launching,
  onLaunch,
  onFindingsCount,
  jobStatus,
  onOpenSession,
}: {
  cwd?: string | null
  /** This project's `surface: 'project-home'` macros (ProjectHome's `macrosForProject`). */
  macros: readonly Macro[]
  launching: string | null
  onLaunch: LaunchFn
  /** Each finished link-map scan's findings count (null when it failed), for the Tools key button. */
  onFindingsCount?: FindingsCountFn
  /** ProjectHome's latest job per macro id (useMacroJobStatus). */
  jobStatus?: Record<string, MacroJobStatus>
  onOpenSession?: (epicId: string) => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const editing = adding && !!cwd
  const tools = toolMacros(macros)
  const fixMacro = macros.find((m) => m.id === FIX_MD_NETWORK_MACRO_ID)
  // First row by default; a pick survives list refreshes while its macro is still listed.
  const selected = editing ? null : (tools.find((m) => m.id === selectedId) ?? tools[0] ?? null)
  const reviewActive = selected?.id === REVIEW_MD_NETWORK_ID
  const { scan, refresh } = useMdNetworkScan(cwd, reviewActive, onFindingsCount)
  // One stable selector; the per-cwd filter is memoized (never a fresh array from a selector).
  const sessions = usePromptSessions((s) => s.sessions)
  const events = usePromptSessions((s) => s.events)
  const chats = useChat((s) => s.chats)
  const jobs = useScheduleState((s) => s.snapshot?.jobs) ?? EMPTY_JOBS
  const prds = useScheduledPrds(cwd)
  const reviewSessions = useMemo(() => reviewRuns(sessions, cwd), [sessions, cwd])
  const fixing = useMemo(() => fixingSessions(sessions, cwd), [sessions, cwd])
  const reviewEpicIds = useMemo(
    () => reviewSessions.map((s) => s.id).filter((id) => EPIC_ID_RE.test(id)).slice(0, MD_REVIEW_MAX_IDS),
    [reviewSessions],
  )
  const { review, refresh: refreshReview } = useMdReview(cwd, reviewActive, reviewEpicIds)
  const refreshAll = useCallback(() => {
    refresh()
    refreshReview()
  }, [refresh, refreshReview])
  const validation = review && review.status !== 'error' ? (review.result?.validation ?? null) : null
  const runs = useMemo<ReviewRunRow[]>(() => {
    const snapshots = { sessions, chats, jobs, prds, events }
    return reviewSessions.map((epic) => ({ epic, status: reviewRunStatus(epic.id, snapshots, validation?.[epic.id]) }))
  }, [reviewSessions, sessions, chats, jobs, prds, events, validation])
  const network = scan && scan.status !== 'error' ? scan.result : null
  const rowMeta = (m: Macro) => {
    if (m.id !== REVIEW_MD_NETWORK_ID) return m.agentName
    const base = network ? plural(fixListCount(network), 'finding') : m.agentName
    const last = runs[0]
    return last ? `${base} · last run ${runDate(last.epic.createdAt)} · ${last.status}` : base
  }

  let content: ReactNode
  if (editing) content = <AddTool cwd={cwd} onClose={() => setAdding(false)} />
  else if (!selected)
    content = (
      <p data-testid="project-home-tools-empty" className="m-0 text-xs text-fg-faint">
        No tools yet.
      </p>
    )
  else if (selected.id === REVIEW_MD_NETWORK_ID)
    content = (
      <ReviewTool
        key={selected.id}
        macro={selected}
        fixMacro={fixMacro}
        fixing={fixing}
        cwd={cwd}
        scan={scan}
        onRefresh={refreshAll}
        launching={launching}
        onLaunch={onLaunch}
        review={review}
        reviewSessions={reviewSessions}
        runs={runs}
        onOpenSession={onOpenSession}
      />
    )
  else if (selected.id === COMPETITOR_MATRIX_ID)
    content = (
      <CompetitorMatrixView
        key={selected.id}
        cwd={cwd}
        macro={selected}
        onLaunch={onLaunch}
        launching={launching}
        jobStatus={jobStatus?.[COMPETITOR_MATRIX_ID]}
        onOpenSession={onOpenSession}
      />
    )
  else content = <GenericTool key={selected.id} macro={selected} launching={launching} onLaunch={onLaunch} />

  return (
    <div
      data-testid="project-home-tools"
      className="grid min-h-0 flex-1 gap-[20px]"
      style={{ gridTemplateColumns: '252px minmax(0,1fr)', gridTemplateRows: 'minmax(0,1fr)' }}
    >
      <div className="flex min-h-0 flex-col gap-3">
        <button
          type="button"
          data-testid="project-home-add-tool"
          disabled={!cwd}
          onClick={() => setAdding(true)}
          className="flex h-[38px] w-full flex-none items-center justify-center gap-2 rounded-lg border border-rule-structural bg-bg-hi text-[13px] font-semibold text-fg cursor-pointer hover:border-fg-faint disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <AlmanacIcon name="plus" size={14} stroke={2} />
          Add a tool
        </button>
        <div
          data-testid="project-home-tools-header"
          className="flex flex-none items-baseline justify-between px-0.5 pt-0.5 font-mono text-[10.5px] text-fg-faint"
        >
          <span className="tracking-[.1em]">TOOLS</span>
          <span data-testid="project-home-tools-count">{tools.length}</span>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-auto p-px">
          <ul aria-label="Tools" className="m-0 flex list-none flex-col gap-1.5 p-0">
            {tools.map((m) => (
              <li key={m.id}>
                <ToolRow
                  macro={m}
                  meta={rowMeta(m)}
                  selected={m.id === selected?.id}
                  onSelect={() => {
                    setSelectedId(m.id)
                    setAdding(false)
                  }}
                />
              </li>
            ))}
          </ul>
          <p data-testid="project-home-tools-footnote" className="m-0 px-1 pt-2 text-[11.5px] leading-[1.45] text-fg-faint">
            Every Project Home tool shows up here in every project. What it generates stays with each project.
          </p>
        </div>
      </div>
      <div
        data-testid="project-home-tool-content"
        data-macro-id={selected?.id}
        className="flex min-h-0 min-w-0 flex-col gap-3.5 overflow-auto pr-0.5"
      >
        {content}
      </div>
    </div>
  )
}
