/**
 * scheduleStateOutsideWait.test.cjs — buildScheduleStatePayload and the admin
 * job list mark each row that waits only on an outside event with
 * `outsideWait` (from lib/epic/outsideWaits.cjs). The live rows, and so
 * queue.json, never carry the key.
 *
 * Run: timeout 200 npx vitest run src/main/__tests__/scheduleStateOutsideWait.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SINCE = '2026-12-01T10:00:00.000Z';
const LAST = '2026-12-31T10:00:00.000Z'; // SINCE + the default 30 days
const FALLBACK = 'a condition checked by the scheduler';

let tmpHome;
let originalHome;
let scheduler;
let cwdOne;
let cwdTwo;

// HOME is overridden BEFORE requiring scheduler.cjs, which fixes its paths on load.
beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-outside-wait-'));
  process.env.HOME = tmpHome;
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('PRDS_DIR not under temp HOME');
  cwdOne = path.join(tmpHome, 'one');
  cwdTwo = path.join(tmpHome, 'two');
  // Each project keeps its own queue.json; a transcript is what makes the app know the project.
  for (const cwd of [cwdOne, cwdTwo]) {
    fs.mkdirSync(path.join(cwd, 'session-manager-operations'), { recursive: true });
    const seen = path.join(tmpHome, '.claude', 'projects', path.basename(cwd));
    fs.mkdirSync(seen, { recursive: true });
    fs.writeFileSync(path.join(seen, 'session.jsonl'), `${JSON.stringify({ cwd })}\n`);
  }
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const row = (slug, extra = {}) => ({ slug, title: slug, status: 'pending', cwd: cwdOne, ...extra });
const hold = { since: SINCE, command: 'test -f x' };

function makeJobs() {
  return [
    row('1-held', { preflightHold: { ...hold }, waitsFor: 'the new release' }),
    row('2-behind', { dependsOn: ['1-held'], waitsFor: 'its own line' }),
    row('3-normal'),
    row('4-no-line', { preflightHold: { ...hold } }),
    // Same slug as a held row, in another project: not a wait.
    row('1-held', { cwd: cwdTwo }),
    row('5-cancelled', { status: 'failed', cancelledAt: SINCE }),
  ];
}

const wait = (rootSlug, waitsFor) => ({ waitsFor, since: SINCE, lastDate: LAST, rootSlug });
const EXPECTED = [
  wait('1-held', 'the new release'),
  wait('1-held', 'the new release'),
  undefined,
  wait('4-no-line', FALLBACK),
  undefined,
  undefined,
];

function expectMarks(out) {
  expect(out.map((j) => j.outsideWait)).toEqual(EXPECTED);
  out.forEach((j, i) => expect('outsideWait' in j).toBe(EXPECTED[i] !== undefined));
}

test('state rows: direct hold, job behind it, normal row; stored rows unchanged', () => {
  const jobs = makeJobs();
  const snapshot = JSON.parse(JSON.stringify(jobs));
  const { jobs: out } = scheduler.buildScheduleStatePayload({ config: {}, jobs, lastRunAt: null, paused: null });

  expectMarks(out);
  expect(out[0]).toEqual({ ...snapshot[0], outsideWait: EXPECTED[0] });
  expect(out[2]).toBe(jobs[2]);
  expect(out[5]).toEqual({ ...snapshot[5], cancelled: true });
  expect(jobs).toEqual(snapshot);
  for (const j of jobs) expect('outsideWait' in j).toBe(false);
});

test('lastDate follows the root row\'s waitUntil, not the waiting row\'s', () => {
  const jobs = [
    row('1-held', { preflightHold: { ...hold }, waitUntil: '2026-12-20' }),
    row('2-behind', { dependsOn: ['1-held'], waitUntil: '2027-01-15' }),
  ];
  const { jobs: out } = scheduler.buildScheduleStatePayload({ config: {}, jobs });
  const last = new Date(2026, 11, 20, 23, 59, 59, 999).toISOString();
  expect(out.map((j) => j.outsideWait.lastDate)).toEqual([last, last]);
});

test('admin job list rows carry the same key; queue.json does not', async () => {
  const state = { config: {}, jobs: makeJobs(), paused: null };
  scheduler.buildScheduleStatePayload(state);
  await scheduler.writeQueue(state);
  const listed = await scheduler.remote.listJobs();
  // The list is grouped by project, so put it back in makeJobs() order.
  expectMarks(state.jobs.map((j) => listed.find((l) => l.slug === j.slug && l.cwd === j.cwd)));
  const { projectQueuePath } = require('../lib/scheduler/queueStore.cjs');
  const stored = fs.readFileSync(projectQueuePath(cwdOne), 'utf8');
  expect(stored).toContain('preflightHold');
  expect(stored).not.toContain('outsideWait');
});
