/**
 * slotsRoute.test.cjs — GET/POST /admin/scheduler/slots (lib/scheduler/slotsRoute.cjs)
 * over the REAL sessionSlots (tmp SM_SCHEDULER_HOME) and the REAL
 * humanPromptLedger; project context, audit and clock injected.
 *
 * Run: timeout 300 npx vitest run src/main/lib/scheduler/__tests__/slotsRoute.test.cjs
 */
'use strict';

import { test, expect, describe, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const sessionSlots = require('../sessionSlots.cjs');
const humanPromptLedger = require('../../feedback-remote/humanPromptLedger.cjs');
const { registerSlotsRoute } = require('../slotsRoute.cjs');

const SID = 'chat-session-slots';
const QUOTE = 'ok, raise the session limit to 10';

function fakeReq(body) {
  const req = new EventEmitter();
  req.setTimeout = () => {};
  req.destroy = () => {};
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  const res = new EventEmitter();
  res.status = null;
  res.body = null;
  res.writeHead = (s) => { res.status = s; };
  res.end = (b) => { res.body = JSON.parse(b); };
  return res;
}

let schedHome;
let prevSchedHome;
let prevEnvSlots;
let audit;
let clock;
let handlers;

async function call(method, body) {
  const res = fakeRes();
  await handlers.get(`${method} /admin/scheduler/slots`)(fakeReq(body), res);
  return res;
}

beforeEach(() => {
  schedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-slotsroute-sched-'));
  prevSchedHome = process.env.SM_SCHEDULER_HOME;
  prevEnvSlots = process.env.SM_SESSION_SLOTS;
  process.env.SM_SCHEDULER_HOME = schedHome;
  delete process.env.SM_SESSION_SLOTS;
  sessionSlots.__resetForTests();
  humanPromptLedger._resetForTests();
  audit = vi.fn();
  clock = Date.now() + 60_000;
  handlers = new Map();
  registerSlotsRoute({ registerRoute: (m, p, h) => handlers.set(`${m} ${p}`, h) }, {
    resolveProjectContext: () => ({ cwd: '/p', epicId: 'epic-1', epicCwd: '/p', source: 'epic-index' }),
    appendAuditEvent: audit,
    now: () => clock,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionSlots.__resetForTests();
  humanPromptLedger._resetForTests();
  if (prevSchedHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevSchedHome;
  if (prevEnvSlots === undefined) delete process.env.SM_SESSION_SLOTS;
  else process.env.SM_SESSION_SLOTS = prevEnvSlots;
});

function expectNoWrite() {
  expect(sessionSlots.totalSlots()).toBe(sessionSlots.DEFAULT_SLOTS);
  expect(fs.existsSync(path.join(schedHome, 'session-slots-config.json'))).toBe(false);
  expect(audit).not.toHaveBeenCalled();
}

describe('GET /admin/scheduler/slots', () => {
  test('returns cap, bounds, in-use and available from sessionSlots', async () => {
    const tok = sessionSlots.acquire('test:holder');
    expect(tok).toBeTruthy();
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      cap: sessionSlots.DEFAULT_SLOTS,
      min: sessionSlots.MIN_SLOTS,
      max: sessionSlots.MAX_SLOTS,
      inUse: 1,
      available: sessionSlots.available(),
    });
    expect(res.body.min).toBe(0);
    expect(res.body.max).toBe(32);
  });
});

describe('POST /admin/scheduler/slots', () => {
  test('a verified quote changes the cap and writes one audit event', async () => {
    const at = clock - 5_000;
    humanPromptLedger.recordHumanPrompt(SID, `Thanks.\n${QUOTE}. thanks`, at);
    const setCap = vi.spyOn(sessionSlots, 'setCap');
    const res = await call('POST', { cap: 10, quote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, from: sessionSlots.DEFAULT_SLOTS, to: 10 });
    expect(setCap).toHaveBeenCalledWith(10);
    expect(sessionSlots.totalSlots()).toBe(10);
    expect(JSON.parse(fs.readFileSync(path.join(schedHome, 'session-slots-config.json'), 'utf8'))).toEqual({ cap: 10 });
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith('slot_cap_changed', {
      from: sessionSlots.DEFAULT_SLOTS,
      to: 10,
      epicId: 'epic-1',
      quote: QUOTE,
      promptAt: new Date(at).toISOString(),
      humanText: `Thanks.\n${QUOTE}. thanks`,
      humanVia: 'prompt',
      question: null,
    });
  });

  test('403 human_request_unverified when the quote is not in a human prompt', async () => {
    humanPromptLedger.recordHumanPrompt('other-session', QUOTE, clock - 1_000);
    const res = await call('POST', { cap: 10, quote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
    expect(res.body.reason).toMatch(/last 24 hours.*restart.*Any wording counts.*ask your question again/);
    expectNoWrite();
  });

  const CARD = 'Raise the session limit to 14 sessions?';
  const answer = (text, at = clock - 1_000) => humanPromptLedger.recordQuestionReply(SID, { questions: [CARD], answers: [{ kind: 'answer', text }] }, at);
  const post = (cap, quote) => call('POST', { cap, quote, originClaudeSessionId: SID });

  test("'yes' to a card asking for 14 sets the cap and audits answer and question", async () => {
    answer('yes');
    const res = await post(14, 'yes');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, from: sessionSlots.DEFAULT_SLOTS, to: 14 });
    expect(sessionSlots.totalSlots()).toBe(14);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0][1]).not.toHaveProperty('via');
    expect(audit.mock.calls[0][1]).toMatchObject({ humanText: 'yes', humanVia: 'answer', question: CARD });
  });

  test.each([
    'lets go with 14',
    'please bump it up to 14 right now, thanks',
    'will you raise the limit to 14',
    'raise the limit to fourteen',
  ])('typed %j sets the cap to 14 whatever the phrasing', async (text) => {
    humanPromptLedger.recordHumanPrompt(SID, text, clock - 1_000);
    const res = await post(14, text);
    expect(res.status).toBe(200);
    expect(sessionSlots.totalSlots()).toBe(14);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["a 'no', quoting the answer", () => answer('no'), 'no'],
    ["a 'no', quoting the question", () => answer('no'), CARD],
    ['an unanswered question', () => {}, CARD],
    ['agent-only words', () => humanPromptLedger.recordHumanPrompt(SID, 'how many run now', clock - 1_000, 'I suggest raising the limit to 14.'), 'I suggest raising the limit to 14.'],
  ])('%s → 403 human_request_unverified, nothing changes', async (_n, setup, quote) => {
    setup();
    const res = await post(14, quote);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
    expectNoWrite();
  });

  test('one human message authorizes one change; a newer yes succeeds', async () => {
    answer('yes', clock - 5_000);
    expect((await post(14, 'yes')).status).toBe(200);
    for (const [cap, quote] of [[14, 'yes'], [20, 'yes'], [20, CARD]]) {
      const res = await post(cap, quote);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('request_already_used');
      expect(res.body.reason).toMatch(/all values in one call.*new question/);
    }
    expect(sessionSlots.totalSlots()).toBe(14);
    expect(audit).toHaveBeenCalledTimes(1);
    answer('yes', clock - 1_000);
    expect((await post(20, 'yes')).status).toBe(200);
    expect(sessionSlots.totalSlots()).toBe(20);
    expect(audit).toHaveBeenCalledTimes(2);
  });

  test('a failed write answers 500, audits nothing and frees the message', async () => {
    answer('yes');
    vi.spyOn(sessionSlots, 'setCap').mockImplementationOnce(() => { throw new Error('disk full'); });
    const failed = await post(14, 'yes');
    expect(failed.status).toBe(500);
    expect(failed.body.error).toBe('cap_write_failed');
    expectNoWrite();
    expect((await post(14, 'yes')).status).toBe(200);
    expect(sessionSlots.totalSlots()).toBe(14);
  });

  test.each([[33], [-1], [2.5], ['10'], [null]])('400 for cap %j', async (cap) => {
    humanPromptLedger.recordHumanPrompt(SID, QUOTE, clock - 1_000);
    const res = await call('POST', { cap, quote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
    expectNoWrite();
  });

  test('400 for a missing session id, unknown key or bad JSON', async () => {
    for (const body of [{ cap: 10, quote: QUOTE }, { cap: 10, quote: QUOTE, originClaudeSessionId: SID, x: 1 }, '{nope']) {
      const res = await call('POST', body);
      expect(res.status).toBe(400);
    }
    expectNoWrite();
  });

  test('403 called_from_headless_job when a scheduled job calls, even with a matching quote', async () => {
    humanPromptLedger.recordHumanPrompt(SID, QUOTE, clock - 1_000);
    const res = await call('POST', { cap: 10, quote: QUOTE, originClaudeSessionId: SID, callerJobSlug: '4028-x' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('called_from_headless_job');
    expectNoWrite();
  });
});
