'use strict';

import { test, expect, describe } from 'vitest';
const { computeEpicOutsideState, EPIC_OUTSIDE_STATES } = require('../epicOutsideState.cjs');

const T0 = Date.parse('2026-11-01T12:00:00.000Z');
const at = (min) => new Date(T0 + min * 60_000).toISOString();
const session = (status = 'active') => ({ id: 'e1', status });
const job = (slug, status, extra = {}) => ({ slug, status, epicId: 'e1', finishedAt: at(1), ...extra });
const verdict = (bare, min, v = 'verified', reason = '') => ({
  kind: 'response',
  at: at(min),
  prdSlug: bare,
  outcome: 'completed',
  validation: v,
  text: `Validation ${v.toUpperCase()}: ${bare}${reason ? ` — ${reason}` : ''}`,
});
const run = (over = {}) => computeEpicOutsideState({ session: session(), events: [], jobs: [], needsInput: false, chatBusy: false, ...over });

test('exports the closed state list', () => {
  expect(EPIC_OUTSIDE_STATES).toEqual(['closed', 'awaiting_approval', 'needs_input', 'blocked', 'working', 'in_review', 'verified', 'open']);
});

test('closed', () => {
  expect(run({ session: session('completed'), jobs: [job('1-a', 'failed')] }).state).toBe('closed');
});

test('awaiting_approval', () => {
  expect(run({ session: session('proposed'), needsInput: true }).state).toBe('awaiting_approval');
});

test('needs_input only when chat is not busy', () => {
  expect(run({ needsInput: true, jobs: [job('1-a', 'running')] }).state).toBe('needs_input');
  expect(run({ needsInput: true, chatBusy: true }).state).toBe('working');
});

test('blocked: refuted', () => {
  const r = run({ jobs: [job('1-a', 'completed'), job('2-b', 'failed', { error: 'boom' })], events: [verdict('a', 5, 'refuted', 'missing test')] });
  expect(r.state).toBe('blocked');
  expect(r.blocked).toEqual({ kind: 'refuted', prds: [{ slug: 'a', reason: 'missing test' }] });
  expect(r.refuted).toEqual([{ slug: 'a', reason: 'missing test' }]);
});

test('blocked: failed, with reason cut to 300 chars', () => {
  const r = run({ jobs: [job('1-a', 'failed', { error: 'x'.repeat(500) })] });
  expect(r.state).toBe('blocked');
  expect(r.blocked.kind).toBe('failed');
  expect(r.blocked.prds[0].slug).toBe('a');
  expect(r.blocked.prds[0].reason).toHaveLength(300);
});

test('blocked: needs_review uses reviewNotice reason or summary', () => {
  const r = run({ jobs: [job('1-a', 'needs_review', { reviewNotice: { summary: 'parked' } })] });
  expect(r.blocked).toEqual({ kind: 'needs_review', prds: [{ slug: 'a', reason: 'parked' }] });
  const r2 = run({ jobs: [job('1-a', 'needs_review', { reviewNotice: { reason: 'why', summary: 's' } })] });
  expect(r2.blocked.prds[0].reason).toBe('why');
});

test('blocked: quarantined', () => {
  const r = run({ jobs: [job('1-a', 'quarantined')] });
  expect(r.state).toBe('blocked');
  expect(r.blocked.kind).toBe('quarantined');
});

test('working: chatBusy or pending/running/investigating', () => {
  expect(run({ chatBusy: true }).state).toBe('working');
  for (const s of ['pending', 'running', 'investigating']) expect(run({ jobs: [job('1-a', s)] }).state).toBe('working');
  const r = run({ jobs: [job('1-a', 'investigating'), job('2-b', 'running'), job('3-c', 'pending')] });
  expect(r.prds).toMatchObject({ total: 3, pending: 1, running: 2 });
  expect(r.blocked).toBeNull();
});

