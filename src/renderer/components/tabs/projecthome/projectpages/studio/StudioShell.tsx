/**
 * The Project Home studio frame: a full-page, stage-by-stage workspace that fills the Project Home
 * tab (Videos today; Pages adopts it later with Outline as its counterpart of Script).
 *
 *   header  — back to the library, the studio's title + sub, and a state pill
 *   stepper — the stages in order; any stage can be revisited (no forward lock — the content of a
 *             stage says what it still needs). A stage reads done / current / needs you / stale /
 *             waiting. `trailing` stages (Library) sit apart on the right.
 *   body    — the current stage (its own scroller) beside an optional summary rail
 *   footer  — the stage's status line and its actions; one primary action per stage
 *
 * Generic over the stage id. It owns no state: the studio (VideoStudio) decides each stage's
 * marker, the current stage and the actions.
 */
import type { ReactNode } from 'react'
import { AlmanacIcon } from '../../../../layout/AlmanacIcon'

export type StageMark = 'todo' | 'current' | 'done' | 'needs-you' | 'stale' | 'working'

export interface StudioStage<Id extends string> {
  id: Id
  label: string
  /** One line under the label in the stepper. */
  hint?: string
  mark: StageMark
  /** Sits apart at the right end of the stepper (e.g. Library). */
  trailing?: boolean
}

export interface StudioShellProps<Id extends string> {
  testId?: string
  title: string
  sub?: string
  /** The studio-wide state, e.g. `Script waiting for your OK`. */
  pill?: { text: string; tone: 'neutral' | 'accent' | 'good' | 'warn' }
  stages: readonly StudioStage<Id>[]
  current: Id
  onStage: (id: Id) => void
  onClose: () => void
  closeLabel?: string
  /** Extra header controls, before the pill (e.g. Full screen). */
  tools?: ReactNode
  /** The summary rail beside the stage body. */
  rail?: ReactNode
  status?: ReactNode
  actions?: ReactNode
  children: ReactNode
}

const PILL_CLASS = {
  neutral: 'bg-rule-inner text-fg-dim',
  accent: 'bg-accent text-bg-hi',
  good: 'bg-sage-dark text-bg-hi',
  warn: 'bg-butter text-fg',
} as const

const MARK_DOT = {
  todo: 'border-rule-structural bg-bg-hi text-fg-faint',
  current: 'border-accent bg-accent text-bg-hi',
  done: 'border-sage-dark bg-sage-dark text-bg-hi',
  'needs-you': 'border-accent bg-bg-hi text-accent',
  stale: 'border-butter bg-butter text-fg',
  working: 'border-accent-dark bg-bg-hi text-accent-dark',
} as const

const MARK_TEXT: Record<StageMark, string> = {
  todo: '',
  current: '',
  done: 'Done',
  'needs-you': 'Needs you',
  stale: 'Stale',
  working: 'Working',
}

function StageButton<Id extends string>({
  stage,
  index,
  on,
  onStage,
}: {
  stage: StudioStage<Id>
  index: number | null
  on: boolean
  onStage: (id: Id) => void
}) {
  const mark = on ? 'current' : stage.mark
  return (
    <button
      type="button"
      role="tab"
      aria-selected={on}
      data-testid="studio-stage"
      data-stage={stage.id}
      data-mark={stage.mark}
      onClick={() => onStage(stage.id)}
      className={`group flex min-w-0 items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left ${
        on ? 'bg-bg-hi shadow-sm ring-1 ring-rule-structural' : 'hover:bg-bg-hi/60'
      }`}
    >
      <span
        aria-hidden="true"
        className={`flex h-[24px] w-[24px] flex-none items-center justify-center rounded-full border-[1.5px] font-mono text-[11px] font-semibold ${MARK_DOT[mark]}`}
      >
        {stage.mark === 'done' && !on ? (
          <AlmanacIcon name="check" size={12} stroke={2.6} />
        ) : stage.mark === 'needs-you' && !on ? (
          '!'
        ) : index === null ? (
          <AlmanacIcon name="book" size={12} stroke={2} />
        ) : (
          index
        )}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className={`truncate text-[13px] leading-tight ${on ? 'font-semibold text-fg' : 'font-medium text-fg-dim'}`}>
          {stage.label}
        </span>
        <span className="truncate font-mono text-[10px] leading-tight text-fg-faint">
          {MARK_TEXT[stage.mark] || stage.hint || ' '}
        </span>
      </span>
    </button>
  )
}

