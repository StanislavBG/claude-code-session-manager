const sessionSlots = require('./sessionSlots.cjs');

// The global sessionSlots pool (default 5, [0,10]) is machine-wide and
// project-blind: all of it can land on one project. Measured 2026-08-31 in a
// sibling project — 4 concurrent executors, loadavg 25.89/14 cores, one test
// process pinned at 522% CPU for 30 minutes — CPU contention silently
// downgraded that project's own timing-sensitive test gate into a no-op
// ("CONTENDED ... load/core 1.92 > 0.50"). This is an INNER constraint layered
// under the existing pool (schedulerBatch.cjs's pickForProject), never a
// second pool — sessionSlots.acquire() in spawnJob is untouched and remains
// the outer limit. Override with SM_PROJECT_JOB_CAP (integer, clamped to
// [1, sessionSlots.MAX_SLOTS]).
//
// It limits what the picker starts. Resumes launch directly and may go
// past it, by decision: resume recovery (one attempt per park, one per
// pass when the CPU is busy), an approved tool confirmation and continueJob.
// Each still needs a machine-wide slot. Waiting for a place in the project
// could leave a parked job behind a busy queue for hours.
const DEFAULT_PROJECT_JOB_CAP = 2;

/** Per-project concurrent-job cap. `cwd` is accepted for future per-project
 * tuning; today every project shares the same default/env-overridden value. */
function projectJobCap(cwd) { // eslint-disable-line no-unused-vars
  if (process.env.SM_PROJECT_JOB_CAP !== undefined) {
    const parsed = parseInt(process.env.SM_PROJECT_JOB_CAP, 10);
    if (Number.isFinite(parsed)) {
      return Math.min(sessionSlots.MAX_SLOTS, Math.max(1, parsed));
    }
  }
  return DEFAULT_PROJECT_JOB_CAP;
}

