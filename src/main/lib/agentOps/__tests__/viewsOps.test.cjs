'use strict';
import { test, expect } from 'vitest';
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
// Temp HOME with real files, set before config.cjs loads (its allowed roots read home at load).
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'views-home-')));
process.env.HOME = HOME;
const write = (rel, body) => { const f = path.join(HOME, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; };
write('.claude/settings.json', '{"apiKey":"sk-ant-xyz","model":"opus"}');
write('.claude/.credentials.json', '{"claudeAiOauth":{"accessToken":"sk-ant-oat-secret"}}');
fs.symlinkSync(path.join(HOME, '.claude/.credentials.json'), path.join(HOME, '.claude/creds-link.json'));
write('.config/gh/hosts.yml', 'github.com:\n  oauth_token: ghp_abc\n');
write('.docker/config.json', '{"auths":{}}');
write('.claude/rules/valid_input.md', 'rules ok');
write('.claude/skills/android_notes.md', 'notes ok');
write('.claude.json', '{"x":1}');
const { registerAgentOpsRoutes } = require('../agentOps.cjs');
const viewsOps = require('../ops/views.cjs');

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

test('config.view refuses credential, symlinked and out-of-root paths and never reads them', async () => {
  const call = setup({});
  for (const [what, rel] of [['read_json', '.claude/.credentials.json'], ['read_text', '.claude/creds-link.json'],
    ['read_text', '.config/gh/hosts.yml'], ['read_json', '.docker/config.json'], ['read_json', '.claude.json'],
    ['list_dir', '.config'], ['exists', '.ssh/id_rsa']]) {
    const r = await call('config.view', { what, path: path.join(HOME, rel) });
    expect(r.status, rel).toBe(500);
    expect(r.body).toMatchObject({ error: 'op_failed', reason: 'path_not_allowed' });
  }
});

test('config.view redacts secrets in read_json and read_text, raw included', async () => {
  const call = setup({});
  const rj = await call('config.view', { what: 'read_json', path: path.join(HOME, '.claude/settings.json') });
  expect(rj.status).toBe(200);
  expect(JSON.stringify(rj.body)).not.toContain('sk-ant-xyz');
  expect(rj.body.result.data.model).toBe('opus');
  const rt = await call('config.view', { what: 'read_text', path: path.join(HOME, '.claude/settings.json') });
  expect(JSON.stringify(rt.body)).not.toContain('sk-ant-xyz');
});

test('config.view list_dir hides credential files and symlinks to them; plain files stay readable', async () => {
  const call = setup({});
  const ls = await call('config.view', { what: 'list_dir', path: path.join(HOME, '.claude'), opts: { includeHidden: true } });
  const names = ls.body.result.entries.map((e) => e.name);
  expect(names).toContain('settings.json');
  expect(names).not.toContain('.credentials.json');
  expect(names).not.toContain('creds-link.json');
  for (const rel of ['.claude/rules/valid_input.md', '.claude/skills/android_notes.md']) {
    const r = await call('config.view', { what: 'read_text', path: path.join(HOME, rel) });
    expect(r.status, rel).toBe(200);
    expect(r.body.result.text).toMatch(/ok$/);
  }
  const ex = await call('config.view', { what: 'exists', path: path.join(HOME, '.claude/missing.json') });
  expect(ex.status).toBe(200);
  expect(ex.body.result).toBe(false);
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
