'use strict';
// fb_mxtf5mfk_bcp4ljlc: only a successful op uses a human quote up.
import { test, expect } from 'vitest';
const { EventEmitter } = require('events');
const { z } = require('zod');
const { defineOp, registerAgentOpsRoutes } = require('../agentOps.cjs');
const desktopOps = require('../ops/desktop.cjs');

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
function setup(ops, extra = {}) {
  const routes = {};
  const audits = [];
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops,
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findHumanPromptContaining: (s, q) => (q === 'please do it' ? { text: q, at: 1 } : null),
    findAffirmedQuestion: () => null,
    appendAuditEvent: (k, f) => audits.push([k, f]),
    ...extra,
  });
  const call = async (op, args = {}) => {
    const res = mkRes();
    await routes['/admin/ops/set'](mkReq(JSON.stringify({ op, args, originClaudeSessionId: 'sess', humanRequestQuote: 'please do it' })), res);
    return res;
  };
  return { call, audits };
}

const ARGS = { text: 'Open the Downloads folder', mode: 'dry-run', seconds: 30 };

test('(a) refused run_task (200 ok:false) keeps the quote; retry runs', async () => {
  let installed = false;
  const runs = [];
  const desktopDeps = {
    runtime: { runTask: async (a) => { runs.push(a); return { ok: true, outcome: 'started' }; }, status: async () => ({ running: false }) },
    readSettings: () => ({ enabled: true }), audit: () => {}, now: () => 'T',
    isInstalled: () => ({ installed }), platform: 'linux', readPin: () => ({ tag: 'v1' }),
  };
  const { call, audits } = setup(desktopOps, { desktopDeps });
  const r1 = await call('desktop.run_task', ARGS);
  expect(r1.status).toBe(200);
  expect(r1.body.result.ok).toBe(false);
  expect(r1.body.result.reason).toBe('not-installed');
  expect(audits).toHaveLength(0);
  installed = true;
  const r2 = await call('desktop.run_task', ARGS);
  expect(r2.status).toBe(200);
  expect(r2.body.result).toEqual({ ok: true, outcome: 'started' });
  expect(runs).toEqual([{ ...ARGS, supervised: true }]);
  expect(audits.map((a) => a[0])).toEqual(['agent_op']);
});

test('default succeeded: ok:false result is refused, quote reusable', async () => {
  let n = 0;
  const { call, audits } = setup([defineOp({ name: 'demo.write', kind: 'set', summary: 'w', args: z.object({}), run: () => (n++ === 0 ? { ok: false, reason: 'busy' } : { ok: true }) })]);
  const r1 = await call('demo.write');
  expect(r1.status).toBe(200);
  expect(r1.body).toEqual({ ok: true, op: 'demo.write', result: { ok: false, reason: 'busy' } });
  expect(audits).toHaveLength(0);
  expect((await call('demo.write')).status).toBe(200);
  expect(audits).toHaveLength(1);
});

test('(b) after a successful op the same quote is 409 request_already_used', async () => {
  const { call } = setup([defineOp({ name: 'demo.write', kind: 'set', summary: 'w', args: z.object({}), run: () => ({ ok: true }) })]);
  expect((await call('demo.write')).status).toBe(200);
  const again = await call('demo.write');
  expect(again.status).toBe(409);
  expect(again.body.error).toBe('request_already_used');
});

test('(c) concurrent call is 409 while running; after failure a retry runs', async () => {
  let release;
  let calls = 0;
  const { call } = setup([defineOp({ name: 'demo.write', kind: 'set', summary: 'w', args: z.object({}), run: async () => {
    calls++;
    if (calls === 1) { await new Promise((r) => { release = r; }); throw new Error('boom'); }
    return 'ok';
  } })]);
  const first = call('demo.write');
  await new Promise((r) => setTimeout(r, 20));
  const second = await call('demo.write');
  expect(second.status).toBe(409);
  release();
  expect((await first).status).toBe(500);
  const retry = await call('demo.write');
  expect(retry.status).toBe(200);
  expect(calls).toBe(2);
});

test('(d) undefined and null results count as success', async () => {
  for (const v of [undefined, null]) {
    const { call, audits } = setup([defineOp({ name: 'demo.write', kind: 'set', summary: 'w', args: z.object({}), run: () => v })]);
    const r = await call('demo.write');
    expect(r.status).toBe(200);
    expect(r.body.result).toBeNull();
    expect(audits).toHaveLength(1);
    expect((await call('demo.write')).status).toBe(409);
  }
});
