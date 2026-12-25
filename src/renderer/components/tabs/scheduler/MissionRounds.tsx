import type { ScheduleMissionBrief, ScheduleMissionProgress } from '../../../../preload/api'
import { missionRounds, missionScoreText } from '../../../lib/missionProgress'

/** Every scored round of a mission loop, shared by the plan card's row and the List view's row. */
export function MissionRounds({ mission, progress }: {
  mission: ScheduleMissionBrief | null | undefined
  progress: ScheduleMissionProgress | null | undefined
}) {
  return (
    <>
      {missionRounds(mission, progress).map((r) => (
        <div key={r.n} data-testid="mission-round" className={`pl-2 border-l-2 ${r.best ? 'border-sage' : 'border-rule-inner'}`}>
          <div className={`text-[11.5px] leading-snug ${r.best ? 'font-semibold text-fg' : 'text-fg-dim'}`}>{r.heading}</div>
          {r.scores.map((s) => (
            <div key={s.id} className="font-mono text-[11.5px] text-fg-dim leading-snug break-words">{missionScoreText(s)}</div>
          ))}
        </div>
      ))}
    </>
  )
}
