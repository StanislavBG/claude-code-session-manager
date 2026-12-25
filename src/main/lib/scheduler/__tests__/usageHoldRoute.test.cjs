/**
 * usageHoldRoute.test.cjs — GET /admin/usage-hold (lib/scheduler/usageHoldRoute.cjs)
 * with the hold and threshold injected as fakes.
 *
 * Run: timeout 300 npx vitest run src/main/lib/scheduler/__tests__/usageHoldRoute.test.cjs
 */
'use strict';

import { test, expect, describe, beforeEach } from 'vitest';
const { EventEmitter } = require('node:events');
const { registerUsageHoldRoute, publicHold, usageHeldBody } = require('../usageHoldRoute.cjs');
const ledger = require('../../feedback-remote/humanPromptLedger.cjs');
const utilizationHold = require('../../../scheduler/utilizationHold.cjs');

/** Lane deps default to "nothing held" so each test names only what it checks. */
const LIMITS = {
  queue: { limit: 57, window: 'weekly_all', percent: 40, resetsAt: '2026-11-27T18:00:00.000Z' },
  script: { limit: 99, window: 'weekly_all', percent: 40, resetsAt: '2026-11-27T18:00:00.000Z' },
};
const LANES = { limits: () => LIMITS, scriptJobHold: () => null, queueHold: () => null, proRate: () => false };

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
  expect([...handlers.keys()]).toEqual(['GET /admin/usage-hold', 'POST /admin/usage-hold']);
  const res = fakeRes();
  await handlers.get('GET /admin/usage-hold')(fakeReq(url), res);
  return res;
}

test('nothing held answers hold: null with the threshold', async () => {
  const res = await call({ usageHold: () => null, threshold: () => 90 });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ ok: true, hold: null, threshold: 90, proRate: false, scriptJobHold: null, queueHold: null, limits: LIMITS });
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
  expect(res.body).toEqual({ ok: true, hold, threshold: 90, proRate: false, scriptJobHold: null, queueHold: null, limits: LIMITS });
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
  expect(res.body).toEqual({ ok: true, hold: { ...BASE_HOLD, baseThreshold: 90 }, threshold: 90, proRate: false, scriptJobHold: null, queueHold: null, limits: LIMITS });
});

test('scriptJobHold and queueHold are answered through publicHold beside the existing keys', async () => {
  const res = await call({
    usageHold: () => null,
    threshold: () => 90,
    scriptJobHold: () => ({ ...BASE_HOLD, lane: 'script' }),
    queueHold: () => ({ ...BASE_HOLD, threshold: 40, baseThreshold: 90, lane: 'queue' }),
  });
  expect(res.status).toBe(200);
  expect(Object.keys(res.body)).toEqual(['ok', 'hold', 'threshold', 'proRate', 'scriptJobHold', 'queueHold', 'limits']);
  expect(res.body.scriptJobHold).toEqual(BASE_HOLD);
  expect(res.body.queueHold).toEqual({ ...BASE_HOLD, threshold: 40, baseThreshold: 90 });
});

