/**
 * epicValidationHook.test.cjs — the Epic settle runner (one sweep validator or
 * one plan digest per settled Epic), the SM_EPIC_VALIDATION_DISABLE kill-switch,
 * wiring through notifyOriginatingTab, and absence of the retired per-PRD
 * VALIDATION REQUEST functions.
 *
 * Run: timeout 300 npx vitest run src/main/__tests__/epicValidationHook.test.cjs
 */

'use strict';

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const {
  __resetSettleForTests,
  buildSettledDigest,
  runEpicSettle,
  scheduleEpicSettle,
} = require('../lib/epic/epicValidationHook.cjs');
const { notifyOriginatingTab, readValidatorGateMs, armSettleAfterValidatorBudgetKill, sendEpicReport, remote } = require('../scheduler.cjs');
const prdCreate = require('../lib/prd/prdCreate.cjs');
const schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
const chatReportStore = require('../lib/epic/chatReportStore.cjs');
const heldSchedulerTurns = require('../lib/scheduler/heldSchedulerTurns.cjs');
const { enqueueExternalPrompt } = require('../chatRunner.cjs');
const { activeIndexPath } = require('../lib/epic/epicMint.cjs');
const os = require('node:os');
const { gateTimeoutMs } = require('../lib/scheduler/definitionOfDone.cjs');

const EPIC = 'epic-986';
const SLUG = '986-example-prd';
const PRD_PATH = '/abs/path/to/session-manager-operations/scheduler/epics/epic-986/prds-archived/986-example-prd.md';

beforeEach(() => {
  delete process.env.SM_EPIC_VALIDATION_DISABLE;
});

afterEach(() => {
  delete process.env.SM_EPIC_VALIDATION_DISABLE;
});

// ─── wiring through notifyOriginatingTab ────────────────────────────────────

test('notifyOriginatingTab: a routed check-in stamps validation:unvalidated and arms the settle runner once with the Epic id', async () => {
  const sendPrompt = vi.fn();
  const appendResponseEvent = vi.fn(async () => true);
  const scheduleSettle = vi.fn();
  const parsePrdRaw = vi.fn(async () => ({ sourcePromptId: EPIC, path: PRD_PATH }));
  const loadSessions = vi.fn(async () => ({ tabs: [] }));

  await notifyOriginatingTab(
    { slug: SLUG, status: 'completed', cwd: '/some/cwd' },
    { parsePrdRaw, loadSessions, sendPrompt, appendResponseEvent, scheduleSettle },
  );

  expect(appendResponseEvent).toHaveBeenCalledWith(
    '/some/cwd', EPIC, expect.stringContaining(SLUG),
    expect.objectContaining({ prdSlug: SLUG, outcome: 'completed', validation: 'unvalidated' }),
  );
  expect(scheduleSettle).toHaveBeenCalledTimes(1);
  expect(scheduleSettle).toHaveBeenCalledWith({ cwd: '/some/cwd', epicId: EPIC });
  // The check-in routed into the Epic chain — no tab-prompt fallback fires.
  expect(sendPrompt).not.toHaveBeenCalled();
});

test('notifyOriginatingTab: a REFUSED append (unknown/completed Epic) never fires the validation hook', async () => {
  const sendPrompt = vi.fn();
  const appendResponseEvent = vi.fn(async () => false);
  const scheduleSettle = vi.fn();
  const parsePrdRaw = vi.fn(async () => ({ sourcePromptId: EPIC, sourceTabId: 'tab-x' }));
  const loadSessions = vi.fn(async () => ({ tabs: [] }));

  await notifyOriginatingTab(
    { slug: SLUG, status: 'completed', cwd: '/some/cwd' },
    { parsePrdRaw, loadSessions, sendPrompt, appendResponseEvent, scheduleSettle },
  );

  expect(scheduleSettle).not.toHaveBeenCalled();
});

test('notifyOriginatingTab: a validation hook that throws never blocks the notification path', async () => {
  const sendPrompt = vi.fn();
  const appendResponseEvent = vi.fn(async () => true);
  const scheduleSettle = vi.fn(() => { throw new Error('boom'); });
  const parsePrdRaw = vi.fn(async () => ({ sourcePromptId: EPIC, path: PRD_PATH }));
  const loadSessions = vi.fn(async () => ({ tabs: [] }));

  await expect(
    notifyOriginatingTab(
      { slug: SLUG, status: 'failed', cwd: '/some/cwd' },
      { parsePrdRaw, loadSessions, sendPrompt, appendResponseEvent, scheduleSettle },
    ),
  ).resolves.not.toThrow();
});


// ─── settle runner ──────────────────────────────────────────────────────────

const NOW = Date.parse('2026-10-15T12:00:00Z');
const at = (min) => new Date(NOW - (60 - min) * 60000).toISOString();

function checkin(slug, min, extra = {}) {
  return {
    id: `c-${slug}`, kind: 'response', at: at(min), text: `PRD ${slug} finished: completed.`,
    prdSlug: slug, outcome: 'completed', validation: 'unvalidated', agentType: 'dev-lead', ...extra,
  };
}
function verdict(slug, v, min, text = '') {
  return { id: `v-${slug}`, kind: 'response', at: at(min), text, prdSlug: slug, validation: v };
}
function settleIndex(events, status = 'active') {
  return { sessions: { [EPIC]: { id: EPIC, status } }, events: { [EPIC]: events } };
}
function settleDeps(events, over = {}) {
  return {
    readActiveIndex: vi.fn(() => settleIndex(events)),
    loadJobs: vi.fn(async () => []),
    loadHistory: vi.fn(async () => []),
    createPrd: vi.fn(async () => ({ ok: true })),
    resolveBaseSha: vi.fn(async () => 'base123'),
    sendPrompt: vi.fn(),
    appendResponseEvent: vi.fn(async () => true),
    now: () => NOW,
    log: { error: vi.fn() },
    ...over,
  };
}

beforeEach(() => { __resetSettleForTests(); });
afterEach(() => { vi.useRealTimers(); delete process.env.SM_EPIC_SETTLE_SECONDS; });

test('buildSettledDigest: sections with counts, empty ones omitted, record folder, no re-verify', () => {
  const text = buildSettledDigest(
    { verified: ['a', 'b'], refuted: [{ slug: 'c', reason: 'no test' }], failed: ['d'], parked: ['e'], uncovered: [{ slug: 'f', bareSlug: 'f' }] },
    { epicId: EPIC, notValidatedReason: 'because' },
  );
  expect(text.startsWith('PLAN SETTLED')).toBe(true);
  expect(text).toContain('Verified (2)');
  expect(text).toContain('REFUTED (1)');
  expect(text).toContain('- c — no test');
  expect(text).toContain('Failed (1)');
  expect(text).toContain('Parked (needs_review) (1)');
  expect(text).toContain('Not validated (1) — because');
  expect(text).toContain(`session-manager-operations/reviews/validation/${EPIC}/`);
  expect(text).toMatch(/not re-verify VERIFIED/i);
  const sparse = buildSettledDigest({ verified: ['a'] }, { epicId: EPIC });
  expect(sparse).not.toContain('REFUTED');
  expect(sparse).not.toContain('Failed');
  expect(sparse).not.toContain('Parked');
  expect(sparse).not.toContain('Not validated');
});

