import { useState } from 'react'
import { useScheduleState } from '../../../state/scheduleState'
import { useBilling, getBillingData } from '../../../state/billing'
import { formatResetIn } from '../../../lib/formatTime'
import { formatPctValue } from '../../../lib/usageWindow'
import { UsageCapControl, holdParts } from './UsageCapControl'
import type { UsageWindow } from '../../../../preload/api'

function resetsIn(iso: string | null | undefined): string | null {
  if (!iso) return null
  const wait = Date.parse(iso) - Date.now()
  if (Number.isNaN(wait) || wait <= 0) return null
  return `resets in ${formatResetIn(wait)}`
}

/** Amber "Automatic work is held" banner; renders only while the scheduler holds on usage. */
export function GuildHoldBanner() {
  const hold = useScheduleState((s) => s.snapshot?.utilizationHold ?? null)
  const [open, setOpen] = useState(false)
  if (!hold) return null
  const p = holdParts(hold)
  const wait = hold.resetsAt ? Date.parse(hold.resetsAt) - Date.now() : NaN
  const resetIn = !Number.isNaN(wait) && wait > 0 ? formatResetIn(wait) : null
  const detail = `${p.name} (${p.pct}%) is past your ${p.threshold}% hold line. ` +
    (resetIn
      ? `Queued quests wait until the reset in ${resetIn}, or until you raise the line.`
      : 'Queued quests wait until you raise the line.')
  return (
    <div data-testid="guild-hold-banner" className="rounded-[10px] border border-guild-banner-line bg-guild-peach px-4 py-2.5 text-[14px] text-guild-ink-warm">
      <div className="flex items-center gap-3">
        <span data-testid="guild-hold-icon" className="shrink-0 text-[#8A5A0B]"><svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg></span>
        <span className="font-semibold text-guild-strong-warm">Automatic work is held.</span>
        <span data-testid="guild-hold-text" className="text-guild-ink-warm">{detail}</span>
        <button
          type="button"
          data-testid="guild-adjust-limits"
          onClick={() => setOpen((v) => !v)}
          className="ml-auto px-[14px] rounded-[8px] text-[14px] text-guild-strong-warm min-h-[36px] border border-guild-adjust-line bg-white/70 py-1 font-medium hover:bg-white"
        >
          Adjust limits
        </button>
      </div>
      {open && <UsageCapControl />}
    </div>
  )
}

function Card({ testId, title, meta, children }: { testId: string; title: string; meta?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div data-testid={testId} className="flex flex-1 flex-col gap-3 rounded-guild border border-line-warm bg-surface p-[18px]">
      <div data-testid="guild-card-title-row" className="flex items-baseline justify-between gap-2">
        <span className="text-[14px] font-medium text-fg-dim">{title}</span>
        {meta != null && <span data-testid="guild-card-meta" className="text-[12px] text-fg-dim">{meta}</span>}
      </div>
      {children}
    </div>
  )
}

function UsageBar({ pct, tick, fill }: { pct: number | null; tick: number | null; fill: string }) {
  return (
    <div className="relative h-2.5 rounded-full bg-guild-track">
      {pct != null && (
        <div data-testid="guild-bar-fill" className={`h-2.5 rounded-full ${fill}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
      )}
      {tick != null && (
        <div data-testid="guild-bar-tick" className="absolute -top-1 h-[18px] w-[2px] bg-fg" style={{ left: `${Math.min(100, Math.max(0, tick))}%` }} />
      )}
    </div>
  )
}

const fmtPct = (w: UsageWindow | null | undefined): number | null =>
  w && typeof w.utilization === 'number' && Number.isFinite(w.utilization) ? Math.round(w.utilization * 10) / 10 : null

/** Agent slots / Weekly use / Current session use cards. */
export function GuildStatCards({ inUse, total, segmentColors }: { inUse: number; total: number; segmentColors: string[] }) {
  const billing = useBilling((s) => s.data)
  const threshold = useScheduleState((s) => s.snapshot?.config.utilizationThreshold ?? null)
  const effective = useScheduleState((s) => s.snapshot?.effectiveUtilizationThreshold ?? null)
  const usage = getBillingData(billing)?.usage ?? null
  const weekly = fmtPct(usage?.seven_day)
  const session = fmtPct(usage?.five_hour)
  const holdLine = effective ?? threshold
  const overHold = weekly != null && holdLine != null && weekly >= holdLine
  const slots = Math.max(0, total)

  return (
    <div className="flex gap-3">
      <Card testId="guild-card-slots" title="Agent slots" meta={`${Math.max(0, total - inUse)} free`}>
        <div className="leading-none"><span data-testid="guild-slots-number" className="text-[28px] font-bold">{inUse}</span><span className="text-[16px] font-medium text-fg-dim"> / {total} busy</span></div>
        <div className="flex gap-1">
          {Array.from({ length: slots }, (_, i) => (
            <div
              key={i}
              data-testid="guild-slot-segment"
              className="h-2.5 flex-1 rounded-[3px] bg-guild-track"
              style={i < inUse && segmentColors[i] ? { backgroundColor: segmentColors[i] } : undefined}
            />
          ))}
        </div>
      </Card>
      <Card testId="guild-card-weekly" title="Weekly use · all models" meta={resetsIn(usage?.seven_day?.resets_at) ?? '—'}>
        <div className="flex items-center gap-2">
          <span className="text-[28px] font-bold leading-none">{weekly != null ? `${formatPctValue(weekly)}%` : '—'}</span>
          {overHold && (
            <span data-testid="guild-over-hold" className="rounded-full bg-guild-peach px-2 py-0.5 text-[13px] font-semibold text-guild-amber-ink">Over hold line</span>
          )}
        </div>
        <UsageBar pct={weekly} tick={holdLine} fill="bg-guild-gold" />
        {holdLine != null && <div className="text-[12px] text-fg-dim">Hold line at {holdLine}%</div>}
      </Card>
      <Card testId="guild-card-session" title="Current session use" meta={threshold != null ? `pauses at ${threshold}%` : undefined}>
        <div className="text-[28px] font-bold leading-none">{session != null ? `${formatPctValue(session)}%` : '—'}</div>
        <UsageBar pct={session} tick={threshold} fill="bg-guild-green" />
        {session != null && threshold != null && (
          <div className="text-[12px] text-fg-dim">
            {session < threshold - 20 ? 'Plenty of room before auto-pause' : 'Close to auto-pause'}
          </div>
        )}
      </Card>
    </div>
  )
}
