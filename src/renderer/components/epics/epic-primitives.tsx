/**
 * Shared presentational primitives for the Epics workspace redesign.
 * Follows the sched-primitives.tsx pattern (components/tabs/scheduler/
 * sched-primitives.tsx) — single source of truth for status/kind styling,
 * consumed by EpicQueue (left pane) and the detail pane PRDs sibling.
 */
import { useState } from 'react'
import type { PromptSession } from '../../state/promptSessions'
import { toAimSections } from '../../lib/epicIntake'
import { agentCliLabel } from '../../lib/agentCliCatalog'
import type { ContextLevel, EpicDisplayStatus } from '../../lib/epicDerive'
import { inboundFeedbackOrigin, type InboundFeedbackOrigin, type inboundSeriesSiblings } from '../../lib/epicOrigin'

// ─── EpicStatusChip ──────────────────────────────────────────────────────────
const STATUS_TONE: Record<EpicDisplayStatus, { bg: string; text: string; dot: string; ring?: boolean; label: string }> = {
  running:   { bg: 'bg-accent/15',      text: 'text-accent',      dot: 'bg-accent',      label: 'running' },
  needs:     { bg: 'bg-delta-bad/15',   text: 'text-delta-bad',   dot: 'bg-delta-bad',   label: 'needs you' },
  // PRD 987 — a PRD in this Epic claimed success and this Epic's OWN
  // validation pass caught it not delivering. Ranked above 'failed' in
  // epicDerive.ts's epicDisplayStatus precedence (see that function's doc
  // comment for the rationale) — reuses 'failed'-style red since it's the
  // same "broken, must act" severity, with its own dot/label so it's never
  // confused with an honestly-failed job.
  refuted:   { bg: 'bg-accent/15',      text: 'text-accent',      dot: 'bg-accent',      label: 'refuted — claimed done, not delivered' },
  // A PRD in this Epic came back broken — must be re-scoped or re-queued.
  failed:    { bg: 'bg-accent/15',      text: 'text-accent',      dot: 'bg-accent',      label: 'failed' },
  // A PRD in this Epic is parked (needs_review) while the scheduler
  // self-heals it — not a question, nothing for the human to answer. 'needs'
  // ('needs you', an open chat question) stays the only question state.
  attention: { bg: 'bg-butter/25',      text: 'text-fg-dim',      dot: 'bg-butter',      label: 'being fixed' },
  // Mock (epics-mock.jsx E_STATUS): queued is a FILLED tan pill (#ece0c6) —
  // only active (resting) is the outline variant. Dot is solid muteband (tan),
  // distinct from active's fg-faint grey — in compact rows (dot only, no label text)
  // those two states would otherwise render as the identical dot color,
  // making a run genuinely queued behind the session-slot pool look
  // indistinguishable from an Epic that never started anything.
  queued:    { bg: 'bg-muteband/60',    text: 'text-fg-dim',      dot: 'bg-muteband',    label: 'queued' },
  // Started and alive, with nothing in flight this instant. The Epic's real
  // persisted status — not a placeholder for "never started" (that is
  // 'proposed'). Outline variant, muted, since it is the resting state.
  active:    { bg: 'transparent',       text: 'text-fg-faint',    dot: 'bg-fg-faint',    label: 'active', ring: true },
  // Filed by automation, waiting on a human to approve before it spends
  // anything — the state that replaced the feedback-folder inbox.
  proposed:  { bg: 'bg-butter/25',      text: 'text-fg-dim',      dot: 'bg-butter',      label: 'proposed', ring: true },
  completed: { bg: 'bg-sage/20',        text: 'text-sage',        dot: 'bg-sage',        label: 'completed' },
}

export function epicStatusDotClass(status: EpicDisplayStatus): string {
  return STATUS_TONE[status].dot
}

export function epicStatusLabel(status: EpicDisplayStatus): string {
  return STATUS_TONE[status].label
}

export function EpicStatusChip({
  status,
  small,
  detail,
}: {
  status: EpicDisplayStatus
  small?: boolean
  /** Optional longer explanation (e.g. "waiting on a session slot") — shown as
   *  a hover tooltip and appended to the aria-label so a queued-but-not-yet-
   *  running Epic reads as more than just "queued". */
  detail?: string
}) {
  const tone = STATUS_TONE[status]
  return (
    <span
      role="status"
      title={small ? (detail ? `${tone.label} — ${detail}` : tone.label) : detail}
      aria-label={detail ? `Status: ${tone.label} — ${detail}` : `Status: ${tone.label}`}
      className={`inline-flex items-center gap-1.5 rounded-full font-semibold tracking-wide whitespace-nowrap ${
        small ? 'min-w-0 max-w-full px-2 py-0.5 text-[10.5px]' : 'shrink-0 px-2.5 py-1 text-xs'
      } ${tone.bg} ${tone.text}${tone.ring ? ' ring-1 ring-inset ring-line' : ''}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${tone.dot}`} aria-hidden="true" />
      {small ? <span className="truncate">{tone.label}</span> : tone.label}
    </span>
  )
}

