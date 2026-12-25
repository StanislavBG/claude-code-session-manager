/**
 * scheduler-mission-cancel.test.cjs — a cancel is complete: a running judge or
 * comparison dies with its children and the slot is free within 10 s, and the
 * branch sweep never lands the branch of a cancelled job, with or without a row.
 *
 * Run: timeout 240 npx vitest run src/main/__tests__/scheduler-mission-cancel.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

const EPIC = 'mission-epic';
const MAKER_MARK = 'MISSION-CANCEL-MAKER-6737';
const ENV_KEYS = ['HOME', 'SM_CLAUDE_BIN', 'SM_JOB_SANDBOX', 'SM_JOB_WORKTREE_DISABLE', 'SM_AUTOFIX_DISABLE'];

const savedEnv = {};
let tmpHome;
let scheduler;
let jobWorktree;
let sessionSlots;
let missionStore;
let seq = 0;
let env;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const until = async (check, what, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => { setTimeout(r, 25); });
  }
};
/** Alive and not a zombie that waits for its parent to reap it. */
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \(.*\) Z/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return process.platform !== 'linux'; }
};

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-cancel-')));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_SANDBOX = '0';
  process.env.SM_AUTOFIX_DISABLE = '1';
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
  jobWorktree = require('../lib/git/jobWorktree.cjs');
  sessionSlots = require('../lib/scheduler/sessionSlots.cjs');
  missionStore = require('../lib/scheduler/missionStore.cjs');
});

afterAll(() => {
  claudeStub.reapClaudeStubs();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

/** Makers commit and leave evidence. A judge scores 6; the kind named by `sleeper` starts a child and sleeps. */
function writeStub(dir, sleeper) {
  return claudeStub.writeClaudeStub({ allowCommitUnder: process.env.SM_SANDBOX_DIR || tmpHome, body: `
    const fs = require('fs');
    const path = require('path');
    const dir = ${JSON.stringify(dir)};
    const argv = process.argv.slice(2);
    const prompt = readPrompt();
    const schema = argv.includes('--json-schema') ? argv[argv.indexOf('--json-schema') + 1] : '';
    const kind = schema.includes('closer') ? 'compare' : schema.includes('fixes') ? 'judge' : prompt.includes(${JSON.stringify(MAKER_MARK)}) || argv.includes('--resume') ? 'maker' : 'other';
    fs.appendFileSync(path.join(dir, 'kinds.txt'), kind + '\\n');
    if (kind === ${JSON.stringify(sleeper)}) {
      const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 40000)'], { stdio: 'ignore' });
      fs.writeFileSync(path.join(dir, 'tmp'), JSON.stringify([process.pid, child.pid]));
      fs.renameSync(path.join(dir, 'tmp'), path.join(dir, 'sleeping.json'));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40000);
    }
    if (kind === 'judge') {
      process.stdout.write(JSON.stringify({ type: 'result', result: 'ok', structured_output: { scores: [{ quality: 'craft', score: 6 }], fixes: [] } }) + '\\n');
    } else {
      if (kind === 'maker') {
        fs.appendFileSync('work.txt', 'more\\n');
        runGit(['commit', '-q', '-am', 'work']);
        if (process.env.SM_MISSION_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.SM_MISSION_EVIDENCE_DIR, 'shot.txt'), 'shot');
      }
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 5, usage: { output_tokens: 50 }, result: 'done\\nSCHEDULER_VERDICT: PASS' }) + '\\n');
    }
  ` });
}

beforeEach(() => {
  seq += 1;
  const cwd = path.join(tmpHome, `repo-${seq}`);
  const slug = `6737-cancel-${process.pid}-${seq}`;
  const dir = path.join(tmpHome, `stub-${seq}`);
  const runId = `run-${seq}`;
  const runDir = path.join(tmpHome, '.claude', 'session-manager', 'scheduled-plans', 'runs', runId);
  const projDir = path.join(tmpHome, '.claude', 'projects', `fake-${seq}`);
  for (const d of [cwd, dir, runDir, projDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'session.jsonl'), `${JSON.stringify({ cwd })}\n`);
  require('../config.cjs').addAllowedRoot(cwd);
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 't@example.com');
  git(cwd, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(cwd, 'work.txt'), 'start\n');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'session-manager-operations/\n');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'init');
  env = { cwd, slug, dir, runId, runDir, base: git(cwd, 'rev-parse', 'HEAD') };
});

