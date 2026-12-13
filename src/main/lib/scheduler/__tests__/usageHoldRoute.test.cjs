/**
 * usageHoldRoute.test.cjs — GET /admin/usage-hold (lib/scheduler/usageHoldRoute.cjs)
 * with the hold and threshold injected as fakes.
 *
 * Run: timeout 300 npx vitest run src/main/lib/scheduler/__tests__/usageHoldRoute.test.cjs
 */
'use strict';

import { test, expect } from 'vitest';
const { EventEmitter } = require('node:events');
const { registerUsageHoldRoute, publicHold, usageHeldBody } = require('../usageHoldRoute.cjs');
const utilizationHold = require('../../../scheduler/utilizationHold.cjs');

/** Lane deps default to "nothing held" so each test names only what it checks. */
const LANES = { scriptJobHold: () => null, queueHold: () => null };

function fakeRes() {
  const res = new EventEmitter();
  res.status = null;
  res.body = null;
  res.writeHead = (s) => { res.status = s; };
  res.end = (b) => { res.body = JSON.parse(b); };
  return res;
}

function fakeReq(url = '/admin/usage-hold') {
  const req = new EventEmitter();
  req.url = url;
  req.method = 'GET';
  return req;
}

async function call(deps, url) {
  const handlers = new Map();
  registerUsageHoldRoute({ registerRoute: (m, p, h) => handlers.set(`${m} ${p}`, h) }, { ...LANES, ...deps });
  expect([...handlers.keys()]).toEqual(['GET /admin/usage-hold']);
  const res = fakeRes();
  await handlers.get('GET /admin/usage-hold')(fakeReq(url), res);
  return res;
}

test('nothing held answers hold: null with the threshold', async () => {
  const res = await call({ usageHold: () => null, threshold: () => 90 });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ ok: true, hold: null, threshold: 90, scriptJobHold: null, queueHold: null });
});

test('a hold in force is returned as-is, and a query string is ignored', async () => {
  const hold = {
    reason: 'utilization-held',
    window: 'seven_day',
    percent: 93,
    threshold: 90,
    resetsAt: '2026-11-25T08:00:00.000Z',
    detail: 'seven_day at 93% ≥ 90%',
  };
  const res = await call({ usageHold: () => hold, threshold: () => 90 }, '/admin/usage-hold?cwd=/x&hold=none');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ ok: true, hold, threshold: 90, scriptJobHold: null, queueHold: null });
  expect(res.body.hold).toMatchObject({ window: 'seven_day', percent: 93, threshold: 90, resetsAt: '2026-11-25T08:00:00.000Z' });
});

test('a throwing hold dep answers 503 usage_hold_error', async () => {
  const res = await call({ usageHold: () => { throw new Error('state unreadable'); }, threshold: () => 90 });
  expect(res.status).toBe(503);
  expect(res.body).toEqual({ ok: false, error: 'usage_hold_error', details: 'state unreadable' });
});

test('a throwing threshold dep answers 503 usage_hold_error', async () => {
  const res = await call({ usageHold: () => null, threshold: () => { throw new Error('no config'); } });
  expect(res.status).toBe(503);
  expect(res.body).toMatchObject({ ok: false, error: 'usage_hold_error', details: 'no config' });
});

const BASE_HOLD = {
  reason: 'utilization-held',
  window: 'seven_day',
  percent: 93,
  threshold: 88.5,
  resetsAt: '2026-11-25T08:00:00.000Z',
  detail: 'seven_day window at 93% ≥ 88.5%',
};

test('publicHold: null in gives null out', () => {
  expect(publicHold(null)).toBeNull();
  expect(publicHold(undefined)).toBeNull();
});

test('publicHold: missing fields become null; no baseThreshold key without one', () => {
  const out = publicHold({ reason: 'manual-fire-policy' });
  expect(out).toEqual({ reason: 'manual-fire-policy', window: null, percent: null, threshold: null, resetsAt: null, detail: null });
  expect(Object.keys(publicHold(BASE_HOLD))).toEqual(['reason', 'window', 'percent', 'threshold', 'resetsAt', 'detail']);
  expect('baseThreshold' in publicHold({ ...BASE_HOLD, baseThreshold: Number.NaN })).toBe(false);
  expect('baseThreshold' in publicHold({ ...BASE_HOLD, baseThreshold: '90' })).toBe(false);
});