test('runEpicSettle: 15 verified check-ins produce one digest and zero sweeps', async () => {
  const events = [];
  for (let i = 0; i < 15; i++) {
    const slug = `${100 + i}-prd-${i}`;
    events.push(checkin(slug, i), verdict(slug, 'verified', i + 1));
  }
  const deps = settleDeps(events);
  const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
  expect(res.action).toBe('digest-sent');
  expect(deps.createPrd).not.toHaveBeenCalled();
  expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
  expect(deps.sendPrompt.mock.calls[0][1]).toContain('Verified (15)');
  expect(deps.sendPrompt.mock.calls[0][2]).toEqual({ origin: 'scheduler', heldKind: 'settle-digest' });
  expect(deps.appendResponseEvent).toHaveBeenCalledWith(
    '/c', EPIC, 'Plan digest sent: 15 verified, 0 refuted, 0 not validated',
    expect.objectContaining({ outcome: 'digest', digestKey: expect.any(String) }),
  );
});

test('runEpicSettle: an unchecked PRD produces one createPrd call and zero prompts', async () => {
  const deps = settleDeps([checkin('200-unchecked', 1)], {
    loadHistory: vi.fn(async () => [{ slug: '200-unchecked', cwd: '/c', epicId: EPIC, landedCommit: 'abc', finishedAt: at(1) }]),
  });
  const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
  expect(res).toEqual({ action: 'sweep-queued', slug: expect.stringMatching(/^validate-sweep-/), carried: 0 });
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
  const input = deps.createPrd.mock.calls[0][0];
  expect(input.agentType).toBe('validator');
  expect(input.dependsOn).toEqual(['unchecked']);
  expect(input.implementationNotes).toContain('Base: base123');
  expect(deps.resolveBaseSha).toHaveBeenCalledWith('/c', 'abc');
  expect(deps.sendPrompt).not.toHaveBeenCalled();
  expect(deps.appendResponseEvent).not.toHaveBeenCalled();
});

test('runEpicSettle: second run with an unchanged digestKey sends nothing', async () => {
  const events = [checkin('300-a', 1), verdict('300-a', 'verified', 2)];
  const first = settleDeps(events);
  await runEpicSettle({ cwd: '/c', epicId: EPIC }, first);
  const meta = first.appendResponseEvent.mock.calls[0][3];
  const second = settleDeps([...events, { id: 'd', kind: 'response', at: at(0), text: 'x', ...meta }]);
  const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, second);
  expect(res).toEqual({ action: 'none', reason: 'already-digested' });
  expect(second.sendPrompt).not.toHaveBeenCalled();
  expect(second.createPrd).not.toHaveBeenCalled();
});

test('runEpicSettle: gates — kill-switch, inactive Epic, unsettled, no content', async () => {
  const events = [checkin('400-a', 1), verdict('400-a', 'verified', 2)];
  process.env.SM_EPIC_VALIDATION_DISABLE = '1';
  const d1 = settleDeps(events);
  expect((await runEpicSettle({ cwd: '/c', epicId: EPIC }, d1)).action).toBe('none');
  expect(d1.readActiveIndex).not.toHaveBeenCalled();
  delete process.env.SM_EPIC_VALIDATION_DISABLE;

  const d2 = settleDeps(events, { readActiveIndex: vi.fn(() => settleIndex(events, 'completed')) });
  expect((await runEpicSettle({ cwd: '/c', epicId: EPIC }, d2)).reason).toBe('epic-not-active');

  const d3 = settleDeps(events, { loadJobs: vi.fn(async () => [{ slug: '401-x', epicId: EPIC, cwd: '/c', status: 'running' }]) });
  expect((await runEpicSettle({ cwd: '/c', epicId: EPIC }, d3)).reason).toBe('not-settled');

  const d4 = settleDeps([]);
  expect((await runEpicSettle({ cwd: '/c', epicId: EPIC }, d4)).reason).toBe('no-content');
  for (const d of [d1, d2, d3, d4]) {
    expect(d.sendPrompt).not.toHaveBeenCalled();
    expect(d.createPrd).not.toHaveBeenCalled();
  }
});

test('runEpicSettle: createPrd ok:false or throwing falls back to ONE digest with the slugs under Not validated', async () => {
  for (const createPrd of [vi.fn(async () => ({ ok: false, error: 'nope' })), vi.fn(async () => { throw new Error('boom'); })]) {
    const deps = settleDeps([checkin('500-a', 1)], { createPrd });
    const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
    expect(res.action).toBe('digest-sent');
    expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
    const text = deps.sendPrompt.mock.calls[0][1];
    expect(text).toContain('Not validated (1)');
    expect(text).toContain('500-a');
    expect(text).toContain('the validator could not be queued: ');
    expect(deps.appendResponseEvent).toHaveBeenCalledWith(
      '/c', EPIC, expect.stringContaining('1 not validated'), expect.objectContaining({ outcome: 'digest' }),
    );
  }
});

test('runEpicSettle: slugs already in a sweep validator dependsOn are dropped; all swept → digest, partial → sweep of the rest', async () => {
  const sweepRow = { slug: '600-validate-sweep-202610150000', epicId: EPIC, cwd: '/c', status: 'completed', dependsOn: ['600-a'] };
  const all = settleDeps([checkin('600-a', 1)], { loadHistory: vi.fn(async () => [sweepRow]) });
  const r1 = await runEpicSettle({ cwd: '/c', epicId: EPIC }, all);
  expect(r1.action).toBe('digest-sent');
  expect(all.createPrd).not.toHaveBeenCalled();
  expect(all.sendPrompt.mock.calls[0][1]).toContain('a sweep validator already ran');

  const part = settleDeps([checkin('600-a', 1), checkin('601-b', 2)], { loadJobs: vi.fn(async () => [sweepRow]) });
  const r2 = await runEpicSettle({ cwd: '/c', epicId: EPIC }, part);
  expect(r2.action).toBe('sweep-queued');
  expect(part.createPrd.mock.calls[0][0].dependsOn).toEqual(['b']);
  expect(part.sendPrompt).not.toHaveBeenCalled();
});

test('scheduleEpicSettle: debounces, resets on a new call, timers unref, no double start', async () => {
  vi.useFakeTimers();
  let release;
  const run = vi.fn(() => new Promise((r) => { release = r; }));
  scheduleEpicSettle({ cwd: '/c', epicId: EPIC }, run, { delayMs: 1000 });
  await vi.advanceTimersByTimeAsync(600);
  scheduleEpicSettle({ cwd: '/c', epicId: EPIC }, run, { delayMs: 1000 });
  await vi.advanceTimersByTimeAsync(600);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith({ cwd: '/c', epicId: EPIC });

  // run still in flight: a new schedule fires but must not start a second run
  scheduleEpicSettle({ cwd: '/c', epicId: EPIC }, run, { delayMs: 10 });
  await vi.advanceTimersByTimeAsync(50);
  expect(run).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(0);

  // separate keys do not share a timer
  const other = vi.fn(async () => {});
  scheduleEpicSettle({ cwd: '/c', epicId: 'epic-other' }, other, { delayMs: 5 });
  await vi.advanceTimersByTimeAsync(10);
  expect(other).toHaveBeenCalledTimes(1);
});