module.exports = {
  DEFAULT_PROJECT_JOB_CAP,
  projectJobCap,
  // Steady-state billing-usage poll cadence (success path). Drives when the
  // `when-available` policy notices the 5h window crossing the utilization
  // threshold — i.e. when to stop (util ≥ threshold) and start (util < threshold)
  // jobs around the 5-hour limit. Reset-time resume is scheduled exactly (not
  // poll-bound), so 1 min only bounds how late we react to utilization drift
  // (e.g. freed host memory unblocking a pending job in another project).
  // Tradeoff accepted: this raises billing.fetchUsage() calls from 6x/hour to
  // 60x/hour against Anthropic's usage endpoint (src/main/usage.cjs) — not a
  // job-execution cost, just a lighter-weight polling GET.
  POLL_INTERVAL_MS: 60_000,
  // Exponential backoff floor for polling retries after transient failures.
  POLL_MIN_INTERVAL_MS: 90_000,
  // Cadence for refreshing the AppStatusBar's 5h-usage chip (billing meter).
  USAGE_REFRESH_INTERVAL_MS: 15_000,
  // Timeout for HTTP requests to Anthropic API (billing endpoint, etc).
  HTTP_TIMEOUT_MS: 30_000,
  HTTP_RETRY_DELAY_MS: 1_000,
  OFFSET_MINUTES_MAX: 180,
  MAX_JOB_DURATION_MS: 4 * 60 * 60_000,
  SUPERVISOR_INTERVAL_MS: 15 * 60_000,
  SUPERVISOR_PROBE_STALE_MS: 10 * 60_000,
  // Trailing-edge debounce window for schedule:state broadcasts. A burst of
  // mutations (boot reverify healing several rows, poll-loop refreshes,
  // queue-linter fixups) arms one timer and sends a single push with the
  // latest state, instead of one full-payload IPC broadcast per mutation.
  // Lone mutations still arrive promptly (~200ms). State-machine transitions
  // (pause/resume, job start/finish/reap/reset) bypass this via
  // broadcast({ flush: true }).
  BROADCAST_COALESCE_MS: 200,
  // reconcile() pass duration above which a single warn-level breakdown is
  // logged (per-phase ms, PRD file count, resolved dir count) — the only
  // evidence trail for a slow pass otherwise requires hand-timing the scan
  // from a throwaway script. Baseline measured 2026-09-13 on a machine with
  // ~160 PRD dirs: allProjectCwds() ~270ms x5/pass, resolvePrdsDirs()
  // ~430ms, historyTerminalBySlug() ~418ms over 784 entries — a healthy pass
  // today is comfortably under 2s; this should trip well before a
  // regression back toward those numbers compounds into the reported
  // "schedule.state timed out after 5000ms" toast.
  RECONCILE_SLOW_PASS_MS: 2_000,
  // Terminal (completed/failed) jobs older than this move from queue.json's
  // hot jobs[] into the append-only history.jsonl sidecar. See
  // src/main/lib/scheduler/queueHistory.cjs.
  HISTORY_RETENTION_MS: 7 * 24 * 60 * 60_000,
  // Cadence for the in-app intraday refresher that keeps TODAY's History
  // rollup line current (see historyAggregator.cjs's refreshIntradayToday).
  // Cheap: LRU-warm live parse, no full transcript re-read.
  HISTORY_INTRADAY_REFRESH_MS: 5 * 60_000,
  // A 'quarantined' PRD (no createdVia provenance) sitting un-adopted past
  // this age is escalated: warn-logged naming project + slug + age, and
  // surfaced distinctly on Home (see homeNeedsYou.ts's matching constant)
  // so it cannot be stranded indefinitely with nothing looking at it — see
  // findStaleQuarantinedJobs in scheduler.cjs.
  QUARANTINE_ESCALATE_MS: 24 * 60 * 60_000,

  // A project with pending work, nothing of its own running, and an oldest
  // pending job older than this — while some OTHER project is dispatching —
  // is STARVED (findStarvedProjects, schedulerBatch.cjs; PRD 1087). Written
  // against 2026-09-01: social-signals-trader (8 pending) got zero starts
  // for 3.5 h while starry-night-ships took every freed slot, because the
  // cross-project sort key was the per-project PRD number (fixed by PRD
  // 1086). Escalation only — warn + audit, never dispatch.
  STARVATION_ESCALATE_MS: 45 * 60_000,

  // A project still meeting findStarvedProjects' STARVED verdict past THIS
  // (later) threshold gets a bounded, automated consequence beyond the
  // repeating project_starved WARN above: a one-shot 'project_starve_escalated'
  // audit event + a user-facing toast naming the project and the last tick's
  // hold reason (scheduler.cjs's `lastTick`). Escalation only — never
  // auto-resets, auto-cancels, or bypasses a gate; the queue's own state is
  // untouched. The 2026-09-12 audit log showed /home/bilko/Projects/Bilko
  // emit project_starved for 19h straight (ageMs 60.5M → 68.9M) with zero
  // consequence and no toast — this is the fix. Latched per-cwd so the SAME
  // starve stretch escalates exactly once; the latch resets the moment that
  // cwd stops appearing in findStarvedProjects.
  STARVE_ESCALATION_MS: 60 * 60_000,

  // A RUNNING job that has overrun its own PRD's `estimateMinutes` by this
  // factor is escalated. Distinct from MAX_JOB_DURATION_MS (4h), which is a
  // deadman kill: a 20-minute PRD still running at 3h is 9x over estimate but
  // comfortably under the deadman, and if it keeps writing to its log the
  // 20-minute IDLE_OUTPUT_KILL_MS watchdog never fires either — so before
  // this, the ONLY signal was a human happening to notice. This escalates,
  // it does NOT kill: overrunning is evidence of trouble, not proof of it,
  // and killing on an estimate would murder legitimately-slow work.
  // Override with SM_JOB_OVERRUN_FACTOR.
  JOB_OVERRUN_FACTOR: 3,
  // Floor so a tiny estimate can't escalate almost immediately — a 5-minute
  // PRD at 3x is 15 minutes, which is noise. Override with
  // SM_JOB_OVERRUN_FLOOR_MINUTES.
  JOB_OVERRUN_FLOOR_MS: 45 * 60_000,

  // Wall-clock KILL budget (distinct from JOB_OVERRUN_FACTOR/JOB_OVERRUN_FLOOR_MS
  // above, which only ever ESCALATE — log + audit, deliberately never kill).
  // This one ACTS: a RUNNING job past `budgetMs = clamp(estimateMinutes *
  // JOB_BUDGET_FACTOR, JOB_BUDGET_FLOOR_MS, JOB_BUDGET_CEILING_MS)` is
  // SIGTERMed and parked needs_review. Calibrated against 606 run-meta
  // records since 2026-08-25: p50=13m, p90=60m, max=240m, against a
  // concurrencyCap of 4 — two 4h outliers hold half the machine's dispatch
  // capacity for an afternoon with nothing noticing or acting on it. Override
  // with SM_JOB_BUDGET_FACTOR / SM_JOB_BUDGET_FLOOR_MINUTES /
  // SM_JOB_BUDGET_CEILING_MINUTES.
  JOB_BUDGET_FACTOR: 3,
  JOB_BUDGET_FLOOR_MS: 45 * 60_000,
  JOB_BUDGET_CEILING_MS: 180 * 60_000,

  // A 'running' row with no runtime.pid recorded (spawnJob's status:running
  // mutate at scheduler.cjs:~3524 landed, but the pid-bearing runtime={}
  // mutate that follows executeJob's spawn callback never did — the spawn
  // itself never got far enough to produce a pid) is presumed dead once it
  // is older than this. Must comfortably exceed the longest observed gap
  // between those two mutates; the 2026-09-01 repro sat pidless for 464
  // minutes with an empty run dir, so 10 minutes is a wide margin above any
  // legitimate spawn-in-flight window, not a tight one.
  PIDLESS_SPAWN_GRACE_MS: 10 * 60_000,

  // A job sitting in 'investigating' longer than this, with no live probe
  // process behind it, is stranded — spawnInvestigation's own onExit/catch
  // restore only runs inside the process that spawned the probe, so an app
  // restart mid-probe leaves the row frozen forever (see
  // findStrandedInvestigations in scheduler.cjs). The investigation deadman
  // (MAX_INVESTIGATION_DURATION_MS, scheduler.cjs) already SIGKILLs a probe
  // at 30 minutes, so 60 minutes gives a full deadman-kill-plus-onExit cycle
  // of slack before treating a row as abandoned rather than merely slow.
  // Observed incident: burrow's 834-session-summary-... sat 'investigating'
  // for 1653 minutes (27.5h) after its probe had already finished and
  // recorded finishedAt+exitCode.
  INVESTIGATION_MAX_MS: 60 * 60_000,

  // CPU-load launch gate (loadGate.cjs): holds NEW executors while the
  // 1-minute load average per core exceeds this. Bands by a ~1-minute CPU
  // sample (nice counts as busy, iowait does not; it is logged as cpuIowait):
  // under half busy stands down; 50-85% holds, then one job goes through at
  // 45 minutes (load_gate_yielded); 85%+ holds and never launches, with a
  // load_gate_escalated audit row and toast every 45 minutes. No sample
  // yields at the limit (it cannot prove saturation). The dynamic complement
  // to DEFAULT_PROJECT_JOB_CAP above — that cap is static and project-local;
  // this sees the machine. Observed 2026-09-01: 4 Godot test batteries under
  // Xvfb, loadavg 12.95 / 14 cores = 0.93, every battery stretching past its
  // executor's own timeout and spawning fix-chain reruns. 0.85 leaves one
  // core's worth of headroom on a saturated box; override with
  // SM_LOAD_GATE_PER_CORE (float, clamped to [0.25, 4]; 0 disables).
  LOAD_GATE_PER_CORE: 0.85,
  loadGateThreshold,

  // A `quietMachine: true` PRD (PRD 1107 — see quietMachineLease.cjs +
  // schedulerBatch.cjs's pickNextBatch) waits for zero other jobs to be
  // running machine-wide before it dispatches, so its own timing-sensitive
  // acceptance criteria (frame time, performance fences) aren't measured
  // under CPU contention. A queue's worth of ordinary jobs must never wedge
  // behind one waiting forever: past this many ms of waiting it dispatches
  // anyway, stamped `quietLeaseDegraded: true`. Override with
  // SM_QUIET_MACHINE_WAIT_MINUTES (integer minutes, clamped to [1, 1440]).
  DEFAULT_QUIET_MACHINE_WAIT_MS: 30 * 60_000,
  quietMachineWaitMs,

  // Environment enforcement (jobSandboxPolicy.cjs + guard-tool-risk): what a
  // job's environment profile would block — OS sandbox required but
  // unavailable, WebFetch/WebSearch not allowed, host off the allow-list.
  // 'report' (the default for a machine's first week, PRD 3942): appends an
  // 'environment_would_block' audit record and blocks nothing. The week runs
  // from environmentReportSince, persisted once in scheduler runtime state
  // (schedulerRuntimeState.ensureEnvironmentReportSince) the first time this
  // is evaluated; ENVIRONMENT_REPORT_WINDOW_MS later the machine switches to
  // 'enforce' by itself: a job whose environment needs the OS sandbox and
  // cannot get it parks needs_review 'environment_unavailable: <missing
  // deps>', and the hook denies WebFetch/WebSearch the environment
  // disallows. The readiness banner names the switch date and any missing
  // packages. SM_ENVIRONMENT_ENFORCEMENT=report|enforce overrides both ways
  // ('report' always wins); anything else follows the persisted week.
  DEFAULT_ENVIRONMENT_ENFORCEMENT: 'report',
  ENVIRONMENT_REPORT_WINDOW_MS: 7 * 24 * 60 * 60_000,
  environmentEnforcement,
  environmentEnforcementStatus,
};

