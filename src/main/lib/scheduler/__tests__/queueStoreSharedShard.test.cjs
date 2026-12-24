/**
 * queueStoreSharedShard.test.cjs — GitHub issue 82: several cwds (a repo root,
 * a tab on its subfolder, a symlinked spelling) can resolve to ONE queue.json.
 * That file must be read once and written once, duplicate rows must collapse,
 * and an oversized shard must be streamed, never parsed on every pass.
 *
 * Run: timeout 120 npx vitest run src/main/lib/scheduler/__tests__/queueStoreSharedShard.test.cjs
 */

'use strict';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queueStore = require('../queueStore.cjs');

const MANY = 150_000;
const roots = [];
let savedHome;
let warn;

beforeEach(() => {
  // writeSplit also writes the machine state file: keep it off the real HOME.
  savedHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-shared-home-'));
  roots.push(home);
  process.env.HOME = home;
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.HOME = savedHome;
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** A git repo root R with a subfolder R/apps/local; `tabs(R, sub, root)` picks the open tabs. */
function setup(tabs = (R, sub) => [R, sub]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-shared-shard-'));
  roots.push(root);
  const projectsDir = path.join(root, 'claude-projects');
  const R = path.join(root, 'repo');
  const sub = path.join(R, 'apps', 'local');
  fs.mkdirSync(projectsDir);
  fs.mkdirSync(path.join(R, '.git'), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(R, 'session-manager-operations', 'scheduler', 'state', 'queue.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tabsFile = path.join(root, 'tabs.json');
  const opts = { projectsDir, tabsFile, home: root };
  fs.writeFileSync(tabsFile, JSON.stringify({ tabs: tabs(R, sub, root).map((cwd) => ({ cwd })) }));
  return { root, R, sub, file, opts };
}

const row = (slug, cwd, extra) => ({ slug, status: 'pending', cwd, ...extra });
const ids = (jobs) => jobs.map((j) => `${j.slug}@${j.cwd}`).sort();
const readFileRows = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).jobs;
const readers = [
  ['readMergedSync', async (opts) => queueStore.readMergedSync(opts)],
  ['readMerged', (opts) => queueStore.readMerged(opts)],
];

describe('one queue file behind several cwds', () => {
  it('reads each row once and keeps every row through 4 read/write rounds (root + subfolder)', async () => {
    const { R, sub, file, opts } = setup();
    // Same slug under both cwds: two different rows, neither may be dropped.
    const rows = [row('a', R), row('b', R), row('c', sub), row('a', sub)];
    fs.writeFileSync(file, JSON.stringify({ jobs: rows }));
    for (const [, read] of readers) {
      const state = await read(opts);
      expect(ids(state.jobs)).toEqual(ids(rows));
      expect(state.sourceCwds).toEqual(expect.arrayContaining([R, sub]));
    }
    for (let i = 0; i < 4; i++) await queueStore.writeSplit(await queueStore.readMerged(opts), R);
    expect(ids(readFileRows(file))).toEqual(ids(rows));
  });

  it('reads and writes a folder once when it is also reached through a symlink', async () => {
    const { root, R, file, opts } = setup((r, _sub, base) => [r, path.join(base, 'link')]);
    const link = path.join(root, 'link');
    fs.symlinkSync(R, link);
    const rows = [row('a', R), row('b', link)];
    fs.writeFileSync(file, JSON.stringify({ jobs: rows }));
    for (const [, read] of readers) {
      const state = await read(opts);
      expect(ids(state.jobs)).toEqual(ids(rows));
      expect(state.sourceCwds).toEqual(expect.arrayContaining([R, link]));
    }
    const renames = vi.spyOn(require('node:fs/promises'), 'rename');
    await queueStore.writeSplit(await queueStore.readMerged(opts), R);
    expect(renames.mock.calls.filter(([, to]) => path.basename(to) === 'queue.json')).toHaveLength(1);
    expect(ids(readFileRows(file))).toEqual(ids(rows));
  });

  it('keeps a row whose own subfolder is gone while the repo root exists', async () => {
    const { R, file, opts } = setup((r) => [r]);
    const rows = [row('a', R), row('b', path.join(R, 'apps', 'deleted'))];
    fs.writeFileSync(file, JSON.stringify({ jobs: rows }));
    await queueStore.writeSplit(await queueStore.readMerged(opts), R);
    expect(ids(readFileRows(file))).toEqual(ids(rows));
  });
});

describe('duplicate rows', () => {
  it.each([['small', 40], ['oversized', MANY]])('a %s file of copies collapses to its 5 distinct rows', async (_name, copies) => {
    const { R, sub, file, opts } = setup();
    const old = (slug, cwd) => row(slug, cwd, {
      bodyPreview: 'say "hi" \\ {[ é',
      statusHistory: [{ from: null, to: 'pending', reason: null, source: null, at: '2026-12-01T00:00:00.000Z' }],
    });
    const pending = [old('p1', R), old('p2', R), old('p3', sub), old('p4', sub), old('done', R)].map((r) => JSON.stringify(r));
    const completed = JSON.stringify(row('done', R, {
      status: 'completed',
      statusHistory: [{ from: 'running', to: 'completed', reason: null, source: null, at: '2026-12-02T00:00:00.000Z' }],
    }));
    const parts = Array.from({ length: copies }, (_, i) => pending[i % 5]);
    parts[Math.floor(copies / 2)] = completed;
    fs.writeFileSync(file, `{\n  "jobs": [\n${parts.join(',\n')}\n  ]\n}\n`);
    expect(fs.statSync(file).size > queueStore.SHARD_PLAIN_PARSE_MAX_BYTES).toBe(copies === MANY);

    let state;
    for (const [, read] of readers) {
      state = await read(opts);
      expect(state.unreadableCwds).toEqual([]);
      expect(state.jobs.map((j) => j.slug).sort()).toEqual(['done', 'p1', 'p2', 'p3', 'p4']);
      expect(state.jobs.find((j) => j.slug === 'done').status).toBe('completed');
      expect(state.jobs.find((j) => j.slug === 'p1').bodyPreview).toBe('say "hi" \\ {[ é');
    }
    expect(warn.mock.calls.filter(([m]) => String(m).includes(`${file}: collapsed ${copies - 5} duplicate row(s) into 5`))).toHaveLength(1);
    // Rows are never shared between reads, cached or not.
    state.jobs[0].slug = 'mutated';
    expect((await queueStore.readMerged(opts)).jobs.map((j) => j.slug)).not.toContain('mutated');

    await queueStore.writeSplit(await queueStore.readMerged(opts), R);
    expect(readFileRows(file)).toHaveLength(5);
  });

  it('dedupeJobRows: newest activity wins, then the longer history, then the first', () => {
    const h = (n) => Array.from({ length: n }, () => ({ at: '2026-01-01T00:00:00Z' }));
    const { rows, dropped } = queueStore.dedupeJobRows([
      { slug: 'a', startedAt: '2026-01-01T00:00:00Z', n: 1 }, { slug: 'a', finishedAt: '2026-01-02T00:00:00Z', n: 2 }, { slug: 'a', queuedAt: 'junk', n: 3 },
      { slug: 'b', statusHistory: h(1), n: 1 }, { slug: 'b', statusHistory: h(2), n: 2 },
      { slug: 'c', n: 1 }, { slug: 'c', cwd: null, n: 2 },
      { status: 'pending' }, { status: 'pending' }, null,
    ]);
    expect(rows.map((r) => [r?.slug, r?.n])).toEqual([
      ['a', 2], ['b', 2], ['c', 1], [undefined, undefined], [undefined, undefined], [undefined, undefined],
    ]);
    expect(dropped).toBe(4);
  });
});

describe('oversized shards', () => {
  it('returns 150000 distinct rows without a RangeError', async () => {
    const { R, file, opts } = setup();
    const pad = 'x'.repeat(20);
    fs.writeFileSync(file, `{"jobs":[${Array.from({ length: MANY }, (_, i) => JSON.stringify(row(`${pad}-${i}`, R))).join(',')}]}`);
    expect(fs.statSync(file).size).toBeGreaterThan(queueStore.SHARD_PLAIN_PARSE_MAX_BYTES);
    for (const [, read] of readers) {
      const state = await read(opts);
      expect(state.unreadableCwds).toEqual([]);
      expect(state.jobs).toHaveLength(MANY);
    }
  });

  // Padding inside one row makes the file oversized without many rows.
  const big = (cwd) => JSON.stringify(row('big', cwd, { bodyPreview: 'y'.repeat(queueStore.SHARD_PLAIN_PARSE_MAX_BYTES) }));

  it.each([
    ['cut mid-row', (r) => `{"jobs":[${r},{"slug":"cu`],
    ['cut before the last brace', (r) => `{"jobs":[${r}]`],
    ['followed by the tail of a longer write', (r) => `{"jobs":[${r}]}us":"pending"}]}`],
    ['missing a comma between rows', (r) => `{"jobs":[${r} ${r}]}`],
    ['with a trailing comma', (r) => `{"jobs":[${r},]}`],
    ['malformed outside the jobs array', (r) => `{"jobs":[${r}],"x"}`],
    ['with the array closed by a brace', (r) => `{"jobs":[${r}}}`],
  ])('a torn file (%s) is quarantined for every cwd, scanned once, and never written', async (_name, tear) => {
    const { R, sub, file, opts } = setup();
    fs.writeFileSync(file, tear(big(R)));
    const before = fs.readFileSync(file);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const readSync = vi.spyOn(fs, 'readSync');
    const first = queueStore.readMergedSync(opts);
    const scanned = readSync.mock.calls.length;
    expect(scanned).toBeGreaterThan(0);
    const second = queueStore.readMergedSync(opts);
    expect(readSync.mock.calls.length).toBe(scanned);

    for (const state of [first, second, await queueStore.readMerged(opts)]) {
      expect(state.jobs).toEqual([]);
      expect(state.sourceCwds).toEqual([]);
      expect(state.unreadableCwds.map((u) => u.cwd).sort()).toEqual([R, sub].sort());
      expect(new Set(state.unreadableCwds.map((u) => `${u.file}|${u.error}`)).size).toBe(1);
      expect(state.unreadableCwds[0].file).toBe(file);
    }

    // Only one of the two cwds is named unreadable; the other must not write either.
    await queueStore.writeSplit({
      config: {}, jobs: [row('stray', sub)], sourceCwds: [sub], unreadableCwds: [first.unreadableCwds.find((u) => u.cwd === R)],
    }, sub);
    expect(fs.readFileSync(file).equals(before)).toBe(true);

    // A changed file is scanned again.
    fs.writeFileSync(file, `{"version":[1,{"jobs":[2]}],"jobs":[ ${big(R)} , ${big(sub)}\n] , "jobsNote":"]}"}\n`);
    expect(ids(queueStore.readMergedSync(opts).jobs)).toEqual(ids([row('big', R), row('big', sub)]));
  });
});

describe('queueFileKey', () => {
  it('is equal for two spellings of a state folder that does not exist yet', () => {
    const { root, R } = setup();
    const link = path.join(root, 'link');
    fs.symlinkSync(R, link);
    const key = (base, dir = 'missing') => queueStore.queueFileKey(path.join(base, dir, 'state', 'queue.json'));
    expect(key(link)).toBe(key(R));
    expect(key(R, 'other')).not.toBe(key(R));
  });
});
