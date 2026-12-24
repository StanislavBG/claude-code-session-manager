/**
 * terminalRunOutcome.test.cjs — unit tests for the history-independent
 * terminal-run-outcome probe (PRD 812-689-fix-fix-distribute-adminserver-routes).
 *
 * Run: timeout 120 npx vitest run src/main/lib/scheduler/__tests__/terminalRunOutcome.test.cjs
 */

'use strict';

import { test, expect, beforeEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  latestTerminalOutcomeForSlug,
  createTerminalOutcomeLookup,
  MAX_DIRS_SCANNED,
  __resetRunIndexForTests,
} = require('../terminalRunOutcome.cjs');

beforeEach(() => {
  __resetRunIndexForTests();
});

function mkTmpRunsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-run-outcome-'));
}

function writeRun(runsDir, runId, slug, meta, verdicts) {
  const dir = path.join(runsDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  if (meta !== undefined) {
    fs.writeFileSync(path.join(dir, `${slug}.meta.json`), typeof meta === 'string' ? meta : JSON.stringify(meta));
  }
  if (verdicts !== undefined) {
    fs.writeFileSync(path.join(dir, `${slug}.verdicts.json`), typeof verdicts === 'string' ? verdicts : JSON.stringify(verdicts));
  }
}

test('returns completed for newest run with exitCode 0 + clean verdict', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, '2026-07-31T07-38-29-081Z', 'my-slug', { exitCode: 0, finishedAt: 1785483574748 }, { verdict: 'clean' });
  const result = latestTerminalOutcomeForSlug('my-slug', { runsDir });
  expect(result).toEqual({ status: 'completed', runId: '2026-07-31T07-38-29-081Z', finishedAt: new Date(1785483574748).toISOString() });
});

test('returns completed for pass_no_commit_already_shipped verdict', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, '2026-07-31T07-38-29-081Z', 'my-slug', { exitCode: 0, finishedAt: 1785483574749 }, { verdict: 'pass_no_commit_already_shipped' });
  const result = latestTerminalOutcomeForSlug('my-slug', { runsDir });
  expect(result).toEqual({ status: 'completed', runId: '2026-07-31T07-38-29-081Z', finishedAt: new Date(1785483574749).toISOString() });
});

test('returns failed for non-zero exitCode', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, '2026-07-31T07-38-29-081Z', 'my-slug', { exitCode: 1, finishedAt: 1785483574750 });
  const result = latestTerminalOutcomeForSlug('my-slug', { runsDir });
  expect(result).toEqual({ status: 'failed', runId: '2026-07-31T07-38-29-081Z', finishedAt: new Date(1785483574750).toISOString() });
});

test('returns failed for exitCode 0 with a non-completed-equivalent verdict', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, '2026-07-31T07-38-29-081Z', 'my-slug', { exitCode: 0, finishedAt: 1785483574751 }, { verdict: 'transcript_errors' });
  const result = latestTerminalOutcomeForSlug('my-slug', { runsDir });
  expect(result).toEqual({ status: 'failed', runId: '2026-07-31T07-38-29-081Z', finishedAt: new Date(1785483574751).toISOString() });
});

test('returns null when there is no run dir for the slug', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, '2026-07-31T07-38-29-081Z', 'other-slug', { exitCode: 0 }, { verdict: 'clean' });
  expect(latestTerminalOutcomeForSlug('my-slug', { runsDir })).toBeNull();
});

test('returns null on malformed meta.json', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, '2026-07-31T07-38-29-081Z', 'my-slug', '{not json', { verdict: 'clean' });
  expect(latestTerminalOutcomeForSlug('my-slug', { runsDir })).toBeNull();
});

test('returns null on malformed verdicts.json', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, '2026-07-31T07-38-29-081Z', 'my-slug', { exitCode: 0 }, '{not json');
  expect(latestTerminalOutcomeForSlug('my-slug', { runsDir })).toBeNull();
});