test.each(['scriptJobHold', 'queueHold', 'limits'])('a throwing %s dep answers 503 usage_hold_error', async (key) => {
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

test('pro-rate on: the same reading is paced-held at a saved threshold of 99 and of 90', async () => {
  const at99 = await call({ usageHold: () => null, threshold: () => 99, queueHold: queueHoldFor({ firePolicy: 'when-available', utilizationThreshold: 99, utilizationProRate: true }) });
  expect(at99.body.queueHold).toMatchObject({ reason: 'utilization-held', percent: 60, baseThreshold: 99 });
  expect(at99.body.queueHold.threshold).toBeCloseTo(51, 5);
  const at90 = await call({ usageHold: () => null, threshold: () => 90, queueHold: queueHoldFor({ firePolicy: 'when-available', utilizationThreshold: 90, utilizationProRate: true }) });
  expect(at90.body.queueHold).toMatchObject({ reason: 'utilization-held', window: "weekly_all", percent: 60 });
});

test("firePolicy manual -> queueHold.reason 'manual-fire-policy'", async () => {
  const res = await call({ usageHold: () => null, threshold: () => 90, queueHold: queueHoldFor({ firePolicy: 'manual', utilizationThreshold: 90, utilizationProRate: true }) });
  expect(res.body.queueHold.reason).toBe('manual-fire-policy');
  expect(res.body.hold).toBeNull();
});

// ── POST /admin/usage-hold ──────────────────────────────────────────────

function postReq(body) {
  const req = new EventEmitter();
  req.url = '/admin/usage-hold';
  req.method = 'POST';
  req.destroy = () => {};
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

async function post(body, deps = {}) {
  const handlers = new Map();
  const writes = [];
  const audits = [];
  let saved = { threshold: 90, proRate: false };
  registerUsageHoldRoute({ registerRoute: (m, p, h) => handlers.set(`${m} ${p}`, h) }, {
    ...LANES,
    usageHold: () => (saved.threshold <= 50 ? { ...BASE_HOLD, threshold: saved.threshold } : null),
    threshold: () => saved.threshold,
    setUsageHold: async (patch) => {
      writes.push(patch);
      const from = saved.threshold;
      saved = { ...saved, ...patch };
      return { from, threshold: saved.threshold, proRate: saved.proRate };
    },
    appendAuditEvent: (k, f) => audits.push({ k, f }),
    // Default ledger: the human typed exactly the quote in this chat.
    findHumanWords: (sess, q) => (sess ? { text: q, at: 900, via: 'prompt', key: `${sess}|900|${q}` } : null),
    now: () => 1_000,
    ...deps,
  });
  const res = fakeRes();
  await handlers.get('POST /admin/usage-hold')(postReq(body), res);
  return { res, writes, audits };
}

test('POST saves threshold via the setter, audits once, answers holds computed after the write', async () => {
  const { res, writes, audits } = await post({ threshold: 40, quote: 'please set pause above to 40%', originClaudeSessionId: 'sess-1' });
  expect(res.status).toBe(200);
  expect(writes).toEqual([{ threshold: 40 }]);
  expect(res.body).toEqual({ ok: true, threshold: 40, proRate: false, hold: { ...BASE_HOLD, threshold: 40 }, scriptJobHold: null, queueHold: null, limits: LIMITS });
  expect(audits).toEqual([{ k: 'usage_threshold_set', f: { from: 90, to: 40, proRate: false, quote: 'please set pause above to 40%', originClaudeSessionId: 'sess-1', humanText: 'please set pause above to 40%', humanVia: 'prompt', question: null } }]);
});

test('POST with only proRate saves proRate', async () => {
  const { res, writes } = await post({ proRate: true, quote: 'please turn pro-rate on now', originClaudeSessionId: 'sess-1' });
  expect(res.status).toBe(200);
  expect(writes).toEqual([{ proRate: true }]);
  expect(res.body).toMatchObject({ ok: true, threshold: 90, proRate: true, hold: null });
});

test.each([
  ['missing quote', { threshold: 50 }],
  ['blank quote', { threshold: 50, quote: '   ' }],
  ['neither field', { quote: 'do it' }],
  ['not JSON', '{nope'],
  ['over the size cap', JSON.stringify({ threshold: 50, quote: 'x'.repeat(20 * 1024) })],
  ['proRate not boolean', { proRate: 'yes', quote: 'q' }],
])('POST %s → 400 invalid_request, nothing written', async (_name, body) => {
  const { res, writes, audits } = await post(body);
  expect(res.status).toBe(400);
  expect(res.body.error).toBe('invalid_request');
  expect(writes).toEqual([]);
  expect(audits).toEqual([]);
});

test.each([0, 100, 50.5, '50', null, -1])('POST threshold %s → 400 naming the range', async (threshold) => {
  const { res, writes } = await post({ threshold, quote: 'q' });
  expect(res.status).toBe(400);
  expect(res.body.error).toBe('invalid_request');
  expect(String(res.body.details)).toContain('[1, 99]');
  expect(writes).toEqual([]);
});

test('POST accepts the bounds 1 and 99', async () => {
  for (const t of [1, 99]) {
    const { res } = await post({ threshold: t, quote: `set the pause threshold to ${t} percent`, originClaudeSessionId: 'sess-1' });
    expect(res.status).toBe(200);
    expect(res.body.threshold).toBe(t);
  }
});

test('POST from a headless job → 403 called_from_headless_job', async () => {
  const { res, writes, audits } = await post({ threshold: 50, quote: 'q', callerJobSlug: '5526-x' });
  expect(res.status).toBe(403);
  expect(res.body.error).toBe('called_from_headless_job');
  expect(writes).toEqual([]);
  expect(audits).toEqual([]);
});

test('POST from a headless job with an invalid body → 403, not 400', async () => {
  const { res, writes } = await post({ threshold: 500, bogus: true, callerJobSlug: '5526-x' });
  expect(res.status).toBe(403);
  expect(res.body.error).toBe('called_from_headless_job');
  expect(writes).toEqual([]);
});

test('POST without originClaudeSessionId → 403 human_request_unverified; finder never called', async () => {
  const calls = [];
  const { res, writes, audits } = await post(
    { threshold: 40, quote: 'please set pause above to 40%' },
    { findHumanWords: (...a) => { calls.push(a); return { text: a[1] }; } },
  );
  expect(res.status).toBe(403);
  expect(res.body.error).toBe('human_request_unverified');
  expect(res.body.reason).toContain('no chat session identity');
  expect(calls).toEqual([]);
  expect(writes).toEqual([]);
  expect(audits).toEqual([]);
});

test('POST with a quote not in the ledger → 403 human_request_unverified, nothing written', async () => {
  const calls = [];
  const { res, writes, audits } = await post(
    { threshold: 40, quote: 'please set pause above to 40%', originClaudeSessionId: 'sess-1' },
    { findHumanWords: (...a) => { calls.push(a); return null; } },
  );
  expect(res.status).toBe(403);
  expect(res.body.error).toBe('human_request_unverified');
  expect(res.body.reason).toMatch(/last 24 hours.*restart.*Any wording counts.*ask your question again/);
  expect(calls).toEqual([['sess-1', 'please set pause above to 40%', 1_000]]);
  expect(writes).toEqual([]);
  expect(audits).toEqual([]);
});

// ── POST over the real ledger: any human words count, agent words never do ──

describe('POST /admin/usage-hold with the real humanPromptLedger', () => {
  const Q = 'Turn pro-rate on with pause above at 90%?';
  const BOTH = { threshold: 90, proRate: true };
  let route;
  let clock;

  /** One registered route kept across POSTs, so single use is visible. */
  function makeRoute() {
    const handlers = new Map();
    const r = { writes: [], audits: [], failNext: false, gate: null };
    registerUsageHoldRoute({ registerRoute: (m, p, h) => handlers.set(`${m} ${p}`, h) }, {
      ...LANES,
      usageHold: () => null,
      threshold: () => 99,
      setUsageHold: async (patch) => {
        if (r.gate) await r.gate;
        if (r.failNext) { r.failNext = false; throw new Error('disk full'); }
        r.writes.push(patch);
        return { from: 99, threshold: patch.threshold ?? 99, proRate: patch.proRate ?? false };
      },
      appendAuditEvent: (k, f) => r.audits.push({ k, f }),
      now: () => clock,
    });
    r.post = async (body) => {
      const res = fakeRes();
      await handlers.get('POST /admin/usage-hold')(postReq({ originClaudeSessionId: 's', ...body }), res);
      return res;
    };
    return r;
  }

  const answer = (a, at = clock - 1_000) => ledger.recordQuestionReply('s', { questions: [Q], answers: [a] }, at);

  beforeEach(() => {
    ledger._resetForTests();
    clock = 10_000_000;
    route = makeRoute();
  });

  test.each([
    ['yes, all of t hem', { kind: 'answer', text: 'yes, all of t hem' }, 'yes, all of t hem', 'answer'],
    ['yes, thats a good practice to run', { kind: 'answer', text: 'yes, thats a good practice to run' }, 'yes, thats a good practice to run', 'answer'],
    ['Approve', { kind: 'approve' }, ledger.CHOICE_TEXT.approve, 'approve'],
    ['You decide', { kind: 'delegate' }, ledger.CHOICE_TEXT.delegate, 'delegate'],
  ])('card answered %j saves both values once and audits the human words', async (_n, reply, words, via) => {
    answer(reply);
    const res = await route.post({ ...BOTH, quote: words });
    expect(res.status).toBe(200);
    expect(route.writes).toEqual([BOTH]);
    expect(route.audits).toEqual([{
      k: 'usage_threshold_set',
      f: { from: 99, to: 90, proRate: true, quote: words, originClaudeSessionId: 's', humanText: words, humanVia: via, question: Q },
    }]);
  });

  test('quoting the question the human said yes to works too', async () => {
    answer({ kind: 'answer', text: 'yes, all of t hem' });
    const res = await route.post({ ...BOTH, quote: Q });
    expect(res.status).toBe(200);
    expect(route.writes).toEqual([BOTH]);
    expect(route.audits[0].f).not.toHaveProperty('via');
    expect(route.audits[0].f).toMatchObject({ humanText: 'yes, all of t hem', humanVia: 'answer', question: Q });
  });

  test.each([
    'please do whatever you think is best here',
    'should we set pause above to 40%?',
    'make it forty',
    'ok',
  ])('typed words %j are accepted whatever the phrasing', async (text) => {
    ledger.recordHumanPrompt('s', text, clock - 1_000);
    const res = await route.post({ threshold: 40, quote: text });
    expect(res.status).toBe(200);
    expect(route.writes).toEqual([{ threshold: 40 }]);
    expect(route.audits[0].f).toMatchObject({ humanText: text, humanVia: 'prompt', question: null });
  });

  test.each([
    ["a 'no' answer, quoting the answer", () => answer({ kind: 'answer', text: 'no' }), 'no'],
    ["a 'no' answer, quoting the question", () => answer({ kind: 'answer', text: 'no' }), Q],
    ['an unanswered question', () => {}, Q],
    ['words only the agent wrote', () => ledger.recordHumanPrompt('s', 'what is the limit now', clock - 1_000, 'I suggest pause above at 90% with pro-rate on.'), 'I suggest pause above at 90% with pro-rate on.'],
  ])('%s → 403 human_request_unverified, no save, no audit', async (_n, setup, quote) => {
    setup();
    const res = await route.post({ ...BOTH, quote });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
    expect(route.writes).toEqual([]);
    expect(route.audits).toEqual([]);
  });

  test('one human message authorizes one change; a newer yes succeeds', async () => {
    answer({ kind: 'answer', text: 'yes' }, clock - 5_000);
    expect((await route.post({ ...BOTH, quote: 'yes' })).status).toBe(200);
    // Same value, another value, and the same message reached through its question.
    for (const body of [{ ...BOTH, quote: 'yes' }, { threshold: 50, quote: 'yes' }, { threshold: 50, quote: Q }]) {
      const res = await route.post(body);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('request_already_used');
      expect(res.body.reason).toMatch(/all values in one call.*new question/);
    }
    expect(route.writes).toEqual([BOTH]);
    expect(route.audits).toHaveLength(1);
    answer({ kind: 'answer', text: 'yes' }, clock - 1_000);
    expect((await route.post({ threshold: 50, quote: 'yes' })).status).toBe(200);
    expect(route.writes).toEqual([BOTH, { threshold: 50 }]);
    expect(route.audits).toHaveLength(2);
  });

  test('a second call while the first is still saving answers 409', async () => {
    answer({ kind: 'approve' });
    let open;
    route.gate = new Promise((r) => { open = r; });
    const first = route.post({ ...BOTH, quote: Q });
    const second = await route.post({ ...BOTH, quote: Q });
    open();
    expect(second.status).toBe(409);
    expect((await first).status).toBe(200);
    expect(route.writes).toEqual([BOTH]);
  });

  test('a failed write answers 500, audits nothing and frees the message', async () => {
    answer({ kind: 'approve' });
    route.failNext = true;
    const failed = await route.post({ ...BOTH, quote: Q });
    expect(failed.status).toBe(500);
    expect(failed.body.error).toBe('usage_hold_write_failed');
    expect(route.audits).toEqual([]);
    expect((await route.post({ ...BOTH, quote: Q })).status).toBe(200);
    expect(route.writes).toEqual([BOTH]);
  });

  test('audited human text and question are capped at 2000 chars', async () => {
    const question = `Set it to 40%? ${'q'.repeat(3000)}`;
    ledger.recordQuestionReply('s', { questions: [question], answers: [{ kind: 'answer', text: `yes please go ahead now ${'x'.repeat(3000)}` }] }, clock - 1_000);
    expect((await route.post({ threshold: 40, quote: 'yes please go ahead now' })).status).toBe(200);
    expect(route.audits[0].f.humanText).toHaveLength(2000);
    expect(route.audits[0].f.question).toHaveLength(2000);
  });
});
