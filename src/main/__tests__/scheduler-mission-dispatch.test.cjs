/**
 * scheduler-mission-dispatch.test.cjs — a mission job through the real spawnJob:
 * a temp git repo, real job worktrees, and one stub `claude` that plays the maker
 * (commits + evidence), the judge and the comparison from a script file.
 *
 * Run: timeout 240 npx vitest run src/main/__tests__/scheduler-mission-dispatch.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

const EPIC = 'mission-epic';
const MAKER_MARK = 'MISSION-DISPATCH-MAKER-6523';
const PASS_LINE = 'done\nSCHEDULER_VERDICT: PASS';
const FAIL_LINE = 'worse\nSCHEDULER_VERDICT: FAIL the sky got darker';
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
const until = async (check, what) => {
  const end = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => { setTimeout(r, 25); });
  }
};

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-dispatch-')));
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

/**
 * The stub reads `script`: makers[i] = { commit, evidence, exit, text },
 * judges[i] = score | 'broken', compares[i] = 'x' | 'y'. `hold` makes the first
 * judge wait for a file, so a test can act while a round is being judged.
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
      const calls = fs.existsSync(path.join(dir, 'calls.jsonl')) ? fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').split('\\n').filter(Boolean).map(JSON.parse) : [];
      const i = calls.filter((c) => c.kind === kind).length;
      fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ kind, argv, prompt, cwd: process.cwd(), pid: process.pid, files: fs.readdirSync(process.cwd()).sort() }) + '\\n');
      return i;
    };
    const schema = argv.includes('--json-schema') ? argv[argv.indexOf('--json-schema') + 1] : '';
    const answer = (o) => { process.stdout.write(JSON.stringify({ type: 'result', result: 'ok', total_cost_usd: 0, structured_output: o }) + '\\n'); process.exit(0); };
    if (schema.includes('closer')) {
      answer({ closer: script.compares[next('compare')] });
    } else if (schema.includes('fixes')) {
      const i = next('judge');
      const score = script.judges[i];
      if (script.hold && i === 0) {
        while (!fs.existsSync(path.join(dir, 'go'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
      if (score === 'broken') { process.stderr.write('judge broke'); process.exit(1); }
      answer({ scores: [{ quality: 'craft', score }], fixes: ['Fix the sky.'] });
    } else if (prompt.includes(${JSON.stringify(MAKER_MARK)}) || argv.includes('--resume')) {
      const i = next('maker');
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
  const slug = `6523-mission-${process.pid}-${seq}`;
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
  await scheduler.whenIdle();
  // A PRD left on disk is queued again and run by the next test's tick.
  if (env) fs.rmSync(path.join(env.cwd, 'session-manager-operations', 'scheduler', 'epics'), { recursive: true, force: true });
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

/** Queues and spawns the job; resolves when spawnJob has settled. */
async function start(script, { maxRounds = 4, mission = true, repo = true } = {}) {
  const { cwd, slug, dir, runId, runDir } = env;
  if (repo) initRepo();
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({ makers: [], judges: [], compares: [], ...script }));
  const brief = {
    outcome: 'A poster that stops people.', references: ['ref.txt'], maxRounds,
    qualities: [{ id: 'craft', name: 'Craft', guide: 'Clean lines.', pass: 8 }],
  };
  const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  fs.mkdirSync(prds, { recursive: true });
  const fm = ['title: t', `cwd: ${cwd}`, ...(mission ? [`mission: ${JSON.stringify(brief)}`] : [])];
  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\n${fm.join('\n')}\n---\n\n# Goal\n\n${MAKER_MARK}\n`);
  const row = { slug, cwd, epicId: EPIC, status: 'pending', ...(mission ? { mission: brief } : {}) };
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: null });
  return scheduler.spawnJob({ ...row }, runId, runDir, cwd);
}

async function readRow() {
  const { jobs } = await scheduler.readQueue();
  const live = jobs.find((j) => j.slug === env.slug);
  if (live) return live;
  const hist = path.join(env.cwd, 'session-manager-operations', 'scheduler', 'state', 'history.jsonl');
  return fs.readFileSync(hist, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).reverse().find((j) => j.slug === env.slug);
}