test('in_review: a completed job with no verdict', () => {
  const r = run({ jobs: [job('1-a', 'completed'), job('2-b', 'completed')], events: [verdict('b', 5)] });
  expect(r.state).toBe('in_review');
  expect(r.unvalidated).toEqual(['a']);
  expect(r.verified).toEqual(['b']);
});

test('verified: every completed work job has a newer verified verdict', () => {
  const r = run({ jobs: [job('1-a', 'completed'), job('2-validate-plan', 'completed'), job('3-c', 'skipped')], events: [verdict('a', 5)] });
  expect(r.state).toBe('verified');
  expect(r.unvalidated).toEqual([]);
  expect(r.prds).toEqual({ total: 3, pending: 0, running: 0, completed: 2, failed: 0, needsReview: 0, quarantined: 0, skipped: 1, cancelled: 0 });
});

test('open: no jobs at all, and only-validator jobs', () => {
  expect(run().state).toBe('open');
  expect(run({ jobs: [job('2-validate-plan', 'completed')] }).state).toBe('open');
});

test('refuted then verified: newest verdict wins, no longer blocked', () => {
  const r = run({ jobs: [job('1-a', 'completed')], events: [verdict('a', 5, 'refuted', 'bad'), verdict('a', 9)] });
  expect(r.verified).toEqual(['a']);
  expect(r.refuted).toEqual([]);
  expect(r.state).toBe('verified');
});

test('a cancelled failed row does not block', () => {
  const rows = [
    job('1-a', 'failed', { cancelledAt: at(2), error: 'cancelled' }),
    job('2-b', 'needs_review', { statusHistory: [{ to: 'needs_review', source: 'remote:cancelJob' }] }),
    job('3-c', 'completed'),
  ];
  const r = run({ jobs: rows, events: [verdict('c', 5)] });
  expect(r.blocked).toBeNull();
  expect(r.state).toBe('verified');
});

test('a cancelled failed row (cancelledAt) counts as cancelled, not failed', () => {
  const r = run({ jobs: [job('1-a', 'failed', { cancelledAt: at(2), error: 'cancelled' }), job('2-b', 'completed'), job('3-c', 'completed')], events: [verdict('b', 5), verdict('c', 5)] });
  expect(r.state).toBe('verified');
  expect(r.blocked).toBeNull();
  expect(r.prds).toMatchObject({ total: 3, completed: 2, failed: 0, needsReview: 0, cancelled: 1 });
});

test('a cancelled row known only by statusHistory remote:cancelJob counts as cancelled', () => {
  const r = run({ jobs: [job('1-a', 'failed', { statusHistory: [{ to: 'failed', source: 'remote:cancelJob' }] }), job('2-b', 'completed')], events: [verdict('b', 5)] });
  expect(r.state).toBe('verified');
  expect(r.blocked).toBeNull();
  expect(r.prds).toMatchObject({ total: 2, completed: 1, failed: 0, cancelled: 1 });
  const r2 = run({ jobs: [job('1-a', 'needs_review', { statusHistory: [{ to: 'needs_review', source: 'remote:cancelJob' }] }), job('2-b', 'completed')], events: [verdict('b', 5)] });
  expect(r2.state).toBe('verified');
  expect(r2.prds).toMatchObject({ total: 2, needsReview: 0, cancelled: 1 });
});

test('an error-only legacy cancelled row counts as cancelled, not failed, and does not block', () => {
  const r = run({ jobs: [job('1-a', 'failed', { error: 'cancelled via admin API' }), job('2-b', 'completed')], events: [verdict('b', 5)] });
  expect(r.state).toBe('verified');
  expect(r.blocked).toBeNull();
  expect(r.prds).toMatchObject({ total: 2, completed: 1, failed: 0, cancelled: 1 });
});