afterEach(async () => {
  await scheduler.whenIdle();
  fs.rmSync(path.join(env.cwd, 'session-manager-operations', 'scheduler', 'epics'), { recursive: true, force: true });
  await scheduler.writeQueue({ jobs: [], config: {}, paused: null });
});

async function queue(row, slug = env.slug) {
  const { cwd } = env;
  const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  fs.mkdirSync(prds, { recursive: true });
  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: t\ncwd: ${cwd}\n${row.mission ? `mission: ${JSON.stringify(row.mission)}\n` : ''}---\n\n# Goal\n\n${MAKER_MARK}\n`);
  const full = { slug, cwd, epicId: EPIC, ...row };
  await scheduler.writeQueue({ jobs: [full], config: {}, paused: null });
  return full;
}

const readRow = async () => (await scheduler.readQueue()).jobs.find((j) => j.slug === env.slug);
const branchName = () => jobWorktree.branchNameFor(env.slug);
const mainHead = () => git(env.cwd, 'rev-parse', 'refs/heads/main');
const sweep = (jobs) => scheduler.runBranchSweep(jobs, { cwds: [env.cwd], store: { postNeedsYou: async () => ({ ok: true }) } });
const sweepEntry = () => JSON.parse(fs.readFileSync(path.join(env.cwd, 'session-manager-operations', 'scheduler', 'branch-sweep-backoff.json'), 'utf8')).branches[branchName()];

/** Work left on the job's branch, as a killed run leaves it. */
function strandBranch() {
  const { cwd } = env;
  git(cwd, 'checkout', '-q', '-b', branchName());
  fs.writeFileSync(path.join(cwd, 'job.txt'), 'job\n');
  git(cwd, 'add', 'job.txt');
  git(cwd, 'commit', '-q', '-m', 'job work');
  git(cwd, 'checkout', '-q', 'main');
}

for (const [sleeper, scoredRounds, pendingRound] of [['judge', 0, 1], ['compare', 1, 2]]) {
  test(`cancel while the ${sleeper} runs: it and its child die, the slot is free within 10 s, the round stays unjudged`, async () => {
    process.env.SM_CLAUDE_BIN = writeStub(env.dir, sleeper);
    const mission = { outcome: 'A poster.', references: [], maxRounds: 4, qualities: [{ id: 'craft', name: 'Craft', guide: 'Clean.', pass: 8 }] };
    const row = await queue({ status: 'pending', mission });
    const done = scheduler.spawnJob({ ...row }, env.runId, env.runDir, env.cwd);
    const file = path.join(env.dir, 'sleeping.json');
    await until(() => fs.existsSync(file), `the ${sleeper}`, 30_000);
    const pids = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(pids.every(alive)).toBe(true);
    expect(sessionSlots.snapshot().holders).toHaveLength(1);

    const started = Date.now();
    expect((await scheduler.remote.cancelJob(env.slug, { cwd: env.cwd })).ok).toBe(true);
    await until(() => !pids.some(alive), 'the processes to end', 10_000);
    await until(() => sessionSlots.snapshot().holders.length === 0, 'the slot', 10_000);
    expect(Date.now() - started).toBeLessThan(10_000);
    await done;

    expect((await readRow()).status).toBe('failed');
    const record = missionStore.readMission(env.cwd, EPIC, env.slug);
    expect(record).toMatchObject({ status: 'running', stopReason: 'cancelled' });
    expect(record.rounds.filter((r) => r.status === 'scored')).toHaveLength(scoredRounds);
    expect(record.rounds.at(-1)).toMatchObject({ n: pendingRound, status: 'judge-pending' });
    await sweep([await readRow()]);
    await sweep([]);
    expect(mainHead()).toBe(env.base);
    expect(git(env.cwd, 'branch', '--list', branchName())).toBeTruthy();
  }, 60_000);
}

