/**
 * scheduler-mission-split.test.cjs — a mission that splits: it stops without
 * landing, waits for its children, and goes on on a tree that holds their work.
 * Same temp repo + stub `claude` setup as scheduler-mission-restart.test.cjs; the
 * children are ended by hand, so only the parent's makers and judges run.
 *
 * Run: timeout 300 npx vitest run src/main/__tests__/scheduler-mission-split.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setMissionLoopReadyForTest } = require('../lib/scheduler/missionLoopSwitch.cjs');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

const { parsePrdFile } = require('../lib/prd/prdFrontmatter.cjs');
const { pickNextBatch } = require('../lib/scheduler/schedulerBatch.cjs');

const EPIC = 'mission-epic';
const MAKER_MARK = 'MISSION-SPLIT-MAKER-6556';
const PASS_LINE = 'done\nSCHEDULER_VERDICT: PASS';
const LIMIT = { commit: false, exit: 1, text: "You've hit your limit · resets 3pm" };
const ENV_KEYS = ['HOME', 'SM_CLAUDE_BIN', 'SM_JOB_SANDBOX', 'SM_JOB_WORKTREE_DISABLE', 'SM_AUTOFIX_DISABLE'];

const savedEnv = {};
let tmpHome;
let scheduler;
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
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-split-')));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_SANDBOX = '0';
  process.env.SM_AUTOFIX_DISABLE = '1';
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
  sessionSlots = require('../lib/scheduler/sessionSlots.cjs');
  setMissionLoopReadyForTest(true);
  missionStore = require('../lib/scheduler/missionStore.cjs');
});

afterAll(() => {
  setMissionLoopReadyForTest(null);
  claudeStub.reapClaudeStubs();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

/**
 * The stub reads `script`: makers[i] = { commit, evidence, exit, text, split },
 * judges[i] = score | 'broken' | 'limit', compares[i] = 'x' | 'y'. `split` is
 * what the maker leaves in split.json. `hold` makes the first judge wait for a
 * file, so a test can act while a round is being judged.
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
      if (score === 'broken') { process.stderr.write('judge broke'); process.exit(1); }
      answer({ scores: [{ quality: 'craft', score }], fixes: ['Fix the sky.'] });
    } else if (prompt.includes(${JSON.stringify(MAKER_MARK)}) || argv.includes('--resume')) {
      const i = next('maker');
      const m = Object.assign({ commit: true, evidence: true, exit: 0, text: ${JSON.stringify(PASS_LINE)} }, script.makers[i]);
      if (m.split !== undefined) fs.writeFileSync(path.join('.sm-mission', 'split.json'), typeof m.split === 'string' ? m.split : JSON.stringify(m.split));
      if (m.commit) {
        fs.writeFileSync('work.txt', 'round ' + (i + 1) + '\\n');
        fs.writeFileSync('round-' + (i + 1) + '.txt', 'x\\n');
        runGit(['add', 'work.txt', 'round-' + (i + 1) + '.txt']);
        runGit(['commit', '-q', '-m', 'round ' + (i + 1)]);
      }
      if (m.evidence && process.env.SM_MISSION_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.SM_MISSION_EVIDENCE_DIR, 'shot-' + (i + 1) + '.txt'), 'shot');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: m.exit ? 'error_during_execution' : 'success', is_error: m.exit !== 0, num_turns: m.usage === 0 ? 0 : 5, usage: { output_tokens: m.usage === 0 ? 0 : 50 }, result: m.text }) + '\\n');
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
  const slug = `6556-mission-${process.pid}-${seq}`;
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
  await scheduler.writeQueue({ jobs: [], config: {}, paused: PAUSED });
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

// Paused by hand: no tick starts a job on its own, so each test drives the queue.
const PAUSED = { reason: 'manual', since: new Date().toISOString() };

const briefOf = (maxRounds) => ({
  outcome: 'A poster that stops people.', references: ['ref.txt'], maxRounds,
  qualities: [{ id: 'craft', name: 'Craft', guide: 'Clean lines.', pass: 8 }],
});

/** First dispatch: a new repo, PRD and row. Resolves when spawnJob has settled. */
async function start(script, { maxRounds = 6, fm = [], row: extra = {}, others = [] } = {}) {
  const { cwd, slug, dir, runId, runDir } = env;
  initRepo();
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({ makers: [], judges: [], compares: [], ...script }));
  const mission = briefOf(maxRounds);
  const index = path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'active-index.json');
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.writeFileSync(index, JSON.stringify({ sessions: { [EPIC]: { id: EPIC, cwd, goalText: 'g', status: 'active' } }, events: {} }));
  const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  fs.mkdirSync(prds, { recursive: true });
  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: t\ncwd: ${cwd}\ncreatedVia: scheduler-api\nmission: ${JSON.stringify(mission)}\n${fm.map((l) => `${l}\n`).join('')}---\n\n# Goal\n\n${MAKER_MARK}\n`);
  const row = { slug, cwd, epicId: EPIC, status: 'pending', mission, ...extra };
  await scheduler.writeQueue({ jobs: [row, ...others], config: {}, paused: PAUSED });
  return scheduler.spawnJob({ ...row }, runId, runDir, cwd);
}

