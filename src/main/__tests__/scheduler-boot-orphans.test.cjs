/**
 * scheduler-boot-orphans.test.cjs — boot-time reconciliation of 'running' jobs
 * left behind by an app crash/restart (PRD 686: consolidated in from the
 * external watchdog's reconcileQueueOffline(), which is now deleted from
 * src/main/lib/scheduler/watchdogHelpers.cjs).
 *
 * Covers:
 *   - a proven-alive row is ADOPTED (left running, never signalled) and only
 *     proven-dead / exited rows are finalized (partitionBootOrphans)
 *   - a run the scheduler stopped itself (budget, idle, memory cap) fails; an
 *     outside kill re-queues (readBootRunOutcome + applyOrphanOutcome)
 *   - the ORPHAN_REQUEUE_CAP re-queue/exhaustion boundary (applyOrphanOutcome)
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-boot-orphans.test.cjs
 */

'use strict';

const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  writeSupervisorRecord,
} = require('../lib/scheduler/jobSupervisorRecord.cjs');
const {
  partitionBootOrphans,
  readBootRunOutcome,
  applyOrphanOutcome,
} = require('../scheduler.cjs');
const { ORPHAN_REQUEUE_CAP } = require('../lib/scheduler/reaperHelpers.cjs');

function spawnStub() {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
}

function withRunsDir(fn) {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-boot-runs-'));
  try { return fn(runsDir); } finally { fs.rmSync(runsDir, { recursive: true, force: true }); }
}

test('a running row with a live pid survives boot untouched — adopted, no kill issued', () => {
  const child = spawnStub();
  const killSpy = vi.spyOn(process, 'kill');
  try {
    const jobs = [{ slug: 'alive-orphan', status: 'running', runtime: { pid: child.pid } }];
    const { immediate, adopted } = partitionBootOrphans(jobs, { pidAlive: (pid) => pid === child.pid, runsDir: os.tmpdir() });
    assert.deepEqual(adopted, ['alive-orphan']);
    assert.deepEqual(immediate, []);
    assert.equal(killSpy.mock.calls.length, 0, 'boot classification must never signal an executor');
    assert.equal(jobs[0].status, 'running', 'the row must not transition');
  } finally {
    killSpy.mockRestore();
    child.kill();
  }
});

test('a dead-pid row and a pidless row with no liveness evidence are finalized', () => {
  const jobs = [
    { slug: 'dead-orphan', status: 'running', runtime: { pid: 222 } },
    { slug: 'no-pid-orphan', status: 'running', runtime: {} },
    { slug: 'not-running', status: 'pending' },
  ];
  const { immediate, adopted } = partitionBootOrphans(jobs, { pidAlive: () => false, runsDir: os.tmpdir() });
  assert.deepEqual(immediate.sort(), ['dead-orphan', 'no-pid-orphan']);
  assert.deepEqual(adopted, []);
});

test('a pidless row is adopted on any one of the reaper liveness signals', () => {
  const job = () => ({ slug: 'p', status: 'running', runtime: {} });
  const base = { pidAlive: (pid) => pid === 77, runsDir: os.tmpdir(), now: 1_000_000 };
  assert.deepEqual(partitionBootOrphans([job()], { ...base, getLogMtimeMs: () => 999_000, logFreshWindowMs: 5_000 }).adopted, ['p'], 'fresh log');
  assert.deepEqual(partitionBootOrphans([job()], { ...base, getLogPid: () => 77 }).adopted, ['p'], 'log pid alive');
  assert.deepEqual(partitionBootOrphans([job()], { ...base, getLogMtimeMs: () => 1_000, findLiveProcess: () => 88 }).adopted, ['p'], '/proc scan');
  assert.deepEqual(partitionBootOrphans([job()], { ...base, getLogMtimeMs: () => 1_000, logFreshWindowMs: 5_000 }).immediate, ['p'], 'stale log');
});

