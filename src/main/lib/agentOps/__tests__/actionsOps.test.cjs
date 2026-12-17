'use strict';
const { EventEmitter } = require('events');
const { registerAgentOpsRoutes } = require('../agentOps.cjs');
const actionsOps = require('../ops/actions.cjs');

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

const EPIC = 'a1b2c3d4';
const FNS = ['runNow', 'forceTick', 'rescan', 'adoptPrd', 'setPrdDisposition', 'clearQueue', 'interruptJob', 'continueJob',
  'previewList', 'previewScripts', 'previewStart', 'previewStop', 'watcherList', 'watcherAdd', 'watcherRemove', 'watcherKillTab',
  'installGuard', 'prereqsFix'];

function setup(over = {}) {
  const routes = {};
  const calls = [];
  const actionsImpl = {};
  for (const f of FNS) actionsImpl[f] = async (...args) => { calls.push([f, ...args]); return { ok: true, f }; };
  Object.assign(actionsImpl, over);
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: actionsOps,
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findHumanPromptContaining: (s, q) => (q === 'yes' ? { text: q, at: 1 } : null),
    findAffirmedQuestion: () => null,
    appendAuditEvent: () => {},
    actionsImpl,
  });
  let n = 0;
  const call = async (kind, op, args, quote = 'yes') => {
    const res = mkRes();
    const body = { op, args, originClaudeSessionId: `s${n++}` };
    if (quote) body.humanRequestQuote = quote;
    await routes[`/admin/ops/${kind}`](mkReq(JSON.stringify(body)), res);
    return res;
  };
  return { call, calls };
}

// [op, kind, humanQuote, args, expected impl call]
const CASES = [
  ['scheduler.run_now', 'set', false, {}, ['runNow']],
  ['scheduler.force_tick', 'set', false, {}, ['forceTick']],
  ['scheduler.rescan', 'set', false, {}, ['rescan']],
  ['scheduler.adopt_prd', 'set', false, { slug: 'foo-bar' }, ['adoptPrd', { slug: 'foo-bar' }]],
  ['scheduler.set_disposition', 'set', true, { slug: 'foo', disposition: 'new-head' }, ['setPrdDisposition', { slug: 'foo', disposition: 'new-head' }]],
  ['scheduler.clear_queue', 'set', true, {}, ['clearQueue']],
  ['scheduler.interrupt_job', 'set', true, { slug: 'foo', cwd: '/p' }, ['interruptJob', 'foo', { cwd: '/p', source: 'agent-op' }]],
  ['scheduler.continue_job', 'set', true, { slug: 'foo' }, ['continueJob', 'foo', { cwd: undefined }]],
  ['preview.list', 'get', false, {}, ['previewList']],
  ['preview.scripts', 'get', false, { cwd: '/p', epicId: EPIC }, ['previewScripts', { cwd: '/p', epicId: EPIC }]],
  ['preview.start', 'set', false, { cwd: '/p', epicId: EPIC, script: 'dev' }, ['previewStart', { cwd: '/p', epicId: EPIC, script: 'dev' }]],
  ['preview.stop', 'set', false, { epicId: EPIC }, ['previewStop', EPIC]],
  ['watcher.list', 'get', false, { tabId: 't1' }, ['watcherList', { tabId: 't1' }]],
  ['watcher.add', 'set', true, { tabId: 't1', command: 'npm run watch' }, ['watcherAdd', { tabId: 't1', label: '', command: 'npm run watch' }]],
  ['watcher.remove', 'set', false, { watcherId: 'w1' }, ['watcherRemove', { watcherId: 'w1' }]],
  ['watcher.kill_tab', 'set', false, { tabId: 't1' }, ['watcherKillTab', { tabId: 't1' }]],
  ['guard.install', 'set', true, { guard: 'prd-write-guard', cwd: '/p' }, ['installGuard', 'prd-write-guard', { cwd: '/p' }]],
  ['app.prereqs_fix', 'set', true, { id: 'claude' }, ['prereqsFix', 'claude']],
];

describe('actions agent ops', () => {
  it('declares exactly the expected ops with kinds and humanQuote defaults; no write-prd op', () => {
    const by = Object.fromEntries(actionsOps.map((o) => [o.name, o]));
    expect(Object.keys(by).sort()).toEqual(CASES.map((c) => c[0]).sort());
    for (const [name, kind, hq] of CASES) {
      expect(by[name].kind).toBe(kind);
      expect(by[name].humanQuote).toBe(hq);
    }
    expect(Object.keys(by).some((n) => /write_prd/.test(n))).toBe(false);
  });

  for (const [name, kind, hq, args, expected] of CASES) {
    it(`${name} calls its injected function`, async () => {
      const { call, calls } = setup();
      const res = await call(kind, name, args, hq ? 'yes' : null);
      expect(res.status).toBe(200);
      expect(res.body.result).toEqual({ ok: true, f: expected[0] });
      expect(calls).toEqual([expected]);
    });
  }

  it('humanQuote ops refuse without a verified quote', async () => {
    const { call, calls } = setup();
    const res = await call('set', 'scheduler.clear_queue', {}, 'nope');
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('an { ok:false } result is op_failed', async () => {
    const { call } = setup({ rescan: async () => ({ ok: false, message: 'boom' }) });
    const res = await call('set', 'scheduler.rescan', {}, null);
    expect(res.status).toBe(500);
    expect(res.body.reason).toBe('boom');
  });

  it('bad args are rejected before run (unknown guard, bad preview script)', async () => {
    const { call, calls } = setup();
    expect((await call('set', 'guard.install', { guard: 'nope', cwd: '/p' })).status).toBe(400);
    expect((await call('set', 'preview.start', { cwd: '/p', epicId: EPIC, script: '--inspect' }, null)).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('GUARDS matches delegationReadiness installers', () => {
    expect([...actionsOps.GUARDS].sort()).toEqual([...require('../../epic/delegationReadiness.cjs').GUARD_NAMES].sort());
  });
});
