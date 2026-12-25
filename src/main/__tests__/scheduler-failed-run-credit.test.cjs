/**
 * scheduler-failed-run-credit.test.cjs — a failed run gets credit only for its
 * own commit. Drives spawnJob with a stub `claude` in a real job worktree while
 * another commit moves HEAD of the main checkout, so both resolveFailedRunCommit
 * call sites (exit 143, other non-zero) and the final row are covered.
 *
 * What makes the evidence check (resolveLandedCommitEvidence) pass here:
 *   1. The repository has its own `.git` directory below the temporary HOME, so
 *      resolveProjectRoot accepts it. os.tmpdir() itself, or a linked worktree,
 *      is refused, and a refusal reads as "no evidence".
 *   2. The stub waits 1100 ms before each commit. Git dates have whole seconds,
 *      and a commit dated before the row's startedAt is rejected.
 * Without either one the foreign tests would pass even with the old rule (credit
 * any HEAD move), so each test also asserts that the check accepts its commit.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-failed-run-credit.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

const EPIC = 'failed-run-credit-epic';
const ENV_KEYS = ['HOME', 'SM_CLAUDE_BIN', 'SM_JOB_SANDBOX', 'SM_JOB_WORKTREE_DISABLE', 'SM_AUTOFIX_DISABLE'];

// The queue stays paused, so no tick dispatches a row: only the test calls spawnJob.
const PAUSED = { reason: 'manual', since: new Date().toISOString() };

const savedEnv = {};
let tmpHome;
let scheduler;
let seq = 0;
let env;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-failed-credit-')));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_SANDBOX = '0';
  process.env.SM_AUTOFIX_DISABLE = '1';
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
});

afterAll(() => {
  claudeStub.reapClaudeStubs();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5 });
});

beforeEach(() => {
  seq += 1;
  const cwd = path.join(tmpHome, `repo-${seq}`);
  const slug = `6723-credit-${process.pid}-${seq}`;
  const runId = `run-${seq}`;
  const runDir = path.join(tmpHome, '.claude', 'session-manager', 'scheduled-plans', 'runs', runId);
  const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  // readQueue finds a project's queue only through a transcript that names its cwd.
  const projDir = path.join(tmpHome, '.claude', 'projects', `fake-${seq}`);
  for (const d of [cwd, runDir, prds, projDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'session.jsonl'), `${JSON.stringify({ cwd })}\n`);
  require('../config.cjs').addAllowedRoot(cwd);

  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 't@example.com');
  git(cwd, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'session-manager-operations/\n');
  git(cwd, 'add', '.gitignore');
  // Backdated: a same-second commit would fall inside the run's window.
  const past = new Date(Date.now() - 3600_000).toISOString();
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd, env: { ...process.env, GIT_AUTHOR_DATE: past, GIT_COMMITTER_DATE: past } });

  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: t\ncwd: ${cwd}\ncreatedVia: scheduler-api\n---\n\n# Goal\n\nFail after a commit.\n`);
  env = { cwd, slug, runId, runDir, base: git(cwd, 'rev-parse', 'HEAD'), shaFile: path.join(tmpHome, `committed-${seq}`) };
});

afterEach(async () => {
  await scheduler.whenIdle();
  fs.rmSync(path.join(env.cwd, 'session-manager-operations', 'scheduler'), { recursive: true, force: true, maxRetries: 5 });
  await scheduler.writeQueue({ jobs: [], config: {}, paused: PAUSED });
});

/**
 * In the job's own run: commits once, in the main checkout ('foreign') or in the
 * job worktree ('own'), then exits `exit`. Any other call does no git work.
 */
