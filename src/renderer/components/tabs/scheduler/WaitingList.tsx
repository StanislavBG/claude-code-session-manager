import { useMemo } from 'react'
import type { ScheduleJob } from '../../../../preload/api'
import { usePromptSessions } from '../../../state/promptSessions'
import { formatRelative, formatTurnTimeFull } from '../../../lib/formatTime'
import { resolveEpicRef, shortEpicId } from '../../../lib/epicProvenance'
import { splitTitleAndGoal } from '../../../lib/epicDerive'
import { openPromptSession } from '../../../lib/epicNav'

interface WaitGroup { root: ScheduleJob; behind: ScheduleJob[] }

const keyOf = (job: ScheduleJob, slug = job.slug) => `${job.cwd ?? ''}\n${slug}`

/** One group per real wait: the job whose own check is red, with the jobs behind it. O(jobs). */
function groupWaits(jobs: ScheduleJob[]): WaitGroup[] {
  const waiting = jobs.filter((j) => j.outsideWait)
  const present = new Set(waiting.map((j) => keyOf(j)))
  const groups = new Map<string, WaitGroup>()
  const behind: ScheduleJob[] = []
  for (const j of waiting) {
    const rootSlug = j.outsideWait!.rootSlug
    if (rootSlug !== j.slug && present.has(keyOf(j, rootSlug))) behind.push(j)
    else groups.set(keyOf(j), { root: j, behind: [] })
  }
  for (const j of behind) groups.get(keyOf(j, j.outsideWait!.rootSlug))?.behind.push(j)
  return [...groups.values()]
}

function WaitingRow({ job, now, behind = false }: { job: ScheduleJob; now: number; behind?: boolean }) {
  const sessions = usePromptSessions((s) => s.sessions)
  // A closed session may not be loaded yet; its id still opens it (the deep link waits for the load).
  const ref = useMemo(() => resolveEpicRef(job, sessions), [job, sessions])
  const { epicId } = ref
  const sessionTitle = ref.label ? splitTitleAndGoal(ref.label).title : epicId ? `Session ${shortEpicId(epicId)}` : 'No session'
  const wait = job.outsideWait!
  const since = wait.since ? Date.parse(wait.since) : NaN
  const last = wait.lastDate ? Date.parse(wait.lastDate) : NaN

  return (
    <button
      type="button"
      data-testid="waiting-row"
      data-slug={job.slug}
      disabled={!epicId}
      title={epicId ? `Open session: ${sessionTitle}` : 'No session recorded for this job'}
      onClick={() => { if (epicId) openPromptSession(epicId) }}
      className={`w-full py-1.5 pr-2 ${behind ? 'pl-7' : 'pl-2'} text-left flex items-start gap-1.5 bg-transparent hover:bg-bg/40 focus:outline-none focus:ring-1 focus:ring-accent focus:ring-inset disabled:cursor-default`}
    >
      <span aria-hidden="true" className="shrink-0 mt-[5px] w-[7px] h-[7px] rounded-full border border-fg-faint bg-transparent" />
      <span className="flex-1 min-w-0">
        <span className="flex items-baseline gap-2 min-w-0">
          <span className="truncate text-[12.5px] leading-tight text-fg font-medium">{job.title}</span>
          <span className="truncate text-[11.5px] text-fg-faint">{sessionTitle}</span>
        </span>
        <span className="block text-[11.5px] leading-snug text-fg-dim break-words">Waits for {wait.waitsFor}</span>
      </span>
      <span className="shrink-0 text-right font-mono text-[10.5px] text-fg-faint">
        {!Number.isNaN(since) && <span className="block">waiting {formatRelative(now - since)}</span>}
        <span className="block">{Number.isNaN(last) ? 'no last date' : `last date ${formatTurnTimeFull(last)}`}</span>
      </span>
    </button>
  )
}

/** The project's jobs that wait only on an outside event (`outsideWait`, set by main). Nothing when there are none. */
export function WaitingList({ jobs, now }: { jobs: ScheduleJob[]; now: number }) {
  const groups = useMemo(() => groupWaits(jobs), [jobs])
  if (groups.length === 0) return null
  return (
    <section data-testid="waiting-list" aria-label="Waiting" className="border-b border-rule-structural px-[18px] py-2">
      <h2 className="m-0 flex items-baseline gap-2 font-serif text-[15px] font-bold text-fg">
        Waiting
        <span data-testid="waiting-count" className="font-mono text-[11.5px] font-normal text-fg-faint">{groups.length}</span>
      </h2>
      <p className="m-0 mb-1 text-[12px] text-fg-dim">These run by themselves. Their sessions can close meanwhile.</p>
      <ul className="m-0 p-0 list-none">
        {groups.map(({ root, behind }) => (
          <li key={keyOf(root)} data-testid="waiting-group" className="border-t border-rule-inner">
            <WaitingRow job={root} now={now} />
            {behind.length > 0 && (
              <ul data-testid="waiting-behind" aria-label={`Behind ${root.title}`} className="m-0 p-0 list-none">
                {behind.map((j) => <li key={keyOf(j)}><WaitingRow job={j} now={now} behind /></li>)}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
