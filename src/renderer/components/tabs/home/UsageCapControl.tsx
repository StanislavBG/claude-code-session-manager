import { useScheduleState } from '../../../state/scheduleState'
import { formatRelative } from '../../../lib/formatTime'
import { windowKindLabel, holdWindowName, formatPctValue } from '../../../lib/usageWindow'
import { UsageCapControls } from '../../ui/UsageCapControls'

export interface HoldLike { window?: string | null; percent: number; threshold: number; resetsAt?: string | null }

/** Shared pieces of a usage hold, used by the Guild hold banner and the Held-now line. */
export function holdParts(hold: HoldLike): { name: string; label: string | null; pct: string; threshold: string; resetIn: string | null } {
  const wait = hold.resetsAt ? Date.parse(hold.resetsAt) - Date.now() : null
  return {
    name: holdWindowName(hold.window),
    label: windowKindLabel(hold.window),
    pct: formatPctValue(hold.percent),
    threshold: formatPctValue(hold.threshold),
    resetIn: wait != null && !Number.isNaN(wait) && wait > 0 ? formatRelative(wait) : null,
  }
}

/** One-line hold detail: "Session · 5h at 93% ≥ 80% · resets in 1h 0m". */
export function formatHoldDetail(hold: HoldLike): string {
  const p = holdParts(hold)
  return [
    `${p.label ? `${p.label} ` : ''}at ${p.pct}% ≥ ${p.threshold}%`,
    p.resetIn ? `resets in ${p.resetIn}` : null,
  ].filter(Boolean).join(' · ')
}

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

  const holdDetail = hold ? formatHoldDetail(hold) : null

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