function writeStub({ commitIn, exit }) {
  return claudeStub.writeClaudeStub({ allowCommitUnder: process.env.SM_SANDBOX_DIR, body: `
    const fs = require('fs');
    const path = require('path');
    if (process.argv.includes('--version')) {
      process.stdout.write('1.0.0 (stub)\\n');
      process.exit(0);
    }
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    emit({ type: 'system', subtype: 'init', tools: ['Read', 'Bash'], skills: [] });
    if (process.argv[process.argv.indexOf('-p') + 1] === 'hi') process.exit(0);
    const main = ${JSON.stringify(env.cwd)};
    const shaFile = ${JSON.stringify(env.shaFile)};
    const inJobWorktree = process.cwd() !== main && path.basename(process.cwd()).includes(${JSON.stringify(env.slug)});
    if (!inJobWorktree || fs.existsSync(shaFile)) {
      emit({ type: 'result', subtype: 'success', result: 'ok' });
      process.exit(0);
    }
    const target = ${JSON.stringify(commitIn)} === 'foreign' ? main : process.cwd();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    fs.writeFileSync(path.join(target, 'work.txt'), 'work\\n');
    runGit(['-C', target, 'add', 'work.txt']);
    runGit(['-C', target, 'commit', '-q', '-m', ${JSON.stringify(`${commitIn} commit`)}]);
    fs.writeFileSync(shaFile, runGit(['-C', target, 'rev-parse', 'HEAD']).trim());
    process.exit(${exit});
  ` });
}

/**
 * The row once nothing changes it any more. A failed exit 1 run starts an
 * investigation whose child outlives whenIdle(); the row reads 'investigating'
 * until it exits, and autoFixOutcome is its last write. Exit 143 with its
 * retries used up, and needs_review with SM_AUTOFIX_DISABLE, start none.
 */
async function settledRow(exit) {
  const end = Date.now() + 15_000;
  for (;;) {
    await scheduler.whenIdle();
    const row = (await scheduler.readQueue()).jobs.find((j) => j.slug === env.slug);
    if (exit === 143 || row.status === 'needs_review' || row.autoFixOutcome) return row;
    if (Date.now() > end) throw new Error(`row did not settle: ${row.status}`);
    await new Promise((r) => { setTimeout(r, 25); });
  }
}

/** Runs the job to its settled end. Returns the row and the sha the stub committed. */
async function runJob({ commitIn, exit, fields = {} }) {
  const { cwd, slug, runId, runDir, shaFile } = env;
  process.env.SM_CLAUDE_BIN = writeStub({ commitIn, exit });
  const row = { slug, cwd, epicId: EPIC, status: 'pending', ...fields };
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: PAUSED });
  await scheduler.spawnJob({ ...row }, runId, runDir, cwd);
  const ended = await settledRow(exit);
  const sha = fs.readFileSync(shaFile, 'utf8');
  // The commit is on the main checkout, and the evidence check accepts it (handed in as
  // integrated, because resolveLandedCommitEvidence itself is not exported).
  expect(sha).not.toBe(env.base);
  expect(git(cwd, 'rev-parse', 'HEAD')).toBe(sha);
  expect(ended.exitCode).toBe(exit);
  const check = await scheduler.resolveFailedRunCommit({
    slug, runDir, ranInWorktree: true, integratedSha: sha, guardCwd: cwd, headBefore: env.base, startedAt: ended.startedAt, defaultCwd: cwd,
  });
  expect(check.landedCommitEvidence).toBe(sha);
  return { row: ended, sha };
}

test('exit 1 while another commit lands on main: failed, with no credit', async () => {
  const { row } = await runJob({ commitIn: 'foreign', exit: 1 });
  expect(row.status).toBe('failed');
  expect(row.landedCommit ?? null).toBe(null);
}, 30_000);

test('exit 143 while another commit lands on main: failed, with no credit', async () => {
  // Retries used up: a short 143 run would otherwise go back to pending.
  const { row } = await runJob({ commitIn: 'foreign', exit: 143, fields: { transientRetries: 2 } });
  expect(row.status).toBe('failed');
  expect(row.landedCommit ?? null).toBe(null);
}, 30_000);

test('exit 1 after its own commit was integrated: needs_review, credited with that commit', async () => {
  const { row, sha } = await runJob({ commitIn: 'own', exit: 1 });
  expect(row.status).toBe('needs_review');
  expect(row.landedCommit).toBe(sha);
}, 30_000);
