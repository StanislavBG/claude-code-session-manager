/**
 * scheduler-boot-orphans.test.cjs — boot-time reconciliation of 'running' jobs
 * left behind by an app crash/restart (PRD 686: consolidated in from the
 * external watchdog's reconcileQueueOffline(), which is now deleted from
 * src/main/lib/scheduler/watchdogHelpers.cjs).
 *
 * Covers:
 *   - a proven-alive row is ADOPTED (left running, never signalled) and only
 *     proven-dead / exited rows are finalized (partitionBootOrphans)
 *   - a run the scheduler stopped itself (budget, idle, memory cap) ends as at a
 *     live exit; an outside kill re-queues (readBootRunOutcome + applyOrphanOutcome,
 *     and init() over real run files and a real repository)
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
const scheduler = require('../scheduler.cjs');
const jobWorktree = require('../lib/git/jobWorktree.cjs');
const schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
const { git, initRepo, registerActiveProject, writeRunLog } = require('./_helpers/schedulerHarness.cjs');

const { partitionBootOrphans, readBootRunOutcome, applyOrphanOutcome } = scheduler;
const { ORPHAN_REQUEUE_CAP } = require('../lib/scheduler/reaperHelpers.cjs');

// A parked row must not start an investigation at boot.
const savedAutofix = process.env.SM_AUTOFIX_DISABLE;
beforeAll(() => { process.env.SM_AUTOFIX_DISABLE = '1'; });
afterAll(() => {
  if (savedAutofix === undefined) delete process.env.SM_AUTOFIX_DISABLE;
  else process.env.SM_AUTOFIX_DISABLE = savedAutofix;
});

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
const ARTIFACT_ONLY = { deliverable: 'artifact', artifactPaths: ['out/x.md'] };
const SUCCESS_LOG = `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false })}\n`;

test.each(LIMIT_KILLS)('boot: a run stopped by our own %s limit ends with its reason, not re-queued', (name, meta, reason) => {
  // A budget kill after a printed success is still a budget kill.
  for (const opts of [{}, { row: MISSION }, { log: SUCCESS_LOG }, { log: SUCCESS_LOG, row: ARTIFACT_ONLY }]) {
    const job = bootReconcile(meta, { ...opts, row: { verifierVerdict: 'old', budgetKillPhase: 'finish-review', ...opts.row } });
    const parked = name === 'budget' && !job.mission;
    assert.equal(job.status, parked ? 'needs_review' : 'failed');
    assert.equal(job.verifierVerdict, parked ? 'budget_exceeded' : undefined);
    assert.equal(job.budgetKillPhase, undefined);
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
    assert.equal(bootReconcile({ ...meta, networkError: true }, { log: outageLog }).status, meta === budget ? 'needs_review' : 'failed');
    assert.equal(bootReconcile({ ...meta, networkError: true }, { row: MISSION, log: outageLog }).status, 'pending');
  }
});

test('boot: landed-commit evidence parks a run our own limit stopped, and never runs it again', () => {
  for (const [name, meta, reason] of LIMIT_KILLS) {
    for (const opts of [{}, { row: { orphanRetries: ORPHAN_REQUEUE_CAP } }, { log: SUCCESS_LOG }]) {
      const job = bootReconcile(meta, { landed: 'abc123', ...opts });
      assert.equal(job.status, 'needs_review');
      assert.equal(job.landedCommit, 'abc123');
      assert.equal(job.exitCode, meta.exitCode);
      assert.equal(job.verifierVerdict, name === 'budget' ? 'budget_exceeded' : undefined);
      assert.ok(job.error.includes(reason) && job.error.includes('abc123'), job.error);
    }
  }
});

test('boot: landed-commit evidence decides as before for an outside kill', () => {
  for (const meta of OUTSIDE_KILLS) {
    assert.equal(bootReconcile(meta, { landed: 'abc123' }).status, 'pending');
    const capped = bootReconcile(meta, { landed: 'abc123', row: { orphanRetries: ORPHAN_REQUEUE_CAP } });
    assert.equal(capped.status, 'completed');
    assert.equal(capped.landedCommit, 'abc123');
    assert.equal(bootReconcile(meta, { landed: 'abc123', log: SUCCESS_LOG }).status, 'completed');
  }
});

/** A project with one commit, known to the scheduler; removed after `fn`. */
async function withProject(fn) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sched-boot-repo-')));
  const projDir = path.join(os.homedir(), '.claude', 'projects', path.basename(cwd));
  initRepo(cwd);
  registerActiveProject(cwd, path.basename(cwd));
  require('../config.cjs').addAllowedRoot(cwd);
  try { return await fn(cwd); } finally {
    await scheduler.whenIdle();
    await scheduler.writeQueue({ jobs: [], config: {}, paused: null });
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** A running row as a closed app leaves it: run files, and a worktree with `commits` commits of its own. */
async function killedRow(cwd, slug, meta, { commits = 0, detached = false, dirty = false, log = '', ...row } = {}) {
  const runId = `run-${slug}`;
  writeRunLog(runId, slug, [log]);
  const runDir = path.join(schedulerPaths.runsDir(), runId);
  const old = new Date(Date.now() - 24 * 3600_000);
  fs.utimesSync(path.join(runDir, `${slug}.log`), old, old);
  fs.writeFileSync(path.join(runDir, `${slug}.meta.json`), JSON.stringify({ slug, ...meta }));
  // A closed app's count is gone; this process stands in for it.
  jobWorktree._resetActiveWorktreeCountForTests(0);
  const wt = await jobWorktree.createJobWorktree({ cwd, slug });
  assert.equal(wt.ok, true, wt.reason);
  if (detached) git(['checkout', '-q', '--detach'], wt.dir);
  for (let i = 1; i <= commits; i += 1) {
    fs.writeFileSync(path.join(wt.dir, `${slug}.txt`), `${i}\n`);
    git(['add', `${slug}.txt`], wt.dir);
    git(['commit', '-q', '-m', `work ${i} of ${slug}`], wt.dir);
  }
  const head = git(['rev-parse', 'HEAD'], wt.dir).trim();
  if (dirty) fs.writeFileSync(path.join(wt.dir, 'half.txt'), 'half\n');
  return { head, dir: wt.dir, row: { slug, cwd, status: 'running', runId, runtime: { pid: 2 ** 22 + 1 }, startedAt: new Date(Date.now() - 3600_000).toISOString(), worktreeForkSha: wt.forkSha, ...row } };
}

/** Starts the app over `rows`; the queue is held, so nothing is dispatched. Returns the rows by slug. */
async function boot(rows) {
  // Through the queue lock: a reconcile left over from the test before must not write its old rows over these.
  await scheduler._mutateForTests((s) => {
    s.jobs = rows;
    s.paused = { reason: 'rate_limit', since: new Date().toISOString(), resumeAt: new Date(Date.now() + 3600_000).toISOString() };
  });
  scheduler._setPeriodicReverifyEnabledForTests(false);
  try { await scheduler.init(); } finally { scheduler.stop(); }
  // An ended row may have left the queue for its project's history already.
  const history = path.join(rows[0].cwd, 'session-manager-operations', 'scheduler', 'state', 'history.jsonl');
  const ended = fs.existsSync(history) ? fs.readFileSync(history, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return Object.fromEntries([...ended, ...(await scheduler.readQueue()).jobs].map((j) => [j.slug, j]));
}

const branchTip = (cwd, slug) => {
  try { return git(['rev-parse', '--verify', '--quiet', `refs/heads/${jobWorktree.branchNameFor(slug)}`], cwd).trim(); } catch { return null; }
};

test('app start: a limit-killed run whose branch holds unlanded commits is parked with them, else it ends as before', async () => {
  await withProject(async (cwd) => {
    const [budget, idle, memory] = LIMIT_KILLS.map((k) => k[1]);
    const kept = {
      '900-budget': await killedRow(cwd, '900-budget', budget, { commits: 1, log: SUCCESS_LOG.trim(), ...ARTIFACT_ONLY }),
      '901-idle': await killedRow(cwd, '901-idle', idle, { commits: 2, dirty: true }),
      '902-memory': await killedRow(cwd, '902-memory', memory, { commits: 1 }),
      '903-detached': await killedRow(cwd, '903-detached', idle, { commits: 1, detached: true }),
    };
    const rest = {
      '904-empty': await killedRow(cwd, '904-empty', idle),
      '905-landed': await killedRow(cwd, '905-landed', memory, { commits: 1 }),
      '906-outside': await killedRow(cwd, '906-outside', OUTSIDE_KILLS[0], { commits: 1 }),
    };
    // The same patch is on the base branch as another commit.
    fs.writeFileSync(path.join(cwd, 'other.txt'), 'x\n');
    git(['add', 'other.txt'], cwd);
    git(['commit', '-q', '-m', 'other work'], cwd);
    git(['cherry-pick', rest['905-landed'].head], cwd);

    const rows = await boot(Object.values({ ...kept, ...rest }).map((k) => k.row));
    for (const [slug, { head, dir }] of Object.entries(kept)) {
      const job = rows[slug];
      assert.equal(job.status, 'needs_review', slug);
      assert.ok(job.error.includes(jobWorktree.branchNameFor(slug)) && job.error.includes(head), job.error);
      assert.equal(job.statusHistory.at(-1).reason, job.error);
      assert.equal(branchTip(cwd, slug), head, `${slug}: the named branch is still there`);
      assert.equal(fs.existsSync(dir), false, `${slug}: its checkout is gone`);
    }
    assert.equal(rows['900-budget'].verifierVerdict, 'budget_exceeded');
    assert.ok(rows['900-budget'].error.includes(BUDGET_REASON));
    assert.ok(rows['901-idle'].uncommittedSnapshot?.sha, 'uncommitted work is still pinned');
    assert.equal(rows['904-empty'].status, 'failed');
    assert.equal(rows['905-landed'].status, 'failed');
    assert.equal(rows['906-outside'].status, 'pending');
    for (const slug of Object.keys(rest)) assert.equal(branchTip(cwd, slug), null, `${slug}: swept as before`);
  });
}, 90_000);

test('app start: a limit-killed run whose recorded commit landed is parked with it, not run again', async () => {
  await withProject(async (cwd) => {
    const { row } = await killedRow(cwd, '910-landed', LIMIT_KILLS[1][1]);
    const landedCommit = git(['rev-parse', 'HEAD'], cwd).trim();
    const rows = await boot([{ ...row, landedCommit }]);
    assert.equal(rows['910-landed'].status, 'needs_review');
    assert.equal(rows['910-landed'].landedCommit, landedCommit);
  });
}, 60_000);

test.each([
  ['the branch', (args) => args[0] === 'rev-parse' && args.some((a) => a.includes('sm-job/'))],
  ['the landed commit', (args) => args[0] === 'cat-file'],
])('app start: git gives no answer about %s: the row waits for review and the branch stays', async (_name, match) => {
  await withProject(async (cwd) => {
    const { row, head } = await killedRow(cwd, '920-silent', LIMIT_KILLS[1][1], { commits: 1 });
    const gitExec = require('../lib/git/gitExec.cjs');
    const real = gitExec.execGit;
    gitExec.execGit = (dir, args, opts) => (match(args)
      ? Promise.reject(Object.assign(new Error('git gave no answer'), { code: null, killed: true }))
      : real(dir, args, opts));
    let rows;
    try { rows = await boot([{ ...row, landedCommit: head }]); } finally { gitExec.execGit = real; }
    assert.equal(rows['920-silent'].status, 'needs_review');
    assert.match(rows['920-silent'].error, /git did not say/);
    assert.equal(branchTip(cwd, '920-silent'), head);
  });
}, 60_000);

test('app start: git says once that the commit landed and is silent after: the row is parked with it', async () => {
  await withProject(async (cwd) => {
    const { row } = await killedRow(cwd, '940-once', LIMIT_KILLS[1][1]);
    const landedCommit = git(['rev-parse', 'HEAD'], cwd).trim();
    const gitExec = require('../lib/git/gitExec.cjs');
    const real = gitExec.execGit;
    let asked = 0;
    gitExec.execGit = (dir, args, opts) => {
      if (args[0] !== 'cat-file') return real(dir, args, opts);
      asked += 1;
      return asked === 1 ? real(dir, args, opts) : Promise.reject(Object.assign(new Error('git gave no answer'), { code: null, killed: true }));
    };
    let rows;
    try { rows = await boot([{ ...row, landedCommit }]); } finally { gitExec.execGit = real; }
    assert.equal(rows['940-once'].status, 'needs_review');
    assert.equal(rows['940-once'].landedCommit, landedCommit);
  });
}, 60_000);

test.each([['an idle', 1], ['a memory cap', 2]])('app start: unlanded commits of %s kill are no evidence that the work is done', async (_name, kill) => {
  await withProject(async (cwd) => {
    const slug = '930-fix-unlanded';
    const { row, head } = await killedRow(cwd, slug, LIMIT_KILLS[kill][1], { commits: 1, epicId: 'epic-930' });
    const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', 'epic-930', 'prds');
    fs.mkdirSync(prds, { recursive: true });
    fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: t\ncwd: ${cwd}\n---\n\n# Files\n\n- ${slug}.txt\n`);
    const job = (await boot([row]))[slug];
    assert.equal(job.status, 'needs_review');
    assert.equal(job.verifierVerdict, 'run_commit_not_landed');
    assert.equal(job.looksDone, undefined);
    assert.ok(job.error.includes(head), job.error);
    // Landed since: now they are evidence.
    git(['cherry-pick', head], cwd);
    assert.ok(await scheduler.computeLooksDone(job));
  });
}, 60_000);

test('app start: a limit-killed run whose detached HEAD diverged is parked with the pinned commit named', async () => {
  await withProject(async (cwd) => {
    git(['commit', '-q', '--allow-empty', '-m', 'second'], cwd);
    const [, idle, memory] = LIMIT_KILLS.map((k) => k[1]);
    /** Commits on a detached HEAD that does not descend from the job branch. */
    const diverge = (killed) => {
      git(['checkout', '-q', '--detach', 'HEAD~1'], killed.dir);
      fs.writeFileSync(path.join(killed.dir, 'side.txt'), `${killed.row.slug}\n`);
      git(['add', 'side.txt'], killed.dir);
      git(['commit', '-q', '-m', `side work of ${killed.row.slug}`], killed.dir);
      return { ...killed, side: git(['rev-parse', 'HEAD'], killed.dir).trim() };
    };
    const runs = {
      '950-idle': diverge(await killedRow(cwd, '950-idle', idle)),
      '951-memory': diverge(await killedRow(cwd, '951-memory', memory)),
      // The detach drops this run's branch commit from HEAD: both places hold work.
      '952-both': diverge(await killedRow(cwd, '952-both', idle, { commits: 2 })),
      '953-mission': diverge(await killedRow(cwd, '953-mission', idle, MISSION)),
    };
    const rows = await boot(Object.values(runs).map((k) => k.row));
    for (const slug of ['950-idle', '951-memory', '952-both']) {
      const job = rows[slug];
      const ref = `refs/sm-stranded/${slug}/${runs[slug].side}`;
      assert.equal(job.status, 'needs_review', slug);
      assert.equal(job.verifierVerdict, 'run_commit_not_landed');
      assert.ok(job.error.includes(`worktree HEAD ${runs[slug].side} diverged`) && job.error.includes(ref), job.error);
      assert.equal(git(['rev-parse', ref], cwd).trim(), runs[slug].side);
    }
    assert.ok(rows['952-both'].error.includes(`newest ${runs['952-both'].head}`), rows['952-both'].error);
    assert.equal(branchTip(cwd, '952-both'), runs['952-both'].head);
    assert.equal(rows['953-mission'].status, 'failed');
    assert.equal(rows['953-mission'].verifierVerdict, undefined);

    // The investigation reads the place off the row as the app start wrote it.
    const promptFor = (slug) => scheduler.buildInvestigationPrompt({
      failedJob: rows[slug], cwd, failedLogPath: '/x.log', originalBody: 'b', logTail: 'l', fixPath: '/f.md',
    });
    assert.match(promptFor('950-idle'), /The finished work EXISTS/);
    const both = promptFor('952-both');
    assert.ok(both.includes(jobWorktree.branchNameFor('952-both')) && both.includes(runs['952-both'].head));
    assert.match(both, /for-each-ref refs\/sm-stranded\/952-both\//);
  });
}, 90_000);