/** Dispatches the waiting row once more, in a new run folder. */
async function again() {
  const row = await readRow();
  expect(row.status).toBe('pending');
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

const pinOf = (n) => git(env.cwd, 'rev-parse', `refs/sm-mission/${env.slug}/round-${n}`);
const resumed = (call) => (call.argv.includes('--resume') ? call.argv[call.argv.indexOf('--resume') + 1] : null);
const sessionOf = (call) => call.argv[call.argv.indexOf('--session-id') + 1];

const jobs = async () => (await scheduler.readQueue()).jobs;
const kids = async () => (await jobs()).filter((j) => j.missionParent === env.slug).sort((a, b) => a.slug.localeCompare(b.slug));
const edit = (slug, change) => scheduler._mutateForTests((s) => { change(s.jobs.find((j) => j.slug === slug)); });
const prdFile = (slug = env.slug) => path.join(env.cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds', `${slug}.md`);
const depsOnDisk = () => parsePrdFile(fs.readFileSync(prdFile(), 'utf8')).frontmatter.dependsOn ?? [];
const settle = async () => scheduler.settleMissionWaits(await scheduler.readQueue());
const holds = async () => scheduler.computeMissionWaitHolds(await jobs());
const wait = () => record().waits.at(-1);

const child = (slug, mission = {}) => ({
  slug, title: `Child ${slug}`,
  mission: { outcome: `The ${slug}.`, maxRounds: 1, qualities: [{ id: 'shape', name: 'Shape', guide: 'Good shape.', pass: 7 }], ...mission },
});
const askFor = (...slugs) => ({ children: slugs.map((s) => child(s)), why: 'each needs its own rounds' });

/** Lands `files` on main as a child would, and ends its row. */
async function endChild(slug, { status = 'completed', files = {}, row = {}, score = 9 } = {}) {
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(env.cwd, name), text);
    git(env.cwd, 'add', name);
  }
  if (Object.keys(files).length) git(env.cwd, 'commit', '-q', '-m', `work of ${slug}`);
  if (score) {
    missionStore.writeMission(env.cwd, {
      slug, epicId: EPIC, status: 'passed', bestRound: 1,
      rounds: [{ n: 1, status: 'scored', scores: { shape: score }, total: score, passed: true }],
    });
  }
  await edit(slug, (j) => { Object.assign(j, { status, finishedAt: new Date().toISOString(), ...row }); });
}
const SPENT = { failedAutoResetAttempts: 3, statusHistory: [{ from: 'running', to: 'failed', reason: 'exit 1', source: 'test', at: new Date().toISOString() }] };