test('a real failed row still blocks and counts as failed', () => {
  const r = run({ jobs: [job('1-a', 'failed', { error: 'boom' }), job('2-b', 'completed')], events: [verdict('b', 5)] });
  expect(r.state).toBe('blocked');
  expect(r.blocked.kind).toBe('failed');
  expect(r.prds).toMatchObject({ failed: 1, cancelled: 0 });
});

test('a validator job with no verdict is not unvalidated', () => {
  const r = run({ jobs: [job('1-a', 'completed'), job('2-validate-plan', 'completed')], events: [verdict('a', 5)] });
  expect(r.unvalidated).toEqual([]);
});

test('a job re-run after its verdict is unvalidated again', () => {
  const r = run({ jobs: [job('1-a', 'completed', { finishedAt: at(10) })], events: [verdict('a', 5)] });
  expect(r.unvalidated).toEqual(['a']);
  expect(r.state).toBe('in_review');
});

test('only jobs for this Epic count (epicId or sourcePromptId)', () => {
  const r = run({ jobs: [job('1-a', 'failed', { epicId: 'e2' }), { slug: '2-b', status: 'completed', sourcePromptId: 'e1' }] });
  expect(r.prds.total).toBe(1);
  expect(r.state).toBe('in_review');
});

test('malformed inputs never throw; inputs are not mutated', () => {
  expect(() => computeEpicOutsideState()).not.toThrow();
  expect(() => computeEpicOutsideState({ session: null, events: 'x', jobs: [null, 5, {}], needsInput: 'yes' })).not.toThrow();
  expect(computeEpicOutsideState({ events: [null, { kind: 'response', prdSlug: 7 }], jobs: {} }).state).toBe('open');
  const events = Object.freeze([Object.freeze(verdict('a', 5))]);
  const jobs = Object.freeze([Object.freeze(job('1-a', 'completed'))]);
  expect(computeEpicOutsideState({ session: Object.freeze(session()), events, jobs }).state).toBe('verified');
});

// --- Finished PRDs known from check-in events once their queue rows are gone ---
const { knownPrdSlugs } = require('../epicOutsideState.cjs');
const checkin = (slug, min, outcome = 'completed', extra = {}) => ({
  kind: 'response',
  at: at(min),
  prdSlug: slug,
  outcome,
  validation: 'unvalidated',
  text: `PRD ${slug} ${outcome}`,
  ...extra,
});

test('no live rows: 22 checked-in PRDs each verified after its check-in → verified', () => {
  const events = [];
  for (let i = 1; i <= 22; i++) events.push(checkin(`${i}-work-${i}`, i, 'completed', { agentType: 'dev-lead' }));
  for (let i = 1; i <= 22; i++) events.push(verdict(`work-${i}`, 30));
  events.push(checkin('23-validate-plan', 31, 'completed', { agentType: 'validator' }));
  events.push(checkin('24-validate-plan-b', 32, 'completed'));
  const r = run({ events });
  expect(r.state).toBe('verified');
  expect(r.unvalidated).toEqual([]);
  expect(r.prds).toEqual({ total: 24, pending: 0, running: 0, completed: 24, failed: 0, needsReview: 0, quarantined: 0, skipped: 0, cancelled: 0 });
});

test('a check-in with no verdict and no row is unvalidated → in_review', () => {
  const r = run({ events: [checkin('1-a', 1)] });
  expect(r.state).toBe('in_review');
  expect(r.unvalidated).toEqual(['a']);
  expect(r.prds.total).toBe(1);
});

test('a verdict older than the newest completed check-in leaves the PRD unvalidated', () => {
  const r = run({ events: [checkin('1-a', 1), verdict('a', 2), checkin('1-a', 5)] });
  expect(r.unvalidated).toEqual(['a']);
  expect(r.state).toBe('in_review');
});

test('a live row wins over an older check-in', () => {
  const r = run({ jobs: [job('1-a', 'running')], events: [checkin('1-a', 1, 'failed')] });
  expect(r.state).toBe('working');
  expect(r.blocked).toBeNull();
  expect(r.prds).toMatchObject({ total: 1, running: 1, failed: 0 });
});

