/**
 * epicJobReceipt.test.cjs — gatherEpicJobReceipt over a temp runs dir.
 * Run: timeout 180 npx vitest run src/main/lib/epic/__tests__/epicJobReceipt.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { gatherEpicJobReceipt, __resetReceiptIndexForTests } = require('../epicJobReceipt.cjs');

let root;
const CWD = '/p/alpha';
const SINCE = Date.parse('2026-10-22T00:00:00.000Z');

function addRun(runId, slug, meta) {
  const dir = path.join(root, runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${slug}.meta.json`), JSON.stringify({ slug, cwd: CWD, ...meta }));
}

beforeEach(() => { __resetReceiptIndexForTests?.(); root = fs.mkdtempSync(path.join(os.tmpdir(), 'epicreceipt-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

test('sums attempts per PRD; ignores other projects, old runs; null cost counted as run only', async () => {
  addRun('2026-10-22T01-00-00-000Z', '100-a', {
    exitCode: 1, numTurns: 5, outputTokens: 1000, totalCostUsd: 1.5, finishedAt: 1000, durationMs: 60000,
  });
  addRun('2026-10-22T02-00-00-000Z', '100-a', {
    exitCode: 0, numTurns: 7, outputTokens: 2000, totalCostUsd: 2, finishedAt: 2000, durationMs: 90000,
  });
  // Same slug, other project — ignored.
  addRun('2026-10-22T03-00-00-000Z', '100-a', { cwd: '/p/beta', totalCostUsd: 50, numTurns: 99 });
  // Before sinceMs — ignored.
  addRun('2026-10-21T23-00-00-000Z', '100-a', { totalCostUsd: 99, numTurns: 99 });
  // Null cost — counts as a run, not toward cost.
  addRun('2026-10-22T04-00-00-000Z', '099-b', {
    exitCode: 0, numTurns: 3, outputTokens: 500, totalCostUsd: null, finishedAt: 3000, durationMs: 10000,
  });
  // Slug not asked for — ignored.
  addRun('2026-10-22T05-00-00-000Z', '200-z', { totalCostUsd: 7 });
  // Malformed meta — skipped.
  fs.writeFileSync(path.join(root, '2026-10-22T05-00-00-000Z', '100-a.meta.json'), '{not json');
  // Non-run dir name — skipped.
  fs.mkdirSync(path.join(root, 'junk'));

  const r = await gatherEpicJobReceipt({ cwd: CWD, slugs: ['100-a', '099-b'], sinceMs: SINCE, runsRoot: root });

  expect(r.runs).toBe(3);
  expect(r.costUsd).toBeCloseTo(3.5);
  expect(r.costKnownRuns).toBe(2);
  expect(r.outputTokens).toBe(3500);
  expect(r.numTurns).toBe(15);
  expect(r.durationMs).toBe(160000);
  expect(r.byPrd).toEqual([
    { slug: '099-b', runs: 1, costUsd: 0, lastExitCode: 0, lastFinishedAt: 3000 },
    { slug: '100-a', runs: 2, costUsd: 3.5, lastExitCode: 0, lastFinishedAt: 2000 },
  ]);
});

test('missing runs folder returns zeros and does not reject', async () => {
  const r = await gatherEpicJobReceipt({
    cwd: CWD, slugs: ['100-a'], sinceMs: 0, runsRoot: path.join(root, 'nope'),
  });
  expect(r).toEqual({
    runs: 0, costUsd: 0, costKnownRuns: 0, outputTokens: 0, numTurns: 0, durationMs: 0, byPrd: [],
  });
});

test('slugs with a slash, backslash, "." or ".." are dropped; files they would reach are never read', async () => {
  const RUN = '2026-10-22T01-00-00-000Z';
  addRun(RUN, '100-a', { exitCode: 0, numTurns: 2, outputTokens: 10, totalCostUsd: 1, finishedAt: 1000, durationMs: 5 });
  const runDir = path.join(root, RUN);
  const bait = JSON.stringify({ cwd: CWD, exitCode: 9, numTurns: 1000, outputTokens: 1000, totalCostUsd: 1000, durationMs: 1000 });
  // '../leak' from inside the run dir reaches <root>/leak.meta.json — outside the run folder.
  fs.writeFileSync(path.join(root, 'leak.meta.json'), bait);
  // '../../leak' reaches the runs root's parent.
  const parentBait = path.join(path.dirname(root), `${path.basename(root)}-leak.meta.json`);
  fs.writeFileSync(parentBait, bait);
  // Where '.', '..', 'sub\\leak' and 'sub/leak' would land.
  fs.writeFileSync(path.join(runDir, '..meta.json'), bait);
  fs.writeFileSync(path.join(runDir, '...meta.json'), bait);
  fs.writeFileSync(path.join(runDir, 'sub\\leak.meta.json'), bait);
  fs.mkdirSync(path.join(runDir, 'sub'));
  fs.writeFileSync(path.join(runDir, 'sub', 'leak.meta.json'), bait);
  try {
    const r = await gatherEpicJobReceipt({
      cwd: CWD,
      slugs: ['../leak', `../../${path.basename(root)}-leak`, 'sub/leak', 'sub\\leak', '..\\leak', '.', '..', '100-a'],
      sinceMs: SINCE,
      runsRoot: root,
    });
    expect(r).toEqual({
      runs: 1, costUsd: 1, costKnownRuns: 1, outputTokens: 10, numTurns: 2, durationMs: 5,
      byPrd: [{ slug: '100-a', runs: 1, costUsd: 1, lastExitCode: 0, lastFinishedAt: 1000 }],
    });
  } finally {
    fs.rmSync(parentBait, { force: true });
  }
});

test('lists each run folder once and opens only the wanted meta files that exist', async () => {
  addRun('2026-10-22T01-00-00-000Z', '100-a', { exitCode: 0, numTurns: 1, totalCostUsd: 1, finishedAt: 1000 });
  addRun('2026-10-22T02-00-00-000Z', '101-b', { exitCode: 0, numTurns: 2, totalCostUsd: 2, finishedAt: 2000 });
  fs.mkdirSync(path.join(root, '2026-10-22T03-00-00-000Z'));
  // A meta file for a slug nobody asked for — listed, never opened.
  addRun('2026-10-22T03-00-00-000Z', '900-x', { totalCostUsd: 9 });
  const readSpy = vi.spyOn(fsp, 'readFile');
  const readdirSpy = vi.spyOn(fsp, 'readdir');

  const r = await gatherEpicJobReceipt({
    cwd: CWD, slugs: ['100-a', '101-b', '102-c', '103-d', '104-e'], sinceMs: SINCE, runsRoot: root,
  });

  const metaReads = readSpy.mock.calls.map((c) => String(c[0])).filter((p) => p.endsWith('.meta.json'));
  expect(metaReads.sort()).toEqual([
    path.join(root, '2026-10-22T01-00-00-000Z', '100-a.meta.json'),
    path.join(root, '2026-10-22T02-00-00-000Z', '101-b.meta.json'),
  ]);
  const runDirListings = readdirSpy.mock.calls.map((c) => String(c[0])).filter((p) => p !== root);
  expect(runDirListings.sort()).toEqual([
    path.join(root, '2026-10-22T01-00-00-000Z'),
    path.join(root, '2026-10-22T02-00-00-000Z'),
    path.join(root, '2026-10-22T03-00-00-000Z'),
  ]);
  expect(r.runs).toBe(2);
  expect(r.costUsd).toBeCloseTo(3);
});

const HOUR = 60 * 60 * 1000;
const runIdAt = (ms) => new Date(ms).toISOString().replace(/[:.]/g, '-');
const OLD_BASE = Date.now() - 60 * 24 * HOUR;
const oldRun = (i) => runIdAt(OLD_BASE + i * HOUR);
const META = { exitCode: 0, numTurns: 1, outputTokens: 10, totalCostUsd: 1, durationMs: 5 };
const gather = (slugs, sinceMs = 0) => gatherEpicJobReceipt({ cwd: CWD, slugs, sinceMs, runsRoot: root });

/** Records the basename of each listed folder ('.' = the runs root). */
function countListings() {
  const real = fsp.readdir;
  const listed = [];
  const failOnce = new Set();
  vi.spyOn(fsp, 'readdir').mockImplementation(async (p, ...rest) => {
    const name = path.relative(root, String(p)) || '.';
    listed.push(name);
    if (failOnce.delete(name)) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    return real.call(fsp, p, ...rest);
  });
  return { take: () => listed.splice(0).sort(), failOnce };
}

