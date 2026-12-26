/**
 * scheduler-mission-restart.test.cjs — a mission job dispatched again: it goes on
 * at the next round from its record, or finishes from a record that has ended.
 * Same temp repo + stub `claude` setup as scheduler-mission-dispatch.test.cjs.
 *
 * Run: timeout 240 npx vitest run src/main/__tests__/scheduler-mission-restart.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

const EPIC = 'mission-epic';
const MAKER_MARK = 'MISSION-RESTART-MAKER-6524';
const PASS_LINE = 'done\nSCHEDULER_VERDICT: PASS';
const LIMIT = { commit: false, exit: 1, text: "You've hit your limit · resets 3pm" };
// What the CLI prints when it cannot reach the API.
const OFFLINE = { commit: false, exit: 1, text: 'API Error: Unable to connect to API (ENOTFOUND)', terminal: 'api_error' };
const ENV_KEYS = ['HOME', 'SM_CLAUDE_BIN', 'SM_JOB_SANDBOX', 'SM_JOB_WORKTREE_DISABLE', 'SM_AUTOFIX_DISABLE'];

const savedEnv = {};
let tmpHome;
let scheduler;
let jobWorktree;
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
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-restart-')));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_SANDBOX = '0';
  process.env.SM_AUTOFIX_DISABLE = '1';
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
  jobWorktree = require('../lib/git/jobWorktree.cjs');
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
 * The stub reads `script`: makers[i] = { commit, evidence, exit, text, notes, lost },
 * judges[i] = score | 'broken' | 'limit' | 'offline', compares[i] = 'x' | 'y'. `lost`
 * answers as the CLI does for a session it no longer has. `dirty` leaves an uncommitted
 * file, `placeholders` the empty files of a killed sandbox, `mainDirty` writes one into the main checkout, `terminal` = terminal_reason, `signal` = the
 * maker kills itself with it, `hang` = it waits until someone kills it. `hold` makes the first judge
 * wait for a file, so a test can act while a round is being judged.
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
      fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ kind, argv, prompt, head: kind === 'maker' ? runGit(['rev-parse', 'HEAD']).trim() : null, cwd: process.cwd(), pid: process.pid, files: fs.readdirSync(process.cwd()).sort() }) + '\\n');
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
      if (score === 'limit') { process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: "You've hit your limit · resets 3pm" }) + '\\n'); process.exit(1); }
      if (score === 'offline') { process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'API Error: Unable to connect to API (ENOTFOUND)' }) + '\\n'); process.exit(1); }
      if (score === 'broken') { process.stderr.write('judge broke'); process.exit(1); }
      answer({ scores: [{ quality: 'craft', score }], fixes: ['Fix the sky.'] });
    } else if (prompt.includes(${JSON.stringify(MAKER_MARK)}) || argv.includes('--resume')) {
      const i = next('maker');
      const m = Object.assign({ commit: true, evidence: true, exit: 0, text: ${JSON.stringify(PASS_LINE)} }, script.makers[i]);
      if (m.lost) {
        process.stderr.write('No conversation found with session ID: ' + argv[argv.indexOf('--resume') + 1] + '\\n');
        process.exit(1);
      }
      if (m.notes) fs.writeFileSync(path.join('.sm-mission', 'notes.md'), m.notes);
      for (const f of m.placeholders || []) fs.writeFileSync(f, '');
      if (m.dirty) fs.writeFileSync('half-done.txt', 'half\\n');
      if (m.mainDirty) fs.writeFileSync(m.mainDirty, 'someone else\\n');
      if (m.commit) {
        fs.writeFileSync('work.txt', 'round ' + (i + 1) + '\\n');
        fs.writeFileSync('round-' + (i + 1) + '.txt', 'x\\n');
        runGit(['add', 'work.txt', 'round-' + (i + 1) + '.txt']);
        runGit(['commit', '-q', '-m', 'round ' + (i + 1)]);
      }
      if (m.evidence && process.env.SM_MISSION_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.SM_MISSION_EVIDENCE_DIR, 'shot-' + (i + 1) + '.txt'), 'shot');
      if (m.hang) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
      if (m.signal) {
        process.kill(process.pid, m.signal);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
      }
      process.stdout.write(JSON.stringify({ type: 'result', subtype: m.exit ? 'error_during_execution' : 'success', is_error: m.exit !== 0, num_turns: m.usage === 0 ? 0 : 5, usage: { output_tokens: m.usage === 0 ? 0 : 50 }, result: m.text, ...(m.terminal ? { terminal_reason: m.terminal } : {}) }) + '\\n');
      process.exit(m.exit);
    } else {
      next('other');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
    }
  ` });
}

const selectFailedAutoResetTargets = (...args) => require('../scheduler/reviewLadder.cjs').selectFailedAutoResetTargets(...args);

beforeEach(async () => {
  seq += 1;
  const cwd = path.join(tmpHome, `repo-${seq}`);
  const slug = `6524-mission-${process.pid}-${seq}`;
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
  env = { cwd, slug, dir, runId, runDir, projDir };
});

afterEach(async () => {
  await scheduler.whenIdle();
  // Paused, so no tick starts a job while its project is deleted; start() lifts it.
  await scheduler.writeQueue({ jobs: [], config: {}, paused: { reason: 'manual', since: new Date().toISOString() } });
  // A project left behind is scanned, and its PRDs run, by every later test.
  for (const dir of [env?.projDir, env?.cwd]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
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

const briefOf = (maxRounds, craft) => ({
  ...(craft ? { craft } : {}),
  outcome: 'A poster that stops people.', references: ['ref.txt'], maxRounds,
  qualities: [{ id: 'craft', name: 'Craft', guide: 'Clean lines.', pass: 8 }],
});

/** First dispatch: a new repo, PRD and row. Resolves when spawnJob has settled. */
async function start(script, { maxRounds = 6, craft } = {}) {
  const { cwd, slug, dir, runId, runDir } = env;
  initRepo();
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({ makers: [], judges: [], compares: [], ...script }));
  const mission = briefOf(maxRounds, craft);
  const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  fs.mkdirSync(prds, { recursive: true });
  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: t\ncwd: ${cwd}\ncreatedVia: scheduler-api\nmission: ${JSON.stringify(mission)}\n---\n\n# Goal\n\n${MAKER_MARK}\n`);
  const row = { slug, cwd, epicId: EPIC, status: 'pending', mission };
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: null });
  return scheduler.spawnJob({ ...row }, runId, runDir, cwd);
}

