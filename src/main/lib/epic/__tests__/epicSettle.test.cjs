'use strict';

import { test, expect } from 'vitest';
const { evaluateEpicSettle } = require('../epicSettle.cjs');

const NOW = Date.parse('2026-10-15T12:00:00.000Z');
const at = (min) => new Date(NOW - 3600_000 + min * 60_000).toISOString();
const checkin = (slug, min, extra = {}) => ({ kind: 'response', at: at(min), prdSlug: slug, outcome: 'completed', validation: 'unvalidated', ...extra });
const verdict = (bare, min, v = 'verified', text = '') => ({ kind: 'response', at: at(min), prdSlug: bare, validation: v, text });
const run = (events, jobs = []) => evaluateEpicSettle({ epicId: 'e1', cwd: '/p', events, jobs, now: NOW });

test('not settled while a pending row exists; other epics/cwds ignored', () => {
  expect(run([], [{ slug: '1-a', status: 'pending', epicId: 'e1' }]).settled).toBe(false);
  expect(run([], [{ slug: '1-a', status: 'running', sourcePromptId: 'e1', cwd: '/p' }]).settled).toBe(false);
  expect(run([], [{ slug: '1-a', status: 'pending', epicId: 'e2' }, { slug: '2-b', status: 'pending', epicId: 'e1', cwd: '/other' }]).settled).toBe(true);
});

test('starry-night-2 shape: 15 completed check-ins all later verified -> uncovered empty', () => {
  const events = [];
  for (let i = 1; i <= 15; i++) events.push(checkin(`${i}-thing${i}`, i));
  for (let i = 1; i <= 15; i++) events.push(verdict(`thing${i}`, 30 + i));
  const r = run(events);
  expect(r.uncovered).toEqual([]);
  expect(r.verified).toHaveLength(15);
  expect(r.hasContent).toBe(true);
});

test('uncovered completed PRD is reported with full and bare slug', () => {
  const r = run([checkin('7-foo', 1), checkin('8-bar', 2), verdict('bar', 3)]);
  expect(r.uncovered).toEqual([{ slug: '7-foo', bareSlug: 'foo' }]);
});

test('verdict older than the check-in does not cover it', () => {
  expect(run([verdict('foo', 1), checkin('7-foo', 2)]).uncovered).toHaveLength(1);
});

test('validator check-ins are excluded', () => {
  const r = run([checkin('9-x', 1, { agentType: 'validator' }), checkin('10-validate-plan', 2), checkin('11-validate-y', 3, { agentType: 'dev-lead' })]);
  expect(r.uncovered.map((u) => u.slug)).toEqual(['11-validate-y']);
});

test('plan-review check-ins are excluded; dev-lead and plain check-ins still uncovered', () => {
  const r = run([
    checkin('20-a', 1, { agentType: 'plan-reviewer' }),
    checkin('21-plan-review-validate-x', 2),
    checkin('22-plan-review-z', 3, { agentType: 'plan-reviewer', outcome: 'failed' }),
    checkin('23-build', 4, { agentType: 'dev-lead' }),
    checkin('24-plain', 5),
  ]);
  expect(r.uncovered.map((u) => u.slug)).toEqual(['23-build', '24-plain']);
  expect(r.failed).toEqual([]);
  expect(r.digestKey).toBe(run([checkin('23-build', 4, { agentType: 'dev-lead' }), checkin('24-plain', 5)]).digestKey);
});

test('a plan-review-only window has no content', () => {
  const r = run([checkin('30-plan-review-validate-x', 1), checkin('31-r', 2, { agentType: 'plan-reviewer' })]);
  expect(r.uncovered).toEqual([]);
  expect(r.hasContent).toBe(false);
});

test('report-handler check-ins are excluded by agentType or bare slug; a named other agent is not', () => {
  const plain = checkin('44-report-other-1', 5);
  const named = checkin('45-report-settled-page', 6, { agentType: 'dev-lead' });
  const r = run([
    checkin('40-a', 1, { agentType: 'report-handler' }),
    checkin('41-b', 1, { agentType: 'report-handler', outcome: 'failed' }),
    ...['settled', 'reviewed', 'reply'].flatMap((kind) => [
      checkin(`42-report-${kind}-20261224010203004`, 2),
      checkin(`43-report-${kind}-20261224010203005`, 3, { outcome: 'failed' }),
    ]),
    plain, named,
  ]);
  expect(r.uncovered.map((u) => u.slug)).toEqual(['44-report-other-1', '45-report-settled-page']);
  expect(r.failed).toEqual([]);
  expect(r.digestKey).toBe(run([plain, named]).digestKey);
});

