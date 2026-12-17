'use strict';
const { EventEmitter } = require('events');
const { registerAgentOpsRoutes } = require('../agentOps.cjs');
const settingsOps = require('../ops/settings.cjs');
const { APP_SETTINGS_FILES } = settingsOps;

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

const TELEMETRY = {
  enabled: false, installId: 'i', endpoint: 'https://x', noticeAckedAt: null,
  lastMachineReportAt: null, lastMachineReportVersion: '', lastDailyFlushAt: null, schemaVersion: 1,
};

function setup() {
  const routes = {};
  const calls = [];
  const sent = [];
  const rec = (name, ret) => (...args) => { calls.push([name, ...args]); return typeof ret === 'function' ? ret(...args) : ret; };
  const settingsImpl = {
    validatePath: rec('validatePath', (p) => p),
    claudeRead: rec('claudeRead', { path: '/h/.claude/settings.json', data: { model: 'x' } }),
    claudePatch: rec('claudePatch', { ok: true, path: '/h/.claude/settings.json', data: { model: 'y' } }),
    readJson: rec('readJson', { exists: true, data: { a: 1 } }),
    writeRendererJson: rec('writeRendererJson', { ok: true, mtimeMs: 1 }),
    getTelemetry: rec('getTelemetry', { enabled: true }),
    setTelemetry: rec('setTelemetry', { ok: true }),
    telemetryPath: () => '/h/telemetry.json',
    getOtel: rec('getOtel', { enabled: false }),
    setOtel: rec('setOtel', { ok: true, error: null }),
    otelPath: () => '/h/otel.json',
    getToolRisk: rec('getToolRisk', { ok: true, marks: {} }),
    setToolRisk: rec('setToolRisk', { ok: true, path: '/h/tool-risk.json' }),
    getOpsRetention: rec('getOpsRetention', { days: 7 }),
    setOpsRetention: rec('setOpsRetention', { days: 3 }),
    opsRetentionPath: () => '/h/ops-retention.json',
    getUpdater: rec('getUpdater', { enabled: true }),
    setUpdater: rec('setUpdater', { enabled: false }),
    getLoginItem: rec('getLoginItem', { enabled: false }),
    setLoginItem: rec('setLoginItem', { ok: true, status: { enabled: true } }),
    getScheduler: rec('getScheduler', { enabled: true }),
    setScheduler: rec('setScheduler', { ok: true, config: { enabled: false } }),
  };
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: settingsOps,
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findHumanPromptContaining: (s, q) => (q === 'yes' ? { text: q, at: 1 } : null),
    findAffirmedQuestion: () => null,
    appendAuditEvent: () => {},
    sendToRenderer: (ch, payload) => sent.push([ch, payload]),
    settingsImpl,
  });
  let n = 0;
  const call = async (kind, op, args) => {
    const res = mkRes();
    // a fresh quote per call so single-use never collides across cases
    const quote = 'yes';
    const body = { op, args, originClaudeSessionId: `s${n++}`, humanRequestQuote: quote };
    await routes[`/admin/ops/${kind}`](mkReq(JSON.stringify(body)), res);
    return res;
  };
  return { call, calls, sent };
}

const GETS = [
  ['claude.config', { fileId: 'settings', scope: 'user' }, 'claudeRead', { path: '/h/.claude/settings.json', data: { model: 'x' } }],
  ['app.settings', { file: 'appPrefs' }, 'readJson', { a: 1 }],
  ['app.option', { option: 'telemetry' }, 'getTelemetry', { enabled: true }],
  ['app.option', { option: 'otel' }, 'getOtel', { enabled: false }],
  ['app.option', { option: 'toolRisk', value: { scope: 'user' } }, 'getToolRisk', { ok: true, marks: {} }],
  ['app.option', { option: 'opsRetention' }, 'getOpsRetention', { days: 7 }],
  ['app.option', { option: 'updater' }, 'getUpdater', { enabled: true }],
  ['app.option', { option: 'loginItem' }, 'getLoginItem', { enabled: false }],
  ['scheduler.config', {}, 'getScheduler', { enabled: true }],
];

test.each(GETS)('get %s %j returns data', async (op, args, fn, data) => {
  const { call, calls, sent } = setup();
  const res = await call('get', op, args);
  expect(res.status).toBe(200);
  expect(res.body.result).toEqual(data);
  expect(calls.some((c) => c[0] === fn)).toBe(true);
  expect(sent).toEqual([]);
});