// ─── EpicKindTag ─────────────────────────────────────────────────────────────
const KIND_TONE: Record<NonNullable<PromptSession['tag']>, { text: string; ring: string; label: string }> = {
  feature:    { text: 'text-sage',       ring: 'ring-sage/40',       label: 'FEATURE' },
  bug:        { text: 'text-accent-dark', ring: 'ring-accent-dark/40', label: 'BUG' },
  discussion: { text: 'text-fg-faint',   ring: 'ring-fg-faint/40',   label: 'DISCUSSION' },
  build:      { text: 'text-hive-teal',  ring: 'ring-hive-teal/40',  label: 'BUILD' },
  'project-home-builder': { text: 'text-honey-dark', ring: 'ring-honey/40', label: 'PROJECT HOME BUILDER' },
  art: { text: 'text-honey-dark', ring: 'ring-honey/40', label: '3D ART' },
  portfolio: { text: 'text-fg-dim', ring: 'ring-butter/40', label: 'PORTFOLIO' },
}

const KIND_DOT: Record<NonNullable<PromptSession['tag']>, string> = {
  feature: 'bg-sage',
  bug: 'bg-accent-dark',
  discussion: 'bg-fg-faint',
  build: 'bg-hive-teal',
  'project-home-builder': 'bg-honey',
  art: 'bg-butter',
  portfolio: 'bg-butter',
}

/** Tone per context level: `text` for a readout, `bg` for a solid gauge. */
export const CONTEXT_TONE: Record<ContextLevel, { text: string; bg: string }> = {
  good:    { text: 'text-sage-dark',  bg: 'bg-sage' },
  caution: { text: 'text-honey-dark', bg: 'bg-butter' },
  high:    { text: 'text-delta-bad',  bg: 'bg-delta-bad' },
}

/** Solid dot color for a kind, e.g. the tag-grouped Epic queue section header. */
export function epicKindDotClass(kind: NonNullable<PromptSession['tag']>): string {
  return KIND_DOT[kind]
}

/** Title-case kind label, e.g. the tag-grouped Epic queue section header. */
export function epicKindLabel(kind: NonNullable<PromptSession['tag']>): string {
  return KIND_TONE[kind].label.charAt(0) + KIND_TONE[kind].label.slice(1).toLowerCase()
}

export function EpicKindTag({ kind, small }: { kind: PromptSession['tag']; small?: boolean }) {
  if (!kind) return null
  const tone = KIND_TONE[kind]
  return (
    <span
      title={small ? tone.label : undefined}
      className={`inline-flex items-center font-mono font-semibold uppercase tracking-wide rounded ring-1 ring-inset whitespace-nowrap ${
        small ? 'min-w-0 max-w-full px-1.5 py-0.5 text-[9.5px]' : 'px-[7px] py-[3px] text-[10.5px]'
      } ${tone.text} ${tone.ring}`}
    >
      {small ? <span className="truncate">{tone.label}</span> : tone.label}
    </span>
  )
}

/**
 * Which non-Claude agent CLI runs this Epic (PromptSession.agentCli). Renders
 * nothing for a Claude Code Epic (absent or 'claude'). `model` is the Epic's
 * agentCliModel, shown as "<label> · <model>" when set. Neutral chip tones
 * shared with the other header chips — no new colors.
 */
export function EpicAgentCliChip({ cli, model, small }: { cli?: string; model?: string; small?: boolean }) {
  const label = agentCliLabel(cli)
  if (!label) return null
  const text = model ? `${label} · ${model}` : label
  return (
    <span
      title={`Agent CLI: ${text}`}
      data-testid="epic-agent-cli-chip"
      className={`inline-flex items-center font-mono font-semibold tracking-wide rounded ring-1 ring-inset whitespace-nowrap max-w-[14rem] truncate ${
        small ? 'px-1.5 py-0.5 text-[9.5px]' : 'px-[7px] py-[3px] text-[10.5px]'
      } text-fg-dim ring-line`}
    >
      {text}
    </span>
  )
}