test('/proc fallback: no run log → immediate without scanning; claimed pid never adopted twice', () => {
  const rows = () => [
    { slug: 'a', status: 'running', runtime: {} },
    { slug: 'b', status: 'running', runtime: {} },
  ];
  const base = { pidAlive: () => false, runsDir: os.tmpdir(), now: 1_000_000 };
  // incident shape: no run logs, stub returns the same pid for both
  const calls = [];
  const noLog = partitionBootOrphans(rows(), { ...base, findLiveProcess: (j) => { calls.push(j.slug); return 973753; } });
  assert.deepEqual(noLog.immediate, ['a', 'b']);
  assert.deepEqual(noLog.adopted, []);
  assert.deepEqual(calls, [], 'no scan without a run log');
  // logs exist: first adopts, second refused for the same pid
  const dup = partitionBootOrphans(rows(), { ...base, getLogMtimeMs: () => 1_000, findLiveProcess: () => 973753 });
  assert.deepEqual(dup.adopted, ['a']);
  assert.deepEqual(dup.immediate, ['b']);
  // pid recorded on another running row is refused
  const held = [{ slug: 'h', status: 'running', runtime: { pid: 973753 } }, { slug: 'x', status: 'running', runtime: {} }];
  const r = partitionBootOrphans(held, { ...base, pidAlive: (p) => p === 973753, getLogMtimeMs: () => 1_000, findLiveProcess: () => 973753 });
  assert.deepEqual(r.adopted, ['h']);
  assert.deepEqual(r.immediate, ['x']);
});

test('a row whose supervisor record says exited is finalized from its meta, not adopted', () => {
  withRunsDir((runsDir) => {
    const runDir = path.join(runsDir, 'run-1');
    fs.mkdirSync(runDir, { recursive: true });
    writeSupervisorRecord({ runDir, slug: 'exited-row', pid: 4242, runId: 'run-1', startedAt: Date.now() });
    fs.writeFileSync(path.join(runDir, 'exited-row.meta.json'), JSON.stringify({ slug: 'exited-row', exitCode: 0 }));
    const job = { slug: 'exited-row', status: 'running', runId: 'run-1', runtime: { pid: 4242 } };
    // Even with the pid reported alive (recycled/lingering), the exit marker wins.
    const { immediate, adopted } = partitionBootOrphans([job], { pidAlive: () => true, runsDir });
    assert.deepEqual(immediate, ['exited-row']);
    assert.deepEqual(adopted, []);
    applyOrphanOutcome(job, 'success', '', 'abc123');
    assert.equal(job.status, 'completed');
  });
});

test('a record with a live, same-identity pid is adopted; a dead record without an exit marker is finalized', () => {
  withRunsDir((runsDir) => {
    const runDir = path.join(runsDir, 'run-2');
    fs.mkdirSync(runDir, { recursive: true });
    writeSupervisorRecord({ runDir, slug: 'live-rec', pid: 31337, runId: 'run-2', startedAt: Date.now() });
    writeSupervisorRecord({ runDir, slug: 'dead-rec', pid: 31338, runId: 'run-2', startedAt: Date.now() });
    const jobs = [
      { slug: 'live-rec', status: 'running', runId: 'run-2', runtime: { pid: 31337 } },
      { slug: 'dead-rec', status: 'running', runId: 'run-2', runtime: { pid: 31338 } },
    ];
    const { immediate, adopted } = partitionBootOrphans(jobs, { pidAlive: (pid) => pid === 31337, identityOf: () => null, runsDir });
    assert.deepEqual(adopted, ['live-rec']);
    assert.deepEqual(immediate, ['dead-rec']);
  });
});

test('partitionBootOrphans ignores non-running jobs entirely', () => {
  const jobs = [
    { slug: 'a', status: 'completed', runtime: { pid: 1 } },
    { slug: 'b', status: 'failed', runtime: { pid: 2 } },
  ];
  const { immediate, adopted } = partitionBootOrphans(jobs, { pidAlive: () => true, runsDir: os.tmpdir() });
  assert.deepEqual(immediate, []);
  assert.deepEqual(adopted, []);
});

test('applyOrphanOutcome: success + landed commit completes with landedCommit, clears runtime', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 }, exitCode: null };
  applyOrphanOutcome(job, 'success', '', 'abc123');
  assert.equal(job.status, 'completed');
  assert.equal(job.landedCommit, 'abc123');
  assert.equal(job.exitCode, 0);
  assert.equal(job.error, null);
  assert.ok(job.finishedAt);
  assert.equal(job.runtime, undefined);
});

test('applyOrphanOutcome: success with no landed-commit evidence re-queues with the new reason', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 }, orphanRetries: 0 };
  applyOrphanOutcome(job, 'success');
  assert.equal(job.status, 'pending');
  assert.equal(job.orphanRetries, 1);
  assert.match(job.error, /run reported success but no landed commit was found/);
  assert.equal(job.runtime, undefined);
});

