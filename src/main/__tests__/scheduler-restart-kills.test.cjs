/**
 * scheduler-restart-kills.test.cjs — a job killed around an app restart ends the same
 * way whether app start or the reaper finds it dead: an outside kill goes back to the
 * queue with its work kept, and the job's own memory cap fails it. Real repo and
 * worktrees in a temp HOME; `journalctl` is a fake on PATH.
 *
 * Run: timeout 280 npx vitest run src/main/__tests__/scheduler-restart-kills.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git, initRepo } = require('./_helpers/schedulerHarness.cjs');

const ENV_KEYS = ['HOME', 'PATH', 'SM_AUTOFIX_DISABLE', 'SM_JOB_WORKTREE_DISABLE', 'SM_WORKTREE_ROOT'];
const EPIC = 'restart-kills';
const DEAD_PID = 2 ** 22 + 1;
const HOUR = 3600_000;
const REASON = 'job hit its 10 GB memory cap (oom_kill=1)';
const RESULT = (extra) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', ...extra });
const REJECTED = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } });

const savedEnv = {};
let tmpHome;
let callsFile;
let scheduler;
let jobWorktree;
let supervisorRecord;
let schedulerPaths;
let CAP;
let seq = 0;

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-restart-kills-')));
  process.env.HOME = tmpHome;
  process.env.SM_AUTOFIX_DISABLE = '1';
  process.env.SM_WORKTREE_ROOT = path.join(tmpHome, 'worktrees');
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  const bin = path.join(tmpHome, 'bin');
  fs.mkdirSync(bin);
  callsFile = path.join(tmpHome, 'journal-calls');
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
  jobWorktree = require('../lib/git/jobWorktree.cjs');
  supervisorRecord = require('../lib/scheduler/jobSupervisorRecord.cjs');
  schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
  ({ ORPHAN_REQUEUE_CAP: CAP } = require('../lib/scheduler/reaperHelpers.cjs'));
  scheduler._setPeriodicReverifyEnabledForTests(false);
  journal('outside');
});

afterEach(async () => {
  await scheduler.whenIdle();
  await scheduler._mutateForTests((s) => { s.jobs = []; });
  journal('outside');
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const JOURNAL = {
  cap: 'for a in "$@"; do case "$a" in USER_UNIT=*) echo "${a#USER_UNIT=}: A process of this unit has been killed by the OOM killer.";; esac; done',
  outside: 'exit 0',
  error: 'echo "No journal files were opened" >&2; exit 1',
  silent: 'exec sleep 30',
};

/** What the fake journal answers from here on; forgets who asked before. */
function journal(kind) {
  fs.writeFileSync(path.join(tmpHome, 'bin', 'journalctl'), `#!/bin/sh\necho "$@" >> '${callsFile}'\n${JOURNAL[kind]}\n`, { mode: 0o755 });
  fs.rmSync(callsFile, { force: true });
}
const asked = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n') : []);

/**
 * A running row whose process is dead, with its job worktree and run files.
 * `fresh`: the run log is new, so app start adopts it. `scope`: a supervisor record names its scope.
 */
