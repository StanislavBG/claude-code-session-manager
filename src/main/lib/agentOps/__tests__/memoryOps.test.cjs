'use strict';
const { EventEmitter } = require('events');
const { registerAgentOpsRoutes } = require('../agentOps.cjs');
const memoryOps = require('../ops/memory.cjs');
const memoryAssist = require('../../../memoryAssist.cjs');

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

const FNS = ['list', 'read', 'write', 'create', 'deleteEntry', 'stale', 'agents', 'verifyEntry', 'archiveEntry',
  'restoreEntry', 'listArchivedEntries', 'askMemory', 'proposeFix', 'aggregate'];

function setup() {
  const routes = {};
  const calls = [];
  const memoryImpl = {};
  for (const f of FNS) memoryImpl[f] = (a) => { calls.push([f, a]); return { fn: f }; };
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: memoryOps,
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findHumanPromptContaining: (s, q) => (q === 'yes' ? { text: q, at: 1 } : null),
    findAffirmedQuestion: () => null,
    appendAuditEvent: () => {},
    memoryImpl,
  });
  let n = 0;
  const call = async (kind, op, args, quote) => {
    const res = mkRes();
    const body = { op, args, originClaudeSessionId: `s${n++}`, ...(quote ? { humanRequestQuote: quote } : {}) };
    await routes[`/admin/ops/${kind}`](mkReq(JSON.stringify(body)), res);
    return res;
  };
  return { call, calls };
}

const W = { workspace: 'ws' };
const CASES = [
  ['memory.list', 'get', W, 'list'],
  ['memory.read', 'get', { ...W, name: 'a.md' }, 'read'],
  ['memory.list_archived', 'get', W, 'listArchivedEntries'],
  ['memory.stale', 'get', W, 'stale'],
  ['memory.aggregate', 'get', W, 'aggregate'],
  ['memory.agents', 'get', {}, 'agents'],
  ['memory.ask', 'get', { ...W, question: 'why?' }, 'askMemory'],
  ['memory.write', 'set', { ...W, name: 'a.md', content: 'x' }, 'write'],
  ['memory.create', 'set', { ...W, name: 'a.md', description: 'd' }, 'create'],
  ['memory.restore', 'set', { ...W, name: 'a.md' }, 'restoreEntry'],
  ['memory.verify', 'set', { ...W, name: 'a.md' }, 'verifyEntry'],
  ['memory.propose_fix', 'set', { ...W, name: 'a.md', cwd: '/p' }, 'proposeFix'],
  ['memory.delete', 'set', { ...W, name: 'a.md' }, 'deleteEntry', 'yes'],
  ['memory.archive', 'set', { ...W, name: 'a.md' }, 'archiveEntry', 'yes'],
];

for (const [op, kind, args, fn, quote] of CASES) {
  test(`${op} calls memoryTool ${fn}`, async () => {
    const { call, calls } = setup();
    const res = await call(kind, op, args, quote);
    expect(res.status).toBe(200);
    expect(res.body.result).toEqual({ fn });
    expect(calls.map((c) => c[0])).toEqual([fn]);
  });
}

test('ops.list humanQuote: delete/archive true, other sets + gets false', async () => {
  const { call } = setup();
  const res = await call('get', 'ops.list', {});
  const by = Object.fromEntries(res.body.result.map((r) => [r.name, r]));
  expect(by['memory.delete'].humanQuote).toBe(true);
  expect(by['memory.archive'].humanQuote).toBe(true);
  for (const n of ['memory.write', 'memory.create', 'memory.restore', 'memory.verify', 'memory.propose_fix',
    'memory.list', 'memory.read', 'memory.list_archived', 'memory.stale', 'memory.aggregate', 'memory.agents', 'memory.ask']) {
    expect(by[n].humanQuote).toBe(false);
  }
});

test.each(['memory.delete', 'memory.archive'])('%s refused without a quote', async (op) => {
  const { call, calls } = setup();
  const res = await call('set', op, { ...W, name: 'a.md' });
  expect(res.status).toBe(403);
  expect(res.body.error).toBe('human_request_unverified');
  expect(calls).toEqual([]);
});

test('args use the ipcSchemas schemas (invalid slug rejected)', async () => {
  const { call } = setup();
  const res = await call('get', 'memory.read', { ...W, name: '../x' });
  expect(res.status).toBe(400);
  expect(res.body.error).toBe('invalid_args');
});

// ac-3: memory.ask reuses memoryAssist.ask, which DOES call claude -p — via
// runGated, which pins the model and takes a sessionSlots slot. Nothing new spawns.
test('memory.ask reuse: claude -p is model-pinned and slot-gated', async () => {
  const slotCalls = [];
  const sessionSlots = { acquire: (k) => { slotCalls.push(['acquire', k]); return 't1'; }, release: (t) => slotCalls.push(['release', t]) };
  let opts = null;
  const runClaudeP = async (_p, o) => { opts = o; return { ok: true, out: '{"answer":"a","citations":["x.md"]}' }; };
  const r = await memoryAssist.ask({ question: 'q', dir: '/d', cwd: '/p' },
    { sessionSlots, runClaudeP, readDir: async () => [{ name: 'x.md', body: 'hi', mtimeMs: 1 }] });
  expect(r).toEqual({ ok: true, answer: 'a', citations: ['x.md'] });
  expect(typeof opts.model).toBe('string');
  expect(opts.model.length).toBeGreaterThan(0);
  expect(slotCalls).toEqual([['acquire', 'memory-assist:ask'], ['release', 't1']]);
});