export function StudioShell<Id extends string>({
  testId = 'studio',
  title,
  sub,
  pill,
  stages,
  current,
  onStage,
  onClose,
  closeLabel = 'Library',
  tools,
  rail,
  status,
  actions,
  children,
}: StudioShellProps<Id>) {
  const main = stages.filter((s) => !s.trailing)
  const trailing = stages.filter((s) => s.trailing)
  return (
    <section
      data-testid={testId}
      aria-label={title}
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-rule-structural bg-bg"
    >
      <header className="flex flex-none items-center gap-3 border-b border-rule-structural px-5 py-3">
        <button
          type="button"
          data-testid="studio-close"
          onClick={onClose}
          className="inline-flex h-8 flex-none items-center gap-1.5 rounded-lg border border-rule-structural bg-bg-hi px-2.5 text-[12.5px] font-semibold text-fg-dim hover:text-fg"
        >
          <span aria-hidden="true">←</span>
          {closeLabel}
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 data-testid="studio-title" className="m-0 truncate font-serif text-[21px] font-semibold leading-[1.15] text-fg">
            {title}
          </h2>
          {sub && (
            <span data-testid="studio-sub" className="truncate font-mono text-[11px] text-fg-faint">
              {sub}
            </span>
          )}
        </div>
        {tools}
        {pill && (
          <span data-testid="studio-pill" data-tone={pill.tone} className={`flex-none rounded-full px-2.5 py-1 text-[11.5px] font-semibold ${PILL_CLASS[pill.tone]}`}>
            {pill.text}
          </span>
        )}
      </header>

      <nav
        role="tablist"
        aria-label="Studio stages"
        className="flex flex-none items-center gap-1 overflow-x-auto border-b border-rule-structural bg-bg-elev px-3 py-2"
      >
        {main.map((s, i) => (
          <div key={s.id} className="flex min-w-0 items-center gap-1">
            {i > 0 && <span aria-hidden="true" className="h-px w-4 flex-none bg-rule-structural" />}
            <StageButton stage={s} index={i + 1} on={s.id === current} onStage={onStage} />
          </div>
        ))}
        {trailing.length > 0 && <span className="flex-1" />}
        {trailing.map((s) => (
          <StageButton key={s.id} stage={s} index={null} on={s.id === current} onStage={onStage} />
        ))}
      </nav>

      <div className="flex min-h-0 flex-1">
        <div data-testid="studio-body" data-stage={current} className="min-w-0 flex-1 overflow-y-auto px-7 py-6">
          {children}
        </div>
        {rail && (
          <aside
            data-testid="studio-rail"
            className="hidden w-[260px] flex-none flex-col gap-4 overflow-y-auto border-l border-rule-structural bg-bg-elev px-4 py-5 lg:flex"
          >
            {rail}
          </aside>
        )}
      </div>

      {(status || actions) && (
        <footer className="flex flex-none flex-wrap items-center gap-3 border-t border-rule-structural bg-bg-elev px-5 py-3">
          <div data-testid="studio-status" className="min-w-[200px] flex-1 text-[12px] text-fg-dim">
            {status}
          </div>
          {actions}
        </footer>
      )}
    </section>
  )
}

/** Footer button classes, shared by studio stages. */
export const STUDIO_PRIMARY =
  'inline-flex h-9 items-center gap-[7px] rounded-lg bg-accent px-4 text-[13px] font-semibold text-bg-hi enabled:hover:bg-accent-dark disabled:cursor-not-allowed disabled:opacity-45'
export const STUDIO_SECONDARY =
  'inline-flex h-9 items-center gap-[7px] rounded-lg border border-rule-structural bg-bg-hi px-3.5 text-[13px] font-semibold text-fg enabled:hover:border-fg-faint disabled:cursor-not-allowed disabled:opacity-45'
export const STUDIO_LABEL = 'font-mono text-[10.5px] tracking-[.12em] text-fg-faint'