test('a failed check-in with no row blocks', () => {
  const r = run({ events: [checkin('1-a', 1), verdict('a', 2), checkin('2-b', 3, 'failed')] });
  expect(r.state).toBe('blocked');
  expect(r.blocked.kind).toBe('failed');
  expect(r.blocked.prds.map((p) => p.slug)).toEqual(['b']);
  expect(r.prds).toMatchObject({ total: 2, completed: 1, failed: 1 });
});

test('a needs_review check-in with no row blocks', () => {
  const r = run({ events: [checkin('1-a', 1, 'needs_review')] });
  expect(r.blocked).toMatchObject({ kind: 'needs_review', prds: [{ slug: 'a' }] });
});

test('a failed check-in does not block when its live row is cancelled', () => {
  const r = run({ jobs: [job('1-a', 'failed', { cancelledAt: at(2) })], events: [checkin('1-a', 1, 'failed')] });
  expect(r.blocked).toBeNull();
});

test('a completed re-run after a failed check-in clears it', () => {
  const r = run({ events: [checkin('1-a', 1, 'failed'), checkin('1-a', 5), verdict('a', 6)] });
  expect(r.blocked).toBeNull();
  expect(r.state).toBe('verified');
  expect(r.prds).toMatchObject({ total: 1, completed: 1, failed: 0 });
});

test('an unknown status counts only in total', () => {
  const r = run({ events: [checkin('1-a', 1, 'weird')] });
  expect(r.prds).toEqual({ total: 1, pending: 0, running: 0, completed: 0, failed: 0, needsReview: 0, quarantined: 0, skipped: 0, cancelled: 0 });
  expect(r.state).toBe('open');
});

test('knownPrdSlugs: union of rows and check-ins, full slugs, sorted, no repeats', () => {
  const slugs = knownPrdSlugs({
    session: session(),
    jobs: [job('2-b', 'running'), job('9-x', 'completed', { epicId: 'other' })],
    events: [checkin('1-a', 1), checkin('1-a', 2), checkin('2-b', 1, 'failed'), verdict('c', 3), checkin('3-validate-plan', 4)],
  });
  expect(slugs).toEqual(['1-a', '2-b', '3-validate-plan']);
  expect(knownPrdSlugs()).toEqual([]);
});

test('refuted reason: taken from the event reason field when it is a string', () => {
  const e = { ...verdict('a', 5, 'refuted', 'text reason'), reason: 'field reason — with a dash' };
  const r = run({ jobs: [job('1-a', 'completed')], events: [e] });
  expect(r.refuted).toEqual([{ slug: 'a', reason: 'field reason — with a dash' }]);
});

test('refuted reason: falls back to the text split when the event has no reason string', () => {
  const r = run({ jobs: [job('1-a', 'completed')], events: [{ ...verdict('a', 5, 'refuted', 'from text'), reason: 42 }] });
  expect(r.refuted).toEqual([{ slug: 'a', reason: 'from text' }]);
  const r2 = run({ jobs: [job('1-a', 'completed')], events: [verdict('a', 5, 'refuted', 'only text')] });
  expect(r2.refuted).toEqual([{ slug: 'a', reason: 'only text' }]);
});

// --- Repaired and later-verified work stops blocking ---
const link = (slug, fixes = [], dependsOn = []) => ({ slug, fixes, dependsOn });
const FIX_LINKS = [link('1-a'), link('2-fix-a', ['1-a'])];
const refutedA = [checkin('1-a', 1), verdict('a', 2, 'refuted', 'bad')];