test('a second call lists only the runs root and the young folders, and reads meta files fresh', async () => {
  const old = Array.from({ length: 20 }, (_, i) => oldRun(i));
  const young = [runIdAt(Date.now() - 2 * HOUR), runIdAt(Date.now() - HOUR)];
  for (const id of [...old, ...young]) addRun(id, '100-a', META);
  const c = countListings();
  expect((await gather(['100-a'])).runs).toBe(22);
  expect(c.take()).toEqual(['.', ...old, ...young].sort());

  addRun(young[0], '101-b', META);
  addRun(old[0], '100-a', { ...META, totalCostUsd: 5 });
  fs.rmSync(path.join(root, young[1], '100-a.meta.json'));
  const r = await gather(['100-a', '101-b']);
  expect(c.take()).toEqual(['.', ...young].sort());
  expect(r.byPrd.map((p) => [p.slug, p.runs, p.costUsd])).toEqual([['100-a', 21, 25], ['101-b', 1, 1]]);
});

test('a folder last listed while young is listed once more after it turns 24 hours old', async () => {
  const start = Date.now();
  const id = runIdAt(start - HOUR);
  addRun(id, '100-a', META);
  const c = countListings();
  await gather(['100-a']);
  addRun(id, '101-b', META);
  c.take();
  vi.spyOn(Date, 'now').mockReturnValue(start + 25 * HOUR);
  expect((await gather(['101-b'])).runs).toBe(1);
  expect(c.take()).toEqual(['.', id]);
  expect((await gather(['101-b'])).runs).toBe(1);
  expect(c.take()).toEqual(['.']);
});