test('returns null when runsDir does not exist', () => {
  expect(latestTerminalOutcomeForSlug('my-slug', { runsDir: '/nonexistent/path/xyz' })).toBeNull();
});

test('picks the newest of several run dirs for the same slug', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, '2026-07-01T00-00-00-000Z', 'my-slug', { exitCode: 1, finishedAt: 10 });
  writeRun(runsDir, '2026-07-31T07-38-29-081Z', 'my-slug', { exitCode: 0, finishedAt: 1785483574752 }, { verdict: 'clean' });
  writeRun(runsDir, '2026-06-01T00-00-00-000Z', 'my-slug', { exitCode: 1, finishedAt: 5 });
  const result = latestTerminalOutcomeForSlug('my-slug', { runsDir });
  expect(result).toEqual({ status: 'completed', runId: '2026-07-31T07-38-29-081Z', finishedAt: new Date(1785483574752).toISOString() });
});

test('stats at most the newest few run dirs (bound enforced)', () => {
  const runsDir = mkTmpRunsDir();
  // Create many more matching run dirs than MAX_DIRS_SCANNED, all with a
  // non-terminal-equivalent verdict so the loop never early-returns before
  // exhausting the candidate slice — proves the bound is actually applied.
  const total = MAX_DIRS_SCANNED + 10;
  for (let i = 0; i < total; i++) {
    const ts = `2026-07-${String(i + 1).padStart(2, '0')}T00-00-00-000Z`;
    writeRun(runsDir, ts, 'my-slug', { exitCode: 0, finishedAt: i }, { verdict: 'transcript_errors' });
  }

  let readFileCalls = 0;
  const fsImpl = {
    readdirSync: (...a) => fs.readdirSync(...a),
    existsSync: (...a) => fs.existsSync(...a),
    readFileSync: (...a) => {
      readFileCalls++;
      return fs.readFileSync(...a);
    },
  };

  latestTerminalOutcomeForSlug('my-slug', { runsDir, fsImpl });
  // Each scanned dir reads meta.json, then (since exitCode===0) verdicts.json
  // too, so at most MAX_DIRS_SCANNED * 2 readFileSync calls.
  expect(readFileCalls).toBeLessThanOrEqual(MAX_DIRS_SCANNED * 2);
});

// ─── sidecar-resilience (2026-08-13) ────────────────────────────────────────
//
// Every branch used to `return` on the FIRST candidate dir, so an unreadable
// or half-written sidecar in the newest run erased an older, complete terminal
// record — the anti-resurrection guard switching itself off on exactly the
// input it exists to survive, which lets reconcile re-derive a fresh queue row
// and re-run an already-completed PRD. It also made MAX_DIRS_SCANNED a no-op.

function memFs(files) {
  return {
    readdirSync: (d) => {
      if (files[d]) return Object.keys(files[d]);
      return Object.keys(files[path.dirname(d)]?.[path.basename(d)] ?? {});
    },
    existsSync: (p) => {
      const dir = path.dirname(p);
      const base = path.basename(p);
      return Boolean(files[path.dirname(dir)]?.[path.basename(dir)]?.[base]);
    },
    readFileSync: (p) => {
      const dir = path.dirname(p);
      const base = path.basename(p);
      const content = files[path.dirname(dir)]?.[path.basename(dir)]?.[base];
      if (content === undefined) throw new Error(`ENOENT: ${p}`);
      return content;
    },
  };
}

const RUNS = '/runs';
const SLUG = '900-thing';

function tree(dirs) {
  return { [RUNS]: dirs };
}