test('a refuted PRD with a verified repair stops blocking, and is still listed with repairedBy', () => {
  const r = run({ links: FIX_LINKS, events: [...refutedA, checkin('2-fix-a', 3), verdict('fix-a', 4)] });
  expect(r.blocked).toBeNull();
  expect(r.state).toBe('verified');
  expect(r.phase).toBe('idle');
  expect(r.refuted).toEqual([{ slug: 'a', reason: 'bad', repairedBy: ['fix-a'] }]);
  expect(r.verified).toEqual(['fix-a']);
});

test('only the unrepaired refuted PRD blocks, with exactly slug and reason', () => {
  const r = run({
    links: FIX_LINKS,
    events: [...refutedA, checkin('2-fix-a', 3), verdict('fix-a', 4), checkin('3-c', 5), verdict('c', 6, 'refuted', 'worse')],
  });
  expect(r.blocked).toEqual({ kind: 'refuted', prds: [{ slug: 'c', reason: 'worse' }] });
  expect(r.phase).toBe('rescheduling');
  expect(r.refuted).toEqual([{ slug: 'a', reason: 'bad', repairedBy: ['fix-a'] }, { slug: 'c', reason: 'worse' }]);
});

test.each([
  ['no repair', {}],
  ['an unvalidated repair', { events: [checkin('2-fix-a', 3)] }],
  ['a refuted repair', { events: [checkin('2-fix-a', 3), verdict('fix-a', 4, 'refuted', 'no')] }],
  ['a repair older than the verdict', { events: [checkin('2-fix-a', 1), verdict('fix-a', 4)] }],
  ['a repair that is running again', { events: [checkin('2-fix-a', 3), verdict('fix-a', 4)], jobs: [job('2-fix-a', 'running')] }],
  ['a verified repair but no links', { events: [checkin('2-fix-a', 3), verdict('fix-a', 4)], links: undefined }],
])('a refuted PRD still blocks with %s', (_name, { events = [], ...over }) => {
  const r = run({ links: FIX_LINKS, ...over, events: [...refutedA, ...events] });
  expect(r.state).toBe('blocked');
  expect(r.blocked.kind).toBe('refuted');
  expect(r.blocked.prds).toContainEqual({ slug: 'a', reason: 'bad' });
  expect(r.refuted).toContainEqual({ slug: 'a', reason: 'bad' });
});

test('a repair known only by its completed row counts from finishedAt', () => {
  const r = run({ links: FIX_LINKS, jobs: [job('2-fix-a', 'completed', { finishedAt: at(3) })], events: [...refutedA, verdict('fix-a', 4)] });
  expect(r.state).toBe('verified');
});

test('a refuted repair that was itself repaired clears the first PRD', () => {
  const r = run({
    links: [...FIX_LINKS, link('3-fix-2', ['2-fix-a'])],
    events: [...refutedA, checkin('2-fix-a', 3), verdict('fix-a', 4, 'refuted', 'no'), checkin('3-fix-2', 5), verdict('fix-2', 6)],
  });
  expect(r.state).toBe('verified');
  expect(r.refuted.map((p) => p.repairedBy)).toEqual([['fix-a'], ['fix-2']]);
});

test('real shape (a): a validator refuted under its own slug, its dependency repaired', () => {
  const links = [
    link('1-x-post-close-composer'),
    link('2-validate-x-post-live-publish', [], ['1-x-post-close-composer']),
    link('3-x-post-capture-id', ['1-x-post-close-composer']),
  ];
  const r = run({
    links,
    events: [
      checkin('1-x-post-close-composer', 1), verdict('x-post-close-composer', 2),
      checkin('2-validate-x-post-live-publish', 3, 'completed', { agentType: 'validator' }),
      verdict('validate-x-post-live-publish', 4, 'refuted', 'live check'),
      checkin('3-x-post-capture-id', 5), verdict('x-post-capture-id', 6),
    ],
  });
  expect(r.state).toBe('verified');
  expect(r.refuted).toEqual([{ slug: 'validate-x-post-live-publish', reason: 'live check', repairedBy: ['x-post-capture-id'] }]);
});

