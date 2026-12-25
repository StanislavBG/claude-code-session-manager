/**
 * scheduler-mission-ownership.test.cjs — a mission row is ended, and its branch
 * landed, only by the mission loop. Drives the reaper, boot adoption, the adopted-run
 * finalizer, continue, resume-recovery, the review ladder and the overrun check.
 * Same temp repo + stub `claude` setup as scheduler-mission-dispatch.test.cjs.
 *
 * Run: timeout 240 npx vitest run src/main/__tests__/scheduler-mission-ownership.test.cjs
 */

'use strict';

import { test, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

const EPIC = 'mission-epic';
const MAKER_MARK = 'MISSION-OWNERSHIP-MAKER-6558';
const PASS_LINE = 'done\nSCHEDULER_VERDICT: PASS';
const FAIL_LINE = 'worse\nSCHEDULER_VERDICT: FAIL the sky got darker';
const ENV_KEYS = ['HOME', 'SM_CLAUDE_BIN', 'SM_JOB_SANDBOX', 'SM_JOB_WORKTREE_DISABLE', 'SM_AUTOFIX_DISABLE'];

const savedEnv = {};
let tmpHome;
let scheduler;
let jobWorktree;
let budget;
let reviewLadder;
let toolClearance;
let isUnfinishedMission;
let ORPHAN_REQUEUE_CAP;
let seq = 0;
let env;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const until = async (check, what) => {
  const end = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => { setTimeout(r, 25); });
  }
};

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-owner-')));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_SANDBOX = '0';
  process.env.SM_AUTOFIX_DISABLE = '1';
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
  jobWorktree = require('../lib/git/jobWorktree.cjs');
  budget = require('../scheduler/budget.cjs');
  reviewLadder = require('../scheduler/reviewLadder.cjs');
  toolClearance = require('../lib/scheduler/toolClearance.cjs');
  ({ isUnfinishedMission, ORPHAN_REQUEUE_CAP } = require('../lib/scheduler/reaperHelpers.cjs'));
});

afterAll(() => {
  claudeStub.reapClaudeStubs();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

/**
 * The stub reads `script`: makers[i] = { commit, evidence, exit, text },
 * judges[i] = score | 'broken', compares[i] = 'x' | 'y'. `hold` ('judge-2',
 * 'maker-2') makes that call wait for a file, so a test can act meanwhile.
 */
function writeStub(dir) {
  return claudeStub.writeClaudeStub({ allowCommitUnder: process.env.SM_SANDBOX_DIR || tmpHome, body: `
    const fs = require('fs');
    const path = require('path');
    const dir = ${JSON.stringify(dir)};
    const argv = process.argv.slice(2);
    const prompt = readPrompt();
    const script = JSON.parse(fs.readFileSync(path.join(dir, 'script.json'), 'utf8'));
    const next = (kind) => {
      const i = readStubCalls(path.join(dir, 'calls.jsonl')).filter((c) => c.kind === kind).length;
      fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ kind, argv, prompt, cwd: process.cwd(), pid: process.pid, files: fs.readdirSync(process.cwd()).sort() }) + '\\n');
      return i;
    };
    const wait = (kind, i) => {
      const end = Date.now() + 40000;
      while (script.hold === kind + '-' + (i + 1) && !fs.existsSync(path.join(dir, 'go')) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    };
    const schema = argv.includes('--json-schema') ? argv[argv.indexOf('--json-schema') + 1] : '';
    const answer = (o) => { process.stdout.write(JSON.stringify({ type: 'result', result: 'ok', total_cost_usd: 0, structured_output: o }) + '\\n'); process.exit(0); };
    if (schema.includes('closer')) {
      answer({ closer: script.compares[next('compare')] });
    } else if (schema.includes('fixes')) {
      const i = next('judge');
      const score = script.judges[i];
      wait('judge', i);
      if (score === 'broken') { process.stderr.write('judge broke'); process.exit(1); }
      answer({ scores: [{ quality: 'craft', score }], fixes: ['Fix the sky.'] });
    } else if (prompt.includes(${JSON.stringify(MAKER_MARK)}) || argv.includes('--resume')) {
      const i = next('maker');
      wait('maker', i);
      const m = Object.assign({ commit: true, evidence: true, exit: 0, text: ${JSON.stringify(PASS_LINE)} }, script.makers[i]);
      if (m.commit) {
        fs.writeFileSync('work.txt', 'round ' + (i + 1) + '\\n');
        fs.writeFileSync('round-' + (i + 1) + '.txt', 'x\\n');
        runGit(['add', 'work.txt', 'round-' + (i + 1) + '.txt']);
        runGit(['commit', '-q', '-m', 'round ' + (i + 1)]);
      }
      if (m.evidence && process.env.SM_MISSION_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.SM_MISSION_EVIDENCE_DIR, 'shot-' + (i + 1) + '.txt'), 'shot');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: m.exit ? 'error_during_execution' : 'success', is_error: m.exit !== 0, num_turns: 5, usage: { output_tokens: 50 }, result: m.text }) + '\\n');
      process.exit(m.exit);
    } else {
      next('other');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
    }
  ` });
}

beforeEach(async () => {
  seq += 1;
  const cwd = path.join(tmpHome, `repo-${seq}`);
  const slug = `6558-mission-${process.pid}-${seq}`;
  const dir = path.join(tmpHome, `stub-${seq}`);
  const runId = `run-${seq}`;
  const runDir = path.join(tmpHome, '.claude', 'session-manager', 'scheduled-plans', 'runs', runId);
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  const projDir = path.join(tmpHome, '.claude', 'projects', `fake-${seq}`);
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'session.jsonl'), `${JSON.stringify({ cwd })}\n`);
  require('../config.cjs').addAllowedRoot(cwd);
  process.env.SM_CLAUDE_BIN = writeStub(dir);
  env = { cwd, slug, dir, runId, runDir };
});