test('applyOrphanOutcome: success with no evidence at the cap fails', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 }, orphanRetries: ORPHAN_REQUEUE_CAP };
  applyOrphanOutcome(job, 'success');
  assert.equal(job.status, 'failed');
  assert.match(job.error, /no landed commit was found/);
});

test('applyOrphanOutcome: success on an artifact-only job with no commit completes', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 }, deliverable: 'artifact', artifactPaths: ['out/x.md'] };
  applyOrphanOutcome(job, 'success');
  assert.equal(job.status, 'completed');
  assert.equal(job.exitCode, 0);
  assert.equal(job.runtime, undefined);
});

test('applyOrphanOutcome: failed finalizes to failed with orphan note', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 }, exitCode: null };
  applyOrphanOutcome(job, 'failed', ' (orphan pid=1: killed)');
  assert.equal(job.status, 'failed');
  assert.equal(job.exitCode, 1);
  assert.match(job.error, /orphaned: app restarted while running \(orphan pid=1: killed\)/);
  assert.equal(job.runtime, undefined);
});

test('applyOrphanOutcome: no_result re-queues to pending under the cap and increments orphanRetries', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 }, orphanRetries: 0 };
  applyOrphanOutcome(job, 'no_result');
  assert.equal(job.status, 'pending');
  assert.equal(job.orphanRetries, 1);
  assert.match(job.error, /re-queued \(attempt 1/);
  assert.equal(job.runtime, undefined);
});

test('applyOrphanOutcome: no_result at the cap fails terminally instead of re-queuing again', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 }, orphanRetries: ORPHAN_REQUEUE_CAP };
  applyOrphanOutcome(job, 'unknown');
  assert.equal(job.status, 'failed');
  assert.match(job.error, new RegExp(`exhausted ${ORPHAN_REQUEUE_CAP} re-queue attempts`));
  assert.equal(job.runtime, undefined);
});

// PRD 2893: the boot sweep snapshots a dead job's uncommitted worktree work
// before removing the checkout; a 'success' whose only output is that snapshot
// parks for review instead of re-queuing (which would hide the kept work).
const SNAP = { sha: 'deadbeef1234', ref: 'refs/sm-uncommitted/s/deadbeef1234' };

test('applyOrphanOutcome: success + uncommitted snapshot parks needs_review/uncommitted_changes, no re-queue', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 }, orphanRetries: 0 };
  applyOrphanOutcome(job, 'success', '', null, SNAP);
  assert.equal(job.status, 'needs_review');
  assert.equal(job.verifierVerdict, 'uncommitted_changes');
  assert.match(job.error, /deadbeef1234/);
  assert.match(job.error, /refs\/sm-uncommitted\/s\/deadbeef1234/);
  assert.ok(job.finishedAt);
  assert.equal(job.runtime, undefined);
  assert.equal(job.orphanRetries, 0, 'must not consume a re-queue attempt');
  assert.deepEqual(job.uncommittedSnapshot, SNAP);
});

test('applyOrphanOutcome: success + snapshot + landed commit still completes', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 } };
  applyOrphanOutcome(job, 'success', '', 'abc123', SNAP);
  assert.equal(job.status, 'completed');
  assert.equal(job.landedCommit, 'abc123');
  assert.deepEqual(job.uncommittedSnapshot, SNAP);
});

test('applyOrphanOutcome: no_result + snapshot re-queues and keeps uncommittedSnapshot', () => {
  const job = { slug: 's', status: 'running', runtime: { pid: 1 }, orphanRetries: 0 };
  applyOrphanOutcome(job, 'no_result', '', null, SNAP);
  assert.equal(job.status, 'pending');
  assert.equal(job.orphanRetries, 1);
  assert.deepEqual(job.uncommittedSnapshot, SNAP);
});

/** Boot-reconciles a running row from real run files, as init() does. */
function bootReconcile(meta, { row = {}, landed = null, log = '' } = {}) {
  return withRunsDir((runsDir) => {
    fs.mkdirSync(path.join(runsDir, 'run-k'));
    fs.writeFileSync(path.join(runsDir, 'run-k', 'k.log'), log);
    fs.writeFileSync(path.join(runsDir, 'run-k', 'k.meta.json'), JSON.stringify({ slug: 'k', ...meta }));
    const job = { slug: 'k', status: 'running', runId: 'run-k', runtime: { pid: 1 }, ...row };
    const { outcome, limitKill } = readBootRunOutcome(job, runsDir);
    applyOrphanOutcome(job, outcome, '', landed, null, limitKill);
    return job;
  });
}