describe('real shape (b): a made-up label, repaired through the validator that gave it', () => {
  const V = 'validate-football-match3d-first-live';
  const links = [link(`1-${V}`), link('2-fix-one', [`1-${V}`]), link('3-fix-two', [`1-${V}`])];
  const label = verdict('football-match3d-live', 2, 'refuted', 'not live');
  const rest = [checkin('2-fix-one', 3), checkin('3-fix-two', 4), verdict('fix-one', 5)];

  test.each([
    ['the event field', { ...label, validator: `1-${V}` }, {}],
    ['the refutedBy fallback', label, { refutedBy: { 'football-match3d-live': V } }],
  ])('validator from %s', (_name, ev, over) => {
    const both = run({ links, ...over, events: [ev, ...rest, verdict('fix-two', 6)] });
    expect(both.state).toBe('verified');
    expect(both.refuted[0].repairedBy).toEqual(['fix-one', 'fix-two']);
    const one = run({ links, ...over, events: [ev, ...rest] });
    expect(one.state).toBe('blocked');
    expect(one.blocked).toEqual({ kind: 'refuted', prds: [{ slug: 'football-match3d-live', reason: 'not live' }] });
  });

  test('the event field wins over refutedBy', () => {
    const events = [{ ...label, validator: 'validate-other' }, ...rest, verdict('fix-two', 6)];
    expect(run({ links, events, refutedBy: { 'football-match3d-live': V } }).state).toBe('blocked');
  });
});

test.each(['needs_review', 'failed'])('real shape (c): a row-less %s check-in, refuted, then verified', (outcome) => {
  const slug = 'blog-video-repress-three-slots';
  const events = [checkin(`1-${slug}`, 1, outcome), verdict(slug, 2, 'refuted', 'x'), verdict(slug, 3)];
  const r = run({ events });
  expect(r.state).toBe('verified');
  expect(r.phase).toBe('idle');
  expect(r.unvalidated).toEqual([]);
  expect(r.prds).toMatchObject({ total: 1, completed: 1, failed: 0, needsReview: 0 });
  // A queue row in that status still blocks; so does a verdict older than the check-in.
  expect(run({ events, jobs: [job(`1-${slug}`, outcome)] }).blocked.kind).toBe(outcome);
  expect(run({ events: [verdict(slug, 1), checkin(`1-${slug}`, 2, outcome)] }).blocked.kind).toBe(outcome);
});

test.each(['needs_review', 'failed'])('a row-less %s PRD with a verified repair counts as completed', (outcome) => {
  const events = [checkin('1-a', 1, outcome), checkin('2-fix-a', 3), verdict('fix-a', 4)];
  const r = run({ links: FIX_LINKS, events });
  expect(r.state).toBe('verified');
  expect(r.phase).toBe('idle');
  expect(r.unvalidated).toEqual([]);
  expect(r.prds).toMatchObject({ total: 2, completed: 2, failed: 0, needsReview: 0 });
  expect(run({ links: FIX_LINKS, events: events.slice(0, 2) }).blocked.kind).toBe(outcome);
  expect(run({ links: FIX_LINKS, events, jobs: [job('1-a', outcome)] }).blocked.kind).toBe(outcome);
});

test('a repair that stopped but was verified afterwards counts as a passed repair', () => {
  const r = run({ links: FIX_LINKS, events: [...refutedA, checkin('2-fix-a', 3, 'needs_review'), verdict('fix-a', 4)] });
  expect(r.state).toBe('verified');
});

test('malformed links and refutedBy never throw', () => {
  for (const bad of [null, 'x', 5, [null, {}, { slug: 3 }]]) {
    expect(run({ links: bad, refutedBy: bad, events: refutedA }).state).toBe('blocked');
  }
});