test('publicHold and usageHeldBody keep baseThreshold: 90', () => {
  const hold = { ...BASE_HOLD, baseThreshold: 90, extra: 'dropped' };
  expect(publicHold(hold)).toEqual({ ...BASE_HOLD, baseThreshold: 90 });
  expect(usageHeldBody(hold, 'hint').hold.baseThreshold).toBe(90);
});

test('usageHeldBody keeps detail and hint at the top level only', () => {
  const body = usageHeldBody(BASE_HOLD, 'retry later');
  const { detail, ...holdNoDetail } = BASE_HOLD;
  expect(body).toEqual({ ok: false, error: 'usage_held', hold: holdNoDetail, detail, hint: 'retry later' });
  expect('detail' in body.hold).toBe(false);
  expect('hint' in body.hold).toBe(false);
  expect('baseThreshold' in body.hold).toBe(false);
});

test('GET /admin/usage-hold answers through publicHold (baseThreshold forwarded)', async () => {
  const res = await call({ usageHold: () => ({ ...BASE_HOLD, baseThreshold: 90 }), threshold: () => 90 });
  expect(res.body).toEqual({ ok: true, hold: { ...BASE_HOLD, baseThreshold: 90 }, threshold: 90, scriptJobHold: null, queueHold: null });
});

test('scriptJobHold and queueHold are answered through publicHold beside the existing keys', async () => {
  const res = await call({
    usageHold: () => null,
    threshold: () => 90,
    scriptJobHold: () => ({ ...BASE_HOLD, lane: 'script' }),
    queueHold: () => ({ ...BASE_HOLD, threshold: 40, baseThreshold: 90, lane: 'queue' }),
  });
  expect(res.status).toBe(200);
  expect(Object.keys(res.body)).toEqual(['ok', 'hold', 'threshold', 'scriptJobHold', 'queueHold']);
  expect(res.body.scriptJobHold).toEqual(BASE_HOLD);
  expect(res.body.queueHold).toEqual({ ...BASE_HOLD, threshold: 40, baseThreshold: 90 });
});

test.each(['scriptJobHold', 'queueHold'])('a throwing %s dep answers 503 usage_hold_error', async (key) => {
  const res = await call({ usageHold: () => null, threshold: () => 90, [key]: () => { throw new Error(`${key} broke`); } });
  expect(res.status).toBe(503);
  expect(res.body).toEqual({ ok: false, error: 'usage_hold_error', details: `${key} broke` });
});

/** A queue-lane hold from the real rule over a weekly 60% reading 3 days into the window. */
function queueHoldFor(config) {
  const now = Date.parse('2026-12-01T00:00:00.000Z');
  const resetsAt = new Date(now + 4 * 24 * 3_600_000).toISOString();
  return () => utilizationHold.evaluateAutoDispatchHold({
    firePolicy: config.firePolicy,
    threshold: config.utilizationThreshold,
    reading: { known: true, percent: 60, window: "weekly_all", resetsAt, windows: [{ window: "weekly_all", percent: 60, resetsAt }] },
    now,
    lane: 'queue',
    proRate: config.utilizationProRate === true,
  });
}

test('saved threshold 99 -> queueHold null; the same reading at 90 is paced-held', async () => {
  const at99 = await call({ usageHold: () => null, threshold: () => 99, queueHold: queueHoldFor({ firePolicy: 'when-available', utilizationThreshold: 99, utilizationProRate: true }) });
  expect(at99.body.queueHold).toBeNull();
  const at90 = await call({ usageHold: () => null, threshold: () => 90, queueHold: queueHoldFor({ firePolicy: 'when-available', utilizationThreshold: 90, utilizationProRate: true }) });
  expect(at90.body.queueHold).toMatchObject({ reason: 'utilization-held', window: "weekly_all", percent: 60 });
});

test("firePolicy manual -> queueHold.reason 'manual-fire-policy'", async () => {
  const res = await call({ usageHold: () => null, threshold: () => 90, queueHold: queueHoldFor({ firePolicy: 'manual', utilizationThreshold: 90, utilizationProRate: true }) });
  expect(res.body.queueHold.reason).toBe('manual-fire-policy');
  expect(res.body.hold).toBeNull();
});