test('a split and wake: nothing lands, the slot is free, and the next round has the child\'s file', async () => {
  await start({ makers: [{ split: askFor('tree', 'rock') }, {}], judges: [5, 9] });
  let row = await readRow();
  expect(row).toMatchObject({ status: 'pending', error: null, exitCode: null, runId: null });
  expect(row.missionProgress).toMatchObject({ status: 'waiting', round: 1, bestRound: 1 });
  expect(row.verifierVerdict).toBe(undefined);
  expect(mainHead()).toBe(env.base);
  expect(fs.existsSync(calls('maker')[0].cwd)).toBe(false);
  expect(sessionSlots.snapshot().holders).toEqual([]);
  expect(record()).toMatchObject({ status: 'running', roundBudget: 12, rounds: [{ n: 1, status: 'scored', total: 5, forkSha: env.base }] });
  expect(wait()).toMatchObject({ state: 'waiting', afterRound: 1, linked: true });
  expect(pinOf(1)).toBe(record().rounds[0].sha);
  expect(record()).not.toHaveProperty('pendingSplit');

  const [rock, tree] = (await kids()).sort((a, b) => a.title.localeCompare(b.title));
  expect([rock.status, tree.status]).toEqual(['pending', 'pending']);
  expect(depsOnDisk().sort()).toEqual([rock.slug, tree.slug].sort());
  expect(row.dependsOn.sort()).toEqual([rock.slug, tree.slug].sort());

  // Still waiting while one child is not done.
  await endChild(tree.slug, { files: { 'tree.txt': 'a tree\n' } });
  await settle();
  expect((await holds()).has(env.slug)).toBe(true);
  await scheduler.spawnJob(await readRow(), 'run-too-early', env.runDir, env.cwd);
  expect(calls('maker')).toHaveLength(1);

  await endChild(rock.slug, { files: { 'rock.txt': 'a rock\n' } });
  await settle();
  expect((await holds()).size).toBe(0);
  const base = mainHead();
  row = await again();
  const [first, second] = calls('maker');
  expect(resumed(second)).toBe(sessionOf(first));
  expect(second.files).toEqual(expect.arrayContaining(['tree.txt', 'rock.txt', 'round-1.txt']));
  expect(second.prompt).toContain('## Your child mission loops have ended');
  expect(second.prompt).toContain(`${tree.slug}: completed`);
  expect(second.prompt).toContain('kept round 1, scores: shape 9, total 9');
  expect(record().forkSha).toBe(base);
  expect(record().rounds.map((r) => r.forkSha)).toEqual([env.base, base]);
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'passed', bestRound: 2 });
  expect(onMain('work.txt')).toBe('round 2');
  expect(onMain('tree.txt')).toBe('a tree');
}, 60_000);

test('parentRounds 1: after the wake exactly one round runs, and the newer round is kept', async () => {
  // Budget 4 with maxRounds 2: one child round, and the limit leaves the parent one.
  await start({ makers: [{ split: askFor('tree') }], judges: [6, 5, 5] }, { maxRounds: 2 });
  expect(record()).toMatchObject({ roundBudget: 4, roundLimit: 2 });
  const [tree] = await kids();
  await endChild(tree.slug, { files: { 'tree.txt': 'x\n' } });
  await settle();
  const row = await again();
  expect(calls('maker')).toHaveLength(2);
  expect(calls('maker')[1].prompt).toContain('Rounds left: 1 of 2.');
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'stopped', stopReason: 'max-rounds', bestRound: 2, maxRounds: 2 });
  expect(onMain('work.txt')).toBe('round 2');
}, 60_000);

test('no round after the wake is scored: the earlier round lands from its own fork, beside the child\'s work', async () => {
  await start({ makers: [{ split: askFor('tree') }, { commit: false }], judges: [6] }, { maxRounds: 2 });
  const [tree] = await kids();
  await endChild(tree.slug, { files: { 'tree.txt': 'x\n' } });
  await settle();
  const row = await again();
  expect(row.status).toBe('completed');
  expect(row.missionProgress).toMatchObject({ status: 'stopped', bestRound: 1 });
  expect(row.worktreeForkSha).toBe(env.base);
  expect(onMain('work.txt')).toBe('round 1');
  expect(onMain('tree.txt')).toBe('x');
}, 60_000);