async function deadRun({ fresh = false, log = '{"type":"system"}', meta = null, scope = false, commits = 0, dirty = false, ...row } = {}) {
  seq += 1;
  const slug = `6903-restart-${process.pid}-${seq}`;
  const cwd = path.join(tmpHome, `repo-${seq}`);
  const runId = `run-${seq}`;
  const runDir = path.join(schedulerPaths.runsDir(), runId);
  const projDir = path.join(tmpHome, '.claude', 'projects', `fake-${seq}`);
  const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  for (const d of [runDir, projDir, prds]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'session.jsonl'), `${JSON.stringify({ cwd })}\n`);
  require('../lib/activeSessions.cjs').__resetProjectCwdCacheForTests();
  require('../config.cjs').addAllowedRoot(cwd);
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'session-manager-operations/\n');
  initRepo(cwd);
  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: t\ncwd: ${cwd}\ncreatedVia: scheduler-api\n---\n\n# Goal\n\nWork.\n`);

  jobWorktree._resetActiveWorktreeCountForTests(0);
  const wt = await jobWorktree.createJobWorktree({ cwd, slug });
  expect(wt.ok, wt.reason).toBe(true);
  for (let i = 1; i <= commits; i += 1) {
    fs.writeFileSync(path.join(wt.dir, 'work.txt'), `${i}\n`);
    git(['add', 'work.txt'], wt.dir);
    git(['commit', '-q', '-m', `work ${i}`], wt.dir);
  }
  const head = git(['rev-parse', 'HEAD'], wt.dir).trim();
  if (dirty) fs.writeFileSync(path.join(wt.dir, 'half.txt'), 'half\n');

  const logFile = path.join(runDir, `${slug}.log`);
  fs.writeFileSync(logFile, `${log}\n`);
  if (!fresh) {
    const old = new Date(Date.now() - 24 * HOUR);
    fs.utimesSync(logFile, old, old);
  }
  if (meta) fs.writeFileSync(path.join(runDir, `${slug}.meta.json`), JSON.stringify({ slug, ...meta }));
  const unit = `sm-job-${slug}-1`;
  if (scope) supervisorRecord.writeSupervisorRecord({ runDir, slug, cwd, runId, pid: DEAD_PID, scopeUnit: unit, memoryMaxMb: 10240 });
  return {
    slug, cwd, dir: wt.dir, head, unit,
    row: { slug, cwd, epicId: EPIC, status: 'running', runId, startedAt: new Date(Date.now() - HOUR).toISOString(), worktreeForkSha: wt.forkSha, runtime: { pid: DEAD_PID, runId, cwd: wt.dir }, ...row },
  };
}

/** Puts the rows on a held queue, so nothing dispatches them again. */
const queue = (...runs) => scheduler._mutateForTests((s) => {
  s.jobs = runs.map((r) => r.row);
  s.paused = { reason: 'rate_limit', since: new Date().toISOString(), resumeAt: new Date(Date.now() + HOUR).toISOString() };
});
async function appStart() {
  try { await scheduler.init(); } finally { scheduler.stop(); }
}
async function rowOf({ slug, cwd }) {
  const live = (await scheduler.readQueue()).jobs.find((j) => j.slug === slug);
  if (live) return live;
  const hist = path.join(cwd, 'session-manager-operations', 'scheduler', 'state', 'history.jsonl');
  return fs.readFileSync(hist, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).reverse().find((j) => j.slug === slug);
}
const adopted = (extra) => ({ adoptedAtBoot: new Date().toISOString(), ...extra });

const BOTH = [
  ['app start', (opts) => opts, appStart],
  ['the reaper', adopted, () => scheduler.reapDeadRunningJobs()],
];
/** Ends one dead run on the given path. */
async function end([, shape, act], opts) {
  const run = await deadRun(shape(opts));
  await queue(run);
  await act();
  return { run, row: await rowOf(run) };
}
const PATHS = BOTH.map((p) => [p[0], p]);
const kept = ({ cwd, slug, dir }) => ({
  refs: git(['for-each-ref', '--format=%(refname)', 'refs/sm-uncommitted/', 'refs/sm-stranded/', 'refs/heads/sm-job/'], cwd)
    .trim().split('\n').map((r) => r.replaceAll(slug, 'S').replace(/[0-9a-f]{40}/, 'SHA')),
  checkout: fs.existsSync(dir),
});

test('killed shortly before the restart: adopted on its fresh log, then the reaper re-queues it once', async () => {
  const run = await deadRun({ fresh: true });
  await queue(run);
  await appStart();
  const atStart = await rowOf(run);
  expect(atStart).toMatchObject({ status: 'running' });
  expect(atStart.adoptedAtBoot).toBeTruthy();
  expect(atStart.orphanRetries).toBe(undefined);

  await scheduler.reapDeadRunningJobs();
  const row = await rowOf(run);
  expect(row).toMatchObject({ status: 'pending', orphanRetries: 1 });
  for (const k of ['adoptedAtBoot', 'supervisedAt', 'runtime']) expect(row[k]).toBe(undefined);
  await scheduler.reapDeadRunningJobs();
  expect((await rowOf(run)).orphanRetries).toBe(1);
}, 60_000);

