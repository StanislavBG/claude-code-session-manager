'use strict';

// Run: timeout 300 npx vitest run src/main/scheduler/__tests__/planReviewHold.test.cjs

import { describe, it, expect, afterEach, vi } from 'vitest';
const hold = require('../planReviewHold.cjs');
const { reviewerModelFor } = hold;

const row = (slug, extra = {}) => ({ slug, status: 'pending', cwd: '/p', dependsOn: [], ...extra });
const validator = (deps, extra = {}) => row('90-validate', {
  agentType: 'validator', planReview: 'required', dependsOn: deps, queuedAt: '2026-01-01T00:00:00Z', ...extra,
});
const NOW = Date.parse('2026-01-01T01:00:00Z');
const HOUR = 3600 * 1000;
const plan3 = (extra = {}) => [row('1-a'), row('2-b'), row('3-c'), validator(['a', 'b', 'c'], extra)];
const HELD0 = { planReviewHeldAt: '2026-01-01T00:00:00Z' };

describe('planReviewHold rules', () => {
  it('2-PRD independent plan is not held', () => {
    const rows = [row('1-a'), row('2-b'), validator(['a', 'b'])];
    const r = hold.computePlanReviewHolds(rows, {}, { now: NOW, holdMs: 4 * HOUR });
    expect(r.held.size).toBe(0);
    expect(r.needsReview).toEqual([]);
  });
  it('3-PRD plan is held and needs review', () => {
    const r = hold.computePlanReviewHolds(plan3(), {}, { now: NOW, holdMs: 4 * HOUR });
    expect([...r.held.keys()].sort()).toEqual(['1-a', '2-b', '3-c']);
    expect(r.held.get('1-a')).toMatch(/^held: plan-review/);
    expect(r.needsReview).toEqual(['90-validate']);
  });
  it('2-PRD chain is held', () => {
    const rows = [row('1-a'), row('2-b', { dependsOn: ['a'] }), validator(['b'])];
    const r = hold.computePlanReviewHolds(rows, {}, { now: NOW, holdMs: 4 * HOUR });
    expect(r.held.size).toBe(2);
  });
  it('released plan (record.release object) is not held', () => {
    const rec = { validate: { release: { at: '2026-01-01T00:30:00Z', reason: 'approved' } } };
    const r = hold.computePlanReviewHolds(plan3(), rec, { now: NOW, holdMs: HOUR });
    expect(r.held.size).toBe(0);
    expect(r.expired).toEqual([]);
  });
  it("a new plan does not hold the PRDs of a released plan it depends on", () => {
    const rows = [
      ...plan3(),
      row('91-d', { dependsOn: ['c'] }), row('92-e', { dependsOn: ['91-d'] }),
      row('93-validate-next', { agentType: 'validator', planReview: 'required', dependsOn: ['92-e'] }),
    ];
    const rec = { validate: { release: { at: '2026-01-01T00:30:00Z', reason: 'approved' } } };
    const r = hold.computePlanReviewHolds(rows, rec, { now: NOW, holdMs: 4 * HOUR });
    expect([...r.held.keys()].sort()).toEqual(['91-d', '92-e']);
    expect(r.needsReview).toEqual(['93-validate-next']);
  });
  it('release: null does not release', () => {
    const r = hold.computePlanReviewHolds(plan3(), { validate: { release: null } }, { now: NOW, holdMs: HOUR });
    expect(r.held.size).toBe(3);
  });
  it('expires holdMs after planReviewHeldAt', () => {
    const at = (now) => hold.computePlanReviewHolds(plan3(HELD0), {}, { now, holdMs: 4 * HOUR }).expired;
    expect(at(NOW + 5 * HOUR)).toEqual(['90-validate']);
    expect(at(NOW)).toEqual([]);
  });
  it('an old queuedAt/createdAt alone never expires an unstamped plan', () => {
    const r = hold.computePlanReviewHolds(plan3({ createdAt: '2026-01-01T00:00:00Z' }), {}, { now: NOW + 50 * HOUR, holdMs: 4 * HOUR });
    expect(r.expired).toEqual([]);
    expect(r.needsReview).toEqual(['90-validate']);
    expect(r.held.size).toBe(3);
  });
  it('ignores rows from another cwd', () => {
    const rows = [row('1-a'), row('2-b'), row('3-c', { cwd: '/other' }), validator(['a', 'b', 'c'])];
    const r = hold.computePlanReviewHolds(rows, {}, { now: NOW, holdMs: 4 * HOUR });
    expect(r.held.size).toBe(0);
  });
  it('never holds the reviewer row', () => {
    const rows = [
      row('1-a'), row('2-b'), row('3-c'),
      row('91-plan-review', { agentType: 'plan-reviewer', dependsOn: ['a', 'b', 'c'] }),
      validator(['a', 'b', 'c', '91-plan-review']),
    ];
    const r = hold.computePlanReviewHolds(rows, {}, { now: NOW, holdMs: 4 * HOUR });
    expect(r.held.has('91-plan-review')).toBe(false);
    expect(r.held.size).toBe(3);
  });
});