test('a merge conflict: the worktree starts at the base tip and the maker is told its own commit', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: [6, 9] });
  const own = record().rounds[0].sha;
  const [tree] = await kids();
  await endChild(tree.slug, { files: { 'work.txt': 'the child wrote here\n' } });
  await settle();
  const base = mainHead();
  const row = await again();
  const maker = calls('maker')[1];
  expect(maker.head).toBe(base);
  expect(maker.prompt).toContain(`is commit ${own}`);
  expect(row.status).toBe('completed');
  expect(onMain('round-1.txt')).toBe(null);
  expect(onMain('work.txt')).toBe('round 2');
}, 60_000);

test('a refused split costs no round, says why, and starts nothing', async () => {
  await start({ makers: [{ split: { children: [child('Bad Slug')] } }, { split: 'not json' }, {}], judges: [5, 6, 9] });
  const makers = calls('maker');
  expect(makers).toHaveLength(3);
  expect(makers[1].prompt).toContain('must be kebab-case');
  expect(makers[1].prompt).toContain('Rounds left: 5 of 6.');
  expect(makers[2].prompt).toContain('split.json: not valid JSON');
  expect(makers[2].prompt).not.toContain('kebab-case');
  expect(await kids()).toEqual([]);
  expect((await readRow()).missionProgress).toMatchObject({ status: 'passed', round: 3 });
  expect(record()).not.toHaveProperty('waits');
}, 60_000);

test('children that cannot be created: the parent goes on and is told', async () => {
  const bad = { children: [child('tree', { references: ['gone.md'] })] };
  await start({ makers: [{ split: bad }], judges: [5, 9] });
  expect(calls('maker')).toHaveLength(2);
  expect(calls('maker')[1].prompt).toMatch(/could not be created[^]*gone\.md/);
  expect(await kids()).toEqual([]);
}, 60_000);

test('a passing round and a round that uses up the limit ignore the split', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: [9] });
  expect((await readRow()).status).toBe('completed');
  expect(await kids()).toEqual([]);
}, 60_000);

test('the last round allowed ignores the split', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: [5] }, { maxRounds: 1 });
  expect((await readRow()).missionProgress).toMatchObject({ status: 'stopped', stopReason: 'max-rounds' });
  expect(await kids()).toEqual([]);
}, 60_000);

test('a split of a no-evidence round costs that round; without any commit the wake starts at the base tip', async () => {
  await start({ makers: [{ commit: false, split: askFor('tree') }], judges: [9] });
  expect(record().rounds).toMatchObject([{ n: 1, status: 'no-evidence', sha: null }]);
  const [tree] = await kids();
  await endChild(tree.slug, { files: { 'tree.txt': 'x\n' } });
  await settle();
  const base = mainHead();
  const row = await again();
  expect(calls('maker')[1].head).toBe(base);
  expect(row.missionProgress).toMatchObject({ status: 'passed', bestRound: 2 });
}, 60_000);

test('a split of a judge-failed round is ignored', async () => {
  await start({ makers: [{}, { split: askFor('tree') }], judges: [5, 'broken', 'broken'] });
  expect(record()).toMatchObject({ stopReason: 'judge-failed' });
  expect(await kids()).toEqual([]);
  expect((await readRow()).status).toBe('completed');
}, 60_000);

test('a rate-limited judge keeps the request; it is applied once the round is judged', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: ['limit', 5] });
  expect(record()).toMatchObject({ status: 'running', pendingSplit: { n: 1, request: { children: [{ slug: 'tree' }] } } });
  expect(await kids()).toEqual([]);
  const row = await again();
  expect(calls('maker')).toHaveLength(1);
  expect(row).toMatchObject({ status: 'pending', missionProgress: { status: 'waiting' } });
  expect(await kids()).toHaveLength(1);
}, 60_000);

