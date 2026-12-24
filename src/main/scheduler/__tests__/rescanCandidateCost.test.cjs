/**
 * rescanCandidateCost.test.cjs
 *
 * The 10-minute review pass blocked the main thread for 20-33 s because it
 * looked up a run folder (one readdir plus one existsSync per folder) for
 * every queue row without a runId, whatever its status. These tests count the
 * fs calls made under a temp runs folder.
 *
 * HOME is pointed at a temp dir BEFORE requiring reviewLadder.cjs, as in
 * scheduler-periodic-reverify-guard.test.cjs.
 *
 * Run: timeout 300 npx vitest run src/main/scheduler/__tests__/rescanCandidateCost.test.cjs
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeRunLog } = require('../../__tests__/_helpers/schedulerHarness.cjs');

const prevHome = process.env.HOME;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rescan-cost-test-'));
process.env.HOME = tmpHome;

const schedulerPaths = require('../../lib/scheduler/schedulerPaths.cjs');
const reviewLadder = require('../reviewLadder.cjs');
const { isRescanCandidate, resolveRunId, selectUnresolvableNeedsReview } = reviewLadder;

const RUN_FOLDERS = 60;
const T0 = Date.parse('2026-12-23T20:00:00Z');
const real = { existsSync: fs.existsSync, readdirSync: fs.readdirSync };
let runsDir;
let counts;

const runId = (i) => `2026-12-01T00-00-${String(i).padStart(2, '0')}Z`;
const pendingRows = () => Array.from({ length: 100 }, (_, i) => ({ slug: `${i}-pending`, status: 'pending' }));

beforeAll(() => {
  runsDir = schedulerPaths.runsDir();
  assert.ok(runsDir.startsWith(tmpHome), 'the runs folder must be the temp one');
  for (let i = 0; i < RUN_FOLDERS; i++) writeRunLog(runId(i), `run-${i}`, ['[scheduler] starting']);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  reviewLadder.__resetRunIdMemoForTests();
  counts = { existsSync: 0, readdirSync: 0 };
  for (const name of Object.keys(real)) {
    fs[name] = (p, ...rest) => {
      if (String(p).startsWith(runsDir)) counts[name] += 1;
      return real[name](p, ...rest);
    };
  }
});

afterEach(() => {
  Object.assign(fs, real);
  vi.useRealTimers();
});

afterAll(() => {
  process.env.HOME = prevHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('100 pending rows without a runId cost no fs calls in isRescanCandidate', () => {
  assert.equal(pendingRows().filter(isRescanCandidate).length, 0);
  assert.deepEqual(counts, { existsSync: 0, readdirSync: 0 });
});

test('a failed row without a runId is looked up and is a candidate when its log has no result', () => {
  assert.equal(isRescanCandidate({ slug: 'run-7', status: 'failed' }), true);
  assert.equal(counts.readdirSync, 1);
});

test('a failed row with a rescannable verdict but no runId and no run folder is not a candidate', () => {
  assert.equal(isRescanCandidate({ slug: 'no-folder', status: 'failed', verifierVerdict: 'transcript_errors' }), false);
  assert.equal(
    isRescanCandidate({ slug: 'no-folder', status: 'failed', verifierVerdict: 'transcript_errors', runId: runId(1) }),
    true,
    'the same row with a runId is a candidate',
  );
});

test('a repeated lookup within 5 seconds reuses the answer, found or null; later it scans again', () => {
  assert.equal(resolveRunId({ slug: 'run-3' }), runId(3));
  assert.equal(resolveRunId({ slug: 'late-log' }), null);
  assert.deepEqual(counts, { existsSync: 2 * RUN_FOLDERS, readdirSync: 2 });

  vi.setSystemTime(T0 + 4_999);
  writeRunLog(runId(5), 'late-log', ['[scheduler] starting']);
  assert.equal(resolveRunId({ slug: 'run-3' }), runId(3));
  assert.equal(resolveRunId({ slug: 'late-log' }), null);
  assert.deepEqual(counts, { existsSync: 2 * RUN_FOLDERS, readdirSync: 2 });

  vi.setSystemTime(T0 + 5_001);
  assert.equal(resolveRunId({ slug: 'late-log' }), runId(5));
  assert.equal(counts.readdirSync, 3);
});

test('the memo is keyed by runs folder as well as slug', () => {
  const other = path.join(tmpHome, 'other-runs');
  fs.mkdirSync(other, { recursive: true });
  assert.equal(resolveRunId({ slug: 'run-3' }), runId(3));
  assert.equal(resolveRunId({ slug: 'run-3' }, { runsDir: other }), null);
});

test('the memo holds at most 500 entries and drops the oldest first', () => {
  const small = path.join(runsDir, runId(0)); // one log file, so each scan is cheap
  for (let i = 0; i <= 500; i++) resolveRunId({ slug: `s-${i}` }, { runsDir: small });
  assert.equal(counts.readdirSync, 501);
  resolveRunId({ slug: 's-500' }, { runsDir: small });
  resolveRunId({ slug: 's-1' }, { runsDir: small });
  assert.equal(counts.readdirSync, 501, 'the newest 500 are still held');
  resolveRunId({ slug: 's-0' }, { runsDir: small });
  assert.equal(counts.readdirSync, 502, 'the oldest was dropped');
});

test('an unreadable runs folder gives null without throwing and is not remembered', () => {
  const missing = path.join(tmpHome, 'appears-later');
  assert.equal(resolveRunId({ slug: 'a' }, { runsDir: missing }), null);
  fs.mkdirSync(path.join(missing, 'r1'), { recursive: true });
  fs.writeFileSync(path.join(missing, 'r1', 'a.log'), '');
  assert.equal(resolveRunId({ slug: 'a' }, { runsDir: missing }), 'r1');
});

test('selectUnresolvableNeedsReview costs no fs calls for 100 pending rows', () => {
  assert.deepEqual(selectUnresolvableNeedsReview(pendingRows()), []);
  assert.deepEqual(counts, { existsSync: 0, readdirSync: 0 });
});

test('selectUnresolvableNeedsReview picks only needs_review rows with no runId and no run folder', () => {
  const rows = [
    { slug: 'gone', status: 'needs_review' },
    { slug: 'run-9', status: 'needs_review' },
    { slug: 'gone-with-id', status: 'needs_review', runId: runId(2) },
    { slug: 'already-parked', status: 'needs_review', verifierVerdict: 'no_run_artifacts' },
    { slug: 'gone-failed', status: 'failed' },
  ];
  assert.deepEqual(selectUnresolvableNeedsReview(rows).map((j) => j.slug), ['gone']);
  assert.equal(counts.readdirSync, 2, 'only the two undecided rows are looked up');
});