// Fixed-size icon-only chip used by compact Sessions rows.
const ICON_CHIP = 'inline-flex items-center justify-center shrink-0 w-[18px] h-[16px] rounded ring-1 ring-inset font-mono text-[10px] leading-none'

/**
 * "Proposed by another project" chip. Rendered next to EpicKindTag on any
 * Epic that arrived through the cross-project feedback conduit
 * (src/main/lib/feedback-remote/crossProjectFeedback.cjs), so the human deciding whether to
 * press Approve & start can see the claim came from an agent that has never
 * read this codebase. Returns null for every locally-created Epic, so callers
 * render it unconditionally on `inboundFeedbackOrigin(epic)`.
 */
export function EpicInboundTag({ origin, small, iconOnly }: { origin: InboundFeedbackOrigin | null; small?: boolean; iconOnly?: boolean }) {
  if (!origin) return null
  if (iconOnly) {
    return (
      <span title={origin.title} aria-label={origin.label} data-testid="epic-inbound-tag" className={`${ICON_CHIP} text-honey-dark ring-amber-400/40`}>
        <span aria-hidden="true">↘</span>
      </span>
    )
  }
  return (
    <span
      title={origin.title}
      data-testid="epic-inbound-tag"
      className={`inline-flex items-center gap-1 font-mono font-semibold uppercase tracking-wide rounded ring-1 ring-inset whitespace-nowrap min-w-[3.25rem] shrink-[999] max-w-[10rem] ${
        small ? 'px-1.5 py-0.5 text-[9.5px]' : 'px-[7px] py-[3px] text-[10.5px]'
      } text-honey-dark ring-amber-400/40`}
    >
      <span aria-hidden="true">↘</span>
      <span className="truncate">{origin.label}</span>
    </span>
  )
}

/** "Started by script" label + tooltip for an Epic a script pressed (source.startedBy); null for a human-pressed Epic. */
export function scriptStartedByLabel(epic: PromptSession): { label: string; title: string } | null {
  const sb = epic.source?.startedBy
  if (!sb || sb.kind !== 'script') return null
  const pipeline = sb.caller?.pipeline
  const label = pipeline ? `Started by script: ${pipeline}` : 'Started by script'
  const parts = [label, `route: ${sb.route}`]
  if (sb.caller?.runId) parts.push(`runId: ${sb.caller.runId}`)
  if (sb.fromEpicId) parts.push(`asking Epic: ${sb.fromEpicId}`)
  return { label, title: parts.join('\n') }
}

export function EpicStartedByTag({ epic, small, iconOnly }: { epic: PromptSession; small?: boolean; iconOnly?: boolean }) {
  const info = scriptStartedByLabel(epic)
  if (!info) return null
  if (iconOnly) {
    return (
      <span title={info.title} aria-label={info.label} data-testid="epic-started-by" className={`${ICON_CHIP} text-sky-700 ring-sky-400/40`}>
        <span aria-hidden="true">⚙</span>
      </span>
    )
  }
  return (
    <span
      title={info.title}
      data-testid="epic-started-by"
      className={`inline-flex items-center gap-1 font-mono font-semibold tracking-wide rounded ring-1 ring-inset whitespace-nowrap min-w-[3.25rem] shrink-[999] max-w-[16rem] ${
        small ? 'px-1.5 py-0.5 text-[9.5px]' : 'px-[7px] py-[3px] text-[10.5px]'
      } text-sky-700 ring-sky-400/40`}
    >
      <span className="truncate">{info.label}</span>
    </span>
  )
}

// ─── InboundProposalCard ─────────────────────────────────────────────────────
const PROPOSAL_HEADING = 'font-mono text-[10.5px] font-semibold uppercase tracking-wide text-fg-dim'
const PROPOSAL_BODY = 'text-[12.5px] leading-relaxed text-fg-dim'

/**
 * Full proposal for an Epic that arrived through the cross-project feedback
 * conduit: who sent it, why, the plan, acceptance criteria, out-of-scope and
 * series position — so the human decides on Approve & start from the whole
 * report, not the one-line title. Legacy Epics (no structured proposal) fall
 * back to the goal-section / openingPrompt report text. Pure presentational:
 * the caller passes `siblings` (inboundSeriesSiblings), no store reads.
 */