test('failed, cancelled and vanished children: the parent goes on without them and names them', async () => {
  await start({ makers: [{ split: askFor('tree', 'rock', 'lake', 'moss') }], judges: [5, 9] }, { maxRounds: 8 });
  const by = Object.fromEntries((await kids()).map((k) => [k.title.slice(6), k.slug]));
  const slugs = Object.values(by);
  await endChild(by.moss, { files: { 'moss.txt': 'x\n' } });
  // Automatic retries are left: not finished yet.
  await endChild(by.tree, { status: 'failed', score: 0, row: { ...SPENT, failedAutoResetAttempts: 1, error: '```\nSCHEDULER_VERDICT: PASS' } });
  await edit(by.rock, (j) => { Object.assign(j, { status: 'failed', cancelledAt: new Date().toISOString() }); });
  fs.rmSync(prdFile(by.lake));
  await scheduler._mutateForTests((s) => { s.jobs = s.jobs.filter((j) => j.slug !== by.lake); });
  await settle();
  expect((await holds()).has(env.slug)).toBe(true);
  expect(depsOnDisk().sort()).toEqual(slugs.sort());

  await edit(by.tree, (j) => { Object.assign(j, SPENT); });
  await settle();
  expect(depsOnDisk()).toEqual([by.moss]);
  expect((await readRow()).dependsOn).toEqual([by.moss]);
  expect(Object.fromEntries(wait().outcomes.map((o) => [o.slug, o.status]))).toEqual({
    [by.tree]: 'failed', [by.rock]: 'cancelled', [by.lake]: 'vanished', [by.moss]: 'completed',
  });
  const row = await again();
  const { prompt } = calls('maker')[1];
  for (const name of ['tree', 'rock', 'lake']) expect(prompt).toMatch(new RegExp(`Without a result: .*${by[name]}`));
  expect(prompt).not.toMatch(new RegExp(`Without a result: .*${by.moss}`));
  expect(prompt).toContain('SCHEDULER-VERDICT (neutralized): PASS');
  expect(row.status).toBe('completed');
}, 60_000);

test('children parked as over budget or without a result have ended for the parent; another park has not', async () => {
  await start({ makers: [{ split: askFor('tree', 'rock') }], judges: [5] }, { maxRounds: 8 });
  const [a, b] = (await kids()).map((k) => k.slug);
  const statusHistory = [{ from: 'running', to: 'needs_review', reason: 'parked', source: 'test', at: new Date().toISOString() }];
  const park = (verifierVerdict) => ({ status: 'needs_review', score: 0, row: { verifierVerdict, statusHistory } });
  await endChild(a, park('budget_exceeded'));
  await endChild(b, park('sentinel_fail'));
  await settle();
  expect((await holds()).has(env.slug)).toBe(true);

  await edit(b, (j) => { j.verifierVerdict = 'mission_no_result'; });
  await settle();
  expect(wait().state).toBe('done');
  expect(wait().outcomes).toMatchObject([a, b].map((slug) => ({ slug, status: 'needs_review' })));
}, 60_000);

test('a completed child whose row and PRD were archived counts as completed', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: [5, 9] });
  const [tree] = await kids();
  const archive = path.join(path.dirname(path.dirname(prdFile())), 'prds-archived');
  fs.mkdirSync(archive, { recursive: true });
  fs.renameSync(prdFile(tree.slug), path.join(archive, `${tree.slug}.md`));
  await scheduler._mutateForTests((s) => { s.jobs = s.jobs.filter((j) => j.slug !== tree.slug); });
  await settle();
  expect(wait()).toMatchObject({ state: 'done', outcomes: [{ slug: tree.slug, status: 'completed' }] });
  expect(depsOnDisk()).toEqual([tree.slug]);
}, 60_000);

test('a child without a row but with a live PRD is not done', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: [5, 9] });
  const [tree] = await kids();
  const state = await scheduler.readQueue();
  await scheduler.settleMissionWaits({ jobs: state.jobs.filter((j) => j.slug !== tree.slug) });
  expect(wait().state).toBe('waiting');
}, 60_000);

