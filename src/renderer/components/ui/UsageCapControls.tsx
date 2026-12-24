import { useEffect, useRef, useState } from 'react'
import type { ScheduleStateSnapshot } from '../../../preload/api.d'
import { toast } from '../../state/toast'
import { Toggle } from './Toggle'

export interface UsageCapControlsTestIds {
  limit: string
  proRate: string
  effective: string
  pace: string
}

const PRO_RATE_TITLE =
  'On: queued jobs are paced across the week and the limit rises toward 99% near the reset; script-started jobs keep a higher limit. Off: automatic work runs freely until the limit.'

function reportSave(p: Promise<unknown> | unknown, what: string, onFail?: () => void) {
  Promise.resolve(p)
    .then((res) => {
      if (res && typeof res === 'object' && (res as { ok?: boolean }).ok === false) { toast.error(`Could not save ${what}`); onFail?.() }
    })
    .catch((err) => { toast.error(`Could not save ${what}: ${err instanceof Error ? err.message : String(err)}`); onFail?.() })
}

/**
 * The automatic-work usage cap, shared by Home and the Scheduler band so the two cannot drift:
 * an 'Auto-job limit' number field and a 'Pro-rate across the week' switch, plus pace as information.
 */
export function UsageCapControls({ snapshot, testIds }: { snapshot: ScheduleStateSnapshot; testIds: UsageCapControlsTestIds }) {
  const saved = snapshot.config.utilizationThreshold ?? 90
  const proRate = snapshot.config.utilizationProRate === true
  const [draft, setDraft] = useState(String(saved))
  const savedRef = useRef(saved)
  savedRef.current = saved
  useEffect(() => { setDraft(String(saved)) }, [saved])

  const queueLimit = snapshot.laneLimits?.queue?.limit ?? null
  const scriptLimit = snapshot.laneLimits?.script?.limit ?? null
  const pace = typeof snapshot.utilizationPacePercent === 'number'
    ? Math.round(snapshot.utilizationPacePercent * 10) / 10
    : null

  const commit = () => {
    const trimmed = draft.trim()
    const n = Number(trimmed)
    if (trimmed === '' || !Number.isInteger(n) || n < 1 || n > 99) {
      toast.error('Auto-job limit must be a whole number from 1 to 99')
      setDraft(String(saved))
      return
    }
    if (n === saved) return
    reportSave(window.api.schedule.setConfig({ utilizationThreshold: n }), 'the auto-job limit', () => setDraft(String(savedRef.current)))
  }

  return (
    <div className="flex flex-col gap-1 text-[12px] text-fg-dim">
      <div className="flex flex-wrap items-center gap-3">
        <label className="inline-flex items-center gap-1.5">
          <span className="text-fg">Auto-job limit</span>
          <span className="inline-flex items-center border border-line rounded bg-bg-hi px-1 focus-within:border-fg-faint">
            <input
              type="number"
              min={1}
              max={99}
              step={1}
              data-testid={testIds.limit}
              aria-label="Auto-job limit"
              title="New automatic work holds when the highest usage window is at/above this percent"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
              className="w-10 bg-transparent py-0.5 text-right font-mono text-[12px] text-fg focus:outline-none"
            />
            <span className="text-fg-faint">%</span>
          </span>
        </label>
        <Toggle
          checked={proRate}
          testId={testIds.proRate}
          title={PRO_RATE_TITLE}
          label="Pro-rate across the week"
          onChange={(v) => reportSave(window.api.schedule.setConfig({ utilizationProRate: v }), 'pro-rating')}
        />
        {proRate && queueLimit != null && scriptLimit != null && (
          <span data-testid={testIds.effective} title="Limits in force now: new work holds when usage reaches them">
            now {queueLimit}% queued jobs · {scriptLimit}% scripts
          </span>
        )}
      </div>
      {pace != null && (
        <div data-testid={testIds.pace} className="text-fg-faint">
          Even pace: {pace}% by now — information only
        </div>
      )}
    </div>
  )
}
