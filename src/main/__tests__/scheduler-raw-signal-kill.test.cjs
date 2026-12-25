/**
 * scheduler-raw-signal-kill.test.cjs — a job whose process dies by a raw signal
 * (exit event: code null) ends as exit 143 or 137, and is retried when the kill
 * came from outside.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-raw-signal-kill.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

const ENV_KEYS = ['HOME', 'SM_CLAUDE_BIN', 'SM_JOB_SANDBOX', 'SM_JOB_WORKTREE_DISABLE', 'SM_AUTOFIX_DISABLE'];
const EPIC = 'raw-signal-epic';
const savedEnv = {};
let tmpHome;
let scheduler;
let seq = 0;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-raw-signal-')));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_SANDBOX = '0';
  process.env.SM_AUTOFIX_DISABLE = '1';
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
});

afterEach(async () => {
  await scheduler.whenIdle();
  await scheduler.writeQueue({ jobs: [], config: {}, paused: { reason: 'manual', since: new Date().toISOString() } });
});

afterAll(() => {
  claudeStub.reapClaudeStubs();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

/** Runs one ordinary job whose stub does `body` and then kills itself with `signal`. */
async function runKilled(signal, { body = '', transientRetries } = {}) {
  seq += 1;
  const cwd = path.join(tmpHome, `repo-${seq}`);
  const slug = `6764-raw-${process.pid}-${seq}`;
  const runId = `run-${seq}`;
  const runDir = path.join(tmpHome, '.claude', 'session-manager', 'scheduled-plans', 'runs', runId);
  const projDir = path.join(tmpHome, '.claude', 'projects', `fake-${seq}`);
  const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  for (const d of [prds, runDir, projDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'session.jsonl'), `${JSON.stringify({ cwd })}\n`);
  require('../config.cjs').addAllowedRoot(cwd);
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 't@example.com');
  git(cwd, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'session-manager-operations/\n');
  git(cwd, 'add', '-A');
  const past = new Date(Date.now() - 3600_000).toISOString();
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd, env: { ...process.env, GIT_AUTHOR_DATE: past, GIT_COMMITTER_DATE: past } });
  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: t\ncwd: ${cwd}\n---\n\n# Goal\n\nRAW SIGNAL JOB\n`);
  process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ allowCommitUnder: process.env.SM_SANDBOX_DIR || tmpHome, body: `
    const fs = require('fs');
    readPrompt();
    ${body}
    process.kill(process.pid, ${JSON.stringify(signal)});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
  ` });
  const row = { slug, cwd, epicId: EPIC, status: 'pending', ...(transientRetries ? { transientRetries } : {}) };
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: null });
  await scheduler.spawnJob({ ...row }, runId, runDir, cwd);
  // Read before whenIdle: the queue may dispatch the retry at once.
  const live = (await scheduler.readQueue()).jobs.find((j) => j.slug === slug);
  const meta = JSON.parse(fs.readFileSync(path.join(runDir, `${slug}.meta.json`), 'utf8'));
  return { live, meta };
}

test.each([['SIGKILL', 137], ['SIGTERM', 143]])('killed from outside by a raw %s: stored as %i and retried', async (signal, code) => {
  const { live, meta } = await runKilled(signal);
  expect(meta.exitCode).toBe(code);
  expect(live).toMatchObject({ transientRetries: 1 });
  expect(['pending', 'running']).toContain(live.status);
}, 60_000);

test('the retry cap still holds', async () => {
  const { live } = await runKilled('SIGKILL', { transientRetries: scheduler.TRANSIENT_RETRY_CAP });
  expect(live).toMatchObject({ status: 'failed', exitCode: 137, terminalReason: 'signal_kill' });
  expect(live.error).toMatch(/exit=137\) exhausted retry cap/);
}, 60_000);

test('a raw SIGTERM after a commit takes the SIGTERM-with-commit path', async () => {
  const { live } = await runKilled('SIGTERM', { body: "fs.writeFileSync('done.txt', 'x'); runGit(['add', 'done.txt']); runGit(['commit', '-q', '-m', 'work']);" });
  expect(live).toMatchObject({ status: 'needs_review', exitCode: 143, terminalReason: 'signal_kill_with_commit' });
}, 60_000);

test('memory cap and own watchdog kills are not outside kills', () => {
  const kill = { exitCode: 137, durationMs: 1000, transientRetries: 0, newlyDirtyCount: 0 };
  expect(scheduler.classifyFailureOutcome(kill).action).toBe('retry');
  expect(scheduler.classifyFailureOutcome({ ...kill, memoryCapReason: 'job hit its 10 GB memory cap (oom_kill=1)' }).action).toBe('investigate');
  for (const killedByWatchdog of ['idle-tail', 'deadman', 'result-tail']) {
    expect(scheduler.classifyFailureOutcome({ ...kill, killedByWatchdog }).action).toBe('investigate');
  }
});
