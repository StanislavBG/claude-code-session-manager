/**
 * missionProgress — the words a mission's progress is shown in on the Scheduler.
 * Pure functions over the queue row's `mission` and `missionProgress`. The UI
 * says 'Mission loop', never a bare 'Mission': that word already names the work
 * type picked in New Session.
 */
import type { ScheduleMissionBrief, ScheduleMissionProgress } from '../../preload/api'

export const MISSION_LABEL = 'Mission loop'

/** Top score of one quality; mirrors main's MISSION_LIMITS.passMax (missionBrief.cjs). */
const SCORE_MAX = 10

type Brief = ScheduleMissionBrief | null | undefined
type Progress = ScheduleMissionProgress | null | undefined

export interface MissionScoreLine {
  id: string
  name: string
  score: number
  /** Pass mark; null when the brief no longer lists this quality. */
  needs: number | null
}

export interface MissionRoundView {
  n: number
  /** 'Round 2, 15 of 20, kept' */
  heading: string
  /** True for the round the mission kept, or would keep if it ended now. */
  best: boolean
  scores: MissionScoreLine[]
}

/** The queue schema checks only that a brief is an object, so its list may be missing. */
const qualitiesOf = (brief: Brief) => (Array.isArray(brief?.qualities) ? brief.qualities : [])

function totalText(round: ScheduleMissionProgress['rounds'][number], brief: Brief): string | null {
  if (round.total === undefined) return null
  const count = qualitiesOf(brief).length || Object.keys(round.scores ?? {}).length
  return count > 0 ? `${round.total} of ${count * SCORE_MAX}` : String(round.total)
}

/** The one line under a mission row's title. */
export function missionLine(brief: Brief, progress: Progress): string {
  if (!progress) return 'Waiting for round 1'
  const { status, round, maxRounds, bestRound } = progress
  switch (status) {
    case 'waiting':
      return 'Waiting for child mission loops'
    case 'passed':
      return `Passed in round ${bestRound ?? round}`
    case 'stopped':
      return `Stopped after round ${round}, ${bestRound === null ? 'no scored round' : `kept round ${bestRound}`}`
    case 'failed': {
      // A failed mission can hold a best round that could not be put back, so it was not kept.
      const best = bestRound === null ? 'no scored round' : `best was round ${bestRound}`
      return `${MISSION_LABEL} failed${round > 0 ? ` after round ${round}` : ''}, ${best}`
    }
    default: {
      if (round < 1) return 'Waiting for round 1'
      const best = bestRound === null ? undefined : progress.rounds.find((r) => r.n === bestRound)
      const total = best ? totalText(best, brief) : null
      return `Round ${round} of ${maxRounds}${total ? `, best ${total}` : ''}`
    }
  }
}

/** 'Mission loop: Round 2 of 4, best 15 of 20', or null for an ordinary job. */
export function missionText(brief: Brief, progress: Progress): string | null {
  if (!brief && !progress) return null
  const text = missionLine(brief, progress)
  return text.startsWith(MISSION_LABEL) ? text : `${MISSION_LABEL}: ${text}`
}

/** How the best round is named: it is only 'kept' once the mission ended well. */
function bestWord(status: ScheduleMissionProgress['status']): string {
  if (status === 'running' || status === 'waiting') return 'best so far'
  return status === 'failed' ? 'best, not kept' : 'kept'
}

/** Every scored round, oldest first, with each quality's score beside its pass mark. */
export function missionRounds(brief: Brief, progress: Progress): MissionRoundView[] {
  if (!progress) return []
  const byId = new Map(qualitiesOf(brief).map((q) => [q.id, q]))
  const views: MissionRoundView[] = []
  for (const r of progress.rounds) {
    if (!r.scores) continue
    const best = r.n === progress.bestRound
    const total = totalText(r, brief)
    views.push({
      n: r.n,
      heading: [`Round ${r.n}`, total, best ? bestWord(progress.status) : null].filter(Boolean).join(', '),
      best,
      scores: Object.entries(r.scores).map(([id, score]) => {
        const q = byId.get(id)
        return { id, name: q?.name ?? id, score, needs: q?.pass ?? null }
      }),
    })
  }
  return views
}

/** 'Clear: score 7.5, needs 8' */
export function missionScoreText(s: MissionScoreLine): string {
  return `${s.name}: score ${s.score}${s.needs === null ? '' : `, needs ${s.needs}`}`
}