test('scheduleEpicSettle: default delay is SM_EPIC_SETTLE_SECONDS or 120s; timer is unref\'d', async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => {});
  scheduleEpicSettle({ cwd: '/d', epicId: EPIC }, run);
  await vi.advanceTimersByTimeAsync(119000);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1500);
  expect(run).toHaveBeenCalledTimes(1);

  process.env.SM_EPIC_SETTLE_SECONDS = '5';
  const run2 = vi.fn(async () => {});
  scheduleEpicSettle({ cwd: '/d', epicId: 'e2' }, run2);
  await vi.advanceTimersByTimeAsync(5100);
  expect(run2).toHaveBeenCalledTimes(1);

  process.env.SM_EPIC_SETTLE_SECONDS = 'abc';
  const run3 = vi.fn(async () => {});
  scheduleEpicSettle({ cwd: '/d', epicId: 'e3' }, run3);
  await vi.advanceTimersByTimeAsync(5100);
  expect(run3).not.toHaveBeenCalled();

  const spy = vi.spyOn(globalThis, 'setTimeout');
  scheduleEpicSettle({ cwd: '/d', epicId: 'e4' }, run3, { delayMs: 1 });
  const t = spy.mock.results[0].value;
  expect(typeof t === 'object' ? typeof t.unref : 'function').toBe('function');
  spy.mockRestore();
});

test('the retired per-PRD validation prompt functions are gone from scheduler.cjs and epicValidationHook.cjs', () => {
  const files = [
    path.join(__dirname, '..', 'scheduler.cjs'),
    path.join(__dirname, '..', 'lib', 'epic', 'epicValidationHook.cjs'),
  ];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    expect(src).not.toContain('maybeEnqueueValidationPrompt');
    expect(src).not.toContain('buildValidationPrompt');
  }
});


// ─── gate-sized sweeps ──────────────────────────────────────────────────────

const sec = (n) => n * 1000;
const gateMap = (o) => new Map(Object.entries(o).map(([k, v]) => [k, sec(v)]));

test('readValidatorGateMs: reads a real Epic dir (archived PRD) and sizes it with gateTimeoutMs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-gate-ms-'));
  try {
    const dir = path.join(root, 'session-manager-operations', 'scheduler', 'epics', 'e1', 'prds-archived');
    fs.mkdirSync(dir, { recursive: true });
    const text = '# Gate\n\n```gate\ntimeout 600 npx vitest run a.test.cjs\n```\n';
    fs.writeFileSync(path.join(dir, '5-has-gate.md'), text);
    const m = await readValidatorGateMs(root, 'e1', ['5-has-gate', 'absent']);
    expect(m.get('5-has-gate')).toBe(gateTimeoutMs(text));
    expect(m.get('5-has-gate')).toBeGreaterThan(0);
    expect(m.has('absent')).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runEpicSettle: incident replay — gates 1800/900/2850 s give one sweep with a budget >= 107.5 min', async () => {
  const readGateMs = vi.fn(async () => gateMap({ '700-a': 1800, '701-b': 900, '702-c': 2850 }));
  const deps = settleDeps([checkin('700-a', 1), checkin('701-b', 2), checkin('702-c', 3)], {
    readGateMs, jobBudget: { factor: 3, ceilingMs: 180 * 60000 },
  });
  const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
  expect(res).toEqual({ action: 'sweep-queued', slug: expect.any(String), carried: 0 });
  expect(readGateMs).toHaveBeenCalledWith('/c', EPIC, ['700-a', '701-b', '702-c']);
  const input = deps.createPrd.mock.calls[0][0];
  expect(input.dependsOn).toEqual(['a', 'b', 'c']);
  expect(input.estimateMinutes * 3).toBeGreaterThanOrEqual(107.5);
});

test('runEpicSettle: a readGateMs that throws or rejects still queues the sweep, logs, counts unknown gates', async () => {
  for (const readGateMs of [vi.fn(() => { throw new Error('sync'); }), vi.fn(async () => { throw new Error('async'); })]) {
    const deps = settleDeps([checkin('710-a', 1)], { readGateMs, jobBudget: { factor: 1, ceilingMs: 180 * 60000 } });
    const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
    expect(res.action).toBe('sweep-queued');
    expect(deps.log.error).toHaveBeenCalled();
    expect(deps.createPrd.mock.calls[0][0].estimateMinutes).toBe(20); // 5 min unknown + 15 overhead, factor 1
  }
});

test('runEpicSettle: split over consecutive settles — sweep, remainder sweep, then one digest', async () => {
  const readGateMs = async () => gateMap({ '800-a': 7200, '801-b': 7200, '802-c': 1800 });
  const jobBudget = { factor: 3, ceilingMs: 180 * 60000 };
  const base = [checkin('800-a', 1), checkin('801-b', 2), checkin('802-c', 3)];

  const d1 = settleDeps(base, { readGateMs, jobBudget });
  const r1 = await runEpicSettle({ cwd: '/c', epicId: EPIC }, d1);
  expect(r1).toEqual({ action: 'sweep-queued', slug: expect.any(String), carried: 1 });
  const first = d1.createPrd.mock.calls[0][0];
  expect(first.dependsOn).toEqual(['a', 'c']);

  const sweepRow = { slug: `803-${first.slug}`, epicId: EPIC, cwd: '/c', status: 'completed', dependsOn: first.dependsOn };
  const afterFirst = [...base, verdict('800-a', 'verified', 10), verdict('802-c', 'verified', 11)];
  const d2 = settleDeps(afterFirst, { readGateMs, jobBudget, loadHistory: vi.fn(async () => [sweepRow]) });
  const r2 = await runEpicSettle({ cwd: '/c', epicId: EPIC }, d2);
  expect(r2).toEqual({ action: 'sweep-queued', slug: expect.any(String), carried: 0 });
  expect(d2.createPrd.mock.calls[0][0].dependsOn).toEqual(['b']);

  const sweep2 = { ...sweepRow, slug: `804-${d2.createPrd.mock.calls[0][0].slug}x`, dependsOn: ['b'] };
  const afterSecond = [...afterFirst, verdict('801-b', 'verified', 20)];
  const d3 = settleDeps(afterSecond, { readGateMs, jobBudget, loadHistory: vi.fn(async () => [sweepRow, sweep2]) });
  const r3 = await runEpicSettle({ cwd: '/c', epicId: EPIC }, d3);
  expect(r3.action).toBe('digest-sent');
  expect(d3.createPrd).not.toHaveBeenCalled();
  expect(d3.sendPrompt).toHaveBeenCalledTimes(1);
  expect(d3.sendPrompt.mock.calls[0][1]).toContain('Verified (3)');
});


// ─── budget-killed validator arms the settle ────────────────────────────────

const parkedRow = (slug, over = {}) => ({
  slug, status: 'needs_review', verifierVerdict: 'budget_exceeded', agentType: 'validator',
  epicId: EPIC, cwd: '/c', ...over,
});