test('a failed old folder is retried; a deleted one is dropped; a failed root listing keeps the cache', async () => {
  for (const i of [0, 1]) addRun(oldRun(i), '100-a', META);
  const c = countListings();
  c.failOnce.add(oldRun(0));
  expect((await gather(['100-a'])).runs).toBe(1);
  c.take();
  expect((await gather(['100-a'])).runs).toBe(2);
  expect(c.take()).toEqual(['.', oldRun(0)]);

  c.failOnce.add('.');
  expect(await gather(['100-a'])).toEqual({
    runs: 0, costUsd: 0, costKnownRuns: 0, outputTokens: 0, numTurns: 0, durationMs: 0, byPrd: [],
  });
  c.take();
  expect((await gather(['100-a'])).runs).toBe(2);
  expect(c.take()).toEqual(['.']);

  fs.rmSync(path.join(root, oldRun(0)), { recursive: true });
  expect((await gather(['100-a'])).runs).toBe(1);
  // Same name again: only a real drop from the cache makes it get listed.
  addRun(oldRun(0), '100-a', META);
  c.take();
  expect((await gather(['100-a'])).runs).toBe(2);
  expect(c.take()).toEqual(['.', oldRun(0)]);
});

test('concurrent first calls share each folder listing; later calls list again where required', async () => {
  const young = runIdAt(Date.now() - HOUR);
  const ids = [oldRun(0), oldRun(1), oldRun(2), young];
  for (const id of ids) addRun(id, '100-a', META);
  const c = countListings();
  c.failOnce.add(oldRun(1));
  const [a, b] = await Promise.all([gather(['100-a']), gather(['100-a'])]);
  expect(a).toEqual(b);
  expect(a.runs).toBe(3);
  expect(c.take()).toEqual(['.', '.', ...ids].sort());
  expect((await gather(['100-a'])).runs).toBe(4);
  expect(c.take()).toEqual(['.', oldRun(1), young].sort());
});