const calls = (kind) => {
  const file = path.join(env.dir, 'calls.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.kind === kind) : [];
};
const mainHead = () => git(env.cwd, 'rev-parse', 'refs/heads/main');
const ref = (name) => { try { return git(env.cwd, 'rev-parse', '--verify', '--quiet', name); } catch { return null; } };
const branch = () => ref(`refs/heads/${jobWorktree.branchNameFor(env.slug)}`);
const pin = (name) => ref(`refs/sm-mission/${env.slug}/${name}`);
const record = () => missionStore.readMission(env.cwd, EPIC, env.slug);
const onMain = (file) => { try { return git(env.cwd, 'show', `main:${file}`); } catch { return null; } };
const verdictLog = () => fs.readFileSync(path.join(env.runDir, `${env.slug}.log`), 'utf8');

function expectNothingLanded() {
  expect(mainHead()).toBe(env.base);
  expect(branch()).toBeTruthy();
  expect(fs.existsSync(calls('maker')[0].cwd)).toBe(false);
}

test('pass in round 2: one worktree, one resumed session, one slot, landed once', async () => {
  await start({ judges: [5, 9] });
  const row = await readRow();
  expect(row.status).toBe('completed');
  const makers = calls('maker');
  expect(makers).toHaveLength(2);
  expect(makers[1].cwd).toBe(makers[0].cwd);
  expect(fs.existsSync(makers[0].cwd)).toBe(false);
  expect(makers[1].argv[makers[1].argv.indexOf('--resume') + 1]).toBe(makers[0].argv[makers[0].argv.indexOf('--session-id') + 1]);
  expect(makers[1].prompt).toContain('Fix the sky.');
  expect(calls('judge')[0].files).toEqual(['brief.md', 'evidence', 'references']);
  expect(onMain('work.txt')).toBe('round 2');
  expect(row.landedCommit).toBe(mainHead());
  expect(branch()).toBe(null);
  expect(row.missionProgress).toEqual({
    status: 'passed', round: 2, maxRounds: 4, bestRound: 2, stopReason: 'passed',
    rounds: [{ n: 1, total: 5, passed: false, scores: { craft: 5 } }, { n: 2, total: 9, passed: true, scores: { craft: 9 } }],
  });
  expect(record().status).toBe('passed');
  expect(sessionSlots.snapshot().holders).toEqual([]);
}, 60_000);

test('while a round is judged the row shows the finished round and the job holds its one slot', async () => {
  const done = start({ judges: [9], hold: true });
  await until(() => calls('judge').length === 1, 'the judge');
  const row = await readRow();
  expect(row.status).toBe('running');
  expect(row.runtime.pid).toBe(calls('maker')[0].pid);
  expect(row.missionProgress).toMatchObject({ status: 'running', round: 1, bestRound: null });
  expect(sessionSlots.snapshot().holders.map((h) => h.owner)).toEqual([`scheduler:${env.slug}`]);
  fs.writeFileSync(path.join(env.dir, 'go'), '');
  await done;
  expect((await readRow()).status).toBe('completed');
}, 60_000);

test('best round is not the last: only its commits land, and the pins go', async () => {
  await start({ judges: [4, 6, 5] }, { maxRounds: 3 });
  const row = await readRow();
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'stopped', stopReason: 'max-rounds', round: 3, bestRound: 2 });
  expect(onMain('work.txt')).toBe('round 2');
  expect(onMain('round-3.txt')).toBe(null);
  expect(git(env.cwd, 'for-each-ref', `refs/sm-mission/${env.slug}/`)).toBe('');
}, 60_000);

test('a good best round is not parked for a later round that ends in FAIL', async () => {
  await start({ makers: [{}, { text: FAIL_LINE }], judges: [7, 5] }, { maxRounds: 2 });
  const row = await readRow();
  expect(row.status).toBe('completed');
  expect(onMain('work.txt')).toBe('round 1');
  expect(verdictLog()).toContain('SCHEDULER_VERDICT: PASS');
  expect(verdictLog()).not.toContain('SCHEDULER_VERDICT: FAIL');
  expect(fs.readFileSync(path.join(env.runDir, `${env.slug}.round-2.log`), 'utf8')).toContain('SCHEDULER_VERDICT: FAIL');
}, 60_000);

test('a maker that dies after a scored round leaves the job completed on that round', async () => {
  await start({ makers: [{}, { exit: 1, text: 'crashed' }], judges: [7] });
  const row = await readRow();
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'stopped', stopReason: 'maker-failed', bestRound: 1 });
  expect(onMain('work.txt')).toBe('round 1');
}, 60_000);

test('a tie is settled by a comparison of the two rounds', async () => {
  // First comparison: x is the new round, y the best one.
  await start({ judges: [6, 6], compares: ['x'] }, { maxRounds: 2 });
  const [cmp] = calls('compare');
  expect(cmp.files).toEqual(['brief.md', 'references', 'x', 'y']);
  const compareDir = path.join(missionStore.missionDir(env.cwd, EPIC, env.slug), 'rounds', '2', 'compare');
  expect(fs.readdirSync(path.join(compareDir, 'x'))).toEqual(['shot-2.txt']);
  expect(fs.readdirSync(path.join(compareDir, 'y'))).toEqual(['shot-1.txt']);
  expect((await readRow()).missionProgress.bestRound).toBe(2);
  expect(onMain('work.txt')).toBe('round 2');
}, 60_000);