test('armSettleAfterValidatorBudgetKill: arms only for a budget-killed validator with cwd + Epic', () => {
  const scheduleSettle = vi.fn();
  expect(armSettleAfterValidatorBudgetKill(parkedRow('900-v'), { scheduleSettle })).toBe(true);
  expect(scheduleSettle).toHaveBeenCalledTimes(1);
  expect(scheduleSettle).toHaveBeenCalledWith({ cwd: '/c', epicId: EPIC });
  expect(armSettleAfterValidatorBudgetKill({ ...parkedRow('x'), epicId: undefined, sourcePromptId: 'e2' }, { scheduleSettle })).toBe(true);
  expect(scheduleSettle).toHaveBeenLastCalledWith({ cwd: '/c', epicId: 'e2' });
  scheduleSettle.mockClear();
  for (const j of [
    parkedRow('a', { agentType: 'dev-lead' }),
    parkedRow('b', { verifierVerdict: 'uncommitted_changes' }),
    parkedRow('c', { cwd: undefined }),
    parkedRow('d', { epicId: undefined }),
    null,
  ]) expect(armSettleAfterValidatorBudgetKill(j, { scheduleSettle })).toBe(false);
  expect(scheduleSettle).not.toHaveBeenCalled();
  expect(armSettleAfterValidatorBudgetKill(parkedRow('e'), { scheduleSettle: () => { throw new Error('boom'); } })).toBe(false);
});

test('runEpicSettle: a parked sweep with a carried PRD queues a sweep for only that PRD', async () => {
  const readGateMs = async () => gateMap({ '800-a': 7200, '801-b': 7200, '802-c': 1800 });
  const jobBudget = { factor: 3, ceilingMs: 180 * 60000 };
  const events = [checkin('800-a', 1), checkin('801-b', 2), checkin('802-c', 3)];
  const parked = parkedRow('803-validate-sweep-x', { dependsOn: ['a', 'c'] });
  const deps = settleDeps(events, { readGateMs, jobBudget, loadJobs: vi.fn(async () => [parked]) });
  const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
  expect(res.action).toBe('sweep-queued');
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
  expect(deps.createPrd.mock.calls[0][0].dependsOn).toEqual(['b']);
});

test('runEpicSettle: a parked sweep with nothing carried sends one digest listing it under Parked', async () => {
  const events = [checkin('800-a', 1), checkin('801-b', 2)];
  const parked = parkedRow('803-validate-sweep-x', { dependsOn: ['a', 'b'] });
  const deps = settleDeps(events, { loadJobs: vi.fn(async () => [parked]) });
  const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
  expect(res.action).toBe('digest-sent');
  expect(deps.createPrd).not.toHaveBeenCalled();
  expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
  const text = deps.sendPrompt.mock.calls[0][1];
  expect(text).toContain('Parked (needs_review)');
  expect(text).toContain('803-validate-sweep-x');
  expect(text).toContain('Not validated (2)');
  expect(text).toContain('a');
  expect(text).toContain('b');
});

test('runEpicSettle: a parked planner validator gets one sized sweep, then a digest — not a third run', async () => {
  const events = [checkin('800-a', 1), checkin('801-b', 2)];
  const planner = parkedRow('804-validate-foo', { dependsOn: ['800-a', '801-b'] });
  const d1 = settleDeps(events, { loadJobs: vi.fn(async () => [planner]) });
  const r1 = await runEpicSettle({ cwd: '/c', epicId: EPIC }, d1);
  expect(r1.action).toBe('sweep-queued');
  expect(d1.createPrd).toHaveBeenCalledTimes(1);
  const input = d1.createPrd.mock.calls[0][0];
  expect(input.dependsOn).toEqual(['a', 'b']);
  expect(input.estimateMinutes).toBeGreaterThan(0);

  const sweep = parkedRow(`805-${input.slug}`, { dependsOn: input.dependsOn });
  const d2 = settleDeps(events, { loadJobs: vi.fn(async () => [planner, sweep]) });
  const r2 = await runEpicSettle({ cwd: '/c', epicId: EPIC }, d2);
  expect(r2.action).toBe('digest-sent');
  expect(d2.createPrd).not.toHaveBeenCalled();
  expect(d2.sendPrompt).toHaveBeenCalledTimes(1);
});


// ─── macro builds stay quiet ────────────────────────────────────────────────

test('runEpicSettle: a macro row (job or history macroId) is never a sweep candidate', async () => {
  const deps = settleDeps([checkin('900-m', 1), checkin('901-o', 2)], {
    loadJobs: vi.fn(async () => [{ slug: '900-m', epicId: EPIC, cwd: '/c', status: 'completed', macroId: 'demo-video' }]),
    loadHistory: vi.fn(async () => [{ slug: '901-o', cwd: '/c', epicId: EPIC, landedCommit: 'abc', finishedAt: at(2) }]),
  });
  const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
  expect(res.action).toBe('sweep-queued');
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
  expect(deps.createPrd.mock.calls[0][0].dependsOn).toEqual(['o']);
  expect(deps.sendPrompt).not.toHaveBeenCalled();
});

test('runEpicSettle: every Epic row carries a macroId → none/macro-build, no sweep and no digest', async () => {
  const deps = settleDeps([checkin('910-m', 1), checkin('911-n', 2)], {
    loadJobs: vi.fn(async () => [{ slug: '910-m', epicId: EPIC, cwd: '/c', status: 'completed', macroId: 'demo-video' }]),
    loadHistory: vi.fn(async () => [{ slug: '911-n', cwd: '/c', sourcePromptId: EPIC, finishedAt: at(2), macroId: 'demo-video' }]),
  });
  const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
  expect(res).toEqual({ action: 'none', reason: 'macro-build' });
  expect(deps.createPrd).not.toHaveBeenCalled();
  expect(deps.sendPrompt).not.toHaveBeenCalled();
  expect(deps.appendResponseEvent).not.toHaveBeenCalled();
});

test('runEpicSettle: one macro row + one ordinary uncovered row still sweeps the ordinary row only', async () => {
  const deps = settleDeps([checkin('920-m', 1), checkin('921-o', 2)], {
    loadHistory: vi.fn(async () => [
      { slug: '920-m', cwd: '/c', epicId: EPIC, finishedAt: at(1), macroId: 'x' },
      { slug: '921-o', cwd: '/c', epicId: EPIC, finishedAt: at(2) },
    ]),
  });
  const res = await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
  expect(res.action).toBe('sweep-queued');
  expect(deps.createPrd.mock.calls[0][0].dependsOn).toEqual(['o']);
});

// ─── settle checks preconditions that dispatch never got to ─────────────────