/** Dispatches the waiting row once more, in a new run folder. */
async function again() {
  const row = await readRow();
  expect(row.status).toBe('pending');
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: null });
  env.dispatches = (env.dispatches ?? 1) + 1;
  const runId = `${env.runId}-again-${env.dispatches}`;
  env.runDir = path.join(path.dirname(env.runDir), runId);
  await scheduler.spawnJob({ ...row }, runId, env.runDir, env.cwd);
  return readRow();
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
const record = () => missionStore.readMission(env.cwd, EPIC, env.slug);
const onMain = (file) => { try { return git(env.cwd, 'show', `main:${file}`); } catch { return null; } };

const refs = (prefix) => git(env.cwd, 'for-each-ref', '--format=%(refname)', prefix).split('\n').filter(Boolean);
const pins = () => refs(`refs/sm-mission/${env.slug}/`);
const own = (state) => state.jobs.find((j) => j.slug === env.slug);
const missions = () => path.dirname(missionStore.missionDir(env.cwd, EPIC, env.slug));
const resumed = (call) => (call.argv.includes('--resume') ? call.argv[call.argv.indexOf('--resume') + 1] : null);
const sessionOf = (call) => call.argv[call.argv.indexOf('--session-id') + 1];

/** Makes round n's commit unreadable, as if git had dropped it. */
function loseCommit(n) {
  const { sha } = record().rounds[n - 1];
  git(env.cwd, 'update-ref', '-d', `refs/sm-mission/${env.slug}/round-${n}`);
  const obj = path.join(env.cwd, '.git', 'objects', sha.slice(0, 2), sha.slice(2));
  fs.rmSync(obj, { force: true });
  expect(() => execFileSync('git', ['cat-file', '-e', sha], { cwd: env.cwd, stdio: 'ignore' })).toThrow();
}

test('restart after round 2: round 3 resumes the session on the commit of round 2, scores kept', async () => {
  await start({ makers: [{}, {}, LIMIT], judges: [5, 6, 9] });
  expect(pins()).toEqual([1, 2].map((n) => `refs/sm-mission/${env.slug}/round-${n}`));
  const before = record();
  // Main moves on meanwhile.
  fs.writeFileSync(path.join(env.cwd, 'other.txt'), 'x\n');
  git(env.cwd, 'add', 'other.txt');
  git(env.cwd, 'commit', '-q', '-m', 'other work');

  const row = await again();
  const makers = calls('maker');
  expect(makers).toHaveLength(4);
  expect(resumed(makers[3])).toBe(sessionOf(makers[0]));
  expect(makers[3].cwd).toBe(makers[0].cwd);
  expect(makers[3].head).toBe(before.rounds[1].sha);
  expect(makers[3].prompt).toContain('Rounds left: 4 of 6');
  // Every round reviews from the first fork, not from the last round or the moved main.
  for (const { prompt } of makers) expect(prompt).toContain(`git diff ${env.base} plus untracked files`);
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'passed', round: 3, bestRound: 3, rounds: [{ total: 5 }, { total: 6 }, { total: 9 }] });
  expect(record().forkSha).toBe(env.base);
  expect(onMain('work.txt')).toBe('round 4');
  expect(onMain('other.txt')).toBe('x');
  expect(pins()).toEqual([]);
}, 60_000);

test('the round limit holds across restarts, and an earlier dispatch\'s best round is the one that is judged', async () => {
  await start({ makers: [{}, LIMIT], judges: [6, 4] }, { maxRounds: 2 });
  const row = await again();
  expect(calls('maker')).toHaveLength(3);
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'stopped', stopReason: 'max-rounds', round: 2, bestRound: 1 });
  expect(onMain('work.txt')).toBe('round 1');
  expect(fs.readFileSync(path.join(env.runDir, `${env.slug}.log`), 'utf8')).toContain(sessionOf(calls('maker')[0]));
}, 60_000);

test('a lost session: one new session with the PRD, the scores and the saved notes', async () => {
  await start({ makers: [{ notes: 'The sky wants more red.' }, LIMIT, { lost: true }], judges: [5, 9] });
  const row = await again();
  const makers = calls('maker');
  expect(makers).toHaveLength(4);
  expect(resumed(makers[2])).toBe(sessionOf(makers[0]));
  expect(resumed(makers[3])).toBe(null);
  expect(sessionOf(makers[3])).not.toBe(sessionOf(makers[0]));
  const { prompt } = makers[3];
  expect(prompt.split(MAKER_MARK)).toHaveLength(2);
  expect(prompt.split('The sky wants more red.')).toHaveLength(2);
  expect(prompt).toContain('Round 1 (total 5)');
  expect(prompt).toContain(`git diff ${env.base} plus untracked files`);
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'passed', bestRound: 2 });
  expect(record().sessionId).toBe(sessionOf(makers[3]));
  // Not a broken launch: nothing blocks the agent's next job.
  expect((await scheduler.readQueue()).launchBlocks ?? {}).toEqual({});
  expect(row.launchFailure).toBe(undefined);
}, 60_000);