test('report-handler rows never hold back, park in, or change a settle digest', () => {
  const row = (extra) => ({ slug: '50-report-settled-20261224010203004', epicId: 'e1', agentType: 'report-handler', ...extra });
  const rows = [
    { status: 'running' },
    { status: 'pending' },
    { status: 'pending', preflightHold: { nextAt: 'x' } },
    { status: 'needs_review' },
    { status: 'failed', cancelledAt: '2026-10-15T00:00:00.000Z' },
  ];
  for (const extra of rows) {
    for (const agentType of ['report-handler', undefined]) {
      expect(run([], [row({ ...extra, agentType })])).toEqual(run([]));
    }
  }
  expect(run([], [row({ status: 'running', agentType: 'dev-lead' })]).settled).toBe(false);
});

test('a plan row waiting on a report-handler row is not held as another session', () => {
  const r = run([], [
    { slug: '50-report-reply-20261224010203004', status: 'running', epicId: 'e1', agentType: 'report-handler' },
    { slug: '51-build', status: 'pending', epicId: 'e1', dependsOn: ['50-report-reply-20261224010203004'] },
  ]);
  expect(r.settled).toBe(false);
  expect(r.held).toEqual([]);
});

test('failed and needs_review rows are reported; refuted reason parsed', () => {
  const r = run(
    [checkin('3-bad', 1, { outcome: 'failed' }), verdict('foo', 2, 'refuted', 'Validation REFUTED: foo — gate red')],
    [{ slug: '4-stuck', status: 'needs_review', epicId: 'e1' }],
  );
  expect(r.failed).toEqual(['3-bad']);
  expect(r.parked).toEqual(['4-stuck']);
  expect(r.refuted).toEqual([{ slug: 'foo', reason: 'gate red' }]);
});

test('cancelled failed row is reported as cancelled, not failed; ordinary failed stays', () => {
  const r = run(
    [checkin('3-bad', 1, { outcome: 'failed' }), checkin('5-dead', 2, { outcome: 'failed' })],
    [
      { slug: '5-dead', status: 'failed', epicId: 'e1', cancelledAt: '2026-10-19T00:00:00.000Z' },
      { slug: '6-hist', status: 'needs_review', epicId: 'e1', statusHistory: [{ to: 'needs_review', source: 'remote:cancelJob' }] },
      { slug: '4-stuck', status: 'needs_review', epicId: 'e1' },
    ],
  );
  expect(r.cancelled).toEqual(['5-dead', '6-hist']);
  expect(r.failed).toEqual(['3-bad']);
  expect(r.parked).toEqual(['4-stuck']);
  expect(r.hasContent).toBe(true);
  expect(run([], [{ slug: '5-dead', status: 'failed', epicId: 'e1', cancelledAt: 'x' }]).hasContent).toBe(true);
  expect(run([], [{ slug: '5-dead', status: 'failed', epicId: 'e1', cancelledAt: 'x' }]).digestKey).not.toBe(run([]).digestKey);
});

test('needs_review + cancelledAt row is cancelled, not parked; error-only legacy row is cancelled', () => {
  const r = run([], [
    { slug: '7-landed', status: 'needs_review', epicId: 'e1', cancelledAt: '2026-11-01T00:00:00.000Z' },
    { slug: '8-old', status: 'failed', epicId: 'e1', error: 'cancelled via admin API' },
  ]);
  expect(r.cancelled).toEqual(['7-landed', '8-old']);
  expect(r.parked).toEqual([]);
});

test('epicSettle exports only evaluateEpicSettle, isReviewerCheckin and DEFAULT_SETTLE_HORIZON_MS', () => {
  expect(Object.keys(require('../epicSettle.cjs')).sort()).toEqual(['DEFAULT_SETTLE_HORIZON_MS', 'evaluateEpicSettle', 'isReviewerCheckin']);
});