afterEach(async () => {
  vi.restoreAllMocks();
  scheduler._setSpawnJobForTests(null);
  if (env) fs.writeFileSync(path.join(env.dir, 'go'), '');
  await scheduler.whenIdle();
  // The write below names no project, so it leaves this repo's queue file and PRDs. The next
  // unpaused test would dispatch them (once the load gate opens) into its own stub and call log.
  if (env) fs.rmSync(path.join(env.cwd, 'session-manager-operations', 'scheduler'), { recursive: true, force: true, maxRetries: 5 });
  await scheduler.writeQueue({ jobs: [], config: {}, paused: null });
});

function initRepo() {
  const { cwd } = env;
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 't@example.com');
  git(cwd, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(cwd, 'work.txt'), 'start\n');
  fs.writeFileSync(path.join(cwd, 'ref.txt'), 'like this\n');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'session-manager-operations/\n');
  git(cwd, 'add', '-A');
  // Backdated: a same-second commit would fall inside the run's window.
  const past = new Date(Date.now() - 3600_000).toISOString();
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd, env: { ...process.env, GIT_AUTHOR_DATE: past, GIT_COMMITTER_DATE: past } });
  env.base = git(cwd, 'rev-parse', 'HEAD');
}

const briefOf = (maxRounds) => ({
  outcome: 'A poster that stops people.', references: ['ref.txt'], maxRounds,
  qualities: [{ id: 'craft', name: 'Craft', guide: 'Clean lines.', pass: 8 }],
});

function writePrd(brief) {
  const prds = path.join(env.cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  fs.mkdirSync(prds, { recursive: true });
  const fm = ['title: t', `cwd: ${env.cwd}`, ...(brief ? [`mission: ${JSON.stringify(brief)}`] : [])];
  fs.writeFileSync(path.join(prds, `${env.slug}.md`), `---\n${fm.join('\n')}\n---\n\n# Goal\n\n${MAKER_MARK}\n`);
}

/** Queues and spawns the mission; resolves when spawnJob has settled. */
async function start(script, { maxRounds = 4 } = {}) {
  const { cwd, slug, dir, runId, runDir } = env;
  initRepo();
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({ makers: [], judges: [], compares: [], ...script }));
  const mission = briefOf(maxRounds);
  writePrd(mission);
  const row = { slug, cwd, epicId: EPIC, status: 'pending', mission };
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: null });
  return scheduler.spawnJob({ ...row }, runId, runDir, cwd);
}

/** Puts one row in a paused queue, so nothing a test triggers dispatches it. */
async function seed(fields, { mission = true } = {}) {
  const brief = mission ? briefOf(4) : null;
  writePrd(brief);
  const row = { slug: env.slug, cwd: env.cwd, epicId: EPIC, runId: env.runId, ...(brief ? { mission: brief } : {}), ...fields };
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: { reason: 'manual', since: new Date().toISOString() } });
  return row;
}

