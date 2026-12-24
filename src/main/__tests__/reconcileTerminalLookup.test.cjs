/**
 * reconcileTerminalLookup.test.cjs — reconcile() reads the runs folder at most
 * once per pass to answer "did this PRD already finish?" for every unmatched
 * PRD and invalid row. It used to list the folder once per unmatched PRD
 * (about 3.3 s of blocking work for 55 PRDs).
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/reconcileTerminalLookup.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { clearMainModuleCache, registerActiveProject, makeFixtureCwd } = require('./_helpers/schedulerHarness.cjs');

const EPIC = 'epic-lookup';
const tmpDirs = [];
let tmpHome;
let originalHome;
let scheduler;
let runsDir;
let cwd;

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-reconcile-lookup-home-'));
  process.env.HOME = tmpHome;
  clearMainModuleCache();
  scheduler = require('../scheduler.cjs');
  runsDir = require('../lib/scheduler/schedulerPaths.cjs').runsDir();
  if (!runsDir.startsWith(tmpHome)) {
    throw new Error(`refusing to run: runsDir (${runsDir}) is not under the temp HOME (${tmpHome})`);
  }
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  fs.mkdirSync(runsDir, { recursive: true });
  cwd = makeFixtureCwd('sm-reconcile-lookup-proj-', tmpDirs);
  // Unique per test: the project scan caches each transcript folder's cwd.
  registerActiveProject(cwd, path.basename(cwd));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(runsDir, { recursive: true, force: true });
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

const prdPath = (slug) => path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds', `${slug}.md`);

function writePrd(slug) {
  fs.mkdirSync(path.dirname(prdPath(slug)), { recursive: true });
  fs.writeFileSync(
    prdPath(slug),
    `---\ntitle: Lookup fixture\ncwd: ${cwd}\nestimateMinutes: 10\nsourcePromptId: ${EPIC}\ncreatedVia: scheduler-api\nissuedAt: 2026-08-07T00:00:00.000Z\n---\n\n# Goal\n\nSomething.\n`,
  );
}

function writePrds(count) {
  const slugs = Array.from({ length: count }, (_, i) => `${1700 + i}-lookup`);
  slugs.forEach(writePrd);
  return slugs;
}

function writeRun(runId, slug, { exitCode, verdict }) {
  const dir = path.join(runsDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${slug}.meta.json`), JSON.stringify({ exitCode, finishedAt: Date.now() }));
  fs.writeFileSync(path.join(dir, `${slug}.verdicts.json`), JSON.stringify({ verdict }));
}

/** Spy on fs.readdirSync; returns a counter of runs-folder listings. */
function spyRunsListing({ fail = false } = {}) {
  const real = fs.readdirSync;
  const spy = vi.spyOn(fs, 'readdirSync').mockImplementation((dir, ...rest) => {
    if (fail && dir === runsDir) throw new Error('EIO: injected runs listing failure');
    return real.call(fs, dir, ...rest);
  });
  return () => spy.mock.calls.filter(([dir]) => dir === runsDir).length;
}

const newState = (over = {}) => ({ jobs: [], invalidJobs: [], paused: null, ...over });

test('one pass lists the runs folder once and queues only PRDs with no finished run', async () => {
  const slugs = writePrds(24);
  const [completed, failed, failedAfterPass, invalidDone, invalidFresh, ...noRun] = slugs;
  writeRun('2026-12-01T00-00-00-000Z', completed, { exitCode: 1, verdict: 'failed' });
  writeRun('2026-12-02T00-00-00-000Z', completed, { exitCode: 0, verdict: 'clean' });
  writeRun('2026-12-02T00-00-00-000Z', failed, { exitCode: 1, verdict: 'failed' });
  writeRun('2026-12-01T00-00-00-000Z', failedAfterPass, { exitCode: 0, verdict: 'clean' });
  writeRun('2026-12-03T00-00-00-000Z', failedAfterPass, { exitCode: 1, verdict: 'failed' });
  writeRun('2026-12-02T00-00-00-000Z', invalidDone, { exitCode: 0, verdict: 'clean' });
  const listings = spyRunsListing();

  const invalid = (slug) => ({ slug, row: { slug, cwd, status: 'queued' }, issues: 'bad status' });
  const state = newState({ invalidJobs: [invalid(invalidDone), invalid(invalidFresh)] });
  await scheduler.reconcile(state);

  expect(listings()).toBe(1);
  expect(state.jobs.map((j) => j.slug).sort()).toEqual([invalidFresh, ...noRun].sort());
  expect(state.jobs.every((j) => j.status === 'pending')).toBe(true);
});