test('a lost session: the new one gets each craft note once, and the judge none', async () => {
  // .claude/ is gitignored in many projects, so the note is not in the worktree.
  const dir = path.join(env.cwd, '.claude', 'craft');
  const exclude = path.join(env.cwd, '.git', 'info', 'exclude');
  git(env.cwd, 'init', '-q', '-b', 'main');
  fs.appendFileSync(exclude, '.claude/\n');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'posters.md'), 'Big shapes first.');
  await start({ makers: [{}, LIMIT, { lost: true }], judges: [5, 9] }, { craft: ['posters', 'game-3d-assets'] });
  const judge = path.join(missionStore.missionDir(env.cwd, EPIC, env.slug), 'rounds', '1', 'judge');
  expect(fs.readFileSync(path.join(judge, 'brief.md'), 'utf8')).toContain('A poster that stops people.');
  expect(() => execFileSync('grep', ['-rqE', 'Big shapes first|Names are contracts', judge])).toThrow();
  await again();
  const makers = calls('maker');
  expect(resumed(makers[3])).toBe(null);
  for (const { prompt } of [makers[0], makers[3]]) {
    expect(prompt.split('Big shapes first.')).toHaveLength(2);
    expect(prompt.split('Names are contracts')).toHaveLength(2);
  }
  expect(makers[3].prompt.indexOf('Big shapes first.')).toBeGreaterThan(makers[3].prompt.indexOf('## Restart'));
}, 60_000);

test('a missing commit: back to the newest round that still has one, the round count kept', async () => {
  await start({ makers: [{}, {}, LIMIT], judges: [5, 7, 6] }, { maxRounds: 3 });
  const [first] = record().rounds;
  loseCommit(2);
  const row = await again();
  const makers = calls('maker');
  expect(makers).toHaveLength(4);
  expect(makers[3].head).toBe(first.sha);
  expect(makers[3].prompt).toMatch(/round 2.*no longer exists/i);
  expect(record().rounds.map((r) => [r.n, r.status])).toEqual([[1, 'scored'], [2, 'commit-missing'], [3, 'scored']]);
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ stopReason: 'max-rounds', bestRound: 3 });
}, 60_000);

test('the note about a missing commit is in the first prompt of the dispatch only', async () => {
  await start({ makers: [{}, {}, LIMIT], judges: [5, 7, 6, 6.5] }, { maxRounds: 4 });
  loseCommit(2);
  await again();
  const makers = calls('maker');
  expect(makers).toHaveLength(5);
  expect(makers[3].prompt).toContain('no longer exists');
  expect(makers[4].prompt).not.toContain('no longer exists');
}, 60_000);

/** While `fn` runs, git gives no answer about commit `sha`, or to the calls `match` picks. */
async function withSilentGit(sha, error, fn, match = (args) => args[0] === 'cat-file' && args[2] === `${sha}^{commit}`) {
  const gitExec = require('../lib/git/gitExec.cjs');
  const real = gitExec.execGit;
  let asked = 0;
  gitExec.execGit = (cwd, args, opts) => {
    if (!match(args)) return real(cwd, args, opts);
    asked += 1;
    return Promise.reject(Object.assign(new Error('git gave no answer'), error));
  };
  try { await fn(); } finally { gitExec.execGit = real; }
  expect(asked).toBeGreaterThan(0);
}

test.each([
  ['a timeout', { code: null, killed: true, signal: 'SIGTERM' }],
  ['a spawn error', { code: 'EAGAIN' }],
])('git does not say whether a commit exists (%s): the job waits, and nothing is marked missing', async (_name, error) => {
  await start({ makers: [{}, {}, LIMIT], judges: [5, 6, 9] });
  const { rounds } = record();
  await withSilentGit(rounds[1].sha, error, async () => {
    const row = await again();
    expect(row).toMatchObject({ status: 'pending', transientRetries: 1, missionProgress: { status: 'running', stopReason: 'interrupted' } });
  });
  expect(calls('maker')).toHaveLength(3);
  expect(record()).toMatchObject({ status: 'running', stopReason: 'interrupted' });
  expect(record().rounds).toEqual(rounds);
  expect((await scheduler.readQueue()).paused).toBe(null);

  const row = await again();
  expect(calls('maker')[3].head).toBe(rounds[1].sha);
  expect(row).toMatchObject({ status: 'completed', missionProgress: { status: 'passed', bestRound: 3 } });
}, 60_000);

test('git stays silent: the retry cap ends the job, the record still goes on', async () => {
  await start({ makers: [{}, LIMIT], judges: [5, 9] });
  const { rounds } = record();
  await withSilentGit(rounds[0].sha, { code: null, killed: true }, async () => {
    await again();
    await again();
    const row = await again();
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(/transient failure \(git\) exhausted retry cap/);
  });
  expect(calls('maker')).toHaveLength(2);
  expect(record()).toMatchObject({ status: 'running', rounds });
}, 60_000);

test('an ended record that git gives no answer about keeps its end and lands on the next try', async () => {
  await endUnlanded({ judges: [9] });
  const before = record();
  await withSilentGit(before.rounds[0].sha, { code: null, killed: true }, async () => {
    expect(await again()).toMatchObject({ status: 'pending', transientRetries: 1 });
  });
  expect(record()).toEqual(before);
  const row = await again();
  expect(calls('maker')).toHaveLength(1);
  expect(row.status).toBe('completed');
  expect(onMain('work.txt')).toBe('round 1');
}, 60_000);

test('no stored commit is left: the mission starts over and the record says so', async () => {
  await start({ makers: [{}, LIMIT], judges: [5, 9] });
  loseCommit(1);
  const row = await again();
  const makers = calls('maker');
  expect(makers).toHaveLength(3);
  expect(resumed(makers[2])).toBe(null);
  expect(makers[2].head).toBe(env.base);
  expect(record().note).toMatch(/started over/);
  expect(record().rounds).toHaveLength(1);
  expect(row.status).toBe('completed');
}, 60_000);

test('a stored round that was not judged is judged before a new maker runs', async () => {
  await start({ makers: [{}], judges: ['limit', 5, 9] });
  expect(record().rounds).toMatchObject([{ n: 1, status: 'judge-pending' }]);
  const row = await again();
  expect(calls('judge')).toHaveLength(3);
  expect(calls('maker')).toHaveLength(2);
  expect(calls('maker')[1].prompt).toContain('Round 1 scores (total 5)');
  expect(row.missionProgress).toMatchObject({ status: 'passed', rounds: [{ total: 5 }, { total: 9 }] });
}, 60_000);

