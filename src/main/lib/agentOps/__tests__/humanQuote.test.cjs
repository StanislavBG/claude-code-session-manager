'use strict';
// agentOps human-words check against the REAL ledger: any wording counts, each
// human message runs an op once.
const { EventEmitter } = require('events');
const { z } = require('zod');
const { defineOp, registerAgentOpsRoutes, HUMAN_REQUEST_UNVERIFIED_REASON } = require('../agentOps.cjs');
const ledger = require('../../feedback-remote/humanPromptLedger.cjs');

function mkReq(body) {
  const req = new EventEmitter();
  req.destroy = () => {};
  setImmediate(() => { req.emit('data', Buffer.from(body)); req.emit('end'); });
  return req;
}
function mkRes() {
  const res = { status: 0, body: null };
  res.writeHead = (s) => { res.status = s; };
  res.end = (b) => { res.body = JSON.parse(b); };
  return res;
}
function setup() {
  const routes = {};
  const runs = [];
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: [defineOp({ name: 'demo.write', kind: 'set', summary: 'w', args: z.object({}), run: () => { runs.push(1); return 'done'; } })],
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    appendAuditEvent: () => {},
    now: () => 5000,
  });
  const call = async (quote) => {
    const res = mkRes();
    await routes['/admin/ops/set'](mkReq(JSON.stringify({ op: 'demo.write', args: {}, originClaudeSessionId: 'sess', humanRequestQuote: quote })), res);
    return res;
  };
  return { call, runs };
}

beforeEach(() => ledger._resetForTests());

const Q = 'Should I raise the usage limit for all of the projects now?';
const reply = (answer, at) => ledger.recordQuestionReply('sess', { questions: [Q], answers: [answer] }, at);

/** First quote runs the op; every later quote of the same human message is 409. Returns how often the op ran. */
async function expectRunsOnce(quotes) {
  const { call, runs } = setup();
  expect((await call(quotes[0])).status).toBe(200);
  for (const q of quotes) {
    const again = await call(q);
    expect([q, again.status, again.body.error]).toEqual([q, 409, 'request_already_used']);
  }
  return runs.length;
}

/** Every quote is refused; returns how often the op ran. */
async function expectUnverified(quotes) {
  const { call, runs } = setup();
  for (const q of quotes) {
    const r = await call(q);
    expect([q, r.status, r.body.error]).toEqual([q, 403, 'human_request_unverified']);
  }
  return runs.length;
}

test("a card answered 'yes' runs the op once, however it is quoted", async () => {
  reply({ kind: 'answer', text: 'yes' }, 4000);
  expect(await expectRunsOnce(['yes', 'Yes.', Q, 'raise the usage limit for all'])).toBe(1);
});

test('an Approve click runs the op once, however it is quoted', async () => {
  reply({ kind: 'approve' }, 4000);
  expect(await expectRunsOnce([ledger.CHOICE_TEXT.approve, Q])).toBe(1);
});

test.each([[0, 1], [1, 0]])('an Approve with a note runs the op once (note/button order %i,%i)', async (a, b) => {
  reply({ kind: 'approve', note: 'only for Self' }, 4000);
  const quotes = ['only for Self', ledger.CHOICE_TEXT.approve];
  expect(await expectRunsOnce([quotes[a], quotes[b], `${ledger.CHOICE_TEXT.approve} My note: only for Self`, Q])).toBe(1);
});

test('a short typed message runs the op once', async () => {
  ledger.recordHumanPrompt('sess', 'and setup all', 4000);
  expect(await expectRunsOnce(['and setup all', '"And setup  all."'])).toBe(1);
});

test('parts of one long message are one request', async () => {
  ledger.recordHumanPrompt('sess', 'please raise the limit for Self and then restart the queue', 4000);
  expect(await expectRunsOnce(['please raise the limit for Self', 'and then restart the queue'])).toBe(1);
});

test("a second, newer 'yes' is a new request", async () => {
  const { call, runs } = setup();
  ledger.recordHumanPrompt('sess', 'yes', 1000);
  expect((await call('yes')).status).toBe(200);
  expect((await call('yes')).status).toBe(409);
  ledger.recordHumanPrompt('sess', 'yes', 4000);
  expect((await call('yes')).status).toBe(200);
  expect((await call('yes')).status).toBe(409);
  expect(runs).toHaveLength(2);
});

test("a 'no' never runs the op", async () => {
  reply({ kind: 'answer', text: 'no' }, 4000);
  expect(await expectUnverified(['no', Q, 'yes', ledger.CHOICE_TEXT.approve])).toBe(0);
});

test('agent-only words never run the op', async () => {
  ledger.recordHumanPrompt('sess', 'something else entirely typed', 4000, 'Shall I run the task setup now for you?');
  expect(await expectUnverified(['run the task setup now', 'yes', Q])).toBe(0);
});

test('a short part of a longer message is refused', async () => {
  ledger.recordHumanPrompt('sess', 'please and setup all of the projects', 4000);
  expect(await expectUnverified(['and setup all'])).toBe(0);
});

test('the unverified reason names the session, 24 hours and restart, and no phrase or length', async () => {
  const r = await setup().call('not typed at all by anyone');
  expect(r.body.reason).toBe(HUMAN_REQUEST_UNVERIFIED_REASON);
  expect(r.body.reason).toMatch(/this session in the last 24 hours/);
  expect(r.body.reason).toMatch(/any wording counts/i);
  expect(r.body.reason).toMatch(/restart/);
  expect(r.body.reason).not.toMatch(/characters|exact/);
});