describe('runEpicSettle with untried preflight rows', () => {
  const EVENTS = [
    checkin('600-a', 1), verdict('600-a', 'verified', 2),
    checkin('601-b', 1), verdict('601-b', 'verified', 2),
  ];
  // The 2026-12-24 incident: three unmet preconditions still waiting for a
  // job slot, and two validators waiting on them.
  const mkRows = () => [
    ...['610-live-a', '611-live-b', '612-live-c'].map((slug) => ({ slug, epicId: EPIC, cwd: '/c', status: 'pending', preflight: 'node check.js' })),
    { slug: '613-validate-ab', epicId: EPIC, cwd: '/c', status: 'pending', dependsOn: ['live-a', 'live-b'] },
    { slug: '614-validate-c', epicId: EPIC, cwd: '/c', status: 'pending', dependsOn: ['live-c'] },
  ];
  const mk = (verdictOf, over = {}) => {
    const rows = mkRows();
    const active = { now: 0, max: 0 };
    const checkPreflight = vi.fn(async (row) => {
      active.max = Math.max(active.max, ++active.now);
      await Promise.resolve();
      active.now--;
      if (verdictOf(row.slug) === 'pass') return 'pass';
      const stored = rows.find((r) => r.slug === row.slug);
      stored.preflightHold = { attempts: 1, nextAt: at(70) };
      stored.heldReason = 'waiting on precondition: node check.js exited 1';
      return 'held';
    });
    const deps = settleDeps(EVENTS, {
      loadJobs: vi.fn(async () => rows.map((r) => ({ ...r }))), readVerdictFiles: async () => [], checkPreflight, ...over,
    });
    return { deps, checkPreflight, active };
  };

  test('all red: checks in order, one at a time, then one digest listing all five rows as held', async () => {
    const { deps, checkPreflight, active } = mk(() => 'held');
    expect(await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps)).toEqual({ action: 'digest-sent' });
    expect(checkPreflight.mock.calls.map(([r]) => r.slug)).toEqual(['610-live-a', '611-live-b', '612-live-c']);
    expect(active.max).toBe(1);
    expect(deps.loadJobs).toHaveBeenCalledTimes(2);
    expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
    const text = deps.sendPrompt.mock.calls[0][1];
    expect(text).toContain('Verified (2)');
    expect(text).toContain('5 PRD(s) are held');
    for (const r of mkRows()) expect(text).toContain(`- ${r.slug}`);
  });

  test('one green: not-settled, nothing sent, no second round of checks', async () => {
    const { deps, checkPreflight } = mk((slug) => (slug === '611-live-b' ? 'pass' : 'held'));
    expect(await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps)).toEqual({ action: 'none', reason: 'not-settled' });
    expect(checkPreflight).toHaveBeenCalledTimes(3);
    expect(deps.loadJobs).toHaveBeenCalledTimes(2);
    expect(deps.sendPrompt).not.toHaveBeenCalled();
  });

  test('a throwing check: preflight-error, logged, never an exception', async () => {
    const { deps } = mk(() => 'held', { checkPreflight: vi.fn(async () => { throw new Error('boom'); }) });
    expect(await runEpicSettle({ cwd: '/c', epicId: EPIC }, deps)).toEqual({ action: 'none', reason: 'preflight-error', error: 'boom' });
    expect(deps.log.error).toHaveBeenCalled();
    expect(deps.sendPrompt).not.toHaveBeenCalled();
  });

  test('a digest recorded while the checks ran is not sent again', async () => {
    const events = [...EVENTS];
    const first = mk(() => 'held', { readActiveIndex: () => settleIndex([...events]) });
    const check = first.deps.checkPreflight;
    first.deps.checkPreflight = async (row) => {
      if (events.length === EVENTS.length) events.push({ id: 'd', kind: 'response', at: at(5), outcome: 'digest', digestKey: 'k', text: 'x' });
      return check(row);
    };
    expect((await runEpicSettle({ cwd: '/c', epicId: EPIC }, first.deps)).action).toBe('none');
    expect(first.deps.sendPrompt).not.toHaveBeenCalled();
  });
});

// ─── a closed session is judged too ─────────────────────────────────────────

