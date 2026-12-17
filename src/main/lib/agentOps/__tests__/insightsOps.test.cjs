'use strict';
const { EventEmitter } = require('events');
const { registerAgentOpsRoutes } = require('../agentOps.cjs');
const insightsOps = require('../ops/insights.cjs');
const activeSessions = require('../../activeSessions.cjs');

function mkReq(body) {
  const req = new EventEmitter();
  req.destroy = () => {};
  setImmediate(() => { req.emit('data', Buffer.from(body)); req.emit('end'); });
  return req;
}
function mkRes() {
  const res = { status: 0, body: null, raw: '' };
  res.writeHead = (st) => { res.status = st; };
  res.end = (b) => { res.raw = String(b); res.body = JSON.parse(b); };
  return res;
}

const FNS = ['historyAggregate', 'historyScanProjects', 'historyDashboard', 'loopEfficiency', 'validationQuality',
  'delegationStats', 'listExchanges', 'modelsCatalog', 'transcriptPage', 'transcriptUsage', 'seedStatus', 'prereqs',
  'delegationReadiness', 'gitStatus', 'epicChanges', 'scheduleState', 'scheduleHealth', 'scheduleLog', 'scheduleHistory'];

function setup() {
  const routes = {};
  const calls = [];
  const insightsImpl = {
    billingFetch: () => { calls.push(['billingFetch']); return { kind: 'ok', data: { token: 'x', accessToken: 'y', pct: 5, nested: [{ accessToken: 'y' }] } }; },
  };
  for (const f of FNS) insightsImpl[f] = (a) => { calls.push([f, a]); return { fn: f }; };
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: insightsOps,
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findHumanPromptContaining: () => null,
    findAffirmedQuestion: () => null,
    appendAuditEvent: () => {},
    getBootStatus: () => ({ version: '9.9.9', claudeBin: { foundOnDisk: true }, homeSelfCheck: { ok: true } }),
    insightsImpl,
  });
  let n = 0;
  const call = async (kind, op, args) => {
    const res = mkRes();
    await routes[`/admin/ops/${kind}`](mkReq(JSON.stringify({ op, args, originClaudeSessionId: `s${n++}` })), res);
    return res;
  };
  return { call, calls };
}

const EPIC = 'a1b2c3d4';
const CASES = [
  ['history.get', { kind: 'aggregate', fromDate: '2026-01-01' }, 'historyAggregate'],
  ['history.get', { kind: 'dashboard', rangeDays: 60 }, 'historyDashboard'],
  ['history.get', { kind: 'loop_efficiency' }, 'loopEfficiency'],
  ['history.get', { kind: 'scan_projects' }, 'historyScanProjects'],
  ['history.get', { kind: 'validation_quality' }, 'validationQuality'],
  ['billing.usage', {}, 'billingFetch'],
  ['epic.delegation_stats', { cwd: '/p', epicId: EPIC }, 'delegationStats'],
  ['exchanges.list', { cwd: '/p' }, 'listExchanges'],
  ['models.catalog', {}, 'modelsCatalog'],
  ['transcript.page', { tabId: 't', startLine: 0, endLine: 10 }, 'transcriptPage'],
  ['transcript.usage', { cwd: '/p', sessionIds: [] }, 'transcriptUsage'],
  ['app.status', { cwd: '/p' }, 'delegationReadiness'],
  ['git.status', { cwd: '/p' }, 'gitStatus'],
  ['epic.changes', { cwd: '/p', epicId: EPIC }, 'epicChanges'],
  ['scheduler.state', {}, 'scheduleState'],
  ['scheduler.health', {}, 'scheduleHealth'],
  ['scheduler.log', { slug: 'a-b', runId: '2026-01-01T00-00-00' }, 'scheduleLog'],
  ['scheduler.history', { limit: 5 }, 'scheduleHistory'],
];

describe('insights agent ops', () => {
  let orig;
  beforeEach(() => { orig = activeSessions.allProjectCwds; activeSessions.allProjectCwds = () => { throw new Error('hot path'); }; });
  afterEach(() => { activeSessions.allProjectCwds = orig; });

  it('every op is a get with no human quote', () => {
    expect(insightsOps.length).toBe(14);
    for (const op of insightsOps) { expect(op.kind).toBe('get'); expect(op.humanQuote).toBe(false); }
  });

  for (const [op, args, fn] of CASES) {
    it(`${op} ${JSON.stringify(args)} -> ${fn}`, async () => {
      const { call, calls } = setup();
      const res = await call('get', op, args);
      expect(res.status, res.raw).toBe(200);
      expect(calls.map((c) => c[0])).toContain(fn);
    });
  }

  it('app.status assembles boot values and probes', async () => {
    const { call } = setup();
    const res = await call('get', 'app.status', {});
    expect(res.body.result).toMatchObject({ version: '9.9.9', claudeBinStatus: { foundOnDisk: true }, homeSelfCheck: { ok: true },
      seedStatus: { fn: 'seedStatus' }, prereqs: { fn: 'prereqs' }, delegationReadiness: null });
  });

  it('billing.usage never returns credential values', async () => {
    const { call } = setup();
    const res = await call('get', 'billing.usage', {});
    expect(res.status).toBe(200);
    expect(res.body.result.data.pct).toBe(5);
    const json = JSON.stringify(res.body.result);
    expect(json).not.toContain('"x"');
    expect(json).not.toContain('"y"');
    expect(json).not.toMatch(/token/i);
  });
});
