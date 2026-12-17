'use strict';
import { test, expect } from 'vitest';
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { registerAgentOpsRoutes } = require('../agentOps.cjs');
const viewsOps = require('../ops/views.cjs');
const { scrubSecrets } = require('../scrubSecrets.cjs');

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

function setup(viewsImpl) {
  const routes = {};
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, { ops: viewsOps, viewsImpl });
  return async (op, args) => {
    const res = mkRes();
    await routes['/admin/ops/get'](mkReq(JSON.stringify({ op, args })), res);
    return res;
  };
}

test('every view op is a get op and every member is strict', () => {
  for (const op of viewsOps) expect(op.kind, op.name).toBe('get');
  expect(viewsOps.map((o) => o.name)).toEqual(expect.arrayContaining(['agents.view', 'config.view', 'desktop.view', 'web_remote.view']));
});

test('unknown what, missing required arg and extra key answer 400 invalid_args', async () => {
  const call = setup({});
  for (const [op, args] of [
    ['config.view', { what: 'nope', path: '/x' }],
    ['config.view', { what: 'read_json' }],
    ['agents.view', { what: 'persona_body', cwd: '/p' }],
    ['voice.view', {}],
    ['desktop.view', { what: 'settings', extra: 1 }],
  ]) {
    const r = await call(op, args);
    expect(r.status, `${op} ${JSON.stringify(args)}`).toBe(400);
    expect(r.body.error).toBe('invalid_args');
  }
});

test('config.view refuses a credential file and never reads it', async () => {
  let read = 0;
  const call = setup({ configReadJson: () => { read++; return { ok: true }; }, configReadText: () => { read++; return 'x'; } });
  for (const [what, p] of [['read_json', '/home/u/.claude/.credentials.json'], ['read_text', '/home/u/.config/app/secrets.txt'],
    ['list_dir', '/home/u/tokens'], ['read_text', '/home/u/.netrc']]) {
    const r = await call('config.view', { what, path: p });
    expect(r.status, p).toBe(500);
    expect(r.body.reason).toMatch(/refuses credential/);
  }
  expect(read).toBe(0);
});

test('config.view list_dir hides credential entries; plain reads pass', async () => {
  const call = setup({
    configListDir: () => [{ name: 'settings.json' }, { name: '.credentials.json' }],
    configReadJson: (p) => ({ ok: true, data: { p, apiKey: 'k', model: 'opus' } }),
  });
  const ls = await call('config.view', { what: 'list_dir', path: '/home/u/.claude' });
  expect(ls.body.result).toEqual([{ name: 'settings.json' }]);
  const rj = await call('config.view', { what: 'read_json', path: '/home/u/.claude/settings.json' });
  expect(rj.body.result).toEqual({ ok: true, data: { p: '/home/u/.claude/settings.json', model: 'opus' } });
});

test('web_remote, desktop, feedback and telemetry views strip tokens and pairing codes', async () => {
  const call = setup({
    webRemoteServicesList: async () => ({ ok: true, services: [{ id: 's1', deviceToken: 't', pairingCode: '123456', name: 'kiln' }] }),
    desktopSettings: () => ({ enabled: true, controlToken: 'x' }),
    ownerInfo: () => ({ owner: true, ownerToken: 'x', deviceSecret: 'y' }),
    telemetryStatus: () => ({ enabled: true, apiKey: 'z' }),
  });
  expect((await call('web_remote.view', { what: 'services_list' })).body.result)
    .toEqual({ ok: true, services: [{ id: 's1', name: 'kiln' }] });
  expect((await call('desktop.view', { what: 'settings' })).body.result).toEqual({ ok: true, settings: { enabled: true } });
  expect((await call('feedback.view', { what: 'owner_info' })).body.result).toEqual({ owner: true });
  expect((await call('telemetry.view', { what: 'status' })).body.result).toEqual({ enabled: true });
});

test('dispatch: each what reaches its impl function with the IPC arguments', async () => {
  const seen = [];
  const rec = (n) => (...a) => { seen.push([n, a]); return { n }; };
  const call = setup({
    personaBody: rec('personaBody'), agentCliDetect: rec('agentCliDetect'), queueHealth: rec('queueHealth'),
    macroJobStatus: rec('macroJobStatus'), transcriptPath: rec('transcriptPath'), mcpCheckServer: rec('mcpCheckServer'),
    validatePath: rec('validatePath'), worktreeDisabled: () => true, taskSwitch: () => ({ enabled: true, changedAt: 't', by: 'ui' }),
    voiceEngineStatus: rec('voiceEngineStatus'), needsYouOpen: async () => [{ id: 1 }],
  });
  expect((await call('agents.view', { what: 'persona_body', cwd: '/p', name: 'dev-lead' })).body.result).toEqual({ n: 'personaBody' });
  await call('agents.view', { what: 'cli_detect' });
  await call('scheduler.view', { what: 'queue_health' });
  await call('scheduler.view', { what: 'macro_job_status', cwd: '/p' });
  await call('transcript.view', { what: 'path', cwd: '/p', sessionUuid: 'u' });
  await call('voice.view', { what: 'engine_status' });
  expect((await call('project.view', { what: 'worktree_disabled', cwd: '/p' })).body.result).toEqual({ disabled: true });
  expect((await call('project.view', { what: 'task_switch', cwd: '/p' })).body.result).toEqual({ ok: true, enabled: true, changedAt: 't', by: 'ui' });
  expect((await call('feedback.view', { what: 'needs_you' })).body.result).toEqual({ ok: true, items: [{ id: 1 }] });
  expect(seen).toEqual([
    ['personaBody', [{ cwd: '/p', name: 'dev-lead' }]],
    ['agentCliDetect', [{ refresh: false }]],
    ['queueHealth', [null]],
    ['macroJobStatus', [{ cwd: '/p' }]],
    ['transcriptPath', ['/p', 'u']],
    ['voiceEngineStatus', []],
    ['validatePath', ['/p']],
  ]);
});

test('scrubSecrets is shared with insights and no view calls allProjectCwds', () => {
  expect(scrubSecrets({ a: 1, token: 2, nested: [{ secret: 3, b: 4 }] })).toEqual({ a: 1, nested: [{ b: 4 }] });
  const insights = fs.readFileSync(path.join(__dirname, '../ops/insights.cjs'), 'utf8');
  expect(insights).toMatch(/require\('\.\.\/scrubSecrets\.cjs'\)/);
  const views = fs.readFileSync(path.join(__dirname, '../ops/views.cjs'), 'utf8');
  expect(views).not.toMatch(/allProjectCwds|activeProjectCwds/);
});
