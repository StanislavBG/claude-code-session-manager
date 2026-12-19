import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EmptyState } from '../ui/EmptyState'
import type { HistoryDashboardDay, HistoryDashboardResult } from '../../../preload/api'
import { facetSlice } from '../../lib/historyFacet'
import { buildHeadline, buildProjectRows, measureValue, type Measure } from '../../lib/analyticsViewModel'
import { buildUsageCsv } from '../../lib/usageCsv'
import { toast } from '../../state/toast'
import { fetchHistoryTotals } from '../../lib/historyTotals'
import { sumDayTotals } from '../../lib/historyMath'
import { useLayout } from '../../state/layout'
import { useSessions } from '../../state/sessions'
import { useKnownProjects } from '../../lib/useKnownProjects'
import { normalizeCwd } from '../../lib/knownProjectAggregate'
import { foldHistoryDaysByCwd, hasExclusions, describeExclusions } from '../../lib/historyProjectFold'
import { readHistoryAnalyticsPrefs, writeHistoryAnalyticsPrefs } from '../../lib/historyAnalyticsPrefs'
import { ControlBar, type RangeDays } from './history/analytics/ControlBar'
import { Headline } from './history/analytics/Headline'
import { BudgetStrip } from './history/analytics/BudgetStrip'
import { ProjectFacet } from './history/analytics/ProjectFacet'
import { StackedTrend } from './history/analytics/StackedTrend'
import { Ranking } from './history/analytics/Ranking'
import { ProjectDrill } from './history/analytics/ProjectDrill'
import { ModelMix } from './history/analytics/panels/ModelMix'
import { LauncherMix } from './history/analytics/panels/LauncherMix'
import { Concentration } from './history/analytics/panels/Concentration'
import { CachePanel } from './history/analytics/panels/CachePanel'
import { LoopEfficiency } from './history/analytics/panels/LoopEfficiency'
import { ValidationQuality } from './history/analytics/panels/ValidationQuality'
import { TokenAttribution } from './history/analytics/panels/TokenAttribution'
import { Rhythm } from './history/analytics/panels/Rhythm'

const MEASURES: Measure[] = ['in', 'out', 'total', 'prompts', 'sessions', 'time', 'spend']
const RANGES: RangeDays[] = [30, 60, 90, 0]
const DEFAULT_MEASURE: Measure = 'spend'
const DEFAULT_RANGE: RangeDays = 30
/** Minimum gap between signal-driven refetches. */
const REFETCH_MIN_GAP_MS = 30_000
/** Module-level so the `days` fallback is reference-stable across renders. */
const EMPTY_DAYS: HistoryDashboardDay[] = []