const BUDGET_REASON = 'wall-clock budget exceeded: ran 90m against a 90m budget (estimateMinutes=30)';
const MEMORY_REASON = 'job hit its 4 GB memory cap (oom_kill=1)';
const LIMIT_KILLS = [
  ['budget', { exitCode: 143, killedByWatchdog: 'budget', budgetKillReason: BUDGET_REASON }, BUDGET_REASON],
  ['idle', { exitCode: 143, killedByWatchdog: 'idle-tail', budgetKillReason: null }, 'idle-tail'],
  ['memory cap', { exitCode: 137, killedByWatchdog: null, error: MEMORY_REASON, memoryCapKill: { oomKills: 1, memoryMaxMb: 4096 } }, MEMORY_REASON],
];
const OUTSIDE_KILLS = [143, 137].map((exitCode) => ({ exitCode, killedByWatchdog: null, budgetKillReason: null }));
const MISSION = { mission: { goal: 'g' } };
const SUCCESS_LOG = `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false })}\n`;

test.each(LIMIT_KILLS)('boot: a run stopped by our own %s limit fails with its reason, not re-queued', (_name, meta, reason) => {
  // A budget kill after a printed success is still a budget kill.
  for (const opts of [{}, { row: MISSION }, { log: SUCCESS_LOG }]) {
    const job = bootReconcile(meta, opts);
    assert.equal(job.status, 'failed');
    assert.ok(job.error.includes(reason), job.error);
    assert.equal(job.exitCode, meta.exitCode);
    assert.equal(job.orphanRetries, undefined);
    assert.ok(job.finishedAt);
    assert.equal(job.runtime, undefined);
  }
});

test('boot: a mission loop stopped by our own limit no longer shows a round in progress', () => {
  const missionProgress = { status: 'running', round: 2, maxRounds: 4, bestRound: 1, stopReason: null, rounds: [{ n: 1 }] };
  const job = bootReconcile(LIMIT_KILLS[0][1], { row: { ...MISSION, missionProgress } });
  assert.deepEqual(job.missionProgress, { ...missionProgress, status: 'failed' });
});

test('boot: a run killed from outside is re-queued under the cap, ordinary job and mission loop', () => {
  for (const meta of OUTSIDE_KILLS) {
    const job = bootReconcile(meta);
    assert.equal(job.status, 'pending');
    assert.equal(job.orphanRetries, 1);
    assert.equal(bootReconcile(meta, { row: { orphanRetries: ORPHAN_REQUEUE_CAP } }).status, 'failed');
    assert.equal(bootReconcile(meta, { row: MISSION }).status, 'pending');
  }
});

test("boot: a watchdog stop during a rate limit, or a mission's during an outage, is re-queued, as at a live exit", () => {
  const idle = LIMIT_KILLS[1][1];
  const budget = LIMIT_KILLS[0][1];
  const rejectedLog = `${JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } })}\n`;
  const outageLog = `${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'api_error', result: 'getaddrinfo ENOTFOUND api.anthropic.com' })}\n`;
  for (const row of [{}, MISSION]) {
    assert.equal(bootReconcile({ ...idle, rateLimited: true }, { row }).status, 'pending');
    assert.equal(bootReconcile(idle, { row, log: rejectedLog }).status, 'pending');
    assert.equal(bootReconcile({ ...budget, rateLimited: true }, { row }).status, 'pending');
  }
  for (const meta of [idle, budget]) {
    assert.equal(bootReconcile({ ...meta, networkError: true }, { log: outageLog }).status, 'failed');
    assert.equal(bootReconcile({ ...meta, networkError: true }, { row: MISSION, log: outageLog }).status, 'pending');
  }
});

test('boot: landed-commit evidence decides the same way for our own limits and an outside kill', () => {
  for (const meta of [...LIMIT_KILLS.map((k) => k[1]), ...OUTSIDE_KILLS]) {
    assert.equal(bootReconcile(meta, { landed: 'abc123' }).status, 'pending');
    const capped = bootReconcile(meta, { landed: 'abc123', row: { orphanRetries: ORPHAN_REQUEUE_CAP } });
    assert.equal(capped.status, 'completed');
    assert.equal(capped.landedCommit, 'abc123');
    assert.equal(bootReconcile(meta, { landed: 'abc123', log: SUCCESS_LOG }).status, 'completed');
  }
});
