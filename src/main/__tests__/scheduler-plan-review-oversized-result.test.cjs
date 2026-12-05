'use strict';

// Run: timeout 300 npx vitest run src/main/__tests__/scheduler-plan-review-oversized-result.test.cjs
import { beforeAll, beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { clearMainModuleCache } = require('./_helpers/schedulerHarness.cjs');

const EPIC = 'abc123';
const HOLD_MS = 4 * 3600 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
let sched;
let schedulerPaths;
let readPlanReview;
let cwd;
let runId;
let seq = 0;

const rows = () => [
  { slug: '10-a', cwd, status: 'pending', sourcePromptId: EPIC, dependsOn: [] },
  { slug: '11-b', cwd, status: 'pending', sourcePromptId: EPIC, dependsOn: ['10-a'] },
  { slug: '12-validate', cwd, status: 'pending', agentType: 'validator', planReview: 'required', dependsOn: ['10-a', '11-b'], createdAt: new Date(T0).toISOString(), sourcePromptId: EPIC },
];
const reviewJob = (over = {}) => ({
  slug: '13-plan-review-validate', cwd, status: 'completed', agentType: 'plan-reviewer', runId, epicId: EPIC, ...over,
});
const pad = 'x'.repeat(70 * 1024);
const blockReview = {
  prds: [
    { prd: '10-a', decision: 'ok', findings: [] },
    { prd: '11-b', decision: 'block', findings: [{ severity: 'Critical', check: 'edge-case', text: `breaks ${pad}`, suggestedEdit: 'fix it' }] },
  ],
  planFindings: [],
};
const logPathFor = (job) => path.join(schedulerPaths.runsDir(), job.runId, `${job.slug}.log`);
function writeLog(job, resultEvent) {
  const p = logPathFor(job);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const line = JSON.stringify(resultEvent);
  fs.writeFileSync(p, `${JSON.stringify({ type: 'system', subtype: 'init' })}\n${line}\n`);
  return line;
}
async function run(job, send) {
  await sched.notifyOriginatingTab(job, {
    parsePrdRaw: async () => ({ sourcePromptId: EPIC }),
    loadSessions: async () => ({ tabs: [] }),
    sendPrompt: send,
    appendResponseEvent: async () => true,
    appendTranscriptTurn: async () => {},
    scheduleSettle: () => {},
    planReviewRows: rows(),
  });
}
const digests = (send) => send.mock.calls.filter((c) => c[2] && c[2].heldKind === 'scheduler-notice');
const resultEvent = (so) => ({ type: 'result', subtype: 'success', is_error: false, result: 'done', structured_output: so, modelUsage: { 'claude-x': {} } });

describe('plan review harvest of oversized results', () => {
  beforeAll(() => {
    clearMainModuleCache();
    sched = require('../scheduler.cjs');
    schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
    ({ readPlanReview } = require('../lib/scheduler/planReviewStore.cjs'));
  });
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-oversized-'));
    fs.mkdirSync(path.join(cwd, 'session-manager-operations'), { recursive: true });
    runId = `oversized-${process.pid}-${Date.now()}-${seq++}`;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(path.join(schedulerPaths.runsDir(), runId), { recursive: true, force: true });
  });

  test('a > 64 KB result line with a valid block review is ingested', async () => {
    const job = reviewJob();
    const line = writeLog(job, resultEvent(blockReview));
    expect(line.length).toBeGreaterThan(65536);
    const send = vi.fn();
    await run(job, send);
    const rec = readPlanReview(cwd, EPIC, '12-validate');
    expect(rec.reviews.length).toBe(1);
    expect(rec.release).toBeNull();
    expect(rec.digestSent).toEqual([{ round: 1, kind: 'reviewed' }]);
    const d = digests(send);
    expect(d.length).toBe(1);
    expect(d[0][1]).not.toContain('review-failed');
  });

  test('a review saved just before the hold would time out keeps the plan held', async () => {
    const job = reviewJob();
    const line = writeLog(job, resultEvent(blockReview));
    expect(line.length).toBeGreaterThan(65536);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0 + HOLD_MS - 1000);
    await run(job, vi.fn());
    expect(readPlanReview(cwd, EPIC, '12-validate').reviews.length).toBe(1);
    vi.setSystemTime(T0 + HOLD_MS + 1000);
    const state = { jobs: rows() };
    const recordRelease = vi.fn();
    const held = await sched.applyPlanReviewHolds(state, {
      now: T0 + HOLD_MS + 1000,
      holdMs: HOLD_MS,
      recordRelease,
      createPrd: vi.fn(async (input) => ({ ok: true, slug: input.slug })),
      notify: vi.fn(async () => true),
      audit: vi.fn(),
      gitHead: async () => 'abc',
      readPrdTexts: async () => new Map(),
      readEpicGoal: () => 'goal',
      mutateRows: async () => {},
    });
    expect(recordRelease).not.toHaveBeenCalled();
    expect([...held.keys()].sort()).toEqual(['10-a', '11-b']);
  });

  test.each([
    ['null logPath', null, () => ({}), 'no structured output (no run log path)'],
    ['throwing reader', '/x', () => { throw new Error('boom'); }, 'no structured output (no parseable result event in the run log)'],
    ['no result', '/x', () => null, 'no structured output (no parseable result event in the run log)'],
    ['key absent', '/x', () => ({ type: 'result' }), 'no structured output (result event has no structured_output field)'],
    ['null', '/x', () => ({ structured_output: null }), 'no structured output (result event structured_output is null, not an object)'],
    ['array', '/x', () => ({ structured_output: [] }), 'no structured output (result event structured_output is array, not an object)'],
    ['string', '/x', () => ({ structured_output: 's' }), 'no structured output (result event structured_output is string, not an object)'],
    ['object', '/x', () => ({ structured_output: { a: 1 } }), 'no structured output (run log could not be read at harvest)'],
  ])('noStructuredOutputReason: %s', (_n, logPath, readResult, want) => {
    expect(sched.noStructuredOutputReason(logPath, { readResult })).toBe(want);
  });

  test('review-failed logs the reason and records it as detail', async () => {
    const job = reviewJob();
    writeLog(job, { type: 'result', subtype: 'success', result: 'done' });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await run(job, vi.fn());
    const reason = 'no structured output (result event has no structured_output field)';
    expect(err.mock.calls.map((c) => c.join(' '))).toContain(
      `[scheduler] harvestPlanReview: ${job.slug} review-failed — ${reason} (log ${logPathFor(job)})`,
    );
    const rec = readPlanReview(cwd, EPIC, '12-validate');
    expect(rec.release.rejected).toEqual([{ finding: 'plan-review', reason: 'review-failed', detail: reason }]);
  });

  test('needs_review reviewer records detail', async () => {
    const job = reviewJob({ status: 'needs_review' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await run(job, vi.fn());
    expect(readPlanReview(cwd, EPIC, '12-validate').release.rejected[0].detail).toBe('reviewer needs_review');
  });

  test('a review missing a member records detail', async () => {
    const job = reviewJob();
    writeLog(job, resultEvent({ prds: [{ prd: '10-a', decision: 'ok', findings: [] }], planFindings: [] }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await run(job, vi.fn());
    expect(readPlanReview(cwd, EPIC, '12-validate').release.rejected[0].detail).toContain('prds: missing');
  });
});