export function InboundProposalCard({
  epic,
  siblings,
}: {
  epic: PromptSession
  siblings: ReturnType<typeof inboundSeriesSiblings>
}) {
  const [openPlan, setOpenPlan] = useState(false)
  const [openQuote, setOpenQuote] = useState(false)
  const [openReport, setOpenReport] = useState(false)
  const origin = inboundFeedbackOrigin(epic)
  if (!origin) return null
  const proposal = origin.proposal
  const from = (
    <div data-testid="inbound-proposal-from" className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className={PROPOSAL_HEADING}>From</span>
      <span title={origin.fromCwd} className="font-mono text-[12px] font-semibold text-honey-dark">
        ↘ {origin.label}
      </span>
    </div>
  )
  const rootCls = 'mb-3 max-w-[760px] space-y-2.5 rounded-md border border-line bg-bg-hi px-3.5 py-3'

  if (!proposal) {
    const goal = toAimSections(epic.sections).find((s) => s.part === 'goal')?.text
    const report = goal || epic.openingPrompt || epic.goalText
    return (
      <section data-testid="inbound-proposal-card" className={rootCls}>
        {from}
        <div
          data-testid="inbound-proposal-report"
          className="max-h-[50vh] overflow-y-auto whitespace-pre-wrap text-[12px] leading-relaxed text-fg-dim"
        >
          {report}
        </div>
      </section>
    )
  }

  const section = (testid: string, heading: string, body: React.ReactNode) => (
    <div data-testid={testid}>
      <div className={`mb-1 ${PROPOSAL_HEADING}`}>{heading}</div>
      {body}
    </div>
  )
  const toggle = (
    testid: string,
    heading: string,
    open: boolean,
    setOpen: (v: boolean) => void,
    body: React.ReactNode,
  ) => (
    <div data-testid={testid}>
      <button
        type="button"
        data-testid={`${testid}-toggle`}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={`mb-1 ${PROPOSAL_HEADING} hover:text-fg`}
      >
        {open ? '▾' : '▸'} {heading}
      </button>
      {open ? <div data-testid={`${testid}-body`}>{body}</div> : null}
    </div>
  )
  const fullReport =
    toAimSections(epic.sections).find((s) => s.part === 'goal')?.text || epic.openingPrompt || epic.goalText
  return (
    <section data-testid="inbound-proposal-card" className={rootCls}>
      {from}
      {origin.seriesLabel ? (
        <span
          data-testid="inbound-proposal-series"
          className="inline-flex items-center rounded ring-1 ring-inset ring-amber-400/40 px-[7px] py-[3px] font-mono text-[10.5px] font-semibold uppercase tracking-wide text-honey-dark"
        >
          {origin.seriesLabel}
        </span>
      ) : null}
      {siblings.length > 1 ? (
        <ul data-testid="inbound-proposal-siblings" className="space-y-0.5 text-[12px] text-fg-faint">
          {siblings.map((sib) => (
            <li
              key={sib.id}
              aria-current={sib.id === epic.id ? 'true' : undefined}
              className={sib.id === epic.id ? 'font-semibold text-fg-dim' : undefined}
            >
              {`${sib.index}/${proposal.series?.total ?? siblings.length} ${sib.goalText} ${sib.status}`}
              {sib.id === epic.id ? ' ← this' : ''}
            </li>
          ))}
        </ul>
      ) : null}
      {proposal.ask ? (
        <div className="space-y-2.5">
          {section('inbound-proposal-ask', 'What they ask', <p className="text-[14px] font-semibold leading-snug text-fg">{proposal.ask}</p>)}
          {section('inbound-proposal-why', 'Why', <p className={PROPOSAL_BODY}>{proposal.motivation}</p>)}
          {proposal.where.length > 0
            ? section(
                'inbound-proposal-where',
                'Where',
                <ul className={`list-disc space-y-0.5 pl-5 font-mono ${PROPOSAL_BODY}`}>
                  {proposal.where.map((w, i) => <li key={i}>{w}</li>)}
                </ul>,
              )
            : null}
          {section(
            'inbound-proposal-criteria',
            'Done when',
            <ul className={`list-disc space-y-0.5 pl-5 ${PROPOSAL_BODY}`}>
              {proposal.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}
            </ul>,
          )}
          {proposal.outOfScope.length > 0
            ? section(
                'inbound-proposal-out-of-scope',
                'Not asking',
                <ul className={`list-disc space-y-0.5 pl-5 ${PROPOSAL_BODY}`}>
                  {proposal.outOfScope.map((o, i) => <li key={i}>{o}</li>)}
                </ul>,
              )
            : null}
          {proposal.plan.length > 0
            ? toggle('inbound-proposal-plan', 'Proposed plan', openPlan, setOpenPlan,
                <ol className={`list-decimal space-y-0.5 pl-5 ${PROPOSAL_BODY}`}>
                  {proposal.plan.map((step, i) => <li key={i}>{step}</li>)}
                </ol>)
            : null}
          {proposal.ownerQuote
            ? toggle('inbound-proposal-owner-quote', "Owner's words", openQuote, setOpenQuote,
                <blockquote className={`border-l-2 border-line pl-2 italic ${PROPOSAL_BODY}`}>{proposal.ownerQuote}</blockquote>)
            : null}
          {toggle('inbound-proposal-report', 'Full report', openReport, setOpenReport,
            <div className="whitespace-pre-wrap text-[12px] leading-relaxed text-fg-dim">{fullReport}</div>)}
        </div>
      ) : (
      <div className="max-h-[50vh] space-y-2.5 overflow-y-auto">
        {section('inbound-proposal-why', 'Why', <p className={PROPOSAL_BODY}>{proposal.motivation}</p>)}
        {proposal.plan.length > 0
          ? section(
              'inbound-proposal-plan',
              'Proposed plan',
              <ol className={`list-decimal space-y-0.5 pl-5 ${PROPOSAL_BODY}`}>
                {proposal.plan.map((step, i) => <li key={i}>{step}</li>)}
              </ol>,
            )
          : null}
        {section(
          'inbound-proposal-criteria',
          'Acceptance criteria',
          <ul className={`list-disc space-y-0.5 pl-5 ${PROPOSAL_BODY}`}>
            {proposal.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}
          </ul>,
        )}
        {proposal.outOfScope.length > 0
          ? section(
              'inbound-proposal-out-of-scope',
              'Out of scope',
              <ul className={`list-disc space-y-0.5 pl-5 ${PROPOSAL_BODY}`}>
                {proposal.outOfScope.map((o, i) => <li key={i}>{o}</li>)}
              </ul>,
            )
          : null}
      </div>
      )}
    </section>
  )
}