describe('hold clock', () => {
  const T = NOW + 100 * HOUR;
  const ago = (ms) => new Date(T - ms).toISOString();
  const MIN = 60 * 1000;
  const reviewer = (extra = {}, slug = '91-plan-review-validate') => row(slug, { agentType: 'plan-reviewer', ...extra });
  const review = (ms, round = 1) => ({ round, at: ago(ms) });
  const isExpired = ({ v = {}, rows = [], record, blockedSlugs } = {}) => hold.computePlanReviewHolds(
    [...plan3({ planReviewHeldAt: ago(9 * HOUR), ...v }), ...rows], record ? { validate: record } : {},
    { now: T, holdMs: 4 * HOUR, blockedSlugs },
  ).expired.length > 0;
  const blocked = new Set(['91-plan-review-validate']);

  it.each([
    ['pending reviewer waits its turn', { rows: [reviewer()] }, false],
    ['running, started 1 h ago', { rows: [reviewer({ status: 'running', startedAt: ago(HOUR) })] }, false],
    ['running, started 5 h ago', { rows: [reviewer({ status: 'running', startedAt: ago(5 * HOUR) })] }, true],
    ['running without a startedAt', { rows: [reviewer({ status: 'running' })] }, false],
    ['running with a bad startedAt', { rows: [reviewer({ status: 'running', startedAt: 'nope' })] }, false],
    ['no row, review 1 min old', { record: { reviews: [review(MIN)] } }, false],
    ['no row, review 5 h old', { v: { planReviewHeldAt: undefined }, record: { reviews: [review(5 * HOUR)] } }, true],
    ['the latest review counts, not the first', { record: { reviews: [review(8 * HOUR), review(MIN, 2)] } }, false],
    ['landed review beats its own completed row', { rows: [reviewer({ status: 'completed', finishedAt: ago(5 * HOUR) })], record: { reviews: [review(MIN)] } }, false],
    ['landed review is not extended by its re-queued row', { rows: [reviewer()], record: { reviews: [review(5 * HOUR)] } }, true],
    ['completed row, finished 1 min ago', { rows: [reviewer({ status: 'completed', startedAt: ago(8 * HOUR), finishedAt: ago(MIN) })] }, false],
    ['failed row, finished 5 h ago', { rows: [reviewer({ status: 'failed', finishedAt: ago(5 * HOUR) })] }, true],
    ['failed row with only a startedAt', { rows: [reviewer({ status: 'failed', startedAt: ago(HOUR) })] }, false],
    ['skipped row without timestamps', { rows: [reviewer({ status: 'skipped' })] }, true],
    ['no row, no review, clock 1 min old', { v: { planReviewClockAt: ago(MIN) } }, false],
    ['no row, no review, clock 5 h old', { v: { planReviewClockAt: ago(5 * HOUR) } }, true],
    ['blocked pending, clock 1 min old', { v: { planReviewClockAt: ago(MIN) }, rows: [reviewer()], blockedSlugs: blocked }, false],
    ['blocked pending, clock 5 h old', { v: { planReviewClockAt: ago(5 * HOUR) }, rows: [reviewer()], blockedSlugs: blocked }, true],
    ['blocked pending, blockedSlugs as a Map', { rows: [reviewer()], blockedSlugs: new Map([['91-plan-review-validate', 'why']]) }, true],
    ['round 2 pending, round 1 review 5 h old', { rows: [reviewer({}, '95-plan-review-validate-r2')], record: { reviews: [review(5 * HOUR)] } }, false],
    ['round 2 expected, no row, clock 1 min old', { v: { planReviewClockAt: ago(MIN) }, record: { rereviewRequested: true, reviews: [review(5 * HOUR)] } }, false],
    ['round 2 expected, no row, clock 5 h old', { v: { planReviewClockAt: ago(5 * HOUR) }, record: { rereviewRequested: true, reviews: [review(5 * HOUR)] } }, true],
    ['round 2 expected, review newer than the clock', { v: { planReviewClockAt: ago(5 * HOUR) }, record: { rereviewRequested: true, reviews: [review(MIN)] } }, false],
    ['round 2 expected, no clock, review 5 h old', { record: { rereviewRequested: true, reviews: [review(5 * HOUR)] } }, true],
    ['round 2 expected, no clock, review 1 min old', { record: { rereviewRequested: true, reviews: [review(MIN)] } }, false],
    ['round 2 expected, bad clock, review 5 h old', { v: { planReviewClockAt: 'nope' }, record: { rereviewRequested: true, reviews: [review(5 * HOUR)] } }, true],
    ['round 2 expected, bad clock, review 1 min old', { v: { planReviewClockAt: 'nope' }, record: { rereviewRequested: true, reviews: [review(MIN)] } }, false],
    ['no round 2 expected, re-queued row keeps the clock fresh', { v: { planReviewClockAt: ago(MIN) }, rows: [reviewer()], record: { reviews: [review(5 * HOUR)] } }, true],
    ['highest round wins', { rows: [reviewer({ status: 'running', startedAt: ago(HOUR) }, '95-plan-review-validate-r2'), reviewer({ status: 'completed', finishedAt: ago(8 * HOUR) })] }, false],
    ['a reviewer from another cwd is not ours', { rows: [reviewer({ cwd: '/other' })] }, true],
    ['a reviewer of a longer-named plan is not ours', { rows: [reviewer({}, '91-plan-review-validate-more')] }, true],
  ])('%s', (_n, input, want) => { expect(isExpired(input)).toBe(want); });

  it('two Sessions with the same bare validate slug each use their own reviewer and record', () => {
    const s = (id, n, rev) => [
      row(`${n}1-a${id}`, { sourcePromptId: id }), row(`${n}2-b${id}`, { sourcePromptId: id }), row(`${n}3-c${id}`, { sourcePromptId: id }),
      { ...validator([`a${id}`, `b${id}`, `c${id}`], { sourcePromptId: id, planReviewHeldAt: ago(9 * HOUR) }), slug: `${n}9-validate` },
      reviewer({ sourcePromptId: id, status: 'running', startedAt: ago(rev) }, `${n}8-plan-review-validate`),
    ];
    const rows = [...s('x', 1, HOUR), ...s('y', 2, 5 * HOUR)];
    const run = (list, recs) => hold.computePlanReviewHolds(list, recs, { now: T, holdMs: 4 * HOUR }).expired;
    expect(run(rows, {})).toEqual(['29-validate']);
    expect(run([...rows].reverse(), {})).toEqual(['29-validate']);
    expect(run(rows, { '29-validate': { reviews: [review(MIN)] } })).toEqual([]);
  });
});