test('concurrent cold calls with different windows and slugs match their solo receipts', async () => {
  const ids = [...Array.from({ length: 8 }, (_, i) => oldRun(i)), runIdAt(Date.now() - 2 * HOUR), runIdAt(Date.now() - HOUR)];
  ids.forEach((id, i) => {
    addRun(id, '100-a', { ...META, totalCostUsd: i + 0.1, finishedAt: i });
    addRun(id, '101-b', { ...META, totalCostUsd: i + 0.2, finishedAt: i });
  });
  const narrow = () => gather(['100-a'], OLD_BASE + 5 * HOUR);
  const wide = () => gather(['101-b'], 0);
  const soloNarrow = await narrow();
  __resetReceiptIndexForTests();
  const soloWide = await wide();
  __resetReceiptIndexForTests();
  expect([soloNarrow.runs, soloWide.runs]).toEqual([5, 10]);

  const c = countListings();
  const [n, w] = await Promise.all([narrow(), wide()]);
  expect(n).toEqual(soloNarrow);
  expect(w).toEqual(soloWide);
  expect(c.take()).toEqual(['.', '.', ...ids].sort());
});

/** The meta of mission round `n`: rounds share one resumed session, so only the times tell them apart. */
const round = (n, over = {}) => ({
  sessionId: 'maker', startedAt: n * 1000, finishedAt: n * 1000 + 500, exitCode: 0,
  totalCostUsd: 10 ** (n - 1), outputTokens: 10 ** (n - 1), numTurns: 10 ** (n - 1), durationMs: 10 ** (n - 1), ...over,
});
const loopTotals = (runs, sum, last) => ({
  runs, costUsd: sum, costKnownRuns: runs, outputTokens: sum, numTurns: sum, durationMs: sum,
  byPrd: [{ slug: '100-a', runs, costUsd: sum, lastExitCode: last.exitCode, lastFinishedAt: last.finishedAt }],
});

test('three rounds, the second is best: its copy in the plain file is counted once', async () => {
  for (const n of [1, 2, 3]) addRun(oldRun(0), `100-a.round-${n}`, round(n));
  addRun(oldRun(0), '100-a', round(2));
  expect(await gather(['100-a'])).toEqual(loopTotals(1, 111, round(2)));
});

test('three rounds, the last is best: the plain file is the third round', async () => {
  for (const n of [1, 2]) addRun(oldRun(0), `100-a.round-${n}`, round(n));
  addRun(oldRun(0), '100-a', round(3));
  expect(await gather(['100-a'])).toEqual(loopTotals(1, 111, round(3)));
});

test('repeated and lost-session rounds count, also without a plain meta; look-alike names do not', async () => {
  const names = ['round-1', 'round-1.2', 'round-2-lost-session', 'round-2-lost-session.2'];
  names.forEach((name, i) => addRun(oldRun(0), `100-a.${name}`, round(i + 1, { exitCode: 7 })));
  for (const name of ['100-a.round-x', '100-a.round-1-other', '1100-a.round-1']) addRun(oldRun(0), name, round(9));
  addRun(oldRun(0), '100-a.round-3', round(9, { cwd: '/p/beta' }));
  expect(await gather(['100-a'])).toEqual(loopTotals(1, 1111, { exitCode: null, finishedAt: null }));
});

test('a copy of a round from an earlier run folder is counted once and gives the last exit code', async () => {
  const at = (i) => OLD_BASE + i * HOUR;
  const real = (n, run, over) => round(n, { startedAt: at(run) + n * 1000, finishedAt: at(run) + n * 1000 + 500, ...over });
  addRun(oldRun(0), '100-a.round-1', real(1, 0));
  addRun(oldRun(0), '100-a', real(2, 0, { exitCode: 1 })); // cut off by a restart
  addRun(oldRun(1), '100-a.round-3', real(3, 1));
  addRun(oldRun(1), '100-a', real(1, 0));
  expect(await gather(['100-a'])).toEqual(loopTotals(2, 111, real(1, 0)));
});

test('the best round is an earlier folder\'s plain meta and no round file exists: counted once', async () => {
  for (const i of [0, 1]) addRun(oldRun(i), '100-a', round(1));
  expect(await gather(['100-a'])).toEqual(loopTotals(2, 1, round(1)));
});

test('an ordinary job run twice in one session keeps both runs', async () => {
  addRun(oldRun(0), '100-a', round(1, { exitCode: 1 }));
  addRun(oldRun(1), '100-a', round(2));
  expect(await gather(['100-a'])).toEqual(loopTotals(2, 11, round(2)));
});