describe('runEpicSettle on a closed session', () => {
  const CLOSED_MIN = 30; // events before this minute are older than the close
  const run = (deps) => runEpicSettle({ cwd: '/c', epicId: EPIC }, deps);
  const digestEvent = (min, digestKey = 'old') => ({ id: 'd', kind: 'response', at: at(min), text: 'x', outcome: 'digest', digestKey });
  const row = (slug, status, over = {}) => ({ slug, epicId: EPIC, cwd: '/c', status, ...over });
  const finding = (prd, min, severity = 'Minor') => ({
    prd, at: min == null ? null : at(min), findings: [{ severity, text: `finding of ${prd}`, file: 'a.cjs' }],
  });

  /** A closed session whose archive and queue live in `store`; reopenSession makes it active. */
  function closedDeps(events, { jobs = [], verdictFiles = [], ...over } = {}) {
    const store = { events: [...events], open: false };
    const calls = [];
    const deps = settleDeps([], {
      readActiveIndex: vi.fn(() => (store.open ? settleIndex(store.events) : { sessions: {}, events: {} })),
      readClosedSession: vi.fn(() => (store.open ? null : {
        session: { id: EPIC, status: 'completed', completedAt: at(CLOSED_MIN) }, events: store.events, archivedAt: at(CLOSED_MIN),
      })),
      loadJobs: vi.fn(async () => jobs),
      readVerdictFiles: vi.fn(() => verdictFiles),
      reopenSession: vi.fn(async () => { calls.push('reopen'); store.open = true; return { ok: true }; }),
      onClosedClean: vi.fn(async () => { calls.push('clean'); }),
      onReopenFailed: vi.fn(async () => {}),
      sendPrompt: vi.fn(async () => { calls.push('digest'); }),
      appendResponseEvent: vi.fn(async (_cwd, _id, text, meta) => {
        calls.push('event');
        store.events.push({ id: `e${store.events.length}`, kind: 'response', at: new Date(NOW).toISOString(), text, ...meta });
        return true;
      }),
      ...over,
    });
    return { deps, store, calls };
  }

  const expectClean = (deps, res) => {
    expect(res).toEqual({ action: 'closed-clean' });
    expect(deps.reopenSession).not.toHaveBeenCalled();
    expect(deps.sendPrompt).not.toHaveBeenCalled();
    expect(deps.onClosedClean).toHaveBeenCalledTimes(1);
  };
  const expectReopened = (deps, res, reason) => {
    expect(res).toEqual({ action: 'digest-sent' });
    expect(deps.reopenSession).toHaveBeenCalledTimes(1);
    expect(deps.reopenSession).toHaveBeenCalledWith({ cwd: '/c', epicId: EPIC, reason });
    expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
    expect(deps.onClosedClean).not.toHaveBeenCalled();
  };

  test('clean: onClosedClean first, then the mark on the archive, no digest; a second run does nothing', async () => {
    const { deps, calls } = closedDeps([checkin('12-x', 40), verdict('12-x', 'verified', 45)]);
    expectClean(deps, await run(deps));
    expect(deps.readClosedSession).toHaveBeenCalledWith('/c', EPIC);
    expect(calls).toEqual(['clean', 'event']);
    expect(deps.onClosedClean).toHaveBeenCalledWith({
      cwd: '/c', epicId: EPIC, settle: expect.objectContaining({ verified: ['x'] }), waitsLeft: false,
    });
    expect(deps.appendResponseEvent).toHaveBeenCalledWith(
      '/c', EPIC, expect.any(String), { outcome: 'digest', digestKey: expect.any(String), allowArchived: true },
    );
    expect((await run(deps)).action).toBe('none');
    expect(calls).toEqual(['clean', 'event']);
  });

  test('clean with a held row left says waitsLeft', async () => {
    const { deps } = closedDeps([checkin('12-x', 40), verdict('12-x', 'verified', 45)], {
      jobs: [row('13-wait', 'pending', { preflightHold: { attempts: 1 } })],
    });
    expectClean(deps, await run(deps));
    expect(deps.onClosedClean.mock.calls[0][0].waitsLeft).toBe(true);
  });

  test('a throwing onClosedClean writes no mark, so the next settle calls it again', async () => {
    const onClosedClean = vi.fn(async () => {}).mockRejectedValueOnce(new Error('busy'));
    const { deps } = closedDeps([checkin('12-x', 40), verdict('12-x', 'verified', 45)], { onClosedClean });
    expect((await run(deps)).action).toBe('none');
    expect(deps.appendResponseEvent).not.toHaveBeenCalled();
    expect(await run(deps)).toEqual({ action: 'closed-clean' });
    expect(onClosedClean).toHaveBeenCalledTimes(2);
  });

  test('an old parked row, refutation, expiry and finding stay closed after a passing check', async () => {
    const { deps, calls } = closedDeps([
      verdict('9-old', 'refuted', 10, 'PRD 9-old: refuted — no test'),
      checkin('8-old', 11, { outcome: 'failed' }),
      checkin('12-x', 40), verdict('12-x', 'verified', 45),
    ], {
      jobs: [
        row('10-parked', 'needs_review', { finishedAt: at(12) }),
        row('11-wait', 'pending', { preflightHold: { attempts: 1 }, waitExpiredAt: at(13) }),
      ],
      verdictFiles: [finding('old', 14, 'Critical')],
    });
    expectClean(deps, await run(deps));
    expect(calls).toEqual(['clean', 'event']);
  });

  test('a digest newer than the close moves the floor', async () => {
    const { deps, calls } = closedDeps([digestEvent(42), checkin('12-x', 43), verdict('12-x', 'verified', 45)], {
      jobs: [row('10-parked', 'needs_review', { finishedAt: at(41) })],
    });
    expectClean(deps, await run(deps));
    expect(calls).toEqual(['clean', 'event']);
  });

  test('a cancelled-only change is recorded without reopening', async () => {
    const { deps } = closedDeps([checkin('14-c', 40, { outcome: 'failed' })], {
      jobs: [row('14-c', 'failed', { cancelledAt: at(40), verifierVerdict: 'cancelled', finishedAt: at(40) })],
    });
    const res = await run(deps);
    expectClean(deps, res);
    expect(deps.onClosedClean.mock.calls[0][0].settle.cancelled).toEqual(['14-c']);
  });

  test.each([
    ['refuted', [checkin('12-x', 40), verdict('12-x', 'refuted', 45, 'PRD 12-x: refuted — no test')], {}, 'check 12-x failed: no test'],
    ['failed', [checkin('12-x', 40, { outcome: 'failed' })], {}, 'PRD 12-x failed'],
    ['parked', [], { jobs: [row('12-x', 'needs_review', { finishedAt: at(40) })] }, 'PRD 12-x stopped and needs review'],
    ['parked with no readable time', [], { jobs: [row('12-x', 'needs_review')] }, 'PRD 12-x stopped and needs review'],
    ['expired wait only', [], { jobs: [row('12-x', 'pending', { preflightHold: { attempts: 9 }, waitExpiredAt: at(40) })] },
      'PRD 12-x waited too long for its precondition'],
    ['minor finding', [checkin('12-x', 40), verdict('12-x', 'verified', 45)], { verdictFiles: [finding('x', 45)] },
      'check x found a problem: finding of x'],
  ])('bad (%s): reopened once, then the normal digest', async (_name, events, over, reason) => {
    const { deps, calls } = closedDeps(events, over);
    expectReopened(deps, await run(deps), reason);
    expect(calls).toEqual(['reopen', 'digest', 'event']);
    expect(deps.sendPrompt.mock.calls[0][1]).toContain('PLAN SETTLED');
    expect(deps.appendResponseEvent.mock.calls[0][3]).toEqual({ outcome: 'digest', digestKey: expect.any(String) });
  });

  // A row as stopExpiredWait (scheduler.cjs) leaves it: one stop gives all its rows the same time, and none keeps preflightHold.
  const stopped = (slug, error, over = {}, min = 40) => row(slug, 'failed', {
    error, cancelledAt: at(min), waitExpiredAt: at(min), finishedAt: at(min),
    statusHistory: [{ from: 'pending', to: 'failed', at: at(min), reason: error, source: 'scheduler:wait-expired' }],
    ...over,
  });
  const waited = (slug, over, min) => stopped(slug, 'waited until the last date', { preflight: 'test -e a', ...over }, min);
  const behind = (slug, dep, over) => stopped(slug, 'stopped because it depends on another PRD', { dependsOn: [dep], ...over });
  const waitedText = (slug) => `PRD ${slug} waited too long for its precondition`;
  const behindText = (slug, root) => `PRD ${slug} stopped because it was behind ${root}, which waited too long`;

  test.each([
    ['a direct wait', [waited('20-wait')], waitedText('20-wait')],
    ['a direct wait with a finished dependency', [row('19-done', 'completed'), waited('20-wait', { dependsOn: ['done'] })], waitedText('20-wait')],
    ['a direct wait after an older wait of its dependency', [waited('19-old', {}, 10), waited('20-wait', { dependsOn: ['19-old'] })], waitedText('20-wait')],
    ['a dependent listed before the job that waited', [behind('21-next', 'wait'), waited('20-wait')], waitedText('20-wait')],
    ['a dependent of a job in another session', [behind('21-next', '20-wait'), waited('20-wait', { epicId: 'epic-other' })], behindText('21-next', '20-wait')],
    ['a dependent two steps behind, through another session',
      [behind('22-last', '21-next'), behind('21-next', 'wait', { epicId: 'epic-other' }), waited('20-wait', { epicId: 'epic-other' })],
      behindText('22-last', '20-wait')],
    ['a dependent with its own preflight',
      [behind('21-next', '20-wait', { preflight: 'test -e b' }), waited('20-wait', { epicId: 'epic-other' })], behindText('21-next', '20-wait')],
    ['a dependent whose other dependency is finished',
      [row('19-done', 'completed'), behind('21-next', '19-done', { dependsOn: ['19-done', '20-wait'] }), waited('20-wait', { epicId: 'epic-other' })],
      behindText('21-next', '20-wait')],
    ['a dependent of a job with no row', [behind('21-next', '20-wait')], waitedText('21-next')],
    ['a dependent of a same-named job in another project', [behind('21-next', '20-wait'), waited('20-wait', { cwd: '/other' })], waitedText('21-next')],
    ['a dependency cycle', [behind('21-next', '22-last'), behind('22-last', '21-next')], waitedText('21-next')],
  ])('expired wait, %s: the reopen reason names the job that waited', async (_name, jobs, reason) => {
    const { deps, calls } = closedDeps([], { jobs });
    expectReopened(deps, await run(deps), reason);
    expect(deps.reopenSession.mock.calls[0][0].reason).toBe(reason);
    expect(calls).toEqual(['reopen', 'digest', 'event']);
  });

  test('a finding with no readable time is new and is named in the digest', async () => {
    const { deps } = closedDeps([digestEvent(20), checkin('12-x', 40), verdict('12-x', 'verified', 45)], {
      verdictFiles: [finding('x', null)],
    });
    expectReopened(deps, await run(deps), 'check x found a problem: finding of x');
    expect(deps.sendPrompt.mock.calls[0][1]).toContain('finding of x');
  });

  test('a second refutation of the same PRD reopens although the digest key is the same', async () => {
    const refuted = (min) => [checkin('12-x', min), verdict('12-x', 'refuted', min + 1, 'x — no test')];
    const first = closedDeps(refuted(40));
    await run(first.deps);
    const { digestKey } = first.deps.appendResponseEvent.mock.calls[0][3];
    const { deps } = closedDeps([...refuted(10), digestEvent(20, digestKey), ...refuted(40)]);
    expectReopened(deps, await run(deps), 'check 12-x failed: no test');
    expect(deps.appendResponseEvent.mock.calls[0][3].digestKey).toBe(digestKey);
  });

  test('uncovered work gets one sweep validator without reopening', async () => {
    const { deps } = closedDeps([checkin('12-x', 40)]);
    expect((await run(deps)).action).toBe('sweep-queued');
    expect(deps.createPrd).toHaveBeenCalledTimes(1);
    for (const f of ['reopenSession', 'onClosedClean', 'sendPrompt', 'appendResponseEvent']) expect(deps[f]).not.toHaveBeenCalled();
  });

  test('uncovered work no sweep can take reopens the session', async () => {
    const swept = closedDeps([checkin('12-x', 40)], {
      jobs: [row('15-validate-sweep-202610150000', 'completed', { dependsOn: ['x'] })],
    });
    expectReopened(swept.deps, await run(swept.deps), 'PRD 12-x was not checked: a sweep validator already ran and did not check them');
    expect(swept.deps.createPrd).not.toHaveBeenCalled();

    const refused = closedDeps([checkin('12-x', 40)], { createPrd: vi.fn(async () => ({ ok: false, error: 'nope' })) });
    expectReopened(refused.deps, await run(refused.deps), 'PRD 12-x was not checked: the validator could not be queued: nope');
    expect(refused.deps.createPrd).toHaveBeenCalledTimes(1);
    expect(refused.deps.sendPrompt.mock.calls[0][1]).toContain('Not validated (1)');
  });

  test.each([
    ['ok:false', async () => ({ ok: false, message: 'no transcript' })],
    ['a throw', async () => { throw new Error('no transcript'); }],
  ])('a reopen that fails (%s) is reported and recorded without a mark, then tried again', async (_name, reopen) => {
    const { deps } = closedDeps([checkin('12-x', 40), verdict('12-x', 'refuted', 45, 'x — no test')], { reopenSession: vi.fn(reopen) });
    expect(await run(deps)).toEqual({
      action: 'reopen-failed', error: 'check 12-x failed: no test. It could not be reopened (no transcript)',
    });
    expect(deps.onReopenFailed).toHaveBeenCalledWith({
      cwd: '/c', epicId: EPIC, reason: 'check 12-x failed: no test', digest: expect.stringContaining('REFUTED (1)'),
    });
    expect(deps.appendResponseEvent).toHaveBeenCalledWith(
      '/c', EPIC, expect.stringContaining('check 12-x failed: no test'), { allowArchived: true },
    );
    expect(deps.sendPrompt).not.toHaveBeenCalled();
    await run(deps);
    expect(deps.reopenSession).toHaveBeenCalledTimes(2);
    // The same failure again adds no second event.
    expect(deps.appendResponseEvent).toHaveBeenCalledTimes(1);
  });
});