/** Starts a mission and resolves while its judge or comparison sleeps. */
async function startAsleep(sleeper) {
  process.env.SM_CLAUDE_BIN = writeStub(env.dir, sleeper);
  const mission = { outcome: 'A poster.', references: [], maxRounds: 4, qualities: [{ id: 'craft', name: 'Craft', guide: 'Clean.', pass: 8 }] };
  const row = await queue({ status: 'pending', mission });
  const done = scheduler.spawnJob({ ...row }, env.runId, env.runDir, env.cwd);
  const file = path.join(env.dir, 'sleeping.json');
  await until(() => fs.existsSync(file), `the ${sleeper}`, 30_000);
  const pids = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(pids.every(alive)).toBe(true);
  return { pids, done };
}

/** A manual pause, so nothing is dispatched after the action under test. */
const pauseQueue = () => scheduler._mutateForTests((s) => { s.paused = { reason: 'manual', since: new Date().toISOString() }; });

for (const [sleeper, pendingRound] of [['judge', 1], ['compare', 2]]) {
  test(`interrupt while the ${sleeper} runs: it and its child die within 10 s, the row is not cancelled, the round is judged first later`, async () => {
    const { pids, done } = await startAsleep(sleeper);
    await pauseQueue();
    expect(await scheduler.remote.interruptJob(env.slug, { cwd: env.cwd })).toMatchObject({ ok: true });
    await until(() => !pids.some(alive), 'the processes to end', 10_000);
    await done;

    const row = await readRow();
    expect(row).toMatchObject({ status: 'pending', interrupted: { runId: env.runId } });
    expect(row.cancelledAt).toBe(undefined);
    const record = missionStore.readMission(env.cwd, EPIC, env.slug);
    expect(record.status).toBe('running');
    expect(record.rounds.at(-1)).toMatchObject({ n: pendingRound, status: 'judge-pending' });
    expect(mainHead()).toBe(env.base);

    // Goes on: a judge is the first process, on the stored round.
    const calls = path.join(env.dir, 'kinds.txt');
    process.env.SM_CLAUDE_BIN = writeStub(env.dir, 'nobody');
    expect((await scheduler.remote.continueJob(env.slug, { cwd: env.cwd })).ok).toBe(true);
    fs.rmSync(calls, { force: true });
    const next = await readRow();
    expect(next.interrupted).toBe(undefined);
    await scheduler.writeQueue({ jobs: [next], config: {}, paused: null });
    await scheduler.spawnJob({ ...next }, `${env.runId}-b`, `${env.runDir}-b`, env.cwd);
    expect(fs.readFileSync(calls, 'utf8').split('\n')[0]).toBe('judge');
  }, 90_000);

  test(`forced reset while the ${sleeper} runs: it and its child die within 10 s, the archived record stays as it was`, async () => {
    const { pids, done } = await startAsleep(sleeper);
    await pauseQueue();
    expect((await scheduler.remote.resetJob(env.slug, { cwd: env.cwd, force: true })).ok).toBe(true);
    const missions = path.dirname(missionStore.missionDir(env.cwd, EPIC, env.slug));
    const [archived, ...rest] = fs.readdirSync(missions);
    expect(rest).toEqual([]);
    const file = path.join(missions, archived, 'mission.json');
    const before = [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs];
    await until(() => !pids.some(alive), 'the processes to end', 10_000);
    await done;
    expect([fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs]).toEqual(before);
    expect(fs.readdirSync(missions)).toEqual([archived]);
    const row = await readRow();
    expect(row.status).toBe('pending');
    expect(row.missionProgress).toBe(undefined);
  }, 60_000);
}