test('an unreadable meta sidecar in the newest dir falls through to an older complete run', () => {
  const fsImpl = memFs(tree({
    '2026-08-14T02-00-00-000Z': { [`${SLUG}.meta.json`]: '{ not json' },
    '2026-08-14T01-00-00-000Z': {
      [`${SLUG}.meta.json`]: JSON.stringify({ exitCode: 0, finishedAt: 1786669013583 }),
      [`${SLUG}.verdicts.json`]: JSON.stringify({ verdict: 'clean' }),
    },
  }));
  const out = latestTerminalOutcomeForSlug(SLUG, { runsDir: RUNS, fsImpl });
  expect(out).toBeTruthy();
  expect(out.status).toBe('completed');
  expect(out.runId).toBe('2026-08-14T01-00-00-000Z');
});

test('a newest run missing its verdicts sidecar falls through instead of erasing the older record', () => {
  const fsImpl = memFs(tree({
    '2026-08-14T02-00-00-000Z': { [`${SLUG}.meta.json`]: JSON.stringify({ exitCode: 0, finishedAt: 1 }) },
    '2026-08-14T01-00-00-000Z': {
      [`${SLUG}.meta.json`]: JSON.stringify({ exitCode: 0, finishedAt: 1786669013583 }),
      [`${SLUG}.verdicts.json`]: JSON.stringify({ verdict: 'pass_no_commit_prior_run_verified' }),
    },
  }));
  const out = latestTerminalOutcomeForSlug(SLUG, { runsDir: RUNS, fsImpl });
  expect(out).toBeTruthy();
  expect(out.status).toBe('completed');
  expect(out.runId).toBe('2026-08-14T01-00-00-000Z');
});

test('a non-zero exit in the newest dir is still authoritative — fall-through only covers UNREADABLE sidecars', () => {
  const fsImpl = memFs(tree({
    '2026-08-14T02-00-00-000Z': { [`${SLUG}.meta.json`]: JSON.stringify({ exitCode: 1, finishedAt: 2 }) },
    '2026-08-14T01-00-00-000Z': {
      [`${SLUG}.meta.json`]: JSON.stringify({ exitCode: 0, finishedAt: 1 }),
      [`${SLUG}.verdicts.json`]: JSON.stringify({ verdict: 'clean' }),
    },
  }));
  const out = latestTerminalOutcomeForSlug(SLUG, { runsDir: RUNS, fsImpl });
  expect(out.status).toBe('failed');
  expect(out.runId).toBe('2026-08-14T02-00-00-000Z');
});

test('every candidate being unreadable still yields null (no invented outcome)', () => {
  const fsImpl = memFs(tree({
    '2026-08-14T02-00-00-000Z': { [`${SLUG}.meta.json`]: '{ nope' },
    '2026-08-14T01-00-00-000Z': { [`${SLUG}.meta.json`]: '{ also nope' },
  }));
  expect(latestTerminalOutcomeForSlug(SLUG, { runsDir: RUNS, fsImpl })).toBeNull();
});

// ─── run-dir index (PRD 2798) ───────────────────────────────────────────────

test('missing-slug lookups over 2,000 old run dirs never existsSync and list each dir at most once', () => {
  const runsDir = mkTmpRunsDir();
  const names = [];
  for (let i = 0; i < 2000; i++) {
    const n = `2025-01-01T00-${String(Math.floor(i / 60)).padStart(2, "0")}-${String(i % 60).padStart(2, "0")}-000Z`;
    names.push(n);
    fs.mkdirSync(path.join(runsDir, n));
    fs.writeFileSync(path.join(runsDir, n, 'other.meta.json'), '{}');
  }
  let exists = 0;
  const listed = new Map();
  const fsImpl = {
    readdirSync: (p) => {
      listed.set(p, (listed.get(p) ?? 0) + 1);
      return fs.readdirSync(p);
    },
    existsSync: (p) => { exists++; return fs.existsSync(p); },
    readFileSync: (...a) => fs.readFileSync(...a),
  };
  for (let i = 0; i < 50; i++) {
    expect(latestTerminalOutcomeForSlug(`missing-${i}`, { runsDir, fsImpl })).toBeNull();
  }
  expect(exists).toBe(0);
  for (const n of names) expect(listed.get(path.join(runsDir, n)) ?? 0).toBeLessThanOrEqual(1);
  expect(listed.get(runsDir)).toBe(50);
});