// ─── EpicWorktreeChip ────────────────────────────────────────────────────────
/**
 * Isolation-state readout for the per-Epic `git worktree` checkpoint (PRDs
 * 1032-1034) — mirrors EpicStatusChip's dot+pill shape rather than
 * inventing new CSS. Reads only the Epic's real `worktree` field: no
 * "N ahead of main" count is shown, since that would need a new IPC call
 * (`worktree` only carries dir/branch/baseCwd/status/conflictReason) and
 * this app's own convention is real data only, never a fabricated number.
 */
export const WORKTREE_TONE: Record<
  NonNullable<PromptSession['worktree']>['status'],
  { bg: string; text: string; dot: string; label: string }
> = {
  active: { bg: 'transparent', text: 'text-fg-faint', dot: 'bg-fg-faint', label: 'isolated' },
  needs_merge_resolution: { bg: 'bg-delta-bad/15', text: 'text-delta-bad', dot: 'bg-delta-bad', label: 'merge conflict' },
  merged: { bg: 'bg-sage/20', text: 'text-sage', dot: 'bg-sage', label: 'merged' },
  disabled: { bg: 'bg-muteband/60', text: 'text-fg-dim', dot: 'bg-muteband', label: 'isolation disabled' },
}

export function EpicWorktreeChip({ worktree, small }: { worktree: PromptSession['worktree']; small?: boolean }) {
  const sizeClass = small ? 'px-2 py-0.5 text-[10.5px]' : 'px-2.5 py-1 text-xs'
  if (!worktree) {
    return (
      <span
        title="This session runs directly in the project's shared working tree — no isolated git worktree."
        data-testid="epic-worktree-chip"
        className={`inline-flex items-center gap-1.5 shrink-0 rounded-full font-semibold tracking-wide whitespace-nowrap ring-1 ring-inset ring-line text-fg-faint ${sizeClass}`}
      >
        shared tree
      </span>
    )
  }
  const tone = WORKTREE_TONE[worktree.status]
  const label = worktree.status === 'active' ? (small ? 'isolated' : `isolated · ${worktree.branch}`) : tone.label
  // Branch/dir is only still meaningful while the checkout is live (active or
  // conflicted, never deleted); a merged/disabled worktree's dir is already
  // torn down (cleanupEpicWorktree), so showing it would be stale.
  const title =
    worktree.status === 'needs_merge_resolution' && worktree.conflictReason
      ? worktree.conflictReason
      : worktree.status === 'active' || worktree.status === 'needs_merge_resolution'
        ? `${worktree.branch} · ${worktree.dir}`
        : tone.label
  return (
    <span
      title={title}
      data-testid="epic-worktree-chip"
      className={`inline-flex items-center gap-1.5 shrink-0 rounded-full font-semibold tracking-wide whitespace-nowrap ${sizeClass} ${tone.bg} ${tone.text}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${tone.dot}`} aria-hidden="true" />
      {label}
    </span>
  )
}