/** Runs a mission to its end while another job halts the queue, so nothing lands. */
async function endUnlanded(script, opts) {
  const done = start({ ...script, hold: true }, opts);
  await until(() => calls('judge').length === 1, 'the judge');
  await scheduler._mutateForTests((s) => { s.paused = { reason: 'rate_limit', since: new Date().toISOString(), resumeAt: new Date(Date.now() + 3600_000).toISOString() }; });
  fs.writeFileSync(path.join(env.dir, 'go'), '');
  await done;
  expect(mainHead()).toBe(env.base);
}

test('an ended record that has not landed: the best round lands, no maker runs', async () => {
  await endUnlanded({ judges: [6, 5] }, { maxRounds: 2 });
  expect(record()).toMatchObject({ status: 'stopped', bestRound: 1 });
  const row = await again();
  expect(calls('maker')).toHaveLength(2);
  expect(calls('judge')).toHaveLength(2);
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'stopped', stopReason: 'max-rounds', bestRound: 1 });
  expect(row.landedCommit).toBe(mainHead());
  expect(onMain('work.txt')).toBe('round 1');
  expect(onMain('round-2.txt')).toBe(null);
  expect(pins()).toEqual([]);
}, 60_000);

test.each(['merged', 'replayed'])('an ended record that has landed (%s): completed, nothing runs or lands twice', async (how) => {
  await endUnlanded({ judges: [9] });
  const [{ sha }] = record().rounds;
  if (how === 'replayed') {
    fs.writeFileSync(path.join(env.cwd, 'other.txt'), 'x\n');
    git(env.cwd, 'add', 'other.txt');
    git(env.cwd, 'commit', '-q', '-m', 'other work');
    git(env.cwd, 'cherry-pick', sha);
  } else git(env.cwd, 'merge', '-q', '--ff-only', sha);
  const head = mainHead();
  const row = await again();
  expect(calls('maker')).toHaveLength(1);
  expect(row.status).toBe('completed');
  expect(row.missionProgress.status).toBe('passed');
  expect(mainHead()).toBe(head);
  expect(pins()).toEqual([]);
}, 60_000);

test.each([
  ['merge-base', 'a timeout', { code: null, killed: true, signal: 'SIGTERM' }],
  ['cherry', 'a spawn error', { code: 'EAGAIN' }],
])('git does not say whether a landed round has landed (%s, %s): the job waits, nothing lands or is marked', async (command, _name, error) => {
  await endUnlanded({ judges: [9] });
  const [{ sha }] = record().rounds;
  if (command === 'cherry') {
    fs.writeFileSync(path.join(env.cwd, 'other.txt'), 'x\n');
    git(env.cwd, 'add', 'other.txt');
    git(env.cwd, 'commit', '-q', '-m', 'other work');
    git(env.cwd, 'cherry-pick', sha);
  } else git(env.cwd, 'merge', '-q', '--ff-only', sha);
  const head = mainHead();
  const before = record();
  await withSilentGit(sha, error, async () => {
    expect(await again()).toMatchObject({ status: 'pending', transientRetries: 1 });
  }, (args) => args[0] === command && args.includes(sha));
  expect(record()).toEqual(before);
  expect(mainHead()).toBe(head);
  expect(pins()).toHaveLength(1);

  expect((await again()).status).toBe('completed');
  expect(calls('maker')).toHaveLength(1);
  expect(mainHead()).toBe(head);
}, 60_000);

test('an ended record with no result parks the job again without a maker', async () => {
  await start({ judges: ['broken', 'broken'] });
  expect(record()).toMatchObject({ status: 'failed', stopReason: 'judge-failed' });
  expect(pins()).toHaveLength(1);
  const row = await resetAndRunAgain('test');
  expect(calls('maker')).toHaveLength(1);
  expect(row).toMatchObject({ status: 'needs_review', verifierVerdict: 'mission_no_result' });
  expect(row.error).toMatch(/no result to land \(judge-failed\).*judge run failed/);
  expect(pins()).toHaveLength(1);
  expect(mainHead()).toBe(env.base);
}, 60_000);

test('two rounds without evidence: the row is parked with the loop\'s reason', async () => {
  await start({ makers: [{ commit: false }, { commit: false }] });
  expect(record()).toMatchObject({ status: 'failed', stopReason: 'no-evidence', bestRound: null });
  expect(await readRow()).toMatchObject({
    status: 'needs_review', verifierVerdict: 'mission_no_result',
    error: expect.stringContaining('two rounds in a row left no commit or no evidence'),
  });
}, 60_000);

test('a loop that throws while its record is open: the row fails and keeps its automatic resets', async () => {
  const spy = vi.spyOn(missionStore, 'copyReferences').mockImplementation(() => { throw new Error('disk gone'); });
  try { await start({}); } finally { spy.mockRestore(); }
  const row = await readRow();
  expect(record().status).toBe('running');
  expect(row).toMatchObject({ status: 'failed', error: expect.stringContaining('disk gone') });
  expect(row.verifierVerdict).toBe(undefined);
  expect(selectFailedAutoResetTargets([row], Number.MAX_SAFE_INTEGER, 0)).toHaveLength(1);
}, 60_000);

test('a reset by a person archives the record with its pins and starts at round 1', async () => {
  const done = start({ judges: [5, 9], hold: true });
  await until(() => calls('judge').length === 1, 'the judge');
  await scheduler.remote.cancelJob(env.slug, { cwd: env.cwd });
  fs.writeFileSync(path.join(env.dir, 'go'), '');
  await done;
  const old = record();
  expect(pins()).toHaveLength(1);
  expect((await scheduler.remote.resetJob(env.slug, { cwd: env.cwd })).ok).toBe(true);
  expect(record()).toBe(null);
  expect(pins()).toEqual([]);
  expect((await readRow()).missionProgress).toBe(undefined);
  const [archived] = fs.readdirSync(missions());
  expect(archived).toMatch(new RegExp(`^${env.slug}-reset-\\d+$`));
  expect(missionStore.readMission(env.cwd, EPIC, archived).rounds).toEqual(old.rounds);
  // Same name as the folder, so record retention finds the pins.
  expect(refs(`refs/sm-mission/${archived}/`)).toEqual([`refs/sm-mission/${archived}/round-1`]);

  const row = await again();
  expect(resumed(calls('maker')[1])).toBe(null);
  expect(calls('maker')[1].head).toBe(env.base);
  expect(row.missionProgress).toMatchObject({ status: 'passed', bestRound: 1, rounds: [{ n: 1, total: 9 }] });
  expect(refs(`refs/sm-mission/${archived}/`)).toHaveLength(1);
}, 60_000);