describe.each(['needs_review', 'failed'])('a second repair that stopped at %s and has no row', (outcome) => {
  const links = [...FIX_LINKS, { slug: '3-fix-b', fixes: ['1-a'], dependsOn: [] }, { slug: '4-fix-c', fixes: ['3-fix-b'], dependsOn: [] }];
  const events = [...refutedA, checkin('2-fix-a', 3), verdict('fix-a', 4), checkin('3-fix-b', 5, outcome)];
  const itemA = (evs) => run({ links, events: evs }).refuted.find((p) => p.slug === 'a');

  test('holds the refuted PRD back', () => {
    expect(itemA(events)).not.toHaveProperty('repairedBy');
    // A verdict older than the stop does not help.
    expect(itemA([...events, verdict('fix-b', 4)])).not.toHaveProperty('repairedBy');
  });

  test('passes once verified, or once its own repair is verified', () => {
    expect(itemA([...events, verdict('fix-b', 6)]).repairedBy).toEqual(['fix-a', 'fix-b']);
    const repaired = [...events, checkin('4-fix-c', 6), verdict('fix-c', 7)];
    expect(itemA(repaired).repairedBy).toEqual(['fix-a', 'fix-b']);
    expect(run({ links, events: repaired }).state).toBe('verified');
    expect(itemA(repaired.slice(0, -1))).not.toHaveProperty('repairedBy');
  });

  test('is ignored when it stopped before the refuted verdict', () => {
    const early = [checkin('3-fix-b', 0, outcome), ...refutedA, checkin('2-fix-a', 3), verdict('fix-a', 4)];
    expect(itemA(early).repairedBy).toEqual(['fix-a']);
  });
});

describe('review jobs are not work', () => {
  // [slug, agentType]: named by agentType, or by the slug alone.
  const REVIEW_JOBS = [
    ['8-any', 'validator'], ['8-validate-x', undefined],
    ['8-any', 'plan-reviewer'], ['8-plan-review-validate-x', undefined],
    ['8-any', 'report-handler'], ['8-report-settled-1', undefined], ['8-report-reviewed-1', undefined], ['8-report-reply-1', undefined],
  ];
  const work = [checkin('1-a', 1), verdict('a', 2)];
  const extra = (agentType) => (agentType ? { agentType } : {});

  test.each(REVIEW_JOBS)('completed %s (%s) is never unvalidated', (slug, agentType) => {
    for (const over of [{ events: [checkin(slug, 3, 'completed', extra(agentType))] }, { jobs: [job(slug, 'completed', extra(agentType))] }]) {
      const only = run(over);
      expect(only.unvalidated).toEqual([]);
      expect(only.state).toBe('open');
      expect(run({ ...over, events: [...work, ...(over.events ?? [])] }).state).toBe('verified');
    }
  });

  test.each(REVIEW_JOBS.flatMap((j) => [[...j, 'failed'], [...j, 'needs_review']]))('stopped %s (%s) at %s', (slug, agentType, outcome) => {
    const isValidator = agentType === 'validator' || slug.includes('validate-') && !slug.includes('plan-review-');
    const r = run({ events: [...work, checkin(slug, 3, outcome, extra(agentType))] });
    expect(r.state).toBe(isValidator ? 'blocked' : 'verified');
    expect(r.phase).toBe(isValidator ? 'rescheduling' : 'idle');
    expect(run({ events: work, jobs: [job(slug, outcome, extra(agentType))] }).blocked.kind).toBe(outcome);
  });
});

test('a hold notice without a row does not keep the phase running; with a pending row it does', () => {
  const events = [checkin('1-a', 1), verdict('a', 2), checkin('2-held', 3, undefined, { outcome: undefined, notice: 'preflight-hold' })];
  expect(run({ events })).toMatchObject({ state: 'verified', phase: 'idle', prds: { total: 2 } });
  expect(run({ events, jobs: [job('2-held', 'pending')] })).toMatchObject({ state: 'working', phase: 'running' });
});