export function HistoryDashboard() {
  const [measure, setMeasureState] = useState<Measure>(DEFAULT_MEASURE)
  const [range, setRangeState] = useState<RangeDays>(DEFAULT_RANGE)
  // Guards the async hydrate below from clobbering a choice the user already
  // made (via setMeasure/setRange) while the disk read was still in flight —
  // same ordering hazard `lib/rawSessionModel.ts`'s `userSet` flag guards.
  const measureTouchedRef = useRef(false)
  const rangeTouchedRef = useRef(false)

  const setMeasure = (m: Measure) => {
    measureTouchedRef.current = true
    const previous = measure
    setMeasureState(m)
    writeHistoryAnalyticsPrefs({ measure: m }).catch(() => {
      setMeasureState(previous)
      toast.error("Couldn't save the measure preference — reverted.")
    })
  }
  const setRange = (r: RangeDays) => {
    rangeTouchedRef.current = true
    const previous = range
    setRangeState(r)
    writeHistoryAnalyticsPrefs({ range: r }).catch(() => {
      setRangeState(previous)
      toast.error("Couldn't save the range preference — reverted.")
    })
  }

  // Two-phase mount: paint with the DEFAULT_MEASURE/DEFAULT_RANGE above, then
  // apply the persisted value once the async disk read resolves.
  useEffect(() => {
    let cancelled = false
    readHistoryAnalyticsPrefs().then((p) => {
      if (cancelled) return
      if (!measureTouchedRef.current && p.measure && (MEASURES as string[]).includes(p.measure)) {
        setMeasureState(p.measure as Measure)
      }
      if (!rangeTouchedRef.current && p.range !== undefined && (RANGES as number[]).includes(p.range)) {
        setRangeState(p.range as RangeDays)
      }
    })
    return () => { cancelled = true }
  }, [])

  // The Project face is FORCE-scoped to the active tab's project — no
  // manual override, no escape hatch (matches Scheduler's Project-face
  // scoping). `homeKeep` is the free-form multi-project filter state used
  // ONLY on the Home face (toggle/isolate/showAll below); `keep` derives
  // from it there, but on the Project face `keep` is always exactly
  // `{activeCwd}`, recomputed every render — a prior manual filter set
  // while on Home face must never leak through a transition into Project
  // face. Transitioning back to Home resets `homeKeep` to "all" rather than
  // resurrecting whatever was filtered before leaving, since there's no
  // longer any way to have "manually touched" the filter while away.
  const navFace = useLayout((s) => s.navFace)
  const tabs = useSessions((s) => s.tabs)
  const activeTabId = useSessions((s) => s.activeTabId)
  const activeCwd = tabs.find((t) => t.id === activeTabId)?.cwd ?? null
  const prevNavFaceRef = useRef(navFace)

  // `history:dashboard` keys `byProject` by the encoded `~/.claude/projects/`
  // folder name, which is a TRANSCRIPT STORE identity, not a project one —
  // it reported 2028 "projects" here, 2009 of them test-fixture folders.
  // `foldedDays` below re-keys every day by the RESOLVED CWD (a project is a
  // cwd — lib/knownProjectAggregate.ts), so from here down a project key IS
  // a normalized cwd and `activeCwd` matches directly. That also retires the
  // encodeWorkspace round-trip this used to need, and with it the class of
  // bug where a path containing a literal `-` failed to round-trip.
  const activeCwdKey = activeCwd ? normalizeCwd(activeCwd) : null

  const [homeKeep, setHomeKeep] = useState<Set<string> | null>(null)
  const keep = useMemo(
    () => (navFace === 'project' && activeCwdKey ? new Set([activeCwdKey]) : homeKeep),
    [navFace, activeCwdKey, homeKeep],
  )
  const [selected, setSelected] = useState<string | null>(null)
  const [raw, setRaw] = useState<HistoryDashboardResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [tick, setTick] = useState(0)

  // Live refresh: `runFetch` is the one fetch path. A response is applied only
  // when it is `ok` and still matches the current range, so a failed or stale
  // fetch never blanks the page. `inFlightRef` counts fetches so signals can
  // skip while one is running.
  const rangeRef = useRef(range)
  rangeRef.current = range
  const aliveRef = useRef(true)
  const inFlightRef = useRef(0)
  const lastFetchRef = useRef(0)
  const trailingRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const runFetch = useCallback((quiet: boolean) => {
    const forRange = rangeRef.current
    inFlightRef.current += 1
    lastFetchRef.current = Date.now()
    fetchHistoryTotals(forRange).then((r) => {
      inFlightRef.current -= 1
      if (!aliveRef.current || forRange !== rangeRef.current) return
      setLoading(false)
      if (r.ok) { setRaw(r.data); return }
      // Deliberately does not clear `raw` — the last good payload stays on screen.
      if (!quiet) toast.error(`History analytics failed to load: ${r.error}`)
    })
  }, [])

  // Range change and the Refresh button (tick) force an immediate fetch.
  useEffect(() => {
    aliveRef.current = true
    setLoading(true)
    runFetch(false)
  }, [range, tick, runFetch])

  // Signals (rollup appended, window focus, tab visible) refetch at most once
  // per REFETCH_MIN_GAP_MS and never while another fetch is in flight;
  // otherwise one trailing refetch is scheduled, so a burst collapses to two.
  useEffect(() => {
    const request = () => {
      if (!aliveRef.current) return
      const wait = lastFetchRef.current + REFETCH_MIN_GAP_MS - Date.now()
      if (inFlightRef.current === 0 && wait <= 0) {
        runFetch(true)
        return
      }
      if (trailingRef.current) return
      trailingRef.current = setTimeout(() => {
        trailingRef.current = null
        request()
      }, Math.max(wait, 1000))
    }
    const onVisible = () => { if (document.visibilityState === 'visible') request() }
    const unsubscribe = window.api.history.onUpdated(request)
    window.addEventListener('focus', request)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      aliveRef.current = false
      unsubscribe()
      window.removeEventListener('focus', request)
      document.removeEventListener('visibilitychange', onVisible)
      if (trailingRef.current) { clearTimeout(trailingRef.current); trailingRef.current = null }
    }
  }, [runFetch])

  // Reset the Home-face facet + selection when the range changes so a stale
  // project key from a prior range doesn't linger in `homeKeep`. Skips the
  // initial mount so it doesn't clobber the NavFace-seeded initial value
  // above. Project face's `keep` is derived, not stateful — nothing to reset.
  const rangeMountedRef = useRef(false)
  useEffect(() => {
    if (!rangeMountedRef.current) { rangeMountedRef.current = true; return }
    setHomeKeep(null)
    setSelected(null)
  }, [range])

  // Transitioning back to Home always resets to "show all" — there's no
  // manual-touch state to preserve, since the Project face (the only place
  // you could have come from) offers no filter UI to have touched.
  useEffect(() => {
    if (prevNavFaceRef.current === navFace) return
    prevNavFaceRef.current = navFace
    if (navFace === 'home') setHomeKeep(null)
  }, [navFace])

  // encoded transcript folder → resolved cwd, from the same unique-per-cwd
  // aggregate Home's Projects card reads. `resolving` distinguishes "not yet
  // known" from "known to be none": folding against a half-built map would
  // briefly report every project as excluded.
  const { projects, resolving: projectsResolving } = useKnownProjects()
  const cwdByEncoded = useMemo(() => {
    const m: Record<string, string> = {}
    for (const p of projects) for (const e of p.encodedIds) m[e] = p.cwd
    return m
  }, [projects])

  const folded = useMemo(
    () => (raw && !projectsResolving ? foldHistoryDaysByCwd(raw.days, cwdByEncoded) : null),
    [raw, cwdByEncoded, projectsResolving],
  )
  // Until cwd resolution finishes, fall through to the raw (folder-keyed)
  // days rather than rendering an empty dashboard.
  const days = folded?.days ?? raw?.days ?? EMPTY_DAYS
  const excluded = folded?.excluded ?? null

  const facet = useMemo(
    () => (raw ? facetSlice({ days, totals: raw.totals, prevTotals: raw.prevTotals }, keep) : null),
    [raw, days, keep],
  )

  const filteredDays = useMemo<HistoryDashboardDay[]>(() => {
    if (keep === null) return days
    return days.map((d) => ({
      date: d.date,
      byProject: Object.fromEntries(Object.entries(d.byProject).filter(([p]) => keep.has(p))),
    }))
  }, [days, keep])

  const allProjectRows = useMemo(() => buildProjectRows(days, measure), [days, measure])
  const projectRows = useMemo(() => buildProjectRows(filteredDays, measure), [filteredDays, measure])

  const stackedDays = useMemo(() => filteredDays.map((d) => ({
    date: d.date,
    values: Object.fromEntries(Object.entries(d.byProject).map(([p, row]) => [p, measureValue(row, measure)])),
  })), [filteredDays, measure])

  const headline = useMemo(() => (facet ? buildHeadline(facet, measure) : null), [facet, measure])

  const selectedDrill = useMemo(() => {
    if (!raw || !selected) return null
    const rows = days.flatMap((day) => (day.byProject[selected] ? [day.byProject[selected]] : []))
    const { byModel, ...totals } = sumDayTotals(rows)
    const toolBreakdown: Record<string, number> = {}
    for (const row of rows) {
      for (const [tool, cnt] of Object.entries(row.toolBreakdown)) toolBreakdown[tool] = (toolBreakdown[tool] ?? 0) + cnt
    }
    return { totals, byModel, toolBreakdown }
  }, [raw, days, selected])

  // Clear selection if its project gets faceted out.
  useEffect(() => {
    if (selected && keep !== null && !keep.has(selected)) setSelected(null)
  }, [selected, keep])

  // Only reachable via ProjectFacet below, which only renders on the Home
  // face — these mutate homeKeep, never the Project face's forced `keep`.
  function toggleProject(projectDir: string) {
    setHomeKeep((prev) => {
      const all = new Set(allProjectRows.map((r) => r.projectDir))
      const cur = prev ?? new Set(all)
      const next = new Set(cur)
      if (next.has(projectDir)) next.delete(projectDir)
      else next.add(projectDir)
      return next.size >= all.size ? null : next
    })
  }
  function isolateProject(projectDir: string) {
    setHomeKeep(new Set([projectDir]))
  }
  function showAll() {
    setHomeKeep(null)
  }

  function handleExport() {
    if (!raw) return
    const csvDays = filteredDays.map((d) => {
      const { byModel, estimatedCostUsd: costUsd, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens } =
        sumDayTotals(Object.values(d.byProject))
      return { date: d.date, costUsd, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens, byModel }
    })
    const csv = buildUsageCsv(csvDays)
    const blob = new Blob([csv], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `usage-history-${raw.from}-${raw.to}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  if (loading && !raw) return <HistorySkeleton />
  if (raw && raw.days.length === 0) {
    return <EmptyState title="no sessions in range" hint="Widen the range or check back after your next session." />
  }
  if (!raw || !facet || !headline) return <HistorySkeleton />

  return (
    <div data-testid="history-dashboard" className="flex flex-col h-full">
      <h1 className="font-serif text-[42px] leading-tight tracking-tight text-fg px-4 pt-4">
        Where your <em className="italic text-accent">Claude time</em> goes
      </h1>
      <ControlBar
        measure={measure}
        onMeasure={setMeasure}
        range={range}
        onRange={setRange}
        projectsShown={keep === null ? allProjectRows.length : keep.size}
        projectsTotal={allProjectRows.length}
        fromDate={raw.from}
        toDate={raw.to}
        onRefresh={() => setTick((t) => t + 1)}
        onExport={handleExport}
        exportDisabled={filteredDays.length === 0}
      />
      <div className="flex-1 min-h-0 overflow-auto p-4 space-y-4">
        <Headline
          measure={measure}
          headline={headline}
          activeDays={facet.activeDays}
          projectsTouched={projectRows.length}
          totalSessions={facet.totals.sessionCount}
        />
        <BudgetStrip days={days} />
        {excluded && hasExclusions(excluded) && (
          <div
            data-testid="history-excluded-note"
            className="rounded-[10px] border border-line bg-bg-hi px-3 py-2 text-[11.5px] font-mono text-fg-faint"
            title="A project is a working directory. ~/.claude/projects holds one folder per path the CLI was ever launched from — throwaway /tmp dirs and test fixtures included — and a folder whose cwd can't be recovered from its transcripts is not a project. Their totals are stated here rather than silently folded into the charts."
          >
            {describeExclusions(excluded)}
          </div>
        )}
        {raw.legacyDates && raw.legacyDates.length > 0 && (
          <div
            data-testid="history-legacy-note"
            className="rounded-[10px] border border-line bg-bg-hi px-3 py-2 text-[11.5px] font-mono text-fg-faint"
          >
            {describeLegacyDates(raw.legacyDates)}
          </div>
        )}
        {/* Project face is force-scoped to the active project (see `keep`
            above) — nothing to facet with only one project ever shown, and
            no escape hatch to peek at others. Home face keeps the full
            multi-project filter. */}
        {navFace === 'home' && (
          <ProjectFacet
            chips={allProjectRows.map((r) => ({ projectDir: r.projectDir, value: r.value }))}
            keep={keep}
            onToggle={toggleProject}
            onIsolate={isolateProject}
            onShowAll={showAll}
          />
        )}
        <StackedTrend days={stackedDays} measure={measure} selected={selected} onSelect={setSelected} />
        <Ranking rows={projectRows} measure={measure} selected={selected} onSelect={setSelected} />
        {selected && selectedDrill && (
          <ProjectDrill
            projectDir={selected}
            totals={selectedDrill.totals}
            byModel={selectedDrill.byModel}
            toolBreakdown={selectedDrill.toolBreakdown}
            onClear={() => setSelected(null)}
          />
        )}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <ModelMix byModelTotals={facet.byModelTotals} />
          <LauncherMix byLauncherTotals={facet.byLauncherTotals} />
          <Concentration rows={projectRows} />
          <CachePanel totals={facet.totals} />
          <Rhythm days={facet.days} measure={measure} />
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <LoopEfficiency />
          <ValidationQuality />
          <TokenAttribution />
        </div>
      </div>
    </div>
  )
}

// Days finalized before once-per-call counting read high and can't be
// recounted (their transcripts are gone) — stated, never shown as exact.
function describeLegacyDates(dates: string[]): string {
  const last = dates.reduce((a, b) => (b > a ? b : a))
  const n = dates.length
  return `${n} ${n === 1 ? 'day' : 'days'} in this range (last: ${last}) were counted with the older method and read about two to three times too high; they cannot be recounted because their transcripts are gone.`
}

function HistorySkeleton() {
  return (
    <div className="p-4 space-y-4 animate-pulse">
      <div className="h-24 bg-bg-elev rounded" />
      <div className="h-16 bg-bg-elev rounded" />
      <div className="h-8 bg-bg-elev rounded" />
      <div className="h-56 bg-bg-elev rounded" />
      <div className="h-40 bg-bg-elev rounded" />
    </div>
  )
}