test('a reset while a round is judged: the old run writes nothing into the new mission', async () => {
  const done = start({ judges: [5], hold: true });
  await until(() => calls('judge').length === 1, 'the judge');
  await scheduler._mutateForTests((s) => {
    s.paused = { reason: 'manual', since: new Date().toISOString() };
    scheduler.resetJobFields(own(s), null, { source: 'remote:resetJob' });
  });
  fs.writeFileSync(path.join(env.dir, 'go'), '');
  await done;
  expect((await readRow()).status).toBe('pending');
  expect(record()).toBe(null);
  expect(pins()).toEqual([]);
  expect(mainHead()).toBe(env.base);
}, 60_000);

test('the launch itself fails on a restart: the job waits and the mission goes on later', async () => {
  const text = 'API Error: 529 {"type":"error","error":{"message":"Overloaded"}}';
  await start({ makers: [{}, LIMIT, { commit: false, exit: 1, text, usage: 0 }], judges: [5, 9] });
  let row = await again();
  expect(row.status).toBe('pending');
  expect(record()).toMatchObject({ status: 'running', rounds: [{ n: 1, total: 5 }] });
  await scheduler._mutateForTests((s) => { s.launchBlocks = {}; });
  row = await again();
  expect(resumed(calls('maker')[3])).toBe(sessionOf(calls('maker')[0]));
  expect(row.missionProgress).toMatchObject({ status: 'passed', bestRound: 2 });
}, 60_000);

test.each([
  ['a network error', OFFLINE],
  ['an outside kill', { commit: false, exit: 143 }],
  ['a raw SIGKILL', { commit: false, signal: 'SIGKILL' }],
  ['a raw SIGTERM', { commit: false, signal: 'SIGTERM' }],
])('%s in round 2: the job waits and goes on at round 2, whatever is left uncommitted', async (_name, failure) => {
  await start({ makers: [{}, { ...failure, dirty: true, mainDirty: path.join(env.cwd, 'elsewhere.txt') }], judges: [5, 9] });
  let row = await readRow();
  expect(row).toMatchObject({ status: 'pending', transientRetries: 1, missionProgress: { status: 'running' } });
  expect(record()).toMatchObject({ status: 'running', stopReason: 'interrupted', rounds: [{ n: 1, total: 5 }] });
  expect(fs.readFileSync(path.join(env.runDir, `${env.slug}.uncommitted.patch`), 'utf8')).toContain('half-done.txt');
  expect(mainHead()).toBe(env.base);

  row = await again();
  const makers = calls('maker');
  expect(makers).toHaveLength(3);
  expect(resumed(makers[2])).toBe(sessionOf(makers[0]));
  expect(makers[2].head).toBe(makers[1].head);
  expect(makers[2].files).not.toContain('half-done.txt');
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'passed', round: 2, bestRound: 2, rounds: [{ n: 1, total: 5 }, { n: 2, total: 9 }] });
}, 60_000);

const PLACEHOLDERS = ['.bashrc', '.gitconfig', '.idea', '.mcp.json'];

test('a maker killed in its sandbox: the job waits, and the placeholders left behind are no work', async () => {
  await start({ makers: [{}, { commit: false, signal: 'SIGKILL', placeholders: PLACEHOLDERS }], judges: [5, 9] });
  const row = await readRow();
  expect(row).toMatchObject({ status: 'pending', transientRetries: 1, missionProgress: { status: 'running' } });
  expect(row.salvagePatch).toBe(undefined);
  expect(row.leftoverPaths).toBe(undefined);
  expect(fs.existsSync(path.join(env.runDir, `${env.slug}.uncommitted.patch`))).toBe(false);
  expect(refs('refs/sm-uncommitted/')).toEqual([]);
  expect((await again()).status).toBe('completed');
}, 60_000);

test('a kill after the maker committed: the job waits, that commit is no round', async () => {
  await start({ makers: [{}, { exit: 143 }], judges: [5, 9] });
  expect(await readRow()).toMatchObject({ status: 'pending', transientRetries: 1 });
  expect(record().rounds).toHaveLength(1);
  const row = await again();
  expect(calls('maker')[2].head).toBe(calls('maker')[1].head);
  expect(row).toMatchObject({ status: 'completed', missionProgress: { bestRound: 2 } });
}, 60_000);

test('only a kill from outside is transient: the job\'s own limits and a sandbox refusal are not', () => {
  const run = { exitCode: 143, durationMs: 1000 };
  expect(scheduler.isTransientMakerKill(run)).toBe(true);
  expect(scheduler.isTransientMakerKill({ ...run, exitCode: 137 })).toBe(true);
  expect(scheduler.isTransientMakerKill({ ...run, exitCode: 137, memoryCapReason: 'job hit its memory cap' })).toBe(false);
  for (const killedByWatchdog of ['budget', 'idle-tail', 'deadman', 'result-tail']) expect(scheduler.isTransientMakerKill({ ...run, killedByWatchdog })).toBe(false);
  expect(scheduler.isTransientMakerKill({ ...run, durationMs: 21 * 60_000 })).toBe(false);
  expect(scheduler.isTransientMakerKill({ ...run, sandboxLimit: { kind: 'x' } })).toBe(false);
});

test('a network error in a judge: the round waits and is judged first, with no new maker', async () => {
  await start({ judges: ['offline', 9] });
  expect(await readRow()).toMatchObject({ status: 'pending', transientRetries: 1 });
  expect(record()).toMatchObject({ status: 'running', stopReason: 'interrupted', rounds: [{ n: 1, status: 'judge-pending' }] });
  const row = await again();
  expect(calls('maker')).toHaveLength(1);
  expect(calls('judge')).toHaveLength(2);
  expect(row).toMatchObject({ status: 'completed', missionProgress: { status: 'passed', bestRound: 1 } });
}, 60_000);

