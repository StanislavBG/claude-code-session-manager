import { useState } from 'react'
import { useScheduleState } from '../../../state/scheduleState'
import { useBilling, getBillingData } from '../../../state/billing'
import { formatRelative } from '../../../lib/formatTime'
import { windowKindLabel } from '../../../lib/usageWindow'
import { UsageCapControl } from './UsageCapControl'
import type { UsageWindow } from '../../../../preload/api'

function resetsIn(iso: string | null | undefined): string | null {
  if (!iso) return null
  const wait = Date.parse(iso) - Date.now()
  if (Number.isNaN(wait) || wait <= 0) return null
  return `resets in ${formatRelative(wait)}`
}

/** Amber "Automatic work is held" banner; renders only while the scheduler holds on usage. */
export function GuildHoldBanner() {
  const hold = useScheduleState((s) => s.snapshot?.utilizationHold ?? null)
  const [open, setOpen] = useState(false)
  if (!hold) return null
  const win = windowKindLabel(hold.window)
  const detail = [
    `${win ? `${win} ` : ''}at ${hold.percent.toFixed(0)}% ≥ ${hold.threshold}%`,
    resetsIn(hold.resetsAt),
  ].filter(Boolean).join(' · ')
  return (
    <div data-testid="guild-hold-banner" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-[13px] text-amber-900">
      <div className="flex items-center gap-3">
        <span className="font-semibold">Automatic work is held.</span>
        <span className="text-amber-800">{detail}</span>
        <button
          type="button"
          data-testid="guild-adjust-limits"
          onClick={() => setOpen((v) => !v)}
          className="ml-auto rounded-md border border-amber-400 bg-white/70 px-2.5 py-1 text-[12px] font-medium hover:bg-white"
        >
          Adjust limits
        </button>
      </div>
      {open && <UsageCapControl />}
    </div>
  )
}

function Card({ testId, title, children }: { testId: string; title: string; children: React.ReactNode }) {
  return (
    <div data-testid={testId} className="flex-1 rounded-xl border border-border bg-bg-elev px-4 py-3">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-dim">{title}</div>
      {children}
    </div>
  )
}

function UsageBar({ pct, tick, over }: { pct: number | null; tick: number | null; over: boolean }) {
  return (
    <div className="relative mt-2 h-2 rounded-full bg-black/10">
      {pct != null && (
        <div className={`h-2 rounded-full ${over ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
      )}
      {tick != null && (
        <div data-testid="guild-bar-tick" className="absolute -top-1 h-4 w-0.5 bg-fg" style={{ left: `${Math.min(100, Math.max(0, tick))}%` }} />
      )}
    </div>
  )
}

const fmtPct = (w: UsageWindow | null | undefined): number | null =>
  w && typeof w.utilization === 'number' && Number.isFinite(w.utilization) ? Math.round(w.utilization) : null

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
      <Card testId="guild-card-slots" title="Agent slots">
        <div className="mt-1 text-[20px] font-semibold">{inUse} / {total} busy</div>
        <div className="text-[12px] text-fg-dim">{Math.max(0, total - inUse)} free</div>
        <div className="mt-2 flex gap-1">
          {Array.from({ length: slots }, (_, i) => (
            <div
              key={i}
              data-testid="guild-slot-segment"
              className="h-2 flex-1 rounded-full bg-black/10"
              style={i < inUse && segmentColors[i] ? { backgroundColor: segmentColors[i] } : undefined}
            />
          ))}
        </div>
      </Card>
      <Card testId="guild-card-weekly" title="Weekly use">
        <div className="mt-1 flex items-center gap-2">
          <span className="text-[20px] font-semibold">{weekly != null ? `${weekly}%` : '—'}</span>
          {overHold && (
            <span data-testid="guild-over-hold" className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800">Over hold line</span>
          )}
        </div>
        <div className="text-[12px] text-fg-dim">{resetsIn(usage?.seven_day?.resets_at) ?? '—'}</div>
        <UsageBar pct={weekly} tick={holdLine} over={overHold} />
        {holdLine != null && <div className="mt-1 text-[11.5px] text-fg-dim">Hold line at {holdLine}%</div>}
      </Card>
      <Card testId="guild-card-session" title="Current session use">
        <div className="mt-1 text-[20px] font-semibold">{session != null ? `${session}%` : '—'}</div>
        {threshold != null && <div className="text-[12px] text-fg-dim">pauses at {threshold}%</div>}
        <UsageBar pct={session} tick={threshold} over={session != null && threshold != null && session >= threshold} />
        {session != null && threshold != null && (
          <div className="mt-1 text-[11.5px] text-fg-dim">
            {session < threshold - 20 ? 'Plenty of room before auto-pause' : 'Close to auto-pause'}
          </div>
        )}
      </Card>
    </div>
  )
}
