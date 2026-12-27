'use strict';

/**
 * waitFieldsReconcile.test.cjs — reconcile() copies a PRD's `waitsFor` and
 * `waitUntil` onto its queue row (discovery, refresh and repair), the row
 * schema accepts them and `waitExpiredAt`, and the create routes echo them.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/waitFieldsReconcile.test.cjs
 */

import { afterAll, beforeAll, expect, test } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { clearMainModuleCache, registerActiveProject } = require('./_helpers/schedulerHarness.cjs');

const HELD = '9301-held';
const PLAIN = '9302-plain';
const PREFLIGHT = 'test -f ready.txt';
const WAIT = { waitsFor: 'Apple: approve "the build"', waitUntil: '2027-01-15' };

let tmpHome;
let originalHome;
let originalSchedHome;
let projectCwd;
let prdsDir;
let scheduler;
let queueStore;

beforeAll(() => {
  clearMainModuleCache();
  originalHome = process.env.HOME;
  originalSchedHome = process.env.SM_SCHEDULER_HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-wait-row-'));
  process.env.HOME = tmpHome;
  process.env.SM_SCHEDULER_HOME = tmpHome;
  projectCwd = fs.mkdtempSync(path.join(tmpHome, 'project-'));
  registerActiveProject(projectCwd);
  prdsDir = path.join(projectCwd, 'session-manager-operations', 'scheduler', 'epics', 'wait-row-epic', 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  scheduler = require('../scheduler.cjs');
  queueStore = require('../lib/scheduler/queueStore.cjs');
});

afterAll(() => {
  process.env.HOME = originalHome;
  if (originalSchedHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = originalSchedHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function writePrd(slug, wait) {
  const fm = [`title: ${slug}`, `cwd: ${projectCwd}`, 'createdVia: scheduler-api'];
  if (wait) {
    fm.push(`preflight: ${JSON.stringify(PREFLIGHT)}`);
    if (wait.waitsFor) fm.push(`waitsFor: ${JSON.stringify(wait.waitsFor)}`);
    if (wait.waitUntil) fm.push(`waitUntil: ${wait.waitUntil}`);
  }
  fs.writeFileSync(path.join(prdsDir, `${slug}.md`), `---\n${fm.join('\n')}\n---\n# Goal\n\nx\n`, 'utf8');
}
const rowOf = (state, slug) => state.jobs.find((j) => j.slug === slug);

test('discovery copies both fields; an edited PRD file updates the pending row on the next pass', async () => {
  writePrd(HELD, WAIT);
  writePrd(PLAIN);
  const state = { jobs: [] };
  await scheduler.reconcile(state);
  expect(rowOf(state, HELD)).toMatchObject({ status: 'pending', preflight: PREFLIGHT, ...WAIT });
  expect(rowOf(state, PLAIN)).toMatchObject({ waitsFor: null, waitUntil: null });

  const edited = { waitsFor: 'Google to approve the build instead', waitUntil: '2027-02-20' };
  writePrd(HELD, edited);
  await scheduler.reconcile(state);
  expect(rowOf(state, HELD)).toMatchObject({ status: 'pending', ...edited });

  writePrd(HELD, {});
  await scheduler.reconcile(state);
  expect(rowOf(state, HELD)).toMatchObject({ preflight: PREFLIGHT, waitsFor: null, waitUntil: null });
});

test('repair of a row with an invalid status takes both fields from the PRD', async () => {
  writePrd(HELD, WAIT);
  const row = { slug: HELD, status: 'queued', cwd: projectCwd, waitsFor: 'stale', waitUntil: '2020-01-01' };
  const state = { jobs: [], invalidJobs: [{ slug: HELD, row, issues: 'status: invalid' }] };
  await scheduler.reconcile(state);
  expect(rowOf(state, HELD)).toMatchObject({ status: 'pending', ...WAIT });
  expect(rowOf(state, HELD).statusHistory.at(-1).source).toBe('reconcile-repair');
});

test('the fields and waitExpiredAt survive a queue save and load', async () => {
  writePrd(HELD, WAIT);
  writePrd(PLAIN);
  const state = { jobs: [] };
  await scheduler.reconcile(state);
  const waitExpiredAt = '2027-01-16T08:00:00.000Z';
  rowOf(state, HELD).waitExpiredAt = waitExpiredAt;
  const merged = queueStore.readMergedSync();
  merged.jobs = state.jobs;
  await queueStore.writeSplit(merged, projectCwd);
  const reloaded = queueStore.readMergedSync();
  expect(reloaded.invalidJobs).toEqual([]);
  expect(rowOf(reloaded, HELD)).toMatchObject({ ...WAIT, waitExpiredAt });
  expect(rowOf(reloaded, PLAIN)).toMatchObject({ waitsFor: null, waitUntil: null });
});

test('the row schema declares the three fields as optional strings', () => {
  const { ScheduleJobSchema } = require('../lib/scheduler/scheduleJobSchema.cjs');
  const base = { slug: HELD, status: 'pending' };
  expect(ScheduleJobSchema.safeParse(base).success).toBe(true);
  for (const key of ['waitsFor', 'waitUntil', 'waitExpiredAt']) {
    expect(ScheduleJobSchema.safeParse({ ...base, [key]: 'x' }).success).toBe(true);
    expect(ScheduleJobSchema.safeParse({ ...base, [key]: 42 }).success).toBe(false);
  }
});

test('the create and batch create responses echo both fields next to preflight', async () => {
  const cwd = fs.mkdtempSync(path.join(tmpHome, 'create-'));
  require('../../../tests/helpers/projectMarker.cjs').markProjectDir(cwd);
  require('../config.cjs').addAllowedRoot(cwd);
  let nn = 900;
  const routes = new Map();
  require('../lib/prd/prdCreate.cjs').registerAdminRoute(
    { registerRoute: (method, url, handler) => routes.set(url, handler) },
    {
      async allocateParallelGroup() { return nn++; },
      async readPrd() { return { ok: false }; },
      async writePrd(slug, body) {
        const p = path.join(cwd, `${slug}.md`);
        fs.writeFileSync(p, body);
        return { ok: true, path: p };
      },
      async listPrds() { return { prds: [], total: 0, limit: 0, offset: 0, hasMore: false }; },
    },
  );
  const post = async (url, body) => {
    let out;
    await routes.get(url)(Readable.from([Buffer.from(JSON.stringify(body))]), { writeHead() {}, end(b) { out = JSON.parse(b); } });
    return out;
  };
  const d = new Date();
  d.setDate(d.getDate() + 10);
  const waitUntil = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const wait = { preflight: PREFLIGHT, waitsFor: WAIT.waitsFor, waitUntil };
  const none = { preflight: null, waitsFor: null, waitUntil: null };
  const prd = (slug, extra) => ({
    title: `T ${slug}`, slug, goal: 'g', acceptanceCriteria: ['a'], implementationNotes: 'n', gate: ['none'], files: [`${slug}.txt`], cwd, ...extra,
  });

  expect(await post('/admin/scheduler/create-prd', prd('one', wait))).toMatchObject(wait);
  expect(await post('/admin/scheduler/create-prd', prd('two'))).toMatchObject(none);
  const batch = await post('/admin/scheduler/create-prds', { prds: [prd('three', wait), prd('four')] });
  expect(batch.prds).toMatchObject([wait, none]);
});