/**
 * @param {{ now?: number, statePath?: string }} [opts]
 * @returns {{ mode: 'report'|'enforce', source: 'env'|'report-week'|'unpersisted', reportSince: number|null, enforceFrom: number|null }}
 */
function environmentEnforcementStatus({ now = Date.now(), statePath } = {}) {
  const raw = String(process.env.SM_ENVIRONMENT_ENFORCEMENT || '').trim().toLowerCase();
  if (raw === 'report') return { mode: 'report', source: 'env', reportSince: null, enforceFrom: null };
  if (raw === 'enforce') return { mode: 'enforce', source: 'env', reportSince: null, enforceFrom: null };
  let since;
  try {
    since = require('./schedulerRuntimeState.cjs').ensureEnvironmentReportSince({ now, ...(statePath ? { statePath } : {}) });
  } catch {
    // Cannot persist the start of the week: stay in the safe default rather
    // than park every sandbox-required job.
    return { mode: module.exports.DEFAULT_ENVIRONMENT_ENFORCEMENT, source: 'unpersisted', reportSince: null, enforceFrom: null };
  }
  const enforceFrom = since + module.exports.ENVIRONMENT_REPORT_WINDOW_MS;
  return { mode: now >= enforceFrom ? 'enforce' : 'report', source: 'report-week', reportSince: since, enforceFrom };
}

/**
 * @param {{ now?: number, statePath?: string }} [opts]
 * @returns {'report'|'enforce'}
 */
function environmentEnforcement(opts) {
  return environmentEnforcementStatus(opts).mode;
}

function quietMachineWaitMs() {
  const raw = process.env.SM_QUIET_MACHINE_WAIT_MINUTES;
  if (raw === undefined || raw === '') return module.exports.DEFAULT_QUIET_MACHINE_WAIT_MS;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return module.exports.DEFAULT_QUIET_MACHINE_WAIT_MS;
  return Math.min(1440, Math.max(1, parsed)) * 60_000;
}

function loadGateThreshold() {
  const raw = process.env.SM_LOAD_GATE_PER_CORE;
  if (raw === undefined || raw === '') return module.exports.LOAD_GATE_PER_CORE;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return module.exports.LOAD_GATE_PER_CORE;
  if (parsed <= 0) return 0; // explicit disable
  return Math.min(4, Math.max(0.25, parsed));
}
