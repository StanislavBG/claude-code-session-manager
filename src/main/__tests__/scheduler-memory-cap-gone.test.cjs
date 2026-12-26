/**
 * scheduler-memory-cap-gone.test.cjs — a job killed by SIGKILL whose memory scope is
 * already gone: the user journal says whether its own memory cap killed it.
 * `journalctl` is a fake on PATH; the scope is planned but the stub runs unwrapped, so
 * its cgroup can never be read.
 *
 * Run: timeout 280 npx vitest run src/main/__tests__/scheduler-memory-cap-gone.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');
const memoryScope = require('../lib/process/memoryScope.cjs');

const ENV_KEYS = ['HOME', 'PATH', 'SM_CLAUDE_BIN', 'SM_JOB_SANDBOX', 'SM_JOB_WORKTREE_DISABLE', 'SM_AUTOFIX_DISABLE', 'SM_JOB_MEMORY_MAX_MB'];
const EPIC = 'cap-gone-epic';
const REASON = 'job hit its 10 GB memory cap (oom_kill=1)';
const savedEnv = {};
let tmpHome;
let scheduler;
let callsFile;
let seq = 0;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-cap-gone-')));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_SANDBOX = '0';
  process.env.SM_AUTOFIX_DISABLE = '1';
  process.env.SM_JOB_MEMORY_MAX_MB = '10240';
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  const bin = path.join(tmpHome, 'bin');
  fs.mkdirSync(bin);
  callsFile = path.join(tmpHome, 'journal-calls');
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  vi.spyOn(memoryScope, 'scopeSupported').mockReturnValue(true);
  vi.spyOn(memoryScope, 'wrapInMemoryScope').mockImplementation(({ command, args }) => ({ command, args }));
  vi.spyOn(memoryScope, 'stopScope').mockImplementation(() => {});
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
});

afterEach(async () => {
  await scheduler.whenIdle();
  await scheduler.writeQueue({ jobs: [], config: {}, paused: { reason: 'manual', since: new Date().toISOString() } });
});

afterAll(() => {
  vi.restoreAllMocks();
  claudeStub.reapClaudeStubs();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// The fake prints the systemd line for the unit it was asked about.
const JOURNAL = {
  cap: 'for a in "$@"; do case "$a" in USER_UNIT=*) echo "${a#USER_UNIT=}: A process of this unit has been killed by the OOM killer.";; esac; done',
  outside: 'exit 0',
  'no answer': 'echo "No journal files were opened" >&2; exit 1',
};

/** Runs one job (a mission when `mission` is set) whose stub ends with `end`. */
async function run(journal, { end = "process.kill(process.pid, 'SIGKILL');", mission } = {}) {
  seq += 1;
  fs.writeFileSync(path.join(tmpHome, 'bin', 'journalctl'), `#!/bin/sh\necho "$@" >> '${callsFile}'\n${JOURNAL[journal]}\n`, { mode: 0o755 });
  fs.rmSync(callsFile, { force: true });
  const cwd = path.join(tmpHome, `repo-${seq}`);
  const slug = `6876-gone-${process.pid}-${seq}`;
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
  fs.writeFileSync(path.join(cwd, 'ref.txt'), 'like this\n');
  git(cwd, 'add', '-A');
  const past = new Date(Date.now() - 3600_000).toISOString();
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd, env: { ...process.env, GIT_AUTHOR_DATE: past, GIT_COMMITTER_DATE: past } });
  const extra = mission ? `createdVia: scheduler-api\nmission: ${JSON.stringify(mission)}\n` : '';
  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: t\ncwd: ${cwd}\n${extra}---\n\n# Goal\n\nCAP GONE JOB\n`);
  process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ allowCommitUnder: process.env.SM_SANDBOX_DIR || tmpHome, body: `
    readPrompt();
    ${end}
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
  ` });
  const row = { slug, cwd, epicId: EPIC, status: 'pending', ...(mission ? { mission } : {}) };
  await scheduler.writeQueue({ jobs: [row], config: {}, paused: null });
  await scheduler.spawnJob({ ...row }, runId, runDir, cwd);
  // Read before whenIdle: the queue may dispatch the retry at once.
  const live = (await scheduler.readQueue()).jobs.find((j) => j.slug === slug);
  const asked = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n') : [];
  const metaFile = fs.readdirSync(runDir, { recursive: true }).find((f) => String(f).endsWith('.meta.json'));
  const meta = JSON.parse(fs.readFileSync(path.join(runDir, String(metaFile)), 'utf8'));
  const logFile = path.join(runDir, String(metaFile).replace(/\.meta\.json$/, '.log'));
  return { live, asked, meta, slug, log: fs.readFileSync(logFile, 'utf8') };
}

test.each([
  ['a raw SIGKILL', "process.kill(process.pid, 'SIGKILL');"],
  ['exit 137', 'process.exit(137);'],
])('killed by the cap with the cgroup gone (%s): named as the memory cap, not retried', async (_name, end) => {
  const { live, asked, meta, slug, log } = await run('cap', { end });
  expect(asked[0]).toContain(`USER_UNIT=sm-job-${slug}-`);
  expect(meta).toMatchObject({ exitCode: 137, error: REASON, memoryCapKill: { oomKills: 1, memoryMaxMb: 10240 } });
  expect(live.status).toBe('failed');
  expect(live.error).toContain(REASON);
  expect(live.transientRetries ?? 0).toBe(0);
  expect(log).toContain(REASON);
}, 60_000);

test.each(['outside', 'no answer'])('%s with the cgroup gone: still an outside kill, retried', async (journal) => {
  const { live, asked, meta } = await run(journal);
  expect(asked.length).toBeGreaterThan(0);
  expect(meta.exitCode).toBe(137);
  expect(meta.memoryCapKill).toBeUndefined();
  expect(live).toMatchObject({ transientRetries: 1 });
  expect(['pending', 'running']).toContain(live.status);
}, 60_000);

test.each([
  ['an ordinary failure', 'process.exit(1);'],
  ['a SIGTERM', "process.kill(process.pid, 'SIGTERM');"],
])('%s asks nothing', async (_name, end) => {
  const { asked, meta } = await run('cap', { end });
  expect(asked).toEqual([]);
  expect(meta.memoryCapKill).toBeUndefined();
}, 60_000);

const MISSION = {
  outcome: 'A poster.', references: ['ref.txt'], maxRounds: 2,
  qualities: [{ id: 'craft', name: 'Craft', guide: 'Clean lines.', pass: 8 }],
};

test("a mission loop's maker killed by the cap ends the mission; it is not run again", async () => {
  const { live, meta } = await run('cap', { mission: MISSION });
  expect(meta.memoryCapKill).toMatchObject({ oomKills: 1 });
  expect(live.status).toBe('failed');
  expect(live.transientRetries ?? 0).toBe(0);
}, 60_000);

test("a mission loop's maker killed from outside goes back to the queue", async () => {
  const { live, meta } = await run('outside', { mission: MISSION });
  expect(meta.memoryCapKill).toBeUndefined();
  expect(live).toMatchObject({ transientRetries: 1 });
  expect(['pending', 'running']).toContain(live.status);
}, 60_000);