test('a crash after the children were written: the next dispatch adopts them and waits, no round runs', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: ['limit', 5] });
  const before = record();
  await again();
  const [tree] = await kids();
  // What the app leaves when it dies right after the batch: the split half stored, the parent untouched.
  const { splits, rounds } = record();
  const file = path.join(missionStore.missionDir(env.cwd, EPIC, env.slug), 'mission.json');
  fs.writeFileSync(file, JSON.stringify({ ...before, rounds, splits: [{ ...splits[0], state: 'creating', slugs: [] }] }));
  fs.writeFileSync(prdFile(), fs.readFileSync(prdFile(), 'utf8').replace(/^dependsOn:.*\n/m, ''));
  expect(depsOnDisk()).toEqual([]);
  await edit(env.slug, (j) => { j.dependsOn = []; });

  const row = await again();
  expect(calls('maker')).toHaveLength(1);
  expect((await kids()).map((k) => k.slug)).toEqual([tree.slug]);
  expect(row).toMatchObject({ status: 'pending', dependsOn: [tree.slug], missionProgress: { status: 'waiting' } });
  expect(depsOnDisk()).toEqual([tree.slug]);
}, 60_000);

test('an app restart and a reconcile pass while the parent waits, also before dependsOn is written', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: [5, 9] }, { fm: ['dependsOn: [1-gone]'], row: { dependsOn: ['1-gone'] } });
  // The earlier dependency does not exist, so the PRD writer refuses the new list.
  let row = await readRow();
  expect(row.status).toBe('pending');
  expect(row.heldReason).toMatch(/could not be added to dependsOn.*1-gone/);
  expect((await holds()).get(env.slug)).toBe(row.heldReason);

  fs.writeFileSync(prdFile('1-gone'), `---\ntitle: g\ncwd: ${env.cwd}\ncreatedVia: scheduler-api\n---\n\n# Goal\n\ng\n`);
  const [tree] = await kids();
  await settle();
  expect(depsOnDisk()).toEqual(['1-gone', tree.slug]);
  const state = await scheduler.readQueue();
  await scheduler.reconcile(state);
  row = state.jobs.find((j) => j.slug === env.slug);
  expect(row).toMatchObject({ status: 'pending', dependsOn: ['1-gone', tree.slug], missionProgress: { status: 'waiting' } });
  // Nothing in memory holds it: the record alone does.
  expect(scheduler.computeMissionWaitHolds([JSON.parse(JSON.stringify(row))]).size).toBe(1);
  const { batch } = pickNextBatch(state.jobs, new Set(), 4, { now: Date.now(), heldSlugs: new Map() });
  expect(batch.map((j) => j.slug)).not.toContain(env.slug);
}, 60_000);

test('the write of dependsOn fails 3 times: the parent fails and names its children, no maker runs', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: [5, 9] }, { fm: ['dependsOn: [1-gone]'], row: { dependsOn: ['1-gone'] } });
  const [tree] = await kids();
  await settle();
  expect((await readRow()).status).toBe('pending');
  await settle();
  const row = await readRow();
  expect(row.status).toBe('failed');
  expect(row.error).toContain(tree.slug);
  expect(row.missionProgress.status).toBe('failed');
  expect(calls('maker')).toHaveLength(1);
}, 60_000);

test('the tree\'s round budget runs out over two splits: parent and children never pass it', async () => {
  const six = (slug) => ({ children: [child(slug, { maxRounds: 6 })] });
  await start({ makers: [{ split: askFor('tree') }, { split: six('rock') }, { split: askFor('lake') }], judges: [5, 6, 7] }, { maxRounds: 4 });
  // Budget 8: 1 round run, 1 for the child, and the parent keeps its 3.
  expect(record()).toMatchObject({ roundBudget: 8, roundLimit: 4 });
  await endChild((await kids())[0].slug, { files: { 'tree.txt': 'x\n' } });
  await settle();
  await again();
  // 8 - 2 rounds run - 1 = 5 left: 4 for the new child, 1 for the parent.
  expect(record()).toMatchObject({ roundLimit: 3, waits: [{ state: 'done', afterRound: 1 }, { state: 'waiting', afterRound: 2 }] });
  const rock = (await kids()).find((k) => k.title.endsWith('rock'));
  expect(rock.mission.maxRounds).toBe(4);
  await endChild(rock.slug, { files: { 'rock.txt': 'x\n' } });
  await settle();
  const row = await again();
  expect(calls('maker')).toHaveLength(3);
  expect(row.missionProgress).toMatchObject({ status: 'stopped', stopReason: 'max-rounds', round: 3, bestRound: 3 });
  expect(await kids()).toHaveLength(2);
  const shares = record().splits.flatMap((x) => x.children).reduce((n, c) => n + c.share, 0);
  expect(shares + record().rounds.length).toBe(8);
}, 60_000);