async function readRow() {
  const { jobs } = await scheduler.readQueue();
  const live = jobs.find((j) => j.slug === env.slug);
  if (live) return live;
  const hist = path.join(env.cwd, 'session-manager-operations', 'scheduler', 'state', 'history.jsonl');
  return fs.readFileSync(hist, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).reverse().find((j) => j.slug === env.slug);
}

const calls = (kind) => claudeStub.readStubCalls(path.join(env.dir, 'calls.jsonl')).filter((c) => c.kind === kind);
const mainHead = () => git(env.cwd, 'rev-parse', 'refs/heads/main');
const ref = (name) => { try { return git(env.cwd, 'rev-parse', '--verify', '--quiet', name); } catch { return null; } };
const branch = () => ref(`refs/heads/${jobWorktree.branchNameFor(env.slug)}`);
const onMain = (file) => { try { return git(env.cwd, 'show', `main:${file}`); } catch { return null; } };
const HOUR = 3_600_000;
const go = () => fs.writeFileSync(path.join(env.dir, 'go'), '');
const iso = (agoMs) => new Date(Date.now() - agoMs).toISOString();

/** A job checkout with one commit nobody has judged, and a run log that says success. */
async function unjudgedRound() {
  initRepo();
  const wt = await jobWorktree.createJobWorktree({ cwd: env.cwd, slug: env.slug });
  expect(wt.ok).toBe(true);
  fs.writeFileSync(path.join(wt.dir, 'work.txt'), 'unjudged\n');
  git(wt.dir, 'commit', '-q', '-am', 'round 1');
  fs.writeFileSync(path.join(env.runDir, `${env.slug}.log`), `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: PASS_LINE })}\n`);
  return wt;
}

/** A live process that looks like a claude executor. */
function fakeMaker() {
  const child = spawn('sleep', ['120'], { argv0: 'claude', stdio: 'ignore' });
  return { pid: child.pid, stop: () => new Promise((r) => { child.once('exit', r); child.kill('SIGKILL'); }) };
}

const DEAD_PID = 2 ** 22 + 1; // above the kernel's highest pid

function expectWaitingAgain(row) {
  expect(row.status).toBe('pending');
  expect(row.runtime).toBe(undefined);
  expect(row.orphanRetries).toBe(undefined);
  expect(row.landedCommit).toBe(undefined);
  expect(mainHead()).toBe(env.base);
}

test('the one rule: a mission row has ended only when it is completed or skipped', () => {
  for (const status of ['pending', 'running', 'investigating', 'needs_review', 'failed']) {
    // Progress can say "passed" while nothing has landed yet, so it does not count.
    expect(isUnfinishedMission({ status, mission: {}, missionProgress: { status: 'passed' } })).toBe(true);
    expect(isUnfinishedMission({ status, mission: null })).toBe(false);
    expect(isUnfinishedMission({ status })).toBe(false);
  }
  expect(isUnfinishedMission({ status: 'completed', mission: {} })).toBe(false);
  expect(isUnfinishedMission({ status: 'skipped', mission: {} })).toBe(false);
  expect(isUnfinishedMission(null)).toBe(false);
});

test('reaper: a dead maker is not a dead job while round 2 is judged, however late it is', async () => {
  const done = start({ judges: [5, 9], hold: 'judge-2' });
  await until(() => calls('judge').length === 2, 'the second judge');
  await scheduler.reapDeadRunningJobs();
  const realNow = Date.now;
  const clock = vi.spyOn(Date, 'now');
  for (const hours of [1, 9]) {
    clock.mockImplementation(() => realNow() + hours * HOUR);
    await scheduler.reapDeadRunningJobs();
    expect((await readRow()).status).toBe('running');
    expect(mainHead()).toBe(env.base);
  }
  clock.mockRestore();
  go();
  await done;
  const row = await readRow();
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'passed', bestRound: 2 });
  expect(onMain('work.txt')).toBe('round 2');
}, 60_000);

test('adopted maker: left alone while it lives, back to pending when it exits with a success result', async () => {
  const wt = await unjudgedRound();
  const maker = fakeMaker();
  await until(() => fs.readFileSync(`/proc/${maker.pid}/cmdline`, 'utf8').startsWith('claude'), 'the maker');
  const row = await seed({ status: 'running', startedAt: iso(HOUR), adoptedAtBoot: iso(0), runtime: { pid: maker.pid, runId: env.runId, cwd: wt.dir } });
  expect(scheduler.partitionBootOrphans([row]).adopted).toEqual([env.slug]);
  await scheduler.reapDeadRunningJobs();
  expect((await readRow()).status).toBe('running');
  await maker.stop();
  await scheduler.reapDeadRunningJobs();
  const after = await readRow();
  expectWaitingAgain(after);
  expect(after.statusHistory.at(-1).reason).toContain("the mission loop's maker is gone");
  expect(after.adoptedAtBoot).toBe(undefined);
  expect(branch()).toBeTruthy();
}, 60_000);

