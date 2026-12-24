'use strict';

/**
 * reaperHelpers.cjs — pure helpers for the dead-process reaper in scheduler.cjs.
 *
 * Kept in a separate lib file so they can be unit-tested without importing
 * scheduler.cjs (which requires electron/ipcMain).
 */

const fs = require('node:fs');
const path = require('node:path');
const { readLastResultObject } = require('./launchFailure.cjs');
const { detectRateLimitInLog } = require('../claude/rateLimitDetect.cjs');
const { pidAlive } = require('../process/pidAlive.cjs');
const { smArgv0 } = require('../process/procName.cjs');

/**
 * isClaudeArgv(argv) — strict claude-executor identity. Pure.
 *
 * Judges argv[0] (and argv[1] only for a node/bun-launched CLI) — never a
 * substring of the whole command line. 2026-10-25: a stray
 * `tail -F /tmp/claude-1000/.../x.log` matched /\bclaude\b/ and was adopted as
 * the executor of two pidless rows for up to 25 hours.
 */
function isClaudeArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== 'string') return false;
  const base = path.basename(argv[0]);
  if (base === 'claude' || base.startsWith('sm-claude-')) return true;
  if (base === 'node' || base === 'bun') {
    const a1 = typeof argv[1] === 'string' ? argv[1] : '';
    // A shebang-script claude launched through an sm-claude-* alias shows the
    // alias path as argv[1] (the kernel rewrites script argv), so accept it too.
    return /\/claude(\.js|\.mjs|\.cjs)?$/.test(a1) || a1.includes('/@anthropic-ai/claude-code/')
      || path.basename(a1).startsWith('sm-claude-');
  }
  return false;
}

/** Read /proc/<pid>/cmdline as an argv array; null when unreadable. */
function readArgv(pid) {
  try {
    const parts = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (parts.length && parts[parts.length - 1] === '') parts.pop();
    return parts;
  } catch {
    return null;
  }
}

/**
 * Return true if pid is alive AND its argv looks like a claude process
 * (isClaudeArgv). Guards against PID recycling. Where /proc/<pid>/cmdline
 * cannot be read (macOS, permission denied) or on win32, conservatively
 * returns true — never false-reap a live PID we cannot identify.
 *
 * Existence check delegates to the shared pidAlive() so EPERM counts as alive.
 */
function claudePidAlive(pid, { platform = process.platform } = {}) {
  if (!pid || typeof pid !== 'number' || pid <= 1) return false;
  if (!pidAlive(pid)) return false;
  if (platform === 'win32') return true;
  const argv = readArgv(pid);
  if (argv === null) return true;
  return isClaudeArgv(argv);
}

/**
 * findLiveProcessForJob(job, { worktreeDir }) → pid | null
 *
 * Positive liveness scan for a 'running' row whose `runtime.pid` is missing
 * (2026-09-06: a pidless row was reaped while its claude was still alive).
 *
 * Linux-`/proc` only. A candidate must pass isClaudeArgv AND either:
 *  - `/proc/<pid>/cwd` is `worktreeDir` or nested under it, or
 *  - argv[0] === smArgv0('job', job.slug) (every scheduler job spawn carries
 *    the slug in argv[0]).
 * There is deliberately no runCwd-nested match: it adopted a stray `tail -F`
 * on 2026-10-25 and is redundant now that argv[0] carries the slug.
 *
 * Returns the first matching pid, or null. On platforms without `/proc` it
 * returns null immediately.
 */
function findLiveProcessForJob(job, { worktreeDir, platform = process.platform } = {}) {
  if (platform === 'win32') return null; // no /proc — skip every read
  const slug = job?.slug;
  const want = slug ? smArgv0('job', slug) : null;
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return null;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!pid || pid <= 1) continue;

    const argv = readArgv(pid);
    if (!argv || !isClaudeArgv(argv)) continue;

    if (want && argv[0] === want) return pid;

    if (worktreeDir) {
      let cwdLink = null;
      try { cwdLink = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { /* exited / denied */ }
      if (cwdLink && (cwdLink === worktreeDir || cwdLink.startsWith(worktreeDir + path.sep))) return pid;
    }
  }
  return null;
}