// [op, args, setter, expected setter arg, area, path]
const SETS = [
  ['claude.patch', { fileId: 'settings', scope: 'user', keyPath: ['model'], value: 'y' }, 'claudePatch',
    { fileId: 'settings', scope: 'user', keyPath: ['model'], value: 'y' }, 'claude', '/h/.claude/settings.json'],
  ['app.settings_set', { file: 'appPrefs', patch: { b: 2 } }, 'writeRendererJson', APP_SETTINGS_FILES.appPrefs, 'app', APP_SETTINGS_FILES.appPrefs],
  ['app.option_set', { option: 'telemetry', value: TELEMETRY }, 'setTelemetry', TELEMETRY, 'telemetry', '/h/telemetry.json'],
  ['app.option_set', { option: 'otel', value: { enabled: true } }, 'setOtel', { enabled: true }, 'otel', '/h/otel.json'],
  ['app.option_set', { option: 'toolRisk', value: { scope: 'user', marks: {} } }, 'setToolRisk', { scope: 'user', marks: {} }, 'toolRisk', '/h/tool-risk.json'],
  ['app.option_set', { option: 'opsRetention', value: { days: 3 } }, 'setOpsRetention', { days: 3 }, 'opsRetention', '/h/ops-retention.json'],
  ['app.option_set', { option: 'updater', value: false }, 'setUpdater', false, 'updater', ''],
  ['app.option_set', { option: 'loginItem', value: true }, 'setLoginItem', true, 'loginItem', ''],
  ['scheduler.config_set', { enabled: false }, 'setScheduler', { enabled: false }, 'scheduler', ''],
];

test.each(SETS)('set %s %j calls the setter and emits once', async (op, args, fn, arg0, area, p) => {
  const { call, calls, sent } = setup();
  const res = await call('set', op, args);
  expect(res.status).toBe(200);
  const c = calls.filter((x) => x[0] === fn);
  expect(c).toHaveLength(1);
  expect(c[0][1]).toEqual(arg0);
  expect(sent).toHaveLength(1);
  expect(sent[0][0]).toBe('config:changed');
  expect(sent[0][1]).toEqual({ path: p, mtimeMs: expect.any(Number), kind: 'change', area });
});

test('app.settings_set merges the patch over the current file', async () => {
  const { call, calls } = setup();
  await call('set', 'app.settings_set', { file: 'appPrefs', patch: { b: 2 } });
  expect(calls.find((x) => x[0] === 'writeRendererJson')[2]).toEqual({ a: 1, b: 2 });
});

const BAD = [
  ['set', 'claude.patch', { fileId: 'nope', scope: 'user', keyPath: ['a'] }],
  ['set', 'app.settings_set', { file: '/etc/passwd', patch: {} }],
  ['get', 'app.settings', { file: 'other' }],
  ['set', 'app.option_set', { option: 'updater', value: 'yes' }],
  ['set', 'app.option_set', { option: 'nope', value: 1 }],
  ['set', 'app.option_set', { option: 'telemetry', value: { enabled: true } }],
  ['get', 'app.option', { option: 'bogus' }],
  ['set', 'scheduler.config_set', { offsetMinutes: 999 }],
];

test.each(BAD)('%s %s rejects bad args %j', async (kind, op, args) => {
  const { call, calls, sent } = setup();
  const res = await call(kind, op, args);
  expect(res.status).toBe(400);
  expect(res.body.error).toBe('invalid_args');
  expect(calls.filter((c) => c[0] !== 'validatePath')).toEqual([]);
  expect(sent).toEqual([]);
});

test('ops.list shows humanQuote true for the sets, false for the gets', async () => {
  const { call } = setup();
  const res = await call('get', 'ops.list', {});
  const by = Object.fromEntries(res.body.result.map((r) => [r.name, r]));
  for (const n of ['claude.patch', 'app.settings_set', 'app.option_set', 'scheduler.config_set']) expect(by[n].humanQuote).toBe(true);
  for (const n of ['claude.config', 'app.settings', 'app.option', 'scheduler.config']) expect(by[n].humanQuote).toBe(false);
  for (const n of Object.keys(by)) if (n !== 'ops.list') expect(by[n].summary).toMatch(/per-Epic/);
});

test('a set without a verified human quote is refused', async () => {
  const { calls } = setup();
  const routes = {};
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: settingsOps, resolveProjectContext: () => ({ epicId: 'E1' }),
    findHumanPromptContaining: () => null, findAffirmedQuestion: () => null, appendAuditEvent: () => {},
  });
  const res = mkRes();
  await routes['/admin/ops/set'](mkReq(JSON.stringify({ op: 'scheduler.config_set', args: {}, originClaudeSessionId: 's' })), res);
  expect(res.status).toBe(403);
  expect(calls).toEqual([]);
});