test('a reset parent that splits again: a new budget, but the old children still count', async () => {
  await start({ makers: [{ split: askFor('tree', 'rock', 'lake') }, { split: askFor('tree') }, { split: askFor('a1', 'b1', 'c1') }, { split: askFor('moss') }], judges: [5, 5, 6, 7] }, { maxRounds: 6 });
  const old = await kids();
  expect((await scheduler.remote.resetJob(env.slug, { cwd: env.cwd })).ok).toBe(true);
  // The children it no longer has a record of end without a result: they must not block it.
  for (const k of old) await endChild(k.slug, { status: 'skipped', score: 0 });
  await settle();
  expect(depsOnDisk()).toEqual([]);
  await again();
  const makers = calls('maker');
  expect(makers).toHaveLength(4);
  expect(makers[2].prompt).toContain('"tree" is already used by a child of this parent');
  expect(makers[3].prompt).toContain('at most 5 per parent over all splits (3 already, 3 asked)');
  expect(await kids()).toHaveLength(4);
  expect(record()).toMatchObject({ roundBudget: 12, rounds: [{ n: 1 }, { n: 2 }, { n: 3 }] });
  // 12 - 3 rounds: only this record's children are charged.
  expect(record().splits).toHaveLength(1);
}, 60_000);

test('a level 2 mission cannot split', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: [5, 9] }, { fm: ['missionParent: 10-world'], row: { missionParent: '10-world' } });
  expect(calls('maker')[1].prompt).toContain('a level 2 mission cannot split');
}, 60_000);

/** Makes the commits of all stored rounds unreadable, as if git had dropped them. */
function loseCommits() {
  for (const { n, sha } of record().rounds) {
    git(env.cwd, 'update-ref', '-d', `refs/sm-mission/${env.slug}/round-${n}`);
    fs.rmSync(path.join(env.cwd, '.git', 'objects', sha.slice(0, 2), sha.slice(2)), { force: true });
    expect(() => execFileSync('git', ['cat-file', '-e', sha], { cwd: env.cwd, stdio: 'ignore' })).toThrow();
  }
}
const AS_CHILD = { fm: ['missionParent: 10-world'], row: { missionParent: '10-world' } };

test('a child with a share of 4 that loses 3 rounds and starts over runs one more, not four', async () => {
  await start({ makers: [{}, {}, {}, LIMIT], judges: [4, 5, 6, 5, 6, 7, 7.5] }, { maxRounds: 4, ...AS_CHILD });
  expect(record()).toMatchObject({ roundBudget: 4, rounds: [{ n: 1 }, { n: 2 }, { n: 3 }] });
  loseCommits();
  const row = await again();
  // 3 rounds, the run that hit the usage limit, and the last round of the share.
  expect(calls('maker')).toHaveLength(5);
  expect(record()).toMatchObject({ roundBudget: 4, roundsSpent: 3, roundLimit: 1, rounds: [{ n: 1 }] });
  expect(row).toMatchObject({ status: 'completed', missionProgress: { stopReason: 'max-rounds' } });
}, 60_000);

