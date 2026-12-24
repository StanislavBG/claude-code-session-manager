/**
 * scheduler-workflow-grace.test.cjs — the post-result grace must not end a job
 * whose workflow is still running, or whose second turn has begun, and must
 * still stop a single-result run whose child stays alive.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-workflow-grace.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

const GRACE_MS = 600;
const ENV = { SM_POST_RESULT_GRACE_MS: String(GRACE_MS), SM_RESULT_TAIL_POLL_MS: '50' };
const savedEnv = {};
let tmpHome;
let executeJob;

beforeAll(() => {
  for (const k of ['HOME', 'SM_CLAUDE_BIN', ...Object.keys(ENV)]) savedEnv[k] = process.env[k];
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-workflow-grace-'));
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  Object.assign(process.env, ENV, { HOME: tmpHome });
  ({ executeJob } = require('../scheduler.cjs'));
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const sys = (subtype, extra = {}) => ({ type: 'system', subtype, ...extra });
const result = (subtype) => ({ type: 'result', subtype, result: 'ok' });
const START = [
  sys('init'),
  sys('background_tasks_changed', { tasks: [{ task_id: 'w1' }] }),
  sys('task_started', { task_id: 'w1' }),
];
const END = [
  sys('task_notification', { task_id: 'w1', status: 'completed' }),
  sys('background_tasks_changed', { tasks: [] }),
];

/** Run a stub that plays `steps` (an event, a pause in ms, or 'hang'), then exits 0. */
async function play(steps) {
  const cwd = fs.mkdtempSync(path.join(tmpHome, 'project-'));
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'run-'));
  const slug = `6516-grace-${path.basename(cwd)}`.toLowerCase();
  const prdsDir = path.join(cwd, 'session-manager-operations', 'scheduler', 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'Run a workflow.', 'utf8');
  process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ body: `
    (async () => {
      for (const s of ${JSON.stringify(steps)}) {
        if (s === 'hang') await new Promise((r) => setTimeout(r, 20000));
        else if (typeof s === 'number') await new Promise((r) => setTimeout(r, s));
        else process.stdout.write(JSON.stringify(s) + '\\n');
      }
      process.exit(0);
    })();
  ` });
  const res = await executeJob({ slug, cwd }, runDir, cwd, () => Promise.resolve());
  return {
    res,
    meta: JSON.parse(fs.readFileSync(path.join(runDir, `${slug}.meta.json`), 'utf8')),
    log: fs.readFileSync(path.join(runDir, `${slug}.log`), 'utf8'),
  };
}

function expectNormalEnd({ res, meta }, subtype) {
  expect(res.exitCode).toBe(0);
  expect(meta).toMatchObject({ exitCode: 0, killedByWatchdog: null, mappedFromSignal: null, agentResultSubtype: subtype });
}

test('an ordinary single-result run whose child stays alive is stopped after the grace', async () => {
  const { res, meta, log } = await play([sys('init'), result('success'), 'hang']);
  expect(res.exitCode).toBe(0); // result=success before the kill
  expect(meta).toMatchObject({ killedByWatchdog: 'result-tail', mappedFromSignal: 'SIGTERM', agentResultSubtype: 'success' });
  expect(meta.durationMs).toBeGreaterThanOrEqual(GRACE_MS);
  expect(meta.durationMs).toBeLessThan(15_000);
  expect(log).toContain('post-result grace expired');
}, 30_000);

test('the observed order: a second turn longer than the grace is not killed', async () => {
  // The short pause lets the first result start the timer before the new turn cancels it.
  const run = await play([
    ...START, ...END, result('error_during_execution'), 250,
    sys('init'), { type: 'assistant', message: { content: [] } }, GRACE_MS * 3, result('success'),
  ]);
  expectNormalEnd(run, 'success');
  expect(run.log).toContain('exit-grace timer cancelled');
}, 30_000);

test('a result printed while the workflow still runs does not start the timer', async () => {
  const run = await play([
    ...START, result('success'), GRACE_MS * 3, ...END,
    sys('init'), GRACE_MS * 2, result('error_max_turns'),
  ]);
  expectNormalEnd(run, 'error_max_turns');
  expect(run.log.split('"task_notification"')[0]).not.toContain('exit-grace timer');
}, 30_000);

test('a child that hangs after its second turn is still stopped', async () => {
  const { meta } = await play([...START, ...END, result('success'), sys('init'), 200, result('success'), 'hang']);
  expect(meta).toMatchObject({ killedByWatchdog: 'result-tail', agentResultSubtype: 'success' });
}, 30_000);