test('an adopted run with no log lines at all, killed after the app start, goes back to the queue too', async () => {
  const { row } = await end(BOTH[1], { log: '' });
  expect(row).toMatchObject({ status: 'pending', orphanRetries: 1 });
}, 60_000);

test('the retry cap of app start holds in the reaper, and the reason says so', async () => {
  const { row } = await end(BOTH[1], { orphanRetries: CAP });
  expect(row).toMatchObject({ status: 'failed', orphanRetries: CAP });
  expect(row.error).toContain(`exhausted ${CAP} re-queue attempts`);
}, 60_000);

test('commits and uncommitted work are kept by the reaper as app start keeps them', async () => {
  const seen = [];
  for (const how of BOTH) {
    const { run, row } = await end(how, { commits: 2, dirty: true });
    expect(row).toMatchObject({ status: 'pending', orphanRetries: 1 });
    const { sha, ref } = row.uncommittedSnapshot;
    expect(git(['rev-parse', ref], run.cwd).trim()).toBe(sha);
    expect(git(['show', `${sha}:half.txt`], run.cwd)).toBe('half\n');
    expect(git(['rev-parse', `refs/sm-stranded/${run.slug}/${run.head}`], run.cwd).trim()).toBe(run.head);
    seen.push(kept(run));
  }
  expect(seen[1]).toEqual(seen[0]);
}, 90_000);

test.each(PATHS)('its own memory cap killed it while the app was closed: failed by %s, not retried', async (_name, how) => {
  journal('cap');
  const { run, row } = await end(how, { scope: true });
  expect(asked()[0]).toContain(`USER_UNIT=${run.unit}.scope`);
  expect(row).toMatchObject({ status: 'failed', exitCode: 137 });
  expect(row.error).toContain(REASON);
  expect(row.orphanRetries).toBe(undefined);
}, 60_000);

test.each(PATHS)('the cap killed a run with commits of its own: %s parks it with the branch named', async (_name, how) => {
  journal('cap');
  const { run, row } = await end(how, { scope: true, commits: 1, dirty: true });
  expect(row.status).toBe('needs_review');
  for (const text of [REASON, run.head, `sm-job/${run.slug}`]) expect(row.error).toContain(text);
  expect(git(['rev-parse', `sm-job/${run.slug}`], run.cwd).trim()).toBe(run.head);
  expect(row.uncommittedSnapshot.sha).toBeTruthy();
}, 60_000);

test.each(PATHS.flatMap(([name, how]) => ['outside', 'error', 'silent'].map((k) => [name, k, how])))('%s: the journal says "%s": an outside kill, re-queued', async (_name, kind, how) => {
  journal(kind);
  const { row } = await end(how, { scope: true });
  expect(asked().length).toBeGreaterThan(0);
  expect(row).toMatchObject({ status: 'pending', orphanRetries: 1 });
}, 60_000);

test('app start asks once per dead row, all at once', async () => {
  journal('silent');
  const runs = [];
  for (let i = 0; i < 4; i += 1) runs.push(await deadRun({ scope: true }));
  await queue(...runs);
  const memoryScope = require('../lib/process/memoryScope.cjs');
  const real = memoryScope.wasScopeOomKilled;
  let started = 0;
  let last = 0;
  memoryScope.wasScopeOomKilled = async (...args) => {
    started ||= Date.now();
    const answer = await real(...args);
    last = Date.now();
    return answer;
  };
  try { await appStart(); } finally { memoryScope.wasScopeOomKilled = real; }
  expect(asked()).toHaveLength(4);
  // One after another they would take 6 s.
  expect(last - started).toBeLessThan(5000);
  for (const run of runs) expect(await rowOf(run)).toMatchObject({ status: 'pending', orphanRetries: 1 });
}, 60_000);