test('a meta.json added to a run dir younger than 24h after a null lookup is found next call', () => {
  const runsDir = mkTmpRunsDir();
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  fs.mkdirSync(path.join(runsDir, runId));
  expect(latestTerminalOutcomeForSlug('my-slug', { runsDir })).toBeNull();
  fs.writeFileSync(path.join(runsDir, runId, 'my-slug.meta.json'), JSON.stringify({ exitCode: 1, finishedAt: 7 }));
  expect(latestTerminalOutcomeForSlug('my-slug', { runsDir })).toEqual({
    status: 'failed', runId, finishedAt: new Date(7).toISOString(),
  });
});

// ─── batch lookup ───────────────────────────────────────────────────────────

test('one lookup answers 50 slugs with a single runs-folder listing and matches the per-call function', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, '2025-01-01T00-00-00-000Z', 'done', { exitCode: 0, finishedAt: 1 }, { verdict: 'clean' });
  writeRun(runsDir, '2025-01-02T00-00-00-000Z', 'bad', { exitCode: 2, finishedAt: 2 });
  writeRun(runsDir, '2025-01-03T00-00-00-000Z', 'half', '{ nope');
  let runsListings = 0;
  const fsImpl = {
    readdirSync: (p) => { if (p === runsDir) runsListings++; return fs.readdirSync(p); },
    existsSync: (...a) => fs.existsSync(...a),
    readFileSync: (...a) => fs.readFileSync(...a),
  };
  const lookup = createTerminalOutcomeLookup({ runsDir, fsImpl });
  expect(runsListings).toBe(0);
  const slugs = ['done', 'bad', 'half', 'unknown'];
  for (let i = 0; i < 46; i++) slugs.push(`missing-${i}`);
  for (const s of slugs) {
    expect(lookup(s)).toEqual(latestTerminalOutcomeForSlug(s, { runsDir }));
  }
  expect(lookup('done').status).toBe('completed');
  expect(lookup('bad').status).toBe('failed');
  expect(lookup('half')).toBeNull();
  expect(lookup('unknown')).toBeNull();
  expect(runsListings).toBe(1);
});

test('lookup returns null for a missing runs folder and a missing slug or runsDir', () => {
  const lookup = createTerminalOutcomeLookup({ runsDir: '/nonexistent/path/xyz' });
  expect(lookup('a')).toBeNull();
  expect(lookup('b')).toBeNull();
  expect(lookup('')).toBeNull();
  expect(createTerminalOutcomeLookup({})('a')).toBeNull();
});

test('a NEW lookup sees a run folder created after an earlier lookup was used', () => {
  const runsDir = mkTmpRunsDir();
  const first = createTerminalOutcomeLookup({ runsDir });
  expect(first('late')).toBeNull();
  writeRun(runsDir, new Date().toISOString().replace(/[:.]/g, '-'), 'late', { exitCode: 1, finishedAt: 3 });
  expect(first('late')).toBeNull();
  expect(createTerminalOutcomeLookup({ runsDir })('late').status).toBe('failed');
});

// ─── unreadable runs: 'unknown' is not 'no finished run' ────────────────────

const errWith = (code) => Object.assign(new Error(`${code}: injected`), { code });

/** Real fs, except calls for a path in `failures` throw that error code. Mutable by the test. */
function failingFs(failures) {
  const wrap = (fn) => (p, ...rest) => {
    if (failures.has(p)) throw errWith(failures.get(p));
    return fn(p, ...rest);
  };
  return { readdirSync: wrap(fs.readdirSync), readFileSync: wrap(fs.readFileSync) };
}

const RUN_A = '2025-01-01T00-00-00-000Z';
const RUN_B = '2025-01-02T00-00-00-000Z';

