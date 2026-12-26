/**
 * scheduler-outside-kill-placeholders.test.cjs — a sandboxed job killed from outside
 * leaves empty bubblewrap mount targets in its checkout. They are not its work, so the
 * job goes back to the queue; a real leftover still fails it. Real repo, real job
 * worktree, a stub `claude` that kills itself.
 *
 * Run: timeout 240 npx vitest run src/main/__tests__/scheduler-outside-kill-placeholders.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

const EPIC = 'kill-epic';
// The 11 files of the live run on 2026-12-25.
const PLACEHOLDERS = ['.bash_profile', '.bashrc', '.gitconfig', '.gitmodules', '.idea', '.mcp.json', '.profile', '.ripgreprc', '.vscode', '.zprofile', '.zshrc'];
const ENV_KEYS = ['HOME', 'SM_CLAUDE_BIN', 'SM_JOB_SANDBOX', 'SM_JOB_WORKTREE_DISABLE', 'SM_AUTOFIX_DISABLE'];

const savedEnv = {};
let tmpHome;
let scheduler;
let jobWorktree;
let seq = 0;
let env;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const blanks = (files) => Object.fromEntries(files.map((f) => [f, '']));

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-kill-placeholders-')));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_SANDBOX = '0';
  process.env.SM_AUTOFIX_DISABLE = '1';
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
  jobWorktree = require('../lib/git/jobWorktree.cjs');
});

afterAll(() => {
  claudeStub.reapClaudeStubs();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

afterEach(async () => {
  await scheduler.whenIdle();
  await scheduler._mutateForTests((s) => { s.jobs = []; });
  for (const dir of [env?.projDir, env?.cwd]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/** A repo with one commit that holds `tracked`, and the PRD of one job. */
function setup(tracked = {}) {
  seq += 1;
  const cwd = path.join(tmpHome, `repo-${seq}`);
  const slug = `6875-kill-${process.pid}-${seq}`;
  const runId = `run-${seq}`;
  const runDir = path.join(tmpHome, '.claude', 'session-manager', 'scheduled-plans', 'runs', runId);
  const projDir = path.join(tmpHome, '.claude', 'projects', `fake-${seq}`);
  const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  for (const dir of [runDir, projDir, prds]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'session.jsonl'), `${JSON.stringify({ cwd })}\n`);
  require('../config.cjs').addAllowedRoot(cwd);
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 't@example.com');
  git(cwd, 'config', 'user.name', 't');
  for (const [f, text] of Object.entries({ 'work.txt': 'start\n', '.gitignore': 'session-manager-operations/\n', ...tracked })) fs.writeFileSync(path.join(cwd, f), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: t\ncwd: ${cwd}\ncreatedVia: scheduler-api\n---\n\n# Goal\n\nWork.\n`);
  env = { cwd, slug, runId, runDir, projDir };
}

/**
 * Queues `row` on a held queue, so no tick dispatches it a second time. App start lifts
 * a manual hold, and a rate-limit hold makes every run that ends wait.
 */
async function hold(row, reason) {
  await scheduler._mutateForTests((s) => {
    s.jobs = [row];
    s.paused = { reason, since: new Date().toISOString(), resumeAt: new Date(Date.now() + 3600_000).toISOString() };
  });
}

async function readRow() {
  const { jobs } = await scheduler.readQueue();
  const live = jobs.find((j) => j.slug === env.slug);
  if (live) return live;
  const hist = path.join(env.cwd, 'session-manager-operations', 'scheduler', 'state', 'history.jsonl');
  return fs.readFileSync(hist, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).reverse().find((j) => j.slug === env.slug);
}

/** Runs the job: it writes `files` in its worktree and `mainFiles` in the main checkout, then dies of SIGKILL. */
async function runKilled(files, { tracked, mainFiles = {} } = {}) {
  setup(tracked);
  const { cwd, slug, runId, runDir } = env;
  const seen = path.join(tmpHome, `cwd-${seq}`);
  const all = { ...files, ...Object.fromEntries(Object.entries(mainFiles).map(([f, t]) => [path.join(cwd, f), t])) };
  process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ body: `
    const fs = require('fs');
    readPrompt();
    fs.writeFileSync(${JSON.stringify(seen)}, process.cwd());
    for (const [f, text] of Object.entries(${JSON.stringify(all)})) {
      fs.mkdirSync(require('path').dirname(f), { recursive: true });
      fs.writeFileSync(f, text);
    }
    process.kill(process.pid, 'SIGKILL');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
  ` });
  const row = { slug, cwd, epicId: EPIC, status: 'pending' };
  await hold(row, 'manual');
  await scheduler.spawnJob({ ...row }, runId, runDir, cwd);
  // Else this would not be a worktree run.
  expect(fs.readFileSync(seen, 'utf8')).toBe(jobWorktree.worktreeDirFor(cwd, slug));
  return readRow();
}