test('reaper: a mission whose maker was rate limited waits too, and the queue pauses', async () => {
  const wt = await unjudgedRound();
  fs.writeFileSync(path.join(env.runDir, `${env.slug}.log`), `${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 3pm" })}\n`);
  await seed({ status: 'running', startedAt: iso(HOUR), runtime: { pid: DEAD_PID, runId: env.runId, cwd: wt.dir } });
  await scheduler.reapDeadRunningJobs();
  expectWaitingAgain(await readRow());
  expect((await scheduler.readQueue()).paused).toBeTruthy();
}, 60_000);

test('the same dead run without a mission is still landed from its run log', async () => {
  const wt = await unjudgedRound();
  await seed({ status: 'running', startedAt: iso(HOUR), runtime: { pid: DEAD_PID, runId: env.runId, cwd: wt.dir } }, { mission: false });
  await scheduler.reapDeadRunningJobs();
  expect((await readRow()).status).toBe('completed');
  expect(onMain('work.txt')).toBe('unjudged');
}, 60_000);

test('maker already dead at boot: pending again for every outcome, the orphan cap untouched', () => {
  for (const outcome of ['success', 'failed', 'no_result', 'unknown']) {
    for (const orphanRetries of [undefined, ORPHAN_REQUEUE_CAP]) {
      const job = { slug: 'm', status: 'running', mission: {}, orphanRetries, landedCommit: 'abc', runtime: { pid: 1 } };
      scheduler.applyOrphanOutcome(job, outcome, '', 'abc', { sha: 's', ref: 'r' });
      expect(job.status).toBe('pending');
      expect(job.statusHistory.at(-1).reason).toContain('during a mission loop round');
      expect(job.orphanRetries).toBe(orphanRetries);
      expect(job.runtime).toBe(undefined);
      expect(job.uncommittedSnapshot).toEqual({ sha: 's', ref: 'r' });
    }
  }
  const plain = { slug: 'p', status: 'running' };
  scheduler.applyOrphanOutcome(plain, 'success', '', 'abc');
  expect(plain.status).toBe('completed');
});

test('continue: an interrupted mission is queued again, not resumed in place', async () => {
  initRepo();
  const spawned = [];
  scheduler._setSpawnJobForTests(async (...args) => { spawned.push(args); });
  await seed({ status: 'pending', sessionId: 'sess-1', heldReason: 'interrupted by a human — waiting for continue', interrupted: { at: iso(0), runId: env.runId, sessionId: 'sess-1' } });
  const res = await scheduler.remote.continueJob(env.slug, { cwd: env.cwd, message: 'more blue' });
  expect(res).toMatchObject({ ok: true, resume: false });
  expect(res.note).toMatch(/message/);
  const row = await readRow();
  expect(row.status).toBe('pending');
  expect(row.interrupted).toBe(undefined);
  expect(row.heldReason ?? null).toBe(null);
  expect(spawned).toEqual([]);
}, 60_000);

test('resume-recovery: a mission is queued again once, and never resumed', async () => {
  initRepo();
  const spawned = [];
  scheduler._setSpawnJobForTests(async (...args) => { spawned.push(args); });
  const parked = { status: 'needs_review', verifierVerdict: 'uncommitted_changes', sessionId: 'sess-1', uncommittedPaths: ['work.txt'] };
  const row = await seed(parked);
  await scheduler.spawnResumeRecovery(row, reviewLadder.selectResumeRecoveryTarget(row));
  const after = await readRow();
  expect(after.status).toBe('pending');
  expect(after.statusHistory.at(-1).reason).toBe('mission loop left uncommitted work, re-queued');
  expect(spawned).toEqual([]);
  // Parked the same way again: the one attempt is spent, and the main tree's files are not the mission's.
  const again = { ...after, ...parked };
  expect(reviewLadder.selectResumeRecoveryTarget(again)).toBe(null);
  expect(budget.selectLeftoverQuarantineTarget(again)).toBe(null);
}, 60_000);