test('root EIO: the lookup answers unknown for every slug and lists the root once', () => {
  let listings = 0;
  const fsImpl = { ...fs, readdirSync: () => { listings++; throw errWith('EIO'); } };
  const lookup = createTerminalOutcomeLookup({ runsDir: RUNS, fsImpl });
  expect(lookup('a')).toEqual({ status: 'unknown' });
  expect(lookup('b')).toEqual({ status: 'unknown' });
  expect(listings).toBe(1);
  expect(latestTerminalOutcomeForSlug('a', { runsDir: RUNS, fsImpl })).toBeNull();
});

test('root ENOENT: the lookup answers null and lists the root once', () => {
  let listings = 0;
  const fsImpl = { ...fs, readdirSync: () => { listings++; throw errWith('ENOENT'); } };
  const lookup = createTerminalOutcomeLookup({ runsDir: RUNS, fsImpl });
  expect(lookup('a')).toBeNull();
  expect(lookup('b')).toBeNull();
  expect(listings).toBe(1);
});

test.each(['EMFILE', 'ENFILE', 'ENOMEM', 'EAGAIN'])('a run folder failing with %s gives unknown, is not cached, and the next lookup finds the run', (code) => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, RUN_A, 'done', { exitCode: 0, finishedAt: 1 }, { verdict: 'clean' });
  writeRun(runsDir, RUN_B, 'other', { exitCode: 1, finishedAt: 2 });
  const failures = new Map([[path.join(runsDir, RUN_A), code]]);
  const fsImpl = failingFs(failures);

  const lookup = createTerminalOutcomeLookup({ runsDir, fsImpl });
  expect(lookup('done')).toEqual({ status: 'unknown' });
  expect(lookup('missing')).toEqual({ status: 'unknown' });
  expect(lookup('other')).toMatchObject({ status: 'failed', runId: RUN_B });
  expect(latestTerminalOutcomeForSlug('done', { runsDir, fsImpl })).toBeNull();

  failures.clear();
  const next = createTerminalOutcomeLookup({ runsDir, fsImpl });
  expect(next('done')).toMatchObject({ status: 'completed', runId: RUN_A });
  expect(next('missing')).toBeNull();
});

test('a run folder failing with EACCES is cached as no runs, not unknown', () => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, RUN_A, 'done', { exitCode: 1, finishedAt: 1 });
  const failures = new Map([[path.join(runsDir, RUN_A), 'EACCES']]);
  const fsImpl = failingFs(failures);
  expect(createTerminalOutcomeLookup({ runsDir, fsImpl })('done')).toBeNull();
  failures.clear();
  expect(createTerminalOutcomeLookup({ runsDir, fsImpl })('done')).toBeNull();
});

test.each(['meta', 'verdicts'])('a transient %s sidecar read failure gives unknown for that slug only', (kind) => {
  const runsDir = mkTmpRunsDir();
  writeRun(runsDir, RUN_B, 'done', { exitCode: 0, finishedAt: 1 }, { verdict: 'clean' });
  const fsImpl = failingFs(new Map([[path.join(runsDir, RUN_B, `done.${kind}.json`), 'EMFILE']]));
  const lookup = createTerminalOutcomeLookup({ runsDir, fsImpl });
  expect(lookup('done')).toEqual({ status: 'unknown' });
  expect(lookup('missing')).toBeNull();
  expect(latestTerminalOutcomeForSlug('done', { runsDir, fsImpl })).toBeNull();

  // An older readable run is still an outcome, returned unchanged.
  writeRun(runsDir, RUN_A, 'done', { exitCode: 1, finishedAt: 5 });
  __resetRunIndexForTests();
  expect(createTerminalOutcomeLookup({ runsDir, fsImpl })('done'))
    .toEqual({ status: 'failed', runId: RUN_A, finishedAt: new Date(5).toISOString() });
});