const patchFile = () => path.join(env.runDir, `${env.slug}.uncommitted.patch`);

test('only placeholders are left: the job goes back to the queue', async () => {
  const row = await runKilled({ ...blanks(PLACEHOLDERS), '.claude/commands': '', 'sub/.bashrc': '' });
  expect(row).toMatchObject({ status: 'pending', transientRetries: 1 });
  expect(fs.existsSync(patchFile())).toBe(false);
  expect(git(env.cwd, 'for-each-ref', 'refs/sm-uncommitted/')).toBe('');
}, 60_000);

test('placeholders in the main checkout do not count, and stay there', async () => {
  const row = await runKilled({}, { mainFiles: blanks(['.bashrc', '.idea']) });
  expect(row).toMatchObject({ status: 'pending', transientRetries: 1 });
  expect(fs.existsSync(path.join(env.cwd, '.bashrc'))).toBe(true);
}, 60_000);

test.each([
  ['a changed tracked file', { 'work.txt': 'half done\n' }, 'work.txt'],
  ['a new file', { 'new.txt': 'half\n' }, 'new.txt'],
  ['an empty file with an unknown name', { 'empty.txt': '' }, 'empty.txt'],
  ['a file with a placeholder\'s name and content', { '.zshrc': 'mine\n' }, '.zshrc'],
])('%s beside the placeholders still fails the job, and only it is named', async (_name, real, file) => {
  const row = await runKilled({ ...blanks(PLACEHOLDERS), ...real });
  expect(row.status).toBe('failed');
  expect(row.error).toContain(`left 1 uncommitted file(s) in working tree (e.g. ${file})`);
  expect(row.leftoverPaths).toEqual([file]);
  const patch = fs.readFileSync(patchFile(), 'utf8');
  expect(patch.match(/^diff --git .*/gm)).toEqual([`diff --git a/${file} b/${file}`]);
}, 60_000);

test('a tracked file with a placeholder\'s name that the job emptied is work', async () => {
  const row = await runKilled(blanks(PLACEHOLDERS), { tracked: { '.gitmodules': '# ours\n', '.idea': '' } });
  expect(row.status).toBe('failed');
  expect(row.leftoverPaths).toEqual(['.gitmodules']);
  // An unchanged empty tracked file was not removed, or it would be listed too.
  expect(git(env.cwd, 'show', 'main:.idea')).toBe('');
}, 60_000);

test('a run found dead at app start goes back to the queue with nothing kept as its work', async () => {
  setup();
  const { cwd, slug, runDir, runId } = env;
  const wt = await jobWorktree.createJobWorktree({ cwd, slug });
  for (const f of PLACEHOLDERS) fs.writeFileSync(path.join(wt.dir, f), '');
  const logFile = path.join(runDir, `${slug}.log`);
  fs.writeFileSync(logFile, '{"type":"system"}\n');
  const old = new Date(Date.now() - 24 * 3600_000);
  fs.utimesSync(logFile, old, old);
  fs.writeFileSync(path.join(runDir, `${slug}.meta.json`), JSON.stringify({ slug, exitCode: 137, killedByWatchdog: null }));
  const row = { slug, cwd, epicId: EPIC, status: 'running', runId, startedAt: old.toISOString(), runtime: { pid: 2 ** 22 + 1, runId, cwd: wt.dir } };
  await hold(row, 'rate_limit');
  try { await scheduler.init(); } finally { scheduler.stop(); }
  const after = await readRow();
  // The app start counts its own retries.
  expect(after).toMatchObject({ status: 'pending', orphanRetries: 1 });
  expect(after.uncommittedSnapshot).toBe(undefined);
  expect(git(cwd, 'for-each-ref', 'refs/sm-uncommitted/')).toBe('');
  expect(fs.existsSync(wt.dir)).toBe(false);
}, 60_000);