test('digest built from a cancelled settle has the Cancelled section; omitted when empty', () => {
  const { buildSettledDigest } = require('../epicValidationHook.cjs');
  const s = run([], [{ slug: '5-dead', status: 'failed', epicId: 'e1', cancelledAt: '2026-10-19T00:00:00.000Z' }]);
  const d = buildSettledDigest(s, { epicId: 'e1' });
  expect(d).toContain('Cancelled (1) — stopped by scheduler_cancel_job; only scheduler_reset_job revives them:\n- 5-dead');
  expect(buildSettledDigest(run([]), { epicId: 'e1' })).not.toContain('Cancelled');
});

test('window starts after the newest digest event', () => {
  const r = run([checkin('1-old', 1), { kind: 'response', at: at(5), outcome: 'digest', digestKey: 'k' }, checkin('2-new', 6)]);
  expect(r.uncovered.map((u) => u.slug)).toEqual(['2-new']);
  const old = run([{ ...checkin('1-ancient', 0), at: new Date(NOW - 48 * 3600_000).toISOString() }]);
  expect(old.uncovered).toEqual([]);
});

test('digestKey is 16 hex chars and stable under reordering', () => {
  const evs = [checkin('1-a', 1), checkin('2-b', 2), verdict('c', 3), checkin('4-d', 4, { outcome: 'failed' })];
  const a = run(evs).digestKey;
  expect(a).toMatch(/^[0-9a-f]{16}$/);
  expect(run([...evs].reverse()).digestKey).toBe(a);
  expect(run([]).hasContent).toBe(false);
});

test('never throws on bad input', () => {
  expect(() => evaluateEpicSettle({ epicId: 'e1', events: null, jobs: 'x' })).not.toThrow();
});

test('a preflight-held release check and its waiting validator do not block settling; both are listed', () => {
  const hold = { nextAt: '2026-10-15T13:00:00.000Z' };
  const jobs = [
    { slug: '1-done', status: 'completed', epicId: 'e1' },
    { slug: '2-release-check', status: 'pending', epicId: 'e1', preflightHold: hold, heldReason: 'waiting on precondition: app > 0.142.0' },
    { slug: '3-validate-release-check', status: 'pending', epicId: 'e1', dependsOn: ['release-check', 'done', 'missing-dep'] },
  ];
  const r = run([], jobs);
  expect(r.settled).toBe(true);
  expect(r.held).toEqual([
    { slug: '2-release-check', reason: 'waiting on precondition: app > 0.142.0' },
    { slug: '3-validate-release-check', reason: 'waiting on 2-release-check' },
  ]);
  const r2 = run([], jobs.slice(0, 2));
  expect(r2.digestKey).not.toBe(r.digestKey);
});

test('a pending row with no preflightHold does not settle', () => {
  const r = run([], [{ slug: '1-a', status: 'pending', epicId: 'e1' }]);
  expect(r.settled).toBe(false);
  expect(r.held).toEqual([]);
});

test('a dependent of a non-held pending row does not settle', () => {
  const jobs = [
    { slug: '1-held', status: 'pending', epicId: 'e1', preflightHold: { nextAt: 'x' }, heldReason: 'waiting on precondition: x' },
    { slug: '2-plain', status: 'pending', epicId: 'e1' },
    { slug: '3-dep', status: 'pending', epicId: 'e1', dependsOn: ['held', 'plain'] },
    { slug: '4-chain', status: 'pending', epicId: 'e1', dependsOn: ['1-held'] },
    { slug: '5-chain2', status: 'pending', epicId: 'e1', dependsOn: ['chain'] },
  ];
  const r = run([], jobs);
  expect(r.settled).toBe(false);
  expect(r.held.map((h) => h.slug)).toEqual(['1-held', '4-chain', '5-chain2']);
  expect(r.held[2].reason).toBe('waiting on 4-chain');
});