/**
 * readSpawnedPidFromLog(logPath) → pid | null
 *
 * Recovers the pid a pidless row's spawn actually produced by reading the
 * run's own log — proof of life that pre-dates and is independent of the
 * `runtime.pid` persistence this reap path exists to route around (2026-09-13
 * incident: the mutate that stamps runtime.pid failed silently while the
 * spawn itself, and this exact log line, succeeded). Reads only the first
 * ~8KB — scheduler.cjs's spawnJob writes `[scheduler] spawned pid=<n> ...`
 * synchronously right after fork, always near the top of the log — so this
 * stays cheap against a multi-MB log. Pure IO, never throws: a missing file,
 * an empty file, or a log with no such line all return null.
 */
function readSpawnedPidFromLog(logPath) {
  if (!logPath) return null;
  let fd;
  try {
    fd = fs.openSync(logPath, 'r');
    const buf = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.toString('utf8', 0, bytesRead);
    const match = text.match(/\[scheduler\] spawned pid=(\d+)/);
    if (!match) return null;
    const pid = Number(match[1]);
    return Number.isFinite(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed / never opened */ }
    }
  }
}

/**
 * readLogMtimeMs(logPath) → number | null
 *
 * Same never-throws IO contract as logHasOutput — returns the run log's
 * last-modified time, or null when it can't be statted (missing file,
 * permission denied).
 */