test('an approved tool confirmation queues the mission again instead of resuming it', async () => {
  initRepo();
  const spawned = [];
  scheduler._setSpawnJobForTests(async (...args) => { spawned.push(args); });
  const row = await seed({ status: 'failed', sessionId: 'sess-1' });
  vi.spyOn(toolClearance, 'answerConfirmation').mockImplementation(({ request }, { resume }) => resume({ sessionId: request.sessionId }));
  await scheduler._applyToolConfirmationAnswerForTests({ jobSlug: env.slug, tool: 'Bash', argsDigest: 'd', cwd: env.cwd, epicId: EPIC }, true, row);
  const after = await readRow();
  expect(after.status).toBe('pending');
  expect(after.statusHistory.at(-1).reason).toBe('tool confirmation approved, mission loop re-queued');
  expect(spawned).toEqual([]);
}, 60_000);

test('review ladder: no fix PRD for a mission, a bounded re-queue instead', async () => {
  const row = { slug: env.slug, cwd: env.cwd, status: 'needs_review', verifierVerdict: 'sentinel_fail', runId: env.runId, mission: briefOf(2) };
  const pick = (job) => reviewLadder.selectAutoFixTargets([job], { fixSlugExists: () => false }).length;
  expect(pick(row)).toBe(0);
  expect(pick({ ...row, mission: null })).toBe(1);
  expect(await scheduler.spawnInvestigation({ ...row, status: 'failed' }, env.runDir)).toEqual({ deferred: false });
  expect(calls('other')).toEqual([]);

  expect(reviewLadder.isEligibleForNeedsReviewAutoResolve(row, [row])).toBe(true);
  expect(reviewLadder.isEligibleForNeedsReviewAutoResolve({ ...row, mission: null }, [])).toBe(false);
  expect(scheduler.applyNeedsReviewAutoResolve(row, [row])).toBe('requeued');
  expect(row.status).toBe('pending');
  expect(row.statusHistory.at(-1).reason).toContain('mission loop parked on');
});

test('a mission stopped below its pass mark is completed with its scores, even when its maker said FAIL', async () => {
  await start({ makers: [{ text: FAIL_LINE }], judges: [5] }, { maxRounds: 1 });
  const row = await readRow();
  expect(row.status).toBe('completed');
  expect(row.verifierVerdict).toBe('sentinel_fail');
  expect(row.missionProgress).toMatchObject({ status: 'stopped', bestRound: 1, rounds: [{ n: 1, total: 5, passed: false, scores: { craft: 5 } }] });
  expect(onMain('work.txt')).toBe('round 1');
}, 60_000);

test('overrun: each maker spawn is stamped with its own start', async () => {
  const done = start({ judges: [5, 9], hold: 'maker-2' });
  await until(() => calls('maker').length === 2, 'the second maker');
  await vi.waitFor(async () => expect((await readRow()).runtime.pid).toBe(calls('maker')[1].pid), 10_000);
  const row = await readRow();
  expect(Date.parse(row.runtime.roundStartedAt)).toBeGreaterThan(Date.parse(row.startedAt));
  go();
  await done;
}, 60_000);

test('overrun: while a round is judged the row carries no round start', async () => {
  const done = start({ judges: [9], hold: 'judge-1' });
  await until(() => calls('judge').length === 1, 'the judge');
  const row = await readRow();
  expect(row.runtime.pid).toBe(calls('maker')[0].pid);
  expect(row.runtime.roundStartedAt).toBe(undefined);
  expect(budget.findOverrunningJobs([{ ...row, estimateMinutes: 1 }], Date.now() + 9 * HOUR)).toEqual([]);
  go();
  await done;
}, 60_000);

test('overrun: a healthy third round is not one, a round that runs too long is', () => {
  const base = { slug: 'm', status: 'running', estimateMinutes: 60, startedAt: iso(9 * HOUR), missionProgress: { status: 'running', round: 3 } };
  const of = (extra) => budget.findOverrunningJobs([{ ...base, ...extra }], Date.now());
  expect(of({ mission: {}, runtime: { roundStartedAt: iso(HOUR / 2) } })).toEqual([]);
  const [over] = of({ mission: {}, runtime: { roundStartedAt: iso(8 * HOUR) } });
  expect(Math.round(over.ranMs / HOUR)).toBe(8);
  expect(of({ mission: {}, runtime: {} })).toEqual([]);
  expect(Math.round(of({})[0].ranMs / HOUR)).toBe(9);
});
