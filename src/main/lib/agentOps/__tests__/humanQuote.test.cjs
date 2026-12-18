'use strict';
// fb_mxtcnf36_lld8msfx: agentOps human-quote check against the REAL ledger.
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
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: [defineOp({ name: 'demo.write', kind: 'set', summary: 'w', args: z.object({}), run: () => 'done' })],
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findAffirmedQuestion: () => null,
    appendAuditEvent: () => {},
    now: () => 5000,
  });
  return async (quote) => {
    const res = mkRes();
    await routes['/admin/ops/set'](mkReq(JSON.stringify({ op: 'demo.write', args: {}, originClaudeSessionId: 'sess', humanRequestQuote: quote })), res);
    return res;
  };
}

beforeEach(() => ledger._resetForTests());

test('whole 13-char human message accepted; second use 409', async () => {
  ledger.recordHumanPrompt('sess', 'and setup all', 4000);
  const call = setup();
  expect((await call('and setup all')).status).toBe(200);
  const again = await call('and setup all');
  expect(again.status).toBe(409);
  expect(again.body.error).toBe('request_already_used');
});

test('3-char whole message refused', async () => {
  ledger.recordHumanPrompt('sess', 'yes', 4000);
  const r = await setup()('yes');
  expect(r.status).toBe(403);
  expect(r.body.error).toBe('human_request_unverified');
});

test('short substring of a longer prompt refused', async () => {
  ledger.recordHumanPrompt('sess', 'please and setup all of the projects', 4000);
  expect((await setup()('and setup all')).status).toBe(403);
});

test('agent-written text refused', async () => {
  ledger.recordHumanPrompt('sess', 'something else entirely typed', 4000);
  expect((await setup()('run the task setup now')).status).toBe(403);
});

test('unverified reason names whole message, 20 chars, and restart', async () => {
  const r = await setup()('not typed at all by anyone');
  expect(r.body.reason).toBe(HUMAN_REQUEST_UNVERIFIED_REASON);
  expect(r.body.reason).toMatch(/exact whole message/);
  expect(r.body.reason).toMatch(/at least 20 characters/);
  expect(r.body.reason).toMatch(/restart/);
});
