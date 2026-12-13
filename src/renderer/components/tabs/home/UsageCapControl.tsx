import { useScheduleState } from '../../../state/scheduleState'
import { formatRelative } from '../../../lib/formatTime'
import { windowKindLabel } from '../../../lib/usageWindow'
import { formatUsageHoldDetail } from '../scheduler/computeStatus'
import { UsageCapControls } from '../../ui/UsageCapControls'

/**
 * Home's one control (owner's explicit exception to the view-only Dashboard):
 * the automatic-work auto-job limit + pro-rate switch. Same saved value + IPC as the
 * Scheduler band's `kpi-threshold` — no new setting.
 */
export function UsageCapControl() {
  const snapshot = useScheduleState((s) => s.snapshot)
  if (!snapshot) return null
  if ((snapshot.config.firePolicy ?? 'when-available') !== 'when-available') return null

  const hold = snapshot.utilizationHold ?? null

  let holdDetail: string | null = null
  if (hold) {
    const win = windowKindLabel(hold.window)
    const wait = hold.resetsAt ? Date.parse(hold.resetsAt) - Date.now() : null
    holdDetail = [
      `${win ? `${win} ` : ''}at ${formatUsageHoldDetail(hold)}`,
      wait != null && !Number.isNaN(wait) && wait > 0 ? `resets in ${formatRelative(wait)}` : null,
    ].filter(Boolean).join(' · ')
  }

  return (
    <div data-testid="home-usage-cap" className="mt-2 text-[12.5px] text-fg-dim">
      <UsageCapControls
        snapshot={snapshot}
        testIds={{ limit: 'home-usage-cap-value', proRate: 'home-usage-prorate', effective: 'home-usage-cap-effective', pace: 'home-usage-pace' }}
      />
      {hold && (
        <div data-testid="home-usage-cap-held" className="mt-1 text-amber-700">
          Held now{holdDetail ? ` — ${holdDetail}` : ''}
        </div>
      )}
    </div>
  )
}