test('a row waiting on another Epic\'s unfinished row is held; cross-cwd rows are not deps', () => {
  const jobs = [
    { slug: '1278-kickoff', status: 'pending', epicId: 'e2', cwd: '/p', preflightHold: { nextAt: 'x' } },
    { slug: '1290-other-running', status: 'running', epicId: 'e2', cwd: '/p' },
    { slug: '1395-handoff', status: 'pending', epicId: 'e1', cwd: '/p', dependsOn: ['1278-kickoff'] },
    { slug: '1396-next', status: 'pending', epicId: 'e1', cwd: '/p', dependsOn: ['other-running', 'handoff'] },
  ];
  const r = run([], jobs);
  expect(r.settled).toBe(true);
  expect(r.held).toEqual([
    { slug: '1395-handoff', reason: 'waiting on 1278-kickoff (another session)' },
    { slug: '1396-next', reason: 'waiting on 1290-other-running (another session)' },
  ]);
  const crossCwd = [{ slug: '9-x', status: 'pending', epicId: 'e2', cwd: '/other' }, { slug: '10-y', status: 'pending', epicId: 'e1', cwd: '/p', dependsOn: ['x'] }];
  expect(run([], crossCwd).settled).toBe(false);
});

test('untried lists pending preflight rows never checked whose dependencies are all finished', () => {
  const jobs = [
    { slug: '1-done', status: 'completed', epicId: 'e1' },
    { slug: '2-skipped', status: 'skipped', epicId: 'e1' },
    { slug: '9-free', status: 'pending', epicId: 'e1', preflight: 'check-b' },
    { slug: '3-ready', status: 'pending', epicId: 'e1', preflight: 'check-a', dependsOn: ['done', '2-skipped', 'missing-dep'] },
    { slug: '4-blocked', status: 'pending', epicId: 'e1', preflight: 'check-a', dependsOn: ['ready'] },
    { slug: '5-held', status: 'pending', epicId: 'e1', preflight: 'check-a', preflightHold: { nextAt: 'x' } },
    { slug: '6-plain', status: 'pending', epicId: 'e1', preflight: '  ' },
    { slug: '7-running', status: 'running', epicId: 'e1', preflight: 'check-a' },
    { slug: '8-other', status: 'pending', epicId: 'e2', preflight: 'check-a' },
    { slug: '10-cross', status: 'pending', epicId: 'e1', preflight: 'check-a', dependsOn: ['other'] },
  ];
  const r = run([], jobs);
  expect(r.untried).toEqual(['3-ready', '9-free']);
  expect(r.settled).toBe(false);
  expect(r.held.map((h) => h.slug)).toEqual(['10-cross', '5-held']);
  expect(run([]).untried).toEqual([]);
});

test('dependency cycles among pending rows are not held', () => {
  const jobs = [
    { slug: '1-a', status: 'pending', epicId: 'e1', dependsOn: ['b'] },
    { slug: '2-b', status: 'pending', epicId: 'e1', dependsOn: ['a'] },
  ];
  expect(run([], jobs).settled).toBe(false);
});

const digest = (min) => ({ kind: 'response', at: at(min), outcome: 'digest', digestKey: 'k' });
const parkedRow = (extra = {}) => ({ slug: '60-stuck', status: 'needs_review', epicId: 'e1', ...extra });
const parkedAt = (min) => ({ at: at(min), from: 'running', to: 'needs_review' });

test.each([
  ['parked after the newest digest', { statusHistory: [parkedAt(5), parkedAt(25)] }, true],
  ['parked before the newest digest', { statusHistory: [parkedAt(15)] }, false],
  ['no readable time', {}, true],
  ['unreadable times', { statusHistory: [{ to: 'needs_review' }], finishedAt: 'x' }, true],
  ['history without the current status falls back to finishedAt', { statusHistory: [{ at: at(25), to: 'running' }], finishedAt: at(15) }, false],
  ['cancelledAt comes before finishedAt', { cancelledAt: at(25), finishedAt: at(15) }, true],
  ['cancelled before the newest digest', { cancelledAt: at(15), finishedAt: at(25) }, false],
])('a stopped row after a digest: %s', (_name, extra, hasContent) => {
  const r = run([digest(10), digest(20)], [parkedRow(extra)]);
  expect(r.hasContent).toBe(hasContent);
  expect([...r.parked, ...r.cancelled]).toEqual(['60-stuck']);
});

test('a digest older than the settle horizon still covers rows parked before it', () => {
  const old = (h) => new Date(NOW - h * 3600_000).toISOString();
  const row = parkedRow({ finishedAt: old(31) });
  expect(run([{ ...digest(0), at: old(30) }], [row]).hasContent).toBe(false);
  expect(run([], [row]).hasContent).toBe(true);
});
