'use strict';
const { Readable } = require('node:stream');
const { registerEpicMarkCompletedRoute } = require('../epicMarkCompletedRoute.cjs');

function setup(over = {}) {
  /** @type {any} */
  let handler;
  const calls = [];
  const audits = [];
  registerEpicMarkCompletedRoute({ registerRoute: (m, p, h) => { if (m === 'POST' && p === '/admin/epic/mark-completed') handler = h; } }, {
    resolveProjectContext: ({ originClaudeSessionId }) => (originClaudeSessionId === 'sess-1'
      ? { cwd: '/p', epicCwd: '/p', epicId: 'e1' } : { cwd: null, epicId: null }),
    readEpicStatus: () => 'active',
    appendAuditEvent: (k, f) => audits.push({ k, f }),
    onMarkCompletedRequested: (p) => { calls.push(p); return true; },
    ...over,
  });
  const call = async (body) => {
    const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
    const res = { status: 0, body: null, writeHead(s) { this.status = s; return this; }, setHeader() {}, end(b) { this.body = b ? JSON.parse(String(b)) : null; } };
    await handler(req, res);
    return res;
  };
  return { call, calls, audits };
}

test('bad body → 400', async () => {
  const { call } = setup();
  expect((await call({})).status).toBe(400);
  expect((await call({ originClaudeSessionId: 'x', extra: 1 })).status).toBe(400);
  expect((await call('{nope')).body.error).toBe('invalid_request');
});

test('unresolved session → 404', async () => {
  const { call, calls } = setup();
  const r = await call({ originClaudeSessionId: 'job-session' });
  expect(r.status).toBe(404);
  expect(r.body.error).toBe('epic_not_found');
  expect(calls).toEqual([]);
});

test('completed Epic → 409 already_completed; proposed → 409 not_active', async () => {
  let r = await setup({ readEpicStatus: () => 'completed' }).call({ originClaudeSessionId: 'sess-1' });
  expect(r.status).toBe(409);
  expect(r.body.error).toBe('already_completed');
  r = await setup({ readEpicStatus: () => 'proposed' }).call({ originClaudeSessionId: 'sess-1' });
  expect(r.body.error).toBe('not_active');
});

test('success → 202 + callback payload + one audit row', async () => {
  const { call, calls, audits } = setup();
  const r = await call({ originClaudeSessionId: 'sess-1', originProjectRoot: '/p' });
  expect(r.status).toBe(202);
  expect(r.body).toEqual({ ok: true, epicId: 'e1', cwd: '/p', scheduled: true });
  expect(calls).toEqual([{ cwd: '/p', epicId: 'e1', claudeSessionId: 'sess-1' }]);
  expect(audits).toHaveLength(1);
  expect(audits[0].k).toBe('epic_complete_requested');
});

test('no live window → 503, no audit', async () => {
  const { call, audits } = setup({ onMarkCompletedRequested: () => false });
  const r = await call({ originClaudeSessionId: 'sess-1' });
  expect(r.status).toBe(503);
  expect(r.body.error).toBe('app_window_unavailable');
  expect(audits).toEqual([]);
});