test('a cancelled ordinary job: the sweep leaves its branch, with its row and without one', async () => {
  strandBranch();
  await queue({ status: 'running', runId: env.runId, startedAt: new Date().toISOString() });
  expect((await scheduler.remote.cancelJob(env.slug, { cwd: env.cwd })).ok).toBe(true);
  expect(sweepEntry()).toMatchObject({ gaveUp: true, gaveUpReason: 'cancelled', reported: true, slug: env.slug });
  const row = await readRow();
  expect(row.status).toBe('failed');
  await sweep([row]);
  await sweep([{ ...row, status: 'skipped' }]);
  await sweep([]);
  expect(mainHead()).toBe(env.base);
  expect(sweepEntry().gaveUpReason).toBe('cancelled');
});

test('the row alone keeps the branch of a job cancelled before entries were written, and that is remembered', async () => {
  strandBranch();
  await sweep([{ slug: env.slug, cwd: env.cwd, status: 'failed', cancelledAt: new Date().toISOString() }]);
  await sweep([]);
  expect(mainHead()).toBe(env.base);
  expect(sweepEntry().gaveUpReason).toBe('cancelled');
});

test('a cancel during a sweep is not lost when the sweep saves its own state', async () => {
  strandBranch();
  // A second branch that cannot merge, so the sweep has a failure of its own to save.
  git(env.cwd, 'checkout', '-q', '-b', 'sm-job/clash');
  fs.writeFileSync(path.join(env.cwd, 'work.txt'), 'theirs\n');
  git(env.cwd, 'commit', '-q', '-am', 'theirs');
  git(env.cwd, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(env.cwd, 'work.txt'), 'ours\n');
  git(env.cwd, 'commit', '-q', '-am', 'ours');
  const row = await queue({ status: 'running', runId: env.runId, startedAt: new Date().toISOString() });
  const audited = [];
  let cancelled;
  await scheduler.runBranchSweep([row], {
    cwds: [env.cwd],
    store: { postNeedsYou: async () => ({ ok: true }) },
    // Called between the sweep's read of the state and its save.
    audit: (kind) => { audited.push(kind); cancelled ??= scheduler.remote.cancelJob(env.slug, { cwd: env.cwd }); },
  });
  expect(audited).toContain('branch_sweep_conflict');
  expect((await cancelled).ok).toBe(true);
  expect(sweepEntry().gaveUpReason).toBe('cancelled');
});

test('a reset that runs the job again clears the entry: a later failure is swept', async () => {
  strandBranch();
  await queue({ status: 'pending' });
  await scheduler.remote.cancelJob(env.slug, { cwd: env.cwd });
  expect(sweepEntry().gaveUp).toBe(true);
  expect((await scheduler.remote.resetJob(env.slug, { cwd: env.cwd })).ok).toBe(true);
  expect(sweepEntry()).toBeUndefined();
  await sweep([{ slug: env.slug, cwd: env.cwd, status: 'failed', error: 'exit 1' }]);
  expect(git(env.cwd, 'show', 'main:job.txt')).toBe('job');
});

test('a failed job nobody cancelled is still swept', async () => {
  strandBranch();
  await sweep([{ slug: env.slug, cwd: env.cwd, status: 'failed', error: 'exit 1' }]);
  expect(git(env.cwd, 'show', 'main:job.txt')).toBe('job');
});

test('mechanical recovery that lands a mission deletes its pins, and only its own', async () => {
  strandBranch();
  const row = await queue({ status: 'needs_review', verifierVerdict: 'worktree_integration_failed', mission: { outcome: 'x' } });
  for (const ref of [`${env.slug}/round-1`, `${env.slug}/head`, 'other/round-1']) git(env.cwd, 'update-ref', `refs/sm-mission/${ref}`, branchName());
  const target = require('../scheduler/reviewLadder.cjs').selectMechanicalRecoveryTarget(row);
  await scheduler.performMechanicalRecovery(row, target);
  expect(git(env.cwd, 'show', 'main:job.txt')).toBe('job');
  expect(git(env.cwd, 'for-each-ref', '--format=%(refname)', 'refs/sm-mission/')).toBe('refs/sm-mission/other/round-1');
});