test('a run that finished between two passes is seen by the second pass', async () => {
  const [slug] = writePrds(1);
  const first = newState();
  await scheduler.reconcile(first);
  expect(first.jobs.map((j) => j.slug)).toEqual([slug]);

  writeRun('2026-12-04T00-00-00-000Z', slug, { exitCode: 1, verdict: 'failed' });
  const second = newState();
  await scheduler.reconcile(second);
  expect(second.jobs).toEqual([]);
});

test('a pass with no unmatched PRD and no invalid row does not list the runs folder', async () => {
  const [slug] = writePrds(1);
  const listings = spyRunsListing();
  const state = newState({ jobs: [{ slug, title: 'x', cwd, status: 'pending' }] });
  await scheduler.reconcile(state);

  // The refreshed title proves the pass really matched the row to its PRD.
  expect(state.jobs.map((j) => [j.slug, j.title])).toEqual([[slug, 'Lookup fixture']]);
  expect(listings()).toBe(0);
});

const invalidRow = (slug) => ({ slug, row: { slug, cwd, status: 'queued' }, issues: 'bad status' });

test('when listing the runs folder throws, nothing is queued; the next working pass queues only PRDs with no finished run', async () => {
  const [done, ...fresh] = writePrds(3);
  writeRun('2026-12-02T00-00-00-000Z', done, { exitCode: 0, verdict: 'clean' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const listings = spyRunsListing({ fail: true });
  const { auditLogPath } = require('../lib/telemetry/auditLog.cjs');
  expect(auditLogPath().startsWith(tmpHome)).toBe(true);
  const auditRows = () => (fs.existsSync(auditLogPath()) ? fs.readFileSync(auditLogPath(), 'utf8') : '')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'reconcile_runs_unreadable');
  const auditedBefore = auditRows().length;
  const first = newState();
  await scheduler.reconcile(first);

  expect(auditRows().slice(auditedBefore)).toEqual([expect.objectContaining({ deferredCount: 3 })]);
  expect(listings()).toBe(1);
  expect(first.jobs).toEqual([]);
  const warnings = warn.mock.calls.filter(([m]) => /runs folder unreadable/.test(String(m)));
  expect(warnings).toHaveLength(1);
  expect(warnings[0][0]).toContain('3 PRD(s)');
  // The PRD that did finish must not have been swept as an archive candidate.
  expect(fs.existsSync(prdPath(done))).toBe(true);

  vi.restoreAllMocks();
  const second = newState();
  await scheduler.reconcile(second);
  expect(second.jobs.map((j) => [j.slug, j.status]).sort()).toEqual(fresh.map((s) => [s, 'pending']));
});

test('an invalid row is neither repaired nor called terminal while the runs folder is unreadable', async () => {
  const [done, fresh] = writePrds(2);
  writeRun('2026-12-02T00-00-00-000Z', done, { exitCode: 0, verdict: 'clean' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  spyRunsListing({ fail: true });
  const first = newState({ invalidJobs: [invalidRow(done), invalidRow(fresh)] });
  await scheduler.reconcile(first);

  expect(first.jobs).toEqual([]);
  const messages = warn.mock.calls.map(([m]) => String(m));
  expect(messages.filter((m) => /already terminal|repaired/.test(m))).toEqual([]);
  // Each PRD is counted once although both loops deferred it.
  expect(messages.filter((m) => /runs folder unreadable/.test(m))).toEqual([expect.stringContaining('2 PRD(s)')]);

  vi.restoreAllMocks();
  const second = newState({ invalidJobs: [invalidRow(done), invalidRow(fresh)] });
  await scheduler.reconcile(second);
  expect(second.jobs.map((j) => [j.slug, j.status])).toEqual([[fresh, 'pending']]);
});

test('a missing runs folder still queues new PRDs as pending', async () => {
  const slugs = writePrds(3);
  fs.rmSync(runsDir, { recursive: true, force: true });
  const state = newState();
  await scheduler.reconcile(state);
  expect(state.jobs.map((j) => [j.slug, j.status]).sort()).toEqual(slugs.map((s) => [s, 'pending']));
});