test('the retry cap ends the job, and a later automatic reset goes on from the stored rounds', async () => {
  await start({ makers: [{}, OFFLINE, OFFLINE, { ...OFFLINE, dirty: true }], judges: [5, 9] });
  expect((await again()).transientRetries).toBe(2);
  let row = await again();
  expect(row.status).toBe('failed');
  expect(row.error).toMatch(/exhausted retry cap/);
  expect(record()).toMatchObject({ status: 'running', rounds: [{ n: 1, total: 5 }] });
  // The 10-minute pass picks this row: it did not end as 'fail-dirty'.
  expect(selectFailedAutoResetTargets([row], Date.now() + 1000, 0)).toHaveLength(1);
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: { reason: 'manual', since: new Date().toISOString() } });
  await scheduler._mutateForTests((s) => { scheduler.resetJobFields(own(s), null, { source: 'autoResetFailed' }); });
  row = await again();
  expect(calls('maker')).toHaveLength(5);
  expect(row).toMatchObject({ status: 'completed', missionProgress: { status: 'passed', bestRound: 2 } });
}, 60_000);

/** The state an app restart leaves: a running row, and round 2 half done in the old checkout. */
async function interruptedRound2(pid) {
  await start({ makers: [{}, LIMIT], judges: [5, 9] });
  const wt = await jobWorktree.createJobWorktree({ cwd: env.cwd, slug: env.slug });
  fs.writeFileSync(path.join(wt.dir, 'work.txt'), 'half done\n');
  git(wt.dir, 'commit', '-q', '-am', 'half done');
  const runId = `${env.runId}-cut-off`;
  const row = { ...await readRow(), status: 'running', runId, startedAt: new Date(Date.now() - 3600_000).toISOString(), runtime: { pid, runId, cwd: wt.dir } };
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: { reason: 'manual', since: new Date().toISOString() } });
  return row;
}

async function expectRound2() {
  const row = await again();
  const maker = calls('maker')[2];
  expect(resumed(maker)).toBe(sessionOf(calls('maker')[0]));
  expect(maker.head).toBe(record().rounds[0].sha);
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'passed', bestRound: 2, rounds: [{ total: 5 }, { total: 9 }] });
}

test('app restart with an adopted maker: round 2 runs once that maker is gone', async () => {
  const maker = spawn('sleep', ['120'], { argv0: 'claude', stdio: 'ignore' });
  await until(() => fs.readFileSync(`/proc/${maker.pid}/cmdline`, 'utf8').startsWith('claude'), 'the maker');
  const row = await interruptedRound2(maker.pid);
  expect(scheduler.partitionBootOrphans([row]).adopted).toEqual([env.slug]);
  await new Promise((r) => { maker.once('exit', r); maker.kill('SIGKILL'); });
  await scheduler.reapDeadRunningJobs();
  await expectRound2();
}, 60_000);

test('app restart with a maker that was dead at boot: round 2 runs', async () => {
  await interruptedRound2(2 ** 22 + 1);
  await scheduler._mutateForTests((s) => { scheduler.applyOrphanOutcome(own(s), 'success', '', null); });
  await expectRound2();
}, 60_000);

/** Starts the app over a row whose maker run ended with `meta`; the queue is held, so nothing is dispatched. */
async function bootAfterKill(row, meta, log = '') {
  const runDir = path.join(path.dirname(env.runDir), row.runId);
  fs.mkdirSync(runDir, { recursive: true });
  const logFile = path.join(runDir, `${env.slug}.log`);
  fs.writeFileSync(logFile, log);
  const old = new Date(Date.now() - 24 * 3600_000);
  fs.utimesSync(logFile, old, old);
  fs.writeFileSync(path.join(runDir, `${env.slug}.meta.json`), JSON.stringify({ slug: env.slug, ...meta }));
  await scheduler._mutateForTests((s) => {
    s.jobs = [row];
    s.paused = { reason: 'rate_limit', since: new Date().toISOString(), resumeAt: new Date(Date.now() + 3600_000).toISOString() };
  });
  try { await scheduler.init(); } finally { scheduler.stop(); }
  return readRow();
}

const LIMIT_METAS = [
  ['budget', { exitCode: 143, killedByWatchdog: 'budget', budgetKillReason: 'wall-clock budget exceeded: ran 90m' }],
  ['idle', { exitCode: 143, killedByWatchdog: 'idle-tail' }],
  ['memory cap', { exitCode: 137, killedByWatchdog: null, error: 'job hit its 4 GB memory cap (oom_kill=1)', memoryCapKill: { oomKills: 1 } }],
];

test.each(LIMIT_METAS)('app start after the %s limit stopped a later maker: the best round lands, no maker runs', async (_name, meta) => {
  const cut = await bootAfterKill(await interruptedRound2(2 ** 22 + 1), meta);
  expect(cut.status).toBe('pending');
  expect(record()).toMatchObject({ status: 'stopped', stopReason: 'maker-failed', bestRound: 1 });
  const makers = calls('maker').length;
  const row = await again();
  expect(calls('maker')).toHaveLength(makers);
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'stopped', stopReason: 'maker-failed', bestRound: 1 });
  expect(row.landedCommit).toBe(mainHead());
  expect(onMain('work.txt')).toBe('round 1');
}, 60_000);

test.each([
  [...LIMIT_METAS[0], { status: 'needs_review', verifierVerdict: 'budget_exceeded', error: expect.stringContaining('wall-clock budget exceeded') }],
  [...LIMIT_METAS[1], { status: 'failed', error: expect.stringContaining('idle-tail') }],
  [...LIMIT_METAS[2], { status: 'failed', error: expect.stringContaining('memory cap') }],
])('app start after the %s limit stopped the first maker: the row ends, the mission record stays open', async (_name, meta, end) => {
  const cut = await interruptedRound2(2 ** 22 + 1);
  missionStore.writeMission(env.cwd, { ...record(), rounds: [], bestRound: null });
  const row = await bootAfterKill(cut, meta);
  expect(row).toMatchObject({ ...end, missionProgress: { status: 'failed' } });
  if (end.status === 'failed') expect(row.verifierVerdict).toBe(undefined);
  expect(record()).toMatchObject({ status: 'running', stopReason: 'maker-failed', bestRound: null, rounds: [] });
  expect(mainHead()).toBe(env.base);
}, 60_000);

