'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { z } = require('zod');
const { defineOp, registerAgentOpsRoutes, buildRegistry, listOps } = require('../agentOps.cjs');
const { loadOps } = require('../ops/index.cjs');

function mkReq(body) {
  const req = new EventEmitter();
  req.destroy = () => {};
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(body));
    req.emit('end');
  });
  return req;
}
function mkRes() {
  const res = { status: 0, body: null };
  res.writeHead = (s) => { res.status = s; };
  res.end = (b) => { res.body = JSON.parse(b); };
  return res;
}

function setup(extra = {}) {
  const routes = {};
  const audits = [];
  const runs = [];
  const ops = [
    defineOp({ name: 'demo.read', kind: 'get', summary: 'r', args: z.object({ n: z.number().optional() }), run: (a) => ({ got: a }) }),
    defineOp({ name: 'demo.write', kind: 'set', summary: 'w', args: z.object({ v: z.string() }), run: (a, ctx) => { runs.push(ctx); return 'done'; } }),
    defineOp({ name: 'demo.free', kind: 'set', summary: 'f', humanQuote: false, args: z.object({}), run: () => 1 }),
    defineOp({ name: 'demo.boom', kind: 'get', summary: 'b', args: z.object({}), run: () => { throw new Error('kaput'); } }),
    defineOp({ name: 'demo.custom', kind: 'get', summary: 'c', args: z.custom(() => true), run: () => 0 }),
  ];
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops,
    resolveProjectContext: ({ originClaudeSessionId }) => (originClaudeSessionId === 'epic-sess' ? { epicId: 'E1', cwd: '/p', epicCwd: '/p/wt' } : { cwd: '/p' }),
    findHumanPromptContaining: (s, q) => (q === 'please do the write thing' || q === 'a second request' ? { text: q, at: 1 } : null),
    findAffirmedQuestion: (s, q) => (q === 'affirmed question text' ? { question: q, answer: 'yes', at: 1 } : null),
    appendAuditEvent: (k, f) => audits.push([k, f]),
    sentinel: 'dep',
    ...extra,
  });
  const call = async (route, body) => {
    const res = mkRes();
    await routes[`/admin/ops/${route}`](mkReq(typeof body === 'string' ? body : JSON.stringify(body)), res);
    return res;
  };
  return { call, audits, runs };
}

const SET = { originClaudeSessionId: 'epic-sess', humanRequestQuote: 'please do the write thing' };

test('defineOp validates names, defaults humanQuote for sets, allows opt-out', () => {
  expect(() => defineOp({ name: 'Bad', kind: 'get', summary: '', args: z.object({}), run: () => 0 })).toThrow();
  expect(() => defineOp({ name: 'nodot', kind: 'get', summary: '', args: z.object({}), run: () => 0 })).toThrow();
  expect(defineOp({ name: 'a.b', kind: 'set', summary: '', args: z.object({}), run: () => 0 }).humanQuote).toBe(true);
  expect(defineOp({ name: 'a.b', kind: 'set', summary: '', args: z.object({}), humanQuote: false, run: () => 0 }).humanQuote).toBe(false);
  const op = defineOp({ name: 'a.b', kind: 'get', summary: '', args: z.object({}), run: () => 0 });
  expect(() => buildRegistry([op, op])).toThrow(/duplicate/);
});

test('get success, missing args = {}', async () => {
  const { call } = setup();
  const r = await call('get', { op: 'demo.read' });
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ ok: true, op: 'demo.read', result: { got: {} } });
});

test('400 invalid_request: non-JSON, unknown key, over limit', async () => {
  const { call } = setup();
  expect((await call('get', 'nope{')).body.error).toBe('invalid_request');
  expect((await call('get', { op: 'demo.read', extra: 1 })).status).toBe(400);
  const big = await call('get', JSON.stringify({ op: 'demo.read', args: { s: 'x'.repeat(1024 * 1024 + 10) } }));
  expect(big.status).toBe(400);
  expect(big.body.error).toBe('invalid_request');
});

test('404 unknown_op, 400 wrong_kind, 400 invalid_args, 500 op_failed', async () => {
  const { call } = setup();
  expect((await call('get', { op: 'demo.nope' })).status).toBe(404);
  const wk = await call('get', { op: 'demo.write', args: { v: 'x' } });
  expect([wk.status, wk.body.error]).toEqual([400, 'wrong_kind']);
  const ia = await call('get', { op: 'demo.read', args: { n: 'x' } });
  expect([ia.status, ia.body.error]).toEqual([400, 'invalid_args']);
  expect(Array.isArray(ia.body.issues)).toBe(true);
  const f = await call('get', { op: 'demo.boom' });
  expect([f.status, f.body.error]).toEqual([500, 'op_failed']);
});

test('set: caller_not_interactive without an Epic', async () => {
  const { call } = setup();
  expect((await call('set', { op: 'demo.free' })).body.error).toBe('caller_not_interactive');
  const r = await call('set', { op: 'demo.free', originClaudeSessionId: 'job-sess' });
  expect([r.status, r.body.error]).toEqual([403, 'caller_not_interactive']);
});