test('the journal is not asked about a live row, a result, a named limit, a rate limit, a landed commit or a mission', async () => {
  journal('cap');
  const past = new Date(Date.now() - 2 * HOUR).toISOString();
  const opts = {
    fresh: { fresh: true },
    result: { log: RESULT(), scope: true },
    failedResult: { log: RESULT({ subtype: 'error_during_execution', is_error: true }), scope: true },
    exited: { meta: { exitCode: 1 }, scope: true },
    named: { meta: { exitCode: 143, killedByWatchdog: 'idle-tail' }, scope: true },
    limited: { log: REJECTED, scope: true },
    landed: { scope: true, startedAt: past },
    stopped: { scope: true, adoptedKill: { watchdog: 'idle-tail', reason: 'quiet' } },
    mission: { scope: true, mission: { goal: 'g' } },
  };
  const runs = {};
  for (const [name, o] of Object.entries(opts)) runs[name] = await deadRun(o);
  runs.landed.row.landedCommit = git(['rev-parse', 'HEAD'], runs.landed.cwd).trim();
  await queue(...Object.values(runs));
  await appStart();
  expect(asked()).toEqual([]);
  const status = {};
  for (const [name, run] of Object.entries(runs)) status[name] = (await rowOf(run)).status;
  expect(status).toEqual({
    fresh: 'running', result: 'pending', failedResult: 'failed', exited: 'failed', named: 'failed',
    limited: 'pending', landed: 'pending', stopped: 'pending', mission: 'pending',
  });
}, 120_000);

test('the reaper ends every other dead row as before, and asks nothing about them', async () => {
  journal('cap');
  const stamp = adopted({ scope: true });
  const past = new Date(Date.now() - 2 * HOUR).toISOString();
  const opts = {
    budget: { ...stamp, adoptedKill: { watchdog: 'budget', reason: 'over budget' } },
    idle: { ...stamp, adoptedKill: { watchdog: 'idle-tail', reason: 'quiet' } },
    failedResult: { ...stamp, log: RESULT({ subtype: 'error_during_execution', is_error: true }) },
    exited: { ...stamp, meta: { exitCode: 1 } },
    landed: { ...stamp, startedAt: past },
    pidless: { ...stamp, startedAt: past, runtime: undefined },
    mission: { ...stamp, mission: { goal: 'g' } },
    // Never adopted, or adopted in an earlier run of the row.
    own: { scope: true },
    staleStamp: { scope: true, adoptedAtBoot: past },
    limited: { ...stamp, log: REJECTED },
  };
  const runs = {};
  for (const [name, o] of Object.entries(opts)) runs[name] = await deadRun(o);
  for (const name of ['landed', 'pidless']) runs[name].row.landedCommit = git(['rev-parse', 'HEAD'], runs[name].cwd).trim();
  await queue(...Object.values(runs));
  await scheduler.reapDeadRunningJobs();
  expect(asked()).toEqual([]);
  const rows = {};
  for (const [name, run] of Object.entries(runs)) rows[name] = await rowOf(run);
  expect(Object.fromEntries(Object.entries(rows).map(([n, r]) => [n, r.status]))).toEqual({
    budget: 'needs_review', idle: 'failed', failedResult: 'failed', exited: 'failed', landed: 'completed',
    pidless: 'needs_review', mission: 'pending', own: 'failed', staleStamp: 'failed', limited: 'pending',
  });
  expect(rows.pidless.verifierVerdict).toBe('pidless_reap_with_landed_commit');
  for (const r of Object.values(rows)) expect(r.orphanRetries).toBe(undefined);
}, 120_000);

test('the supervisor record of a run keeps the scope and its cap', () => {
  const runDir = fs.mkdtempSync(path.join(tmpHome, 'record-'));
  supervisorRecord.writeSupervisorRecord({ runDir, slug: 's', pid: 1, scopeUnit: 'u', memoryMaxMb: 4096 });
  expect(supervisorRecord.readSupervisorRecord(runDir, 's')).toMatchObject({ scopeUnit: 'u', memoryMaxMb: 4096 });
});