/** Sets the ended row back to pending as the scheduler does by itself, and dispatches it. */
async function resetAndRunAgain(source) {
  await scheduler.writeQueue({ jobs: [await readRow()], config: {}, paused: { reason: 'manual', since: new Date().toISOString() } });
  await scheduler._mutateForTests((s) => { scheduler.resetJobFields(own(s), null, { source }); });
  return again();
}

/** Runs `fn` while the time limit stops the nth maker, and no other, after about 1.5 s. */
async function withBudgetStop(nth, fn) {
  const budget = require('../scheduler/budget.cjs');
  const real = budget.computeJobBudgetMs;
  const spy = vi.spyOn(budget, 'computeJobBudgetMs').mockImplementation((estimate) => (calls('maker').length === nth - 1 ? 1500 : real(estimate)));
  const saved = process.env.SM_BUDGET_CHECK_INTERVAL_MS;
  process.env.SM_BUDGET_CHECK_INTERVAL_MS = '100';
  try { await fn(); } finally {
    spy.mockRestore();
    if (saved === undefined) delete process.env.SM_BUDGET_CHECK_INTERVAL_MS;
    else process.env.SM_BUDGET_CHECK_INTERVAL_MS = saved;
  }
}

test('a first maker that fails: an automatic reset starts a second one, and its round lands', async () => {
  await start({ makers: [{ exit: 1, text: 'crashed' }], judges: [9] });
  const failed = await readRow();
  expect(failed).toMatchObject({ status: 'failed', missionProgress: { status: 'failed', stopReason: 'maker-failed' } });
  expect(failed.verifierVerdict).toBe(undefined);
  expect(selectFailedAutoResetTargets([failed], Number.MAX_SAFE_INTEGER, 0)).toHaveLength(1);
  expect(record()).toMatchObject({ status: 'running', stopReason: 'maker-failed', rounds: [] });
  expect(mainHead()).toBe(env.base);

  const row = await resetAndRunAgain('autoResetFailed');
  const makers = calls('maker');
  expect(makers).toHaveLength(2);
  expect(resumed(makers[1])).toBe(null);
  expect(makers[1].head).toBe(env.base);
  expect(row).toMatchObject({ status: 'completed', missionProgress: { status: 'passed', bestRound: 1, rounds: [{ n: 1, total: 9 }] } });
  expect(onMain('work.txt')).toBe('round 2');
}, 60_000);

test('the time limit stops the first maker: the row is parked as over budget, and the next dispatch runs a maker', async () => {
  await withBudgetStop(1, () => start({ makers: [{ hang: true }], judges: [9] }));
  const row = await readRow();
  expect(row).toMatchObject({
    status: 'needs_review', verifierVerdict: 'budget_exceeded', exitCode: 143,
    error: expect.stringContaining('wall-clock budget exceeded'),
    missionProgress: { status: 'failed', stopReason: 'maker-failed' },
  });
  expect(row.transientRetries).toBe(undefined);
  expect(record()).toMatchObject({ status: 'running', stopReason: 'maker-failed', rounds: [] });
  expect(mainHead()).toBe(env.base);

  expect(await resetAndRunAgain('autoResetFailed')).toMatchObject({ status: 'completed', missionProgress: { status: 'passed', bestRound: 1 } });
  expect(calls('maker')).toHaveLength(2);
}, 60_000);

test('the time limit stops the second maker: the scored round 1 lands', async () => {
  await withBudgetStop(2, () => start({ makers: [{}, { hang: true }], judges: [5] }));
  const row = await readRow();
  expect(calls('maker')).toHaveLength(2);
  expect(row).toMatchObject({ status: 'completed', missionProgress: { status: 'stopped', stopReason: 'maker-failed', bestRound: 1 } });
  expect(record()).toMatchObject({ status: 'stopped', stopReason: 'maker-failed', bestRound: 1 });
  expect(onMain('work.txt')).toBe('round 1');
}, 60_000);

test.each([
  ['the memory cap', 'SIGKILL', 137, /memory cap/, () => {
    // As when the scope is gone and only the journal names the cap.
    const scope = require('../lib/process/memoryScope.cjs');
    return [vi.spyOn(scope, 'scopeOomUnknown').mockReturnValue(true), vi.spyOn(scope, 'wasScopeOomKilled').mockResolvedValue(true)];
  }],
  ['the idle watchdog', 'SIGTERM', 143, /maker run failed: exit 143/, () => [
    vi.spyOn(require('../scheduler/budget.cjs'), 'resolveBudgetKillOutcome').mockReturnValue({ killedByWatchdog: 'idle-tail', budgetKillReason: null }),
  ]],
])('%s stops the first maker: the row fails and is not retried as an outside kill', async (_name, signal, exitCode, error, stopBy) => {
  const spies = stopBy();
  try { await start({ makers: [{ commit: false, signal }] }); } finally { for (const spy of spies) spy.mockRestore(); }
  const row = await readRow();
  expect(row).toMatchObject({ status: 'failed', exitCode, error: expect.stringMatching(error), missionProgress: { status: 'failed' } });
  expect(row.transientRetries).toBe(undefined);
  expect(calls('maker')).toHaveLength(1);
  expect(record()).toMatchObject({ status: 'running', stopReason: 'maker-failed', rounds: [] });
}, 60_000);

test.each([
  ['a rate limit', { ...LIMIT_METAS[1][1], rateLimited: true }],
  ['a network outage', { ...LIMIT_METAS[0][1], networkError: true }],
  ['an outside kill', { exitCode: 143, killedByWatchdog: null }],
])('app start after %s: the mission goes on at round 2', async (_name, meta) => {
  const row = await bootAfterKill(await interruptedRound2(2 ** 22 + 1), meta);
  expect(row.status).toBe('pending');
  expect(record()).toMatchObject({ status: 'running', rounds: [{ n: 1, total: 5 }] });
  await expectRound2();
}, 60_000);