test('set: humanQuote verification, single-use quote, audit, ctx', async () => {
  const { call, audits, runs } = setup();
  const un = await call('set', { op: 'demo.write', args: { v: 'a' }, originClaudeSessionId: 'epic-sess', humanRequestQuote: 'never said' });
  expect([un.status, un.body.error]).toEqual([403, 'human_request_unverified']);
  const no = await call('set', { op: 'demo.write', args: { v: 'a' }, originClaudeSessionId: 'epic-sess' });
  expect(no.body.error).toBe('human_request_unverified');
  const ok = await call('set', { op: 'demo.write', args: { v: 'a' }, ...SET });
  expect(ok.status).toBe(200);
  expect(runs[0]).toMatchObject({ originClaudeSessionId: 'epic-sess', cwd: '/p/wt', epicId: 'E1' });
  expect(runs[0].deps.sentinel).toBe('dep');
  const again = await call('set', { op: 'demo.write', args: { v: 'a' }, ...SET });
  expect([again.status, again.body.error]).toEqual([409, 'request_already_used']);
  const otherArgs = await call('set', { op: 'demo.write', args: { v: 'b' }, ...SET });
  expect([otherArgs.status, otherArgs.body.error]).toEqual([409, 'request_already_used']);
  expect((await call('set', { op: 'demo.write', args: { v: 'b' }, originClaudeSessionId: 'epic-sess', humanRequestQuote: 'a second request' })).status).toBe(200);
  const aff = await call('set', { op: 'demo.write', args: { v: 'c' }, originClaudeSessionId: 'epic-sess', humanRequestQuote: 'affirmed question text' });
  expect(aff.status).toBe(200);
  expect(audits.filter(([k]) => k === 'agent_op')).toHaveLength(3);
});

test('set: concurrent identical calls reserve the quote synchronously (one 200, one 409)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = defineOp({ name: 'demo.slow', kind: 'set', summary: 's', args: z.object({}), run: async () => { await gate; return 'ok'; } });
  const { call } = setup({ ops: [slow] });
  const both = Promise.all([call('set', { op: 'demo.slow', ...SET }), call('set', { op: 'demo.slow', ...SET })]);
  setTimeout(() => release(), 20);
  const rs = await both;
  expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(rs.find((r) => r.status === 409).body.error).toBe('request_already_used');
});

test('set: a throwing run frees the quote; a later success keeps it', async () => {
  let fail = true;
  const flaky = defineOp({ name: 'demo.flaky', kind: 'set', summary: 'f', args: z.object({}), run: () => { if (fail) throw new Error('nope'); return 1; } });
  const { call } = setup({ ops: [flaky], appendAuditEvent: () => { throw new Error('audit down'); } });
  expect((await call('set', { op: 'demo.flaky', ...SET })).status).toBe(500);
  fail = false;
  expect((await call('set', { op: 'demo.flaky', ...SET })).status).toBe(200);
  expect((await call('set', { op: 'demo.flaky', ...SET })).status).toBe(409);
});

test('set opt-out runs without a quote', async () => {
  const { call, audits } = setup();
  const r = await call('set', { op: 'demo.free', originClaudeSessionId: 'epic-sess' });
  expect(r.status).toBe(200);
  expect(audits).toHaveLength(1);
});

test('ops.list lists all ops; unconvertible schema gets args {} + argsNote', async () => {
  const { call } = setup();
  const r = await call('get', { op: 'ops.list' });
  expect(r.status).toBe(200);
  const names = r.body.result.map((o) => o.name);
  expect(names).toEqual(expect.arrayContaining(['ops.list', 'demo.read', 'demo.write', 'demo.free', 'demo.custom']));
  const c = r.body.result.find((o) => o.name === 'demo.custom');
  expect(c.args).toEqual({});
  expect(typeof c.argsNote).toBe('string');
  const w = r.body.result.find((o) => o.name === 'demo.write');
  expect(w).toMatchObject({ kind: 'set', humanQuote: true });
  expect(w.args.type).toBe('object');
});

test('default registry lists ops.list', () => {
  expect(listOps().map((o) => o.name)).toContain('ops.list');
});

test('auto-discovery loads sorted *.cjs except index.cjs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentops-'));
  const lib = require.resolve('../agentOps.cjs');
  const mk = (n) => `const { defineOp } = require(${JSON.stringify(lib)}); const { z } = require(${JSON.stringify(require.resolve('zod'))});\nmodule.exports = [defineOp({ name: '${n}', kind: 'get', summary: '', args: z.object({}), run: () => 0 })];`;
  fs.writeFileSync(path.join(dir, 'zeta.cjs'), mk('zeta.read'));
  fs.writeFileSync(path.join(dir, 'alpha.cjs'), mk('alpha.read'));
  fs.writeFileSync(path.join(dir, 'index.cjs'), 'throw new Error("no")');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  expect(loadOps(dir).map((o) => o.name)).toEqual(['alpha.read', 'zeta.read']);
});

test('sensitive get: non-Epic caller gets 403 before args validation', async () => {
  const { call } = setup({ ops: [defineOp({ name: 'demo.secret', kind: 'get', summary: 's', sensitive: true, args: z.object({ n: z.number() }), run: () => 1 })] });
  const r = await call('get', { op: 'demo.secret', args: { n: 'bad' }, originClaudeSessionId: 'job-sess' });
  expect([r.status, r.body.error]).toEqual([403, 'caller_not_interactive']);
  expect((await call('get', { op: 'demo.secret', args: { n: 'bad' }, originClaudeSessionId: 'epic-sess' })).body.error).toBe('invalid_args');
});