// ─── digest routing: a cold chat's digest goes to a fresh session ───────────

describe('runEpicSettle with sendEpicReport', () => {
  const HANDLER = '70-report-settled-x';
  let home; let prevHome; let cwd; let createPrd;
  beforeEach(() => {
    prevHome = process.env.SM_SCHEDULER_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-route-'));
    process.env.SM_SCHEDULER_HOME = path.join(home, 'scheduler');
    fs.mkdirSync(process.env.SM_SCHEDULER_HOME);
    cwd = path.join(home, 'project');
    const index = activeIndexPath(cwd);
    fs.mkdirSync(path.dirname(index), { recursive: true });
    fs.writeFileSync(index, JSON.stringify({ sessions: { [EPIC]: { id: EPIC, status: 'active', claudeSessionId: 'claude-1' } }, events: {} }));
    createPrd = vi.spyOn(prdCreate, 'createPrd').mockResolvedValue({ ok: true, filename: `${HANDLER}.md` });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
    else process.env.SM_SCHEDULER_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const settleWith = async ({ cold = true, events = [checkin('1-a', 1), verdict('1-a', 'verified', 2)], ...over } = {}) => {
    const { answer = async () => ({ disposition: 'sent' }), appendResponseEvent, jobs, ...reportDeps } = over;
    const send = vi.fn(answer);
    const readCacheState = vi.fn(() => ({ cold }));
    const deps = settleDeps(events, {
      readVerdictFiles: async () => [],
      ...(jobs ? { loadJobs: async () => jobs } : {}),
      sendPrompt: (epicId, prompt, extra, { onStored, needsChat } = {}) => sendEpicReport(
        { cwd, epicId, kind: 'settled', prompt, extra, needsChat },
        { sendPrompt: send, readCacheState, appendEvent: async () => true, ...reportDeps, onStored },
      ),
      ...(appendResponseEvent ? { appendResponseEvent } : {}),
    });
    const res = await runEpicSettle({ cwd, epicId: EPIC }, deps);
    return { send, readCacheState, deps, res };
  };
  // The digest event is written once the digest is stored; a second one names what became of it.
  const MARK = { outcome: 'digest', digestKey: expect.any(String) };
  const eventsOf = (deps) => deps.appendResponseEvent.mock.calls.map(([, , text, meta]) => ({ text, meta }));
  // Dated before the check-ins, so only the digestKey can close the window.
  const nextSettle = (events, over = {}) => settleWith({ cold: false, events: [
    checkin('1-a', 1), verdict('1-a', 'verified', 2),
    ...events.map(({ text, meta }, i) => ({ id: `d${i}`, kind: 'response', at: at(0), text, ...meta })),
  ], ...over });
  // Where the digest went. Each test asserts it itself, so lint:test-smells sees the check.
  const routeOf = ({ send, res }) => ({ res, sent: send.mock.calls, prdsCreated: createPrd.mock.calls.length });
  const sentToChat = (session = { sessionId: 'claude-1' }) => ({
    res: { action: 'digest-sent' },
    sent: [[EPIC, expect.stringContaining('PLAN SETTLED'), { origin: 'scheduler', heldKind: 'settle-digest', cwd, ...session }]],
    prdsCreated: 0,
  });

  test('cold chat: a fresh session gets the digest, and the same settle is not reported twice', async () => {
    const { send, readCacheState, deps, res } = await settleWith();
    expect(res).toEqual({ action: 'digest-handed-off' });
    expect(send).not.toHaveBeenCalled();
    expect(readCacheState).toHaveBeenCalledWith(expect.objectContaining({ cwd, claudeSessionId: 'claude-1' }));
    expect(createPrd).toHaveBeenCalledWith(expect.objectContaining({ agentType: 'report-handler' }), remote, { internalMint: true });
    expect(chatReportStore.findByHandler(HANDLER)).toMatchObject({ sessionId: 'claude-1', kind: 'settled', state: 'handling' });
    const events = eventsOf(deps);
    expect(events).toEqual([
      { text: 'Plan digest: 1 verified, 0 refuted, 0 not validated', meta: MARK },
      { text: expect.stringContaining(HANDLER), meta: {} },
    ]);

    const again = await nextSettle(events, { cold: true });
    expect(again.res.action).toBe('none');
    expect(createPrd).toHaveBeenCalledTimes(1);
  });

  test('warm chat: the digest goes to the chat', async () => {
    expect(routeOf(await settleWith({ cold: false }))).toEqual(sentToChat());
  });

  test('a parked PRD: a cold chat gets the digest at once, as a job would only hand it back', async () => {
    expect(routeOf(await settleWith({ jobs: [parkedRow('2-b', { cwd, agentType: 'dev-lead' })] }))).toEqual(sentToChat());
  });

  test('SM_FRESH_REPORTS=0: a cold chat still gets the digest', async () => {
    vi.stubEnv('SM_FRESH_REPORTS', '0');
    expect(routeOf(await settleWith())).toEqual(sentToChat());
  });

  test('busy chat, paused queue or an Epic without a session id: the digest goes to the chat', async () => {
    expect(routeOf(await settleWith({ isBusy: (id) => id === EPIC }))).toEqual(sentToChat());
    const machineState = schedulerPaths.machineStatePath();
    fs.writeFileSync(machineState, JSON.stringify({ paused: { reason: 'manual', since: at(1), resumeAt: null } }));
    expect(routeOf(await settleWith())).toEqual(sentToChat());
    fs.rmSync(machineState);
    fs.writeFileSync(activeIndexPath(cwd), JSON.stringify({ sessions: { [EPIC]: { id: EPIC, status: 'active' } }, events: {} }));
    expect(routeOf(await settleWith())).toEqual(sentToChat({}));
  });

  test.each([
    ['timeout', { disposition: 'unconfirmed', reason: 'timeout', requestId: 'r1' }],
    ['terminal-attached', { disposition: 'refused', reason: 'terminal-attached' }],
  ])('a digest that ended as %s is kept for a retry, and the settle is not reported twice', async (_n, answer) => {
    const { deps, res } = await settleWith({ cold: false, answer: async () => answer });
    expect(res).toEqual({ action: 'digest-kept' });
    const events = eventsOf(deps);
    expect(events).toEqual([
      { text: expect.any(String), meta: MARK },
      { text: 'Plan digest got no confirmed delivery — it is kept for a retry', meta: {} },
    ]);
    expect(heldSchedulerTurns.summary()).toEqual({ count: 1, tabs: [EPIC] });

    const again = await nextSettle(events);
    expect(again.res).toEqual({ action: 'none', reason: 'already-digested' });
  });

  test('a digest sent under a usage hold leaves one stored entry and is recorded as held', async () => {
    heldSchedulerTurns.setHoldProvider(() => ({ reason: 'utilization', detail: '5h window at 99%' }));
    try {
      const { res, deps } = await settleWith({ cold: false, answer: enqueueExternalPrompt });
      expect(res).toEqual({ action: 'digest-held' });
      const events = eventsOf(deps);
      expect(events).toHaveLength(2);
      expect(events[0].meta).toEqual(MARK);
      expect(events[1].text).toContain('held by the usage hold');
      expect(events[1].meta).not.toHaveProperty('outcome');
      expect(events[1].meta).not.toHaveProperty('digestKey');
      const { entries } = JSON.parse(fs.readFileSync(schedulerPaths.heldSchedulerTurnsPath(), 'utf8'));
      expect(entries).toEqual([expect.objectContaining({
        tabId: EPIC, kind: 'settle-digest', holdReason: 'utilization', holdDetail: '5h window at 99%', mayHaveRun: false,
      })]);
      expect(entries[0]).not.toHaveProperty('reason');
    } finally { heldSchedulerTurns.setHoldProvider(null); }
  });

  test.each([
    ['unconfirmed and could not be stored', { disposition: 'unconfirmed', reason: 'no-window' }],
    ['refused', { disposition: 'refused', reason: 'unknown-target' }],
  ])('a digest that was %s is recorded as not delivered, and the next settle reports it', async (_n, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const begin = vi.spyOn(heldSchedulerTurns, 'begin').mockImplementation(() => { throw new Error('disk full'); });
    const { deps, res } = await settleWith({ cold: false, answer: async () => answer });
    expect(res).toEqual({ action: 'digest-undelivered', error: answer.reason });
    expect(deps.appendResponseEvent).toHaveBeenCalledTimes(1);
    const [, , text, meta] = deps.appendResponseEvent.mock.calls[0];
    expect(text).toContain(`not delivered (${answer.reason})`);
    begin.mockRestore();

    const again = await settleWith({ cold: false, events: [
      checkin('1-a', 1), verdict('1-a', 'verified', 2),
      { id: 'd', kind: 'response', at: at(3), text, ...meta },
    ] });
    expect(again.res).toEqual({ action: 'digest-sent' });
    expect(again.send.mock.calls[0][1]).toContain('Verified (1)');
  });

  test('the digest event is written before the send, and a delivered digest adds no second one', async () => {
    const appendResponseEvent = vi.fn(async () => true);
    let before;
    const { res } = await settleWith({ cold: false, appendResponseEvent, answer: async () => {
      before = appendResponseEvent.mock.calls.length;
      return { disposition: 'sent' };
    } });
    expect(res).toEqual({ action: 'digest-sent' });
    expect(before).toBe(1);
    expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  });

  test('a stored digest that is finally refused: not delivered is recorded, the window stays closed', async () => {
    const { res, deps } = await settleWith({ cold: false, answer: async () => ({ disposition: 'refused', reason: 'completed' }) });
    expect(res).toEqual({ action: 'digest-undelivered', error: 'completed' });
    const events = eventsOf(deps);
    expect(events).toEqual([
      { text: expect.any(String), meta: MARK },
      { text: 'Plan digest not delivered (completed)', meta: {} },
    ]);
    expect((await nextSettle(events)).res).toEqual({ action: 'none', reason: 'already-digested' });
  });

  test.each([
    ['is refused', async () => false],
    ['throws', async () => { throw new Error('locked'); }],
  ])('when the event write at store time %s, the event is written after the send', async (_n, first) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const appendResponseEvent = vi.fn(async () => true).mockImplementationOnce(first);
    const { res } = await settleWith({ cold: false, appendResponseEvent });
    expect(res).toEqual({ action: 'digest-sent' });
    expect(appendResponseEvent.mock.calls.map((c) => c[3])).toEqual([MARK, MARK]);
  });

  test('an app stop after the store write and before the send: the drain delivers it once', async () => {
    const appendResponseEvent = vi.fn(async () => true);
    await new Promise((stopped) => {
      void settleWith({ appendResponseEvent, isQueuePaused: () => { stopped(); return new Promise(() => {}); } });
    });
    const events = eventsOf({ appendResponseEvent });
    expect(events).toEqual([{ text: expect.any(String), meta: MARK }]);
    const again = await nextSettle(events);
    expect(again.res).toEqual({ action: 'none', reason: 'already-digested' });
    expect(again.send).not.toHaveBeenCalled();

    vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ['Date'] });
    const send = vi.fn(async () => ({ disposition: 'sent' }));
    await heldSchedulerTurns.drain({ send });
    await heldSchedulerTurns.drain({ send });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toContain('PLAN SETTLED');
  });
});