test('app start after a kill in the sandbox: the placeholders are not kept as uncommitted work', async () => {
  const cut = await interruptedRound2(2 ** 22 + 1);
  for (const f of PLACEHOLDERS) fs.writeFileSync(path.join(cut.runtime.cwd, f), '');
  const row = await bootAfterKill(cut, { exitCode: 137, killedByWatchdog: null });
  expect(row.status).toBe('pending');
  expect(row.uncommittedSnapshot).toBe(undefined);
  expect(refs('refs/sm-uncommitted/')).toEqual([]);
  await expectRound2();
}, 60_000);

const SAVED = '## Saved work';
const HALF = { commit: false, exit: 1, text: 'crashed', dirty: true };

/** The first prompt of a round-1 maker: the whole PRD and brief, then the saved work. */
function expectFirstPromptNames({ prompt, head, files }, places) {
  expect(prompt).toContain(MAKER_MARK);
  expect(prompt.split('\n## Mission\n')).toHaveLength(2);
  expect(prompt.split(SAVED)).toHaveLength(2);
  expect(prompt.indexOf(SAVED)).toBeGreaterThan(prompt.indexOf('\n## Mission\n'));
  for (const place of places) expect(prompt).toContain(place);
  expect(head).toBe(env.base);
  expect(files).not.toContain('half-done.txt');
}

test('a stopped first maker left a file, then an automatic reset: the next first prompt names it, later ones do not', async () => {
  await start({ makers: [HALF], judges: [5, 9] });
  const { salvagePatch, uncommittedSnapshot } = await readRow();
  expect(fs.existsSync(salvagePatch)).toBe(true);
  expect(git(env.cwd, 'show', `${uncommittedSnapshot.ref}:half-done.txt`)).toBe('half');

  const row = await resetAndRunAgain('autoResetFailed');
  const makers = calls('maker');
  expect(makers).toHaveLength(3);
  expect(makers[0].prompt).not.toContain(SAVED);
  expectFirstPromptNames(makers[1], [`git show ${uncommittedSnapshot.ref}`, `git apply ${salvagePatch}`]);
  expect(resumed(makers[1])).toBe(null);
  expect(sessionOf(makers[1])).not.toBe(sessionOf(makers[0]));
  expect(makers[2].prompt).not.toContain(SAVED);
  expect(row.status).toBe('completed');
}, 60_000);

test('a stopped first maker left a file and a commit, then a reset by a person: the next first prompt names both', async () => {
  await start({ makers: [{ ...HALF, commit: true }], judges: [9] });
  const { salvagePatch, uncommittedSnapshot } = await readRow();
  expect(pins()).toEqual([`refs/sm-mission/${env.slug}/head`]);
  expect((await scheduler.remote.resetJob(env.slug, { cwd: env.cwd })).ok).toBe(true);
  expect(pins()).toEqual([]);
  const [moved] = refs(`refs/sm-mission/${env.slug}-reset-*/head`);

  expect((await again()).status).toBe('completed');
  expectFirstPromptNames(calls('maker')[1], [`git show ${uncommittedSnapshot.ref}`, `git apply ${salvagePatch}`, `git log -p ${env.base}..${moved}`]);
}, 60_000);

test('a rate limit stopped the first maker with a file left: the row keeps it and the next first prompt names it', async () => {
  await start({ makers: [{ ...LIMIT, dirty: true }, LIMIT], judges: [9] });
  const { status, salvagePatch, uncommittedSnapshot } = await readRow();
  expect(status).toBe('pending');
  expect(salvagePatch).toBe(path.join(env.runDir, `${env.slug}.uncommitted.patch`));
  expect(uncommittedSnapshot.ref).toMatch(/^refs\/sm-uncommitted\//);

  // The second maker is limited too and leaves nothing: the first one's file is still the saved work.
  expect((await again()).status).toBe('pending');
  expect((await again()).status).toBe('completed');
  for (const maker of calls('maker').slice(1)) expectFirstPromptNames(maker, [`git show ${uncommittedSnapshot.ref}`, `git apply ${salvagePatch}`]);
}, 60_000);

test('saved work goes into the first prompt after an unscored round too, and only that one', async () => {
  await start({ makers: [{ evidence: false }, { ...HALF, commit: true }], judges: [5, 9] });
  const { uncommittedSnapshot } = await readRow();
  const [first] = record().rounds;
  expect(first.status).toBe('no-evidence');
  await resetAndRunAgain('autoResetFailed');
  const makers = calls('maker');
  expect(makers).toHaveLength(4);
  expect(makers[2].prompt).toContain(`git show ${uncommittedSnapshot.ref}`);
  expect(makers[2].prompt).toContain(`git log -p ${first.sha}..refs/sm-mission/${env.slug}/head`);
  expect(makers[2].prompt).toContain('Round 1 was not scored');
  expect(makers[3].prompt).not.toContain(SAVED);
}, 60_000);

test('a round scored since then: a rate limit does not bring the old saved work back', async () => {
  await start({ makers: [HALF, {}, LIMIT], judges: [5, 9] });
  const row = await resetAndRunAgain('autoResetFailed');
  expect(row.status).toBe('pending');
  expect(row.salvagePatch).toBe(undefined);
  expect(row.uncommittedSnapshot).toBe(undefined);
  await again();
  expect(calls('maker')[3].prompt).not.toContain(SAVED);
}, 60_000);

test('saved places that are gone are not named: the prompt is as if nothing was saved', async () => {
  await start({ makers: [HALF], judges: [9] });
  const { salvagePatch, uncommittedSnapshot } = await readRow();
  fs.rmSync(salvagePatch);
  git(env.cwd, 'update-ref', '-d', uncommittedSnapshot.ref);
  const { sha } = uncommittedSnapshot;
  fs.rmSync(path.join(env.cwd, '.git', 'objects', sha.slice(0, 2), sha.slice(2)), { force: true });
  await resetAndRunAgain('autoResetFailed');
  const [before, after] = calls('maker').map((c) => c.prompt);
  expect(after).toBe(before);
}, 60_000);