test('a child whose lost rounds used up its share is parked and says so, and no maker runs', async () => {
  await start({ judges: [4, 'limit'] }, { maxRounds: 2, ...AS_CHILD });
  expect(record().rounds).toMatchObject([{ status: 'scored' }, { status: 'judge-pending' }]);
  loseCommits();
  let row = await again();
  expect(row).toMatchObject({ status: 'needs_review', verifierVerdict: 'mission_no_result' });
  expect(row.error).toMatch(/share of 2 rounds is used up/);
  // The same answer when the row is sent back with its record kept.
  // Through the queue's own lock: the park's follow-up writes may still be running.
  await edit(env.slug, (j) => { scheduler.resetJobFields(j, null, { source: 'test' }); });
  row = await again();
  expect(row).toMatchObject({ status: 'needs_review', verifierVerdict: 'mission_no_result' });
  expect(row.error).toMatch(/share of 2 rounds is used up/);
  expect(calls('maker')).toHaveLength(2);
  expect(mainHead()).toBe(env.base);
}, 60_000);

test.each([[3, 6], [8, 16]])('a top mission with maxRounds %i has a tree budget of %i', async (maxRounds, budget) => {
  await start({ judges: [9] }, { maxRounds });
  expect(record().roundBudget).toBe(budget);
}, 60_000);

test('cancelling a waiting parent cancels its pending and running children, not the finished ones', async () => {
  await start({ makers: [{ split: askFor('tree', 'rock', 'lake') }], judges: [5] }, { maxRounds: 8 });
  const [a, b, c] = await kids();
  await endChild(a.slug);
  await edit(b.slug, (j) => { Object.assign(j, { status: 'running', runId: 'r', startedAt: new Date().toISOString() }); });
  const res = await scheduler.remote.cancelJob(env.slug, { cwd: env.cwd });
  expect(res.ok).toBe(true);
  expect(res.children.sort()).toEqual([b.slug, c.slug]);
  const after = Object.fromEntries((await jobs()).map((j) => [j.slug, j]));
  expect(after[a.slug].status).toBe('completed');
  for (const s of [env.slug, b.slug, c.slug]) expect(after[s]).toMatchObject({ status: 'failed', cancelledAt: expect.any(String) });
  expect(after[env.slug].missionProgress.status).toBe('failed');
}, 60_000);

test('a parent cancelled by a cascade takes its children along', async () => {
  const up = { slug: '1-up', cwd: env.cwd, epicId: EPIC, status: 'pending' };
  fs.mkdirSync(path.dirname(prdFile()), { recursive: true });
  fs.writeFileSync(prdFile('1-up'), `---\ntitle: up\ncwd: ${env.cwd}\ncreatedVia: scheduler-api\n---\n\n# Goal\n\nup\n`);
  await start({ makers: [{ split: askFor('tree') }], judges: [5] }, { fm: ['dependsOn: [1-up]'], row: { dependsOn: ['1-up'] }, others: [up] });
  const [tree] = await kids();
  const res = await scheduler.remote.cancelJob('1-up', { cwd: env.cwd, dependents: { action: 'cascade' } });
  expect(res).toMatchObject({ ok: true, children: [tree.slug] });
  const after = Object.fromEntries((await jobs()).map((j) => [j.slug, j.status]));
  expect(after).toMatchObject({ '1-up': 'failed', [env.slug]: 'failed', [tree.slug]: 'failed' });
}, 60_000);

test('a cancel while the split round is judged creates no children', async () => {
  const done = start({ makers: [{ split: askFor('tree') }], judges: [5], hold: true });
  await until(() => calls('judge').length === 1, 'the judge');
  await scheduler.remote.cancelJob(env.slug, { cwd: env.cwd });
  fs.writeFileSync(path.join(env.dir, 'go'), '');
  await done;
  expect((await readRow()).status).toBe('failed');
  expect(await kids()).toEqual([]);
}, 60_000);

test('a tick settles the wait by itself', async () => {
  await start({ makers: [{ split: askFor('tree') }], judges: [5, 9] });
  const [tree] = await kids();
  await endChild(tree.slug, { files: { 'tree.txt': 'x\n' } });
  await scheduler._mutateForTests((s) => { s.paused = null; });
  await scheduler.tickQueue({ bypassLoadGate: true, human: true });
  expect(wait().state).toBe('done');
  await scheduler.whenIdle();
  expect(calls('maker')).toHaveLength(2);
  expect((await readRow()).status).toBe('completed');
}, 60_000);
