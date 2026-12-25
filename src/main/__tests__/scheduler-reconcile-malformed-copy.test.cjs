/**
 * scheduler-reconcile-malformed-copy.test.cjs — a queue file holds several copies
 * of one row and the newest is malformed. The read must not fall back to an older
 * copy: reconcile rebuilds the row from its PRD file and, unlike a fallback, checks
 * the run history first, so finished work is never queued again.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-reconcile-malformed-copy.test.cjs
 */

'use strict';

import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerActiveProject, writeProjectQueue } = require('./_helpers/schedulerHarness.cjs');

let tmpHome;
let originalHome;
let scheduler;
let queueStore;
let schedulerPaths;

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-reconcile-malformed-'));
  process.env.HOME = tmpHome;
  scheduler = require('../scheduler.cjs');
  queueStore = require('../lib/scheduler/queueStore.cjs');
  schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
});

afterEach(() => { vi.restoreAllMocks(); });

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

/** A project whose queue holds an older good copy and a newer malformed copy of `slug`. */
async function readThenReconcile(slug, history = []) {
  for (const level of ['warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  const cwd = path.join(tmpHome, 'Projects', slug);
  const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', 'test-epic-1', 'prds');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.mkdirSync(prds, { recursive: true });
  fs.writeFileSync(path.join(prds, `${slug}.md`), `---\ntitle: ${slug}\ncwd: ${cwd}\nestimateMinutes: 15\ncreatedVia: scheduler-api\nissuedAt: 2026-08-07T00:00:00.000Z\n---\n\n# Goal\nx\n`);
  registerActiveProject(cwd);
  writeProjectQueue(cwd, [
    { slug, title: slug, cwd, status: 'pending', queuedAt: '2026-08-07T01:00:00.000Z' },
    { slug, title: slug, cwd, status: 'no-such-status', queuedAt: '2026-08-07T02:00:00.000Z' },
  ]);
  if (history.length) fs.writeFileSync(queueStore.projectHistoryPath(cwd), history.map((h) => `${JSON.stringify({ slug, cwd, ...h })}\n`).join(''));
  queueStore.bustCwdCache();
  const read = await queueStore.readMerged();
  const mine = (rows) => rows.filter((r) => r.slug === slug);
  const before = { jobs: mine(read.jobs).length, invalid: mine(read.invalidJobs).length };
  const state = { config: {}, paused: null, ...read };
  await scheduler.reconcile(state);
  return { before, after: mine(state.jobs) };
}

test('unfinished work comes back as one pending row', async () => {
  const { before, after } = await readThenReconcile('9301-unfinished');
  expect(before).toEqual({ jobs: 0, invalid: 1 });
  expect(after.map((r) => r.status)).toEqual(['pending']);
});

test.each(['completed', 'failed'])('a PRD whose last run %s is not queued again', async (status) => {
  const { before, after } = await readThenReconcile(`9302-${status}`, [{ status, finishedAt: '2026-08-07T02:00:00.000Z' }]);
  expect(before).toEqual({ jobs: 0, invalid: 1 });
  expect(after).toEqual([]);
});

test.each([
  ['completed', 0, 'clean'],
  ['failed', 1, 'failed'],
])('a PRD whose last run %s only in its run folder is not queued again', async (status, exitCode, verdict) => {
  const slug = `9303-${status}`;
  // One folder per case: a run folder over a day old is indexed once and never re-listed.
  const runDir = path.join(schedulerPaths.runsDir(), `2026-08-07T02-00-0${exitCode}-000Z`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, `${slug}.meta.json`), JSON.stringify({ exitCode, finishedAt: Date.parse('2026-08-07T02:00:00.000Z') }));
  fs.writeFileSync(path.join(runDir, `${slug}.verdicts.json`), JSON.stringify({ verdict }));
  const { before, after } = await readThenReconcile(slug);
  expect(before).toEqual({ jobs: 0, invalid: 1 });
  expect(after).toEqual([]);
  expect(fs.existsSync(queueStore.projectHistoryPath(path.join(tmpHome, 'Projects', slug)))).toBe(false);
});