test('cancel after round 1: nothing lands, the branch and the record stay', async () => {
  const done = start({ judges: [5, 9], hold: true });
  await until(() => calls('judge').length === 1, 'the judge');
  expect((await scheduler.remote.cancelJob(env.slug, { cwd: env.cwd })).ok).toBe(true);
  fs.writeFileSync(path.join(env.dir, 'go'), '');
  await done;
  expect(calls('maker')).toHaveLength(1);
  expect((await readRow()).status).toBe('failed');
  expectNothingLanded();
  expect(pin('round-1')).toBe(branch());
  expect(record()).toMatchObject({ status: 'running', stopReason: 'cancelled', rounds: [{ n: 1, total: 5 }] });
}, 60_000);

test('a rate limit after round 1: back to pending, nothing on the base branch', async () => {
  await start({ makers: [{}, { exit: 1, text: "You've hit your limit · resets 3pm" }], judges: [5] });
  const row = await readRow();
  expect(row.status).toBe('pending');
  expect((await scheduler.readQueue()).paused.reason).toBe('rate_limit');
  expectNothingLanded();
  expect(pin('round-1')).toBeTruthy();
  expect(git(env.cwd, 'log', '-1', '--format=%s', pin('head'))).toBe('round 2');
  expect(row.missionProgress).toMatchObject({ status: 'running', stopReason: 'rate-limited', bestRound: 1 });
  expect(record().rounds).toHaveLength(1);
}, 60_000);

test('a queue halted by another job: the mission lands nothing and waits', async () => {
  const done = start({ judges: [9], hold: true });
  await until(() => calls('judge').length === 1, 'the judge');
  await scheduler._mutateForTests((s) => { s.paused = { reason: 'rate_limit', since: new Date().toISOString(), resumeAt: new Date(Date.now() + 3600_000).toISOString() }; });
  fs.writeFileSync(path.join(env.dir, 'go'), '');
  await done;
  expect((await readRow()).status).toBe('pending');
  expectNothingLanded();
  expect(record().status).toBe('passed');
}, 60_000);

test('no scored round: the job fails with the reason, and the branch sweep leaves its branch alone', async () => {
  await start({ judges: ['broken', 'broken'] });
  const row = await readRow();
  expect(row.missionProgress).toMatchObject({ status: 'failed', stopReason: 'judge-failed', bestRound: null });
  expect(row.statusHistory.some((h) => h.to === 'failed' || h.status === 'failed')).toBe(true);
  expect(row.error).toContain('judge run failed');
  await scheduler.runBranchSweep([{ ...row, status: 'failed' }], { cwds: [env.cwd] });
  await scheduler.runBranchSweep([], { cwds: [env.cwd] });
  expectNothingLanded();
}, 60_000);

test('a missing reference fails the mission before a maker is paid for', async () => {
  initRepo();
  fs.rmSync(path.join(env.cwd, 'ref.txt'));
  await start({}, { repo: false });
  expect((await readRow()).error).toContain('reference file missing: ref.txt');
  expect(calls('maker')).toHaveLength(0);
}, 60_000);

test('no worktree: the mission stays pending and says why, and the picker leaves it for a while', async () => {
  await start({}, { repo: false });
  const row = await readRow();
  expect(row.status).toBe('pending');
  expect(row.heldReason).toMatch(/needs its own worktree/);
  expect(calls('maker')).toHaveLength(0);
  expect(scheduler.computeMissionWorktreeHolds().get(env.slug)).toBe(row.heldReason);
  expect(scheduler.computeMissionWorktreeHolds(Date.now() + 120_000).has(env.slug)).toBe(false);
}, 60_000);

test('an ordinary job: one run, no judge, no mission record', async () => {
  await start({}, { mission: false });
  const row = await readRow();
  expect(row.status).toBe('completed');
  expect(calls('maker')).toHaveLength(1);
  expect(calls('judge')).toHaveLength(0);
  expect(calls('maker')[0].argv).not.toContain('--resume');
  expect(row.missionProgress).toBe(undefined);
  expect(record()).toBe(null);
  expect(onMain('work.txt')).toBe('round 1');
  expect(fs.readdirSync(env.runDir).filter((f) => f.includes('.round-'))).toEqual([]);
}, 60_000);