describe('reviewerModelFor', () => {
  it('keeps the persona model when it differs from the planner family', () => {
    expect(reviewerModelFor('sonnet', 'opus')).toBe('sonnet');
    expect(reviewerModelFor('opus', 'claude-sonnet-4-5')).toBe('opus');
    expect(reviewerModelFor('haiku', 'opus')).toBe('haiku');
  });
  it('flips to opus when persona is sonnet and planner is sonnet', () => {
    expect(reviewerModelFor('sonnet', 'claude-sonnet-5-5')).toBe('opus');
  });
  it('flips to sonnet for any other same-family collision', () => {
    expect(reviewerModelFor('opus', 'opus')).toBe('sonnet');
    expect(reviewerModelFor('claude-opus-4', 'opus')).toBe('sonnet');
    expect(reviewerModelFor('fable', 'fable')).toBe('sonnet');
  });
});

describe('env helpers', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  it('holdMsFromEnv defaults to 240 minutes', () => {
    vi.stubEnv('SM_PLAN_REVIEW_HOLD_MINUTES', '');
    expect(hold.holdMsFromEnv()).toBe(240 * 60 * 1000);
  });
  it('holdMsFromEnv honours a valid override', () => {
    vi.stubEnv('SM_PLAN_REVIEW_HOLD_MINUTES', '10');
    expect(hold.holdMsFromEnv()).toBe(600000);
  });
  it('holdMsFromEnv falls back on invalid values', () => {
    for (const bad of ['abc', '0', '-5']) {
      vi.stubEnv('SM_PLAN_REVIEW_HOLD_MINUTES', bad);
      expect(hold.holdMsFromEnv()).toBe(240 * 60 * 1000);
    }
  });
  it('planReviewEnabled is false only for SM_PLAN_REVIEW=0', () => {
    vi.stubEnv('SM_PLAN_REVIEW', '0');
    expect(hold.planReviewEnabled()).toBe(false);
    vi.stubEnv('SM_PLAN_REVIEW', '1');
    expect(hold.planReviewEnabled()).toBe(true);
    vi.stubEnv('SM_PLAN_REVIEW', '');
    expect(hold.planReviewEnabled()).toBe(true);
  });
});

describe('plan review harvest helpers', () => {
  it('openMembers leaves out closed members and says when nothing can still start', () => {
    const m = (slug, status) => ({ slug, status });
    expect(hold.openMembers([m('1-a', 'completed'), m('2-b', 'running'), { ...m('3-c', 'failed'), cancelledAt: '2026-01-01T00:00:00Z' }, m('4-d', 'needs_review')]))
      .toEqual({ expected: ['2-b', '4-d'], running: ['2-b'], nothingPending: false });
    expect(hold.openMembers([m('1-a', 'completed'), m('2-b', 'running')]).nothingPending).toBe(true);
    expect(hold.openMembers([])).toEqual({ expected: [], running: [], nothingPending: true });
  });
  it('splitDroppedPrds: a live row decides, landedSlugs answers for the rest', () => {
    const rows = [row('1-a', { status: 'completed', runId: 'r' }), row('2-b', { status: 'completed' }), row('3-c', { cwd: '/other' })];
    const { landed, removed } = hold.splitDroppedPrds(
      ['1-a', '2-b', '3-c', '4-d'].map((prd) => ({ prd })),
      { rows, cwd: '/p', landedSlugs: new Set(['2-b', '3-c']) },
    );
    expect(landed.map((p) => p.prd)).toEqual(['1-a', '3-c']);
    expect(removed.map((p) => p.prd)).toEqual(['2-b', '4-d']);
  });
});