function readLogMtimeMs(logPath) {
  if (!logPath) return null;
  try {
    return fs.statSync(logPath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * isLogFresh(logMtimeMs, now, windowMs) → boolean
 *
 * Pure predicate: true when a run log was modified within `windowMs` of
 * `now`. A log that grew recently is positive, independent proof its process
 * is still alive — stronger evidence than "no runtime.pid recorded", which is
 * only bookkeeping about a side-channel write that can fail on its own (see
 * readSpawnedPidFromLog's header). Returns false for a missing/invalid mtime
 * or window so a caller that couldn't stat the log falls through to the
 * existing reap logic rather than treating "unknown" as "fresh".
 */
function isLogFresh(logMtimeMs, now, windowMs) {
  if (typeof logMtimeMs !== 'number' || Number.isNaN(logMtimeMs)) return false;
  if (typeof windowMs !== 'number' || windowMs <= 0) return false;
  return (now - logMtimeMs) < windowMs;
}

/**
 * True when `logPath` exists and has non-zero content — the literal "did the
 * run dir produce any log output" check that gates whether a pidless reap may
 * assert `gateOutcome: 'never_ran'`. A run whose log has real bytes in it DID
 * run, regardless of whether classifyRunOutcome found a clean result event in
 * it — asserting never_ran in that case would be a false claim (see
 * resolvePidlessGateOutcome below).
 */
function logHasOutput(logPath) {
  if (!logPath) return false;
  try {
    return fs.statSync(logPath).size > 0;
  } catch {
    return false;
  }
}

/**
 * Gate-outcome for a pidless reap, once no live process was found for it.
 * `never_ran` is asserted ONLY when the run dir produced no log output at
 * all — mapOutcomeToGateOutcome's own 'no_result' → 'never_ran' mapping is
 * otherwise too broad here: a log with real content but no clean result event
 * (e.g. killed mid-turn) proves the job DID run, so that case is reported as
 * 'failed' instead of the false 'never_ran'.
 */
function resolvePidlessGateOutcome(outcome, hasOutput) {
  if (!hasOutput) return 'never_ran';
  const mapped = mapOutcomeToGateOutcome(outcome);
  return mapped === 'never_ran' ? 'failed' : mapped;
}

/**
 * Classify the terminal outcome of a completed run from the LAST
 * `{"type":"result"}` JSONL event of its log, read through
 * launchFailure.readLastResultObject (grows past 64 KB on a torn line).
 *
 * Returns:
 *   'success'      — last result event has subtype=success and is_error !== true
 *   'rate_limited' — the log tail shows the same rate-limit signal spawnJob's own
 *                    live-process check uses (detectRateLimitInLog, the shared
 *                    single source of truth) — a NEW, distinct outcome from
 *                    'failed' (PRD 1117): a rate-limited death is retryable, not
 *                    a genuine gate failure, and must never collapse into 'failed'
 *   'failed'       — last result event exists but indicates a genuine error
 *   'no_result'    — no result event found in the tail (process may have been killed
 *                    before emitting one, or the log is absent/empty)
 *   'unknown'      — unexpected error reading/parsing (outer catch)
 */
function classifyRunOutcome(logPath) {
  try {
    const lastResult = readLastResultObject(logPath);
    // ORDER IS LOAD-BEARING. The rate-limit check must come AFTER the success
    // determination, never before it. The CLI emits an informational
    // `rate_limit_event` with status:"allowed_warning" on essentially every
    // run once utilization is non-zero, and detectRateLimitInLog matches its
    // "rateLimitType" field — so checking first classified genuinely
    // SUCCESSFUL runs as rate_limited. Measured on 2026-09-05 against the
    // eight most recent runs whose own meta.json recorded exitCode:0 and
    // rateLimited:false, four came back 'rate_limited' (e.g.
    // 200-campaign-toolkit-weak-points-and-stuns: 55 turns, is_error:false,
    // terminalReasonFromHarness:'completed', landed commit 7fd05f7 — matched
    // purely on an allowed_warning five_hour event). In reapDeadRunningJobs
    // that resets a finished job to 'pending' to re-run shipped work AND
    // engages setPaused('rate_limit') with no rate limit in effect — strictly
    // worse than the terminal-'failed' bug the rate_limit branch was added to
    // fix. See the guard test in this file's __tests__ sibling.
    if (lastResult && lastResult.subtype === 'success' && lastResult.is_error !== true) return 'success';
    // Still checked ahead of 'no_result': a run killed mid-flight by a rate
    // limit may never emit a result event at all, and that is a rate-limited
    // death, not silence.
    if (detectRateLimitInLog(logPath)) return 'rate_limited';
    if (!lastResult) return 'no_result';
    return 'failed';
  } catch {
    return 'unknown';
  }
}

/**
 * Map classifyRunOutcome()'s four-way result onto the smaller, persisted
 * `gateOutcome` a job row carries. 'no_result' really means the verdict gate
 * never fired — the process died or was killed before it could emit one —
 * a different fact from 'failed' (a verdict event exists and says error,
 * i.e. the gate ran and went red). Collapsing both behind the same free-text
 * `error` string is exactly the ambiguity this field exists to remove.
 */
function mapOutcomeToGateOutcome(outcome) {
  switch (outcome) {
    case 'success': return 'passed';
    case 'failed': return 'failed';
    case 'no_result': return 'never_ran';
    default: return 'unknown';
  }
}

/**
 * resolveReapGateOutcome(outcome, resultText) → 'passed'|'failed'|'never_ran'|'unknown'
 *
 * The reaper's gateOutcome for a non-pidless dead row. Unlike
 * mapOutcomeToGateOutcome, 'passed' is NOT inferred from the CLI result
 * event's subtype=success — that only says the session ended cleanly, not
 * that a gate ran (Bilko job 1685 never ran its gate, printed no verdict, and
 * was stamped 'passed'). 'passed' requires the run's own LAST
 * `SCHEDULER_VERDICT:` line to say PASS. Each line is classified by
 * runVerify.cjs's scanSentinel (the one SCHEDULER_VERDICT parser), scanned
 * from the end so the final say wins. A `--json-schema` run's
 * structured_output.schedulerVerdict (same scanSentinel) is checked first.
 */
function lastVerdictLine(resultText, structuredOutput) {
  // Lazy require: runVerify.cjs is a larger module; keep this lib cheap to load.
  const { scanSentinel } = require('../../runVerify.cjs');
  const so = structuredOf(resultText, structuredOutput);
  if (so) {
    const v = scanSentinel({ resultText: '', structuredOutput: so }, []);
    if (v) return v;
  }
  if (typeof resultText !== 'string' || !resultText) return null;
  const lines = resultText.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const v = scanSentinel({ resultText: lines[i].replace(/\r$/, '') }, []);
    if (v) return v;
  }
  return null;
}

/**
 * The run's `--json-schema` structured output: the explicit object when the
 * caller has it, else the result text parsed as a JSON object (under
 * `--json-schema` the CLI's `result` is the structured output's string form).
 * null for text-only runs.
 */
function structuredOf(resultText, structuredOutput) {
  if (structuredOutput && typeof structuredOutput === 'object' && !Array.isArray(structuredOutput)) return structuredOutput;
  if (typeof resultText !== 'string') return null;
  const t = resultText.trim();
  if (!t.startsWith('{')) return null;
  try {
    const obj = JSON.parse(t);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} outcome classifyRunOutcome() result
 * @param {string|null} resultText the last result event's `result` string
 * @param {object|null} [structuredOutput] the last result event's `structured_output`
 */
function resolveReapGateOutcome(outcome, resultText, structuredOutput) {
  if (outcome === 'failed') return 'failed';
  if (outcome === 'no_result') return 'never_ran';
  if (outcome !== 'success') return 'unknown';
  const verdict = lastVerdictLine(resultText, structuredOutput);
  if (verdict === 'pass') return 'passed';
  if (verdict === 'fail') return 'failed';
  return 'unknown';
}

// Max times an orphaned job may be re-queued before giving up (marking failed).
// Single source of truth: both the in-app reaper (scheduler.cjs) and the external
// offline watchdog (watchdogHelpers.cjs) import this so their give-up budgets can
// never drift apart (they increment the SAME j.orphanRetries field).
const ORPHAN_REQUEUE_CAP = 5;

/**
 * selectReapableJobs(jobs, now, { pidAlive, grace }) → { reapable, warnings }
 *
 * Pure predicate (no IO — `pidAlive` is injected) deciding which 'running'
 * rows reapDeadRunningJobs() should finalize this cycle. Two distinct dead
 * shapes:
 *  - has a runtime.pid, but the process is gone (pidAlive(pid) === false):
 *    the existing, unchanged behaviour.
 *  - has NO runtime.pid at all: previously skipped forever ("spawn may be
 *    mid-flight; give it a cycle" with no age bound). Now reaped once
 *    `startedAt` is older than `grace` — the spawn never got far enough to
 *    record a pid and nothing pid-bound can ever catch it (see
 *    PIDLESS_SPAWN_GRACE_MS's header for why the grace window is safe).
 *
 * A pidless row whose `startedAt` is missing or unparseable is neither
 * reaped nor skipped silently — age can't be proven, so it is surfaced in
 * `warnings` instead (the caller logs it) and left alone.
 *
 * `findLiveProcess` (optional, `(job) → pid | null`) is consulted for a
 * pidless row ONLY once its age clears `grace` — i.e. right before it would
 * otherwise be terminalized. A pid it finds means the process is actually
 * alive despite the missing runtime.pid record: the row is diverted into
 * `recovered` (never `reapable`) so the caller can re-stamp the pid and leave
 * the row `running`, instead of terminalizing a job that is still doing real
 * work (2026-09-06 incident — see findLiveProcessForJob's header). Omitting
 * `findLiveProcess` (existing callers/tests) preserves prior behaviour
 * exactly: every pidless row past grace reaps, none are ever recovered.
 *
 * Two more optional injections, checked BEFORE `findLiveProcess`, for a
 * pidless row past grace (2026-09-13 incident — see readSpawnedPidFromLog's
 * and isLogFresh's own headers):
 *  - `getLogMtimeMs` (`(job) → number | null`): if the row's run log was
 *    modified within `logFreshWindowMs`, the row is skipped entirely — not
 *    pushed to `reapable` OR `recovered` — because a growing log is positive
 *    proof of life even with no pid evidence at all. One `warnings` entry is
 *    still emitted so a permanently-pidless-but-chatty row stays visible.
 *  - `getLogPid` (`(job) → pid | null`): reads the run's own log for the pid
 *    its spawn actually produced. If `pidAlive(pid)` is true, the row is
 *    diverted into `recovered` exactly like a `findLiveProcess` hit.
 * Both default to a no-op when omitted, so existing callers/tests are
 * unaffected.
 *
 * `finalizeOwned` (optional, `(job) → boolean`) covers the dead-PID shape:
 * a claude child exits BEFORE its spawnJob() has integrated the worktree
 * branch and written the terminal row, so for that whole window the row is
 * 'running' with a dead pid. Reaping it then races the fast-forward merge and
 * parks landed work as reaped_without_integration (family-frame 137,
 * 2026-10-10: park + merge in the same second). A true return skips the row
 * with a warning; the caller bounds how long it may keep answering true.
 */
/**
 * Pure, never-throws formatter for the dispatch-phase breadcrumb appended to
 * a pidless reap's reason string. Returns '' when the row carries no
 * breadcrumb at all (an older-build row, or one that never reached the
 * running-stamped mutate) so that case's message stays byte-identical to
 * the pre-breadcrumb text — nothing downstream that matches on it breaks.
 * A present `dispatchPhase` with a missing/unparseable `dispatchPhaseAt`
 * still names the phase, just without the `at <ts>` clause — the reaper
 * must stay a pure decision layer that cannot crash the tick over a
 * malformed timestamp.
 */
function formatDispatchPhaseSuffix(j) {
  if (!j || typeof j.dispatchPhase !== 'string' || !j.dispatchPhase) return '';
  const at = typeof j.dispatchPhaseAt === 'string' && !Number.isNaN(Date.parse(j.dispatchPhaseAt))
    ? j.dispatchPhaseAt
    : null;
  return at
    ? ` (last dispatch phase: ${j.dispatchPhase} at ${at})`
    : ` (last dispatch phase: ${j.dispatchPhase})`;
}

/**
 * resolvePidlessFailureOverride(job) → { verdict, landedCommit, reason } | null
 *
 * The evidence-before-failure guard this PRD adds (1173): a pidless reap
 * about to stamp 'failed' purely because `runtime.pid` was never recorded
 * must first check whether THIS ROW already carries a `landedCommit` — proof
 * (from an earlier dispatch of the same slug, since `landedCommit` is
 * deliberately never cleared by a reset — see scheduler.cjs's comment near
 * resetJobFields) that a real commit landed on the branch. Returns null when
 * there is no such evidence, leaving the existing 'failed' transition for a
 * genuinely-never-spawned row completely untouched.
 *
 * DESTINATION CHOICE — needs_review, never completed. `landedCommit` is
 * real git evidence (it is only ever stamped from an actual HEAD advance or
 * a proven branch-integration — see jobLandedCommitThisRun / the dead-pid
 * reap's own isBranchAlreadyIntegrated+computeCommittedDuringRun proof in
 * scheduler.cjs), so it is never speculative in the sense of "guessed before
 * the work ran". But the pidless-reap path performs NO fresh integration
 * check of its own for the CURRENT run (that proof only runs for the dead-pid
 * branch's `dead` entries with outcome==='success' — see
 * scheduler.cjs's integrationResults loop) — so at this call site there is no
 * re-verified guarantee that the recorded commit corresponds to *this*
 * dispatch rather than surviving, unreaped, from an earlier one. Real
 * evidence that under-specifies correspondence to the current run is exactly
 * the needs_review shape, not completed: a human (or the finish-protocol
 * commit-guard on the next dispatch) can resolve it conclusively with
 * `git show <sha>`, but this pure predicate must not guess.
 */
function resolvePidlessFailureOverride(job) {
  const landedCommit = job?.landedCommit || null;
  if (!landedCommit) return null;
  return {
    verdict: 'pidless_reap_with_landed_commit',
    landedCommit,
    reason: `pidless reap found no runtime.pid, but this row already carries landedCommit ${landedCommit} — routing to needs_review instead of failed; verify with \`git show ${landedCommit}\``,
  };
}

/**
 * True for a mission row whose mission has not ended. The one rule for every path
 * that ends or resumes a job: only the mission loop's own result, written by
 * spawnJob, may complete such a row or land its branch. One maker run says nothing
 * about the mission, so each path sends the row back to the queue instead.
 * The row's status decides, never missionProgress: progress survives a reset and
 * is written before the branch lands.
 */
function isUnfinishedMission(job) {
  return Boolean(job?.mission) && job.status !== 'completed' && job.status !== 'skipped';
}

function selectReapableJobs(jobs, now, {
  pidAlive, grace, findLiveProcess, getLogMtimeMs, getLogPid, logFreshWindowMs, finalizeOwned, loopInFlight,
} = {}) {
  const reapable = [];
  const warnings = [];
  const recovered = [];
  /** pid -> slug that records/was recovered with it */
  const claimedPids = new Map();
  for (const r of jobs ?? []) {
    if (r.status === 'running' && r.runtime?.pid) claimedPids.set(r.runtime.pid, r.slug);
  }
  for (const j of jobs ?? []) {
    if (j.status !== 'running') continue;
    // Between a mission's maker runs there is no live pid, for as long as judging takes.
    if (typeof loopInFlight === 'function' && loopInFlight(j)) continue;
    const pid = j.runtime?.pid;
    if (pid) {
      if (pidAlive(pid)) continue;
      if (typeof finalizeOwned === 'function' && finalizeOwned(j)) {
        warnings.push({ slug: j.slug, reason: `pid ${pid} exited but its spawnJob is still finalizing (integration in flight)` });
        continue;
      }
      reapable.push({ slug: j.slug, pid, pidless: false });
      continue;
    }
    const startedAt = Date.parse(j.startedAt ?? '');
    if (Number.isNaN(startedAt)) {
      warnings.push({ slug: j.slug, reason: 'pidless row with missing/unparseable startedAt — cannot prove age' });
      continue;
    }
    const ageMs = now - startedAt;
    if (ageMs < grace) continue; // spawn may still be mid-flight

    const logMtimeMs = typeof getLogMtimeMs === 'function' ? getLogMtimeMs(j) : null;
    if (isLogFresh(logMtimeMs, now, logFreshWindowMs)) {
      warnings.push({
        slug: j.slug,
        reason: `pidless row skipped — run log modified ${Math.round((now - logMtimeMs) / 1000)}s ago, still alive by log evidence`,
      });
      continue; // neither reapable nor recovered — the log proves it's alive
    }

    const logPid = typeof getLogPid === 'function' ? getLogPid(j) : null;
    if (logPid && pidAlive(logPid)) {
      recovered.push({ slug: j.slug, pid: logPid });
      continue;
    }

    // A row with no run log never reached the spawn — a /proc scan can only
    // misattribute a stray process to it.
    const livePid = (typeof findLiveProcess === 'function' && Number.isFinite(logMtimeMs))
      ? findLiveProcess(j) : null;
    if (livePid) {
      const holder = claimedPids.get(livePid);
      if (holder && holder !== j.slug) {
        warnings.push({
          slug: j.slug,
          reason: `pid ${livePid} not recovered for ${j.slug} — already claimed by ${holder}`,
        });
      } else {
        claimedPids.set(livePid, j.slug);
        recovered.push({ slug: j.slug, pid: livePid });
        continue;
      }
    }
    reapable.push({
      slug: j.slug,
      pid: null,
      pidless: true,
      reason: `reaped: no runtime.pid recorded after ${Math.round(grace / 60_000)}m — spawn never completed${formatDispatchPhaseSuffix(j)}`,
      failureOverride: resolvePidlessFailureOverride(j),
    });
  }
  return { reapable, warnings, recovered };
}

/**
 * isAlreadySatisfiedOnMain(commits) → { sha, verdict, reason } | null
 *
 * Pure decision layer for the finish-protocol commit-guard's second,
 * independently-evidenced route to 'completed' (PRD 1136). The commit-guard
 * in scheduler.cjs parks a clean exit / no-commit / clean-tree run as
 * `needs_review` ("finish protocol incomplete") because that shape is
 * normally the strongest signal that nothing happened — but it is also
 * exactly the shape a run produces when its PRD's work was ALREADY merged to
 * main before the run dispatched (2026-09-06: 1133-reaper-must-verify-
 * integration-before-completed and 1134-land-stranded-sm-job-branches, both
 * false-negatived this way and then auto-fix-minted a redundant `-fix-`
 * child against a codebase where the change was already present).
 *
 * Takes the already-git-queried list of commit SHAs (newest first, caller's
 * job — see scheduler.cjs's findSatisfyingCommitOnMain) that are reachable
 * from `main`, newer than the job's `queuedAt`, and touch the PRD's own
 * declared paths. Returns the winning verdict naming the satisfying sha, or
 * `null` when there is no such commit — the caller must then leave the
 * existing 'finish protocol incomplete' → needs_review verdict untouched.
 * This function never widens what counts as evidence; it only decides what
 * to do once the caller's git query has already proven a satisfying commit
 * exists, so it can never turn a genuine no-op into a false 'completed'.
 *
 * Fix-chain guard (PRD 5402): `opts = { slug, jobs }` (queue rows). Returns
 * null while ANY fix PRD of this job — slug `<slug>-fix-*` (fixPlanSlug.cjs
 * naming) or a row whose `fixes` names it — is pending, running,
 * investigating or needs_review. A chain row is one whose `fixOf` (parent
 * slug the scheduler records when it authors a fix plan; resolveFixPlanPath
 * names it '<parallelGroup padded>-fix-<base>', e.g. '099-fix-foo') names this
 * job, or — legacy rows without fixOf — whose slug maps by leading number
 * ('5384-fix-foo' → '5384-foo'), or whose `fixes` names it. Pending: the fix chain is still deciding, and
 * completing here would release dependents to race it (2026-12-06, 5384).
 * Commits recorded as a chain row's `landedCommit` (how runs are attributed
 * to commits) whose run ended FAIL (row status failed/needs_review, or a
 * verifierVerdict of FAIL/REFUTED) are dropped as evidence; commit messages
 * are never parsed.
 */
const OPEN_FIX_STATUSES = new Set(['pending', 'running', 'investigating', 'needs_review']);

function rowFixesSlug(row, slug) {
  const f = row && row.fixes;
  if (typeof f === 'string') return f === slug;
  if (Array.isArray(f)) return f.some((x) => x === slug || (x && (x.prd === slug || x.slug === slug)));
  return false;
}

/** Parent slug a fix plan heals: its recorded `fixOf` first, else legacy number mapping '5384-fix-foo' → '5384-foo'. Shared with scheduler.cjs healTargetForFix. */
function fixParentSlug(fixSlug, fixOf) {
  if (typeof fixOf === 'string' && fixOf) return fixOf;
  return typeof fixSlug === 'string' ? fixSlug.replace(/^(\d+)-fix-/, '$1-') : fixSlug;
}

function isFixChainRow(row, slug) {
  if (!row || typeof row.slug !== 'string' || row.slug === slug) return false;
  return fixParentSlug(row.slug, row.fixOf) === slug || rowFixesSlug(row, slug);
}

function runFailed(row) {
  if (row.status === 'failed' || row.status === 'needs_review') return true;
  return typeof row.verifierVerdict === 'string' && /^(fail|refuted)/i.test(row.verifierVerdict);
}

function shaMatches(a, b) {
  if (!a || !b) return false;
  const n = Math.min(a.length, b.length);
  return n >= 7 && a.slice(0, n) === b.slice(0, n);
}

function isAlreadySatisfiedOnMain(commits, opts = {}) {
  if (!Array.isArray(commits) || commits.length === 0) return null;
  const { slug, jobs } = opts || {};
  let pool = commits;
  if (slug && Array.isArray(jobs)) {
    const chain = jobs.filter((r) => isFixChainRow(r, slug));
    if (chain.some((r) => OPEN_FIX_STATUSES.has(r.status))) return null;
    const failedShas = [...chain, ...jobs.filter((r) => r && r.slug === slug)]
      .filter((r) => typeof r.landedCommit === 'string' && r.landedCommit && runFailed(r))
      .map((r) => r.landedCommit);
    pool = commits.filter((c) => !failedShas.some((f) => shaMatches(c, f)));
    if (pool.length === 0) return null;
  }
  const sha = pool[0];
  return {
    sha,
    verdict: 'already_satisfied_on_main',
    reason: `already satisfied by ${sha} — a commit on main newer than this run's queuedAt already touches this PRD's declared paths`,
  };
}

/**
 * resolveCommitGuardOutcome(guardVerdict, satisfyingCommits) → verdict | null
 *
 * The full finalize-time decision this PRD adds: takes commitGuardVerdict's
 * own output (scheduler.cjs) plus the already-git-queried satisfying-commit
 * list (scheduler.cjs's findSatisfyingCommitOnMain) and decides which verdict
 * actually wins. Only ever touches the 'silent_no_op' shape — a guardVerdict
 * of null (no violation) or 'uncommitted_changes' (real dirt left behind)
 * passes through completely untouched, so this can never weaken the
 * uncommitted-changes guarantee PRD 1133 introduced. Pure — no I/O, no git —
 * so the whole finalize decision is directly unit-testable without spawning
 * a real job.
 */
function resolveCommitGuardOutcome(guardVerdict, satisfyingCommits, opts) {
  if (!guardVerdict || guardVerdict.verdict !== 'silent_no_op') return guardVerdict ?? null;
  const satisfied = isAlreadySatisfiedOnMain(satisfyingCommits, opts);
  if (!satisfied) return guardVerdict;
  return { verdict: satisfied.verdict, reason: satisfied.reason, satisfyingSha: satisfied.sha };
}

module.exports = {
  fixParentSlug,
  claudePidAlive,
  isClaudeArgv,
  classifyRunOutcome,
  mapOutcomeToGateOutcome,
  resolveReapGateOutcome,
  ORPHAN_REQUEUE_CAP,
  isUnfinishedMission,
  selectReapableJobs,
  findLiveProcessForJob,
  logHasOutput,
  resolvePidlessGateOutcome,
  resolvePidlessFailureOverride,
  isAlreadySatisfiedOnMain,
  resolveCommitGuardOutcome,
  formatDispatchPhaseSuffix,
  readSpawnedPidFromLog,
  readLogMtimeMs,
  isLogFresh,
};
