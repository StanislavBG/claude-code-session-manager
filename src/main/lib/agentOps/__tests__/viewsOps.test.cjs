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
const ENV = { env: { OPENAI_KEY: 'sk-proj-a', STRIPE_SK: 'sk_live_b', DATABASE_URL: 'postgres://u:pw@h/db' }, headers: { X: 'y' } };
write('.claude/proj-settings.json', JSON.stringify({ ...ENV, note: 'db postgres://u:pw@h/db', mcpServers: { s: { ...ENV, auth: { k: 'v1' } } } }));
write('.claude/.mcp.json', JSON.stringify({ mcpServers: { s: { command: 'x', ...ENV } } }));
write('.claude/notes.md', 'password: hunter2\nAPI=sk-proj-c\nfine line\n@~/.ssh/config\n');
write('proj/CLAUDE.md', 'hi');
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

// Default caller = an interactive Epic session (cwd null); { interactive: false } = a script/job without an Epic.
function setup(viewsImpl, { interactive = true, cwd = null } = {}) {
  const routes = {};
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: viewsOps, viewsImpl, resolveProjectContext: () => (interactive ? { epicId: 'e1', cwd } : { epicId: null, cwd }),
  });
  return async (op, args) => {
    const res = mkRes();
    await routes['/admin/ops/get'](mkReq(JSON.stringify({ op, args, originClaudeSessionId: 's1' })), res);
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
  expect(rj.body.result).not.toHaveProperty('raw');
});

test('config.view read_json redacts env/headers/auth subtrees structurally and answers { data } only', async () => {
  const call = setup({});
  for (const rel of ['.claude/proj-settings.json', '.claude/.mcp.json']) {
    const r = await call('config.view', { what: 'read_json', path: path.join(HOME, rel) });
    expect(r.status, rel).toBe(200);
    expect(Object.keys(r.body.result)).toEqual(['data']);
    const out = JSON.stringify(r.body);
    for (const leak of ['sk-proj-a', 'sk_live_b', 'pw@', '"y"', 'v1']) expect(out, `${rel} ${leak}`).not.toContain(leak);
  }
});

test('config.view read_text: .md only, secrets scrubbed; null cwd refuses project roots; imports outside roots dropped', async () => {
  const call = setup({});
  const md = await call('config.view', { what: 'read_text', path: path.join(HOME, '.claude/notes.md') });
  expect(md.status).toBe(200);
  expect(md.body.result.text).toContain('fine line');
  for (const leak of ['hunter2', 'sk-proj-c']) expect(JSON.stringify(md.body)).not.toContain(leak);
  for (const rel of ['.claude/settings.json', 'proj/CLAUDE.md']) {
    const r = await call('config.view', { what: 'read_text', path: path.join(HOME, rel) });
    expect(r.body, rel).toMatchObject({ error: 'op_failed', reason: 'path_not_allowed' });
  }
  const call2 = setup({ configParseImports: () => ({ ok: true, imports: [
    { path: path.join(HOME, '.ssh/config') }, { path: path.join(HOME, '.claude/notes.md') }] }) });
  const pi = await call2('config.view', { what: 'parse_imports', path: path.join(HOME, '.claude/notes.md') });
  expect(pi.body.result.imports.map((e) => e.path)).toEqual([path.join(HOME, '.claude/notes.md')]);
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

test('agents.view missions and context_start reach their readers, keep the token count, and refuse bad payloads', async () => {
  const seen = [];
  const start = { tokens: 41234, measuredAt: '2026-12-24T00:00:00.000Z', claudeSessionId: 'c1', model: 'claude-opus' };
  const call = setup({
    missions: (a) => { seen.push(['missions', a]); return [{ id: 'build' }]; },
    contextStart: async (a) => { seen.push(['contextStart', a]); return start; },
  });
  for (const args of [{ what: 'missions', cwd: '' }, { what: 'missions', extra: 1 }, { what: 'context_start' }, { what: 'context_start', cwd: '/p', extra: 1 }]) {
    const r = await call('agents.view', args);
    expect(r.status, JSON.stringify(args)).toBe(400);
    expect(r.body.error).toBe('invalid_args');
  }
  expect(seen).toEqual([]);
  expect((await call('agents.view', { what: 'missions' })).body.result).toEqual([{ id: 'build' }]);
  expect((await call('agents.view', { what: 'context_start', cwd: '/p', agentType: 'sm' })).body.result).toEqual(start);
  expect(seen).toEqual([['missions', {}], ['contextStart', { cwd: '/p', agentType: 'sm' }]]);
});

test('sensitive views refuse a caller without an interactive Epic; ops.list shows the flag; other gets answer 200', async () => {
  const call = setup({ mcpStatus: () => ({ ok: true }), transcriptReadRef: () => 'x', desktopSettings: () => ({ enabled: true }) }, { interactive: false });
  for (const [op, args] of [['config.view', { what: 'exists', path: path.join(HOME, '.claude/settings.json') }],
    ['transcript.view', { what: 'read_ref', filePath: '/f', byteOffset: 0, byteLength: 10 }], ['mcp.view', { what: 'status' }]]) {
    const r = await call(op, args);
    expect(r.status, op).toBe(403);
    expect(r.body.error).toBe('caller_not_interactive');
  }
  expect((await call('desktop.view', { what: 'settings' })).status).toBe(200);
  const list = (await call('ops.list', {})).body.result;
  const flag = Object.fromEntries(list.map((o) => [o.name, o.sensitive]));
  expect(flag).toMatchObject({ 'config.view': true, 'transcript.view': true, 'mcp.view': true, 'desktop.view': false });
});

test('refutation probe strings never reach the response', async () => {
  write('.claude/probe.json', JSON.stringify({ mcpServers: { s: { command: 'x', args: ['--api-key', 'S4', 'https://S7@host', 'https://h/x?key=S8', 'postgres://u:S9p@ss@h/db'], environment: { X: 'S11' } } } }));
  write('.claude/probe.md', ['passwd: S13', 'Authorization: Basic S18', 'MY_PWD=S22', 'k sk-' + 'A'.repeat(24), 'g glpat-S24', 'run --token S25 now'].join('\n'));
  const call = setup({});
  const rj = await call('config.view', { what: 'read_json', path: path.join(HOME, '.claude/probe.json') });
  const rt = await call('config.view', { what: 'read_text', path: path.join(HOME, '.claude/probe.md') });
  expect(rj.status).toBe(200);
  expect(rt.status).toBe(200);
  const out = JSON.stringify(rj.body) + JSON.stringify(rt.body);
  for (const leak of ['S4', 'S7', 'S8', 'S9p', 'ss@h', 'S11', 'S13', 'S18', 'S22', 'A'.repeat(24), 'S24', 'S25']) expect(out, leak).not.toContain(leak);
  expect(rj.body.result.data.mcpServers.s.command).toBe('x');
});

test('transcript read_ref and mcp status/check_server output is scrubbed', async () => {
  const call = setup({
    transcriptReadRef: () => ({ ok: true, text: 'curl -H "Authorization: Bearer T1secret" https://T2tok@h' }),
    mcpStatus: () => ({ servers: [{ name: 's', command: 'srv --api-key T3key', args: ['--token', 'T4tok'] }] }),
    mcpCheckServer: () => ({ ok: true, detail: 'TOKEN=T5tok' }),
  });
  const out = JSON.stringify((await call('transcript.view', { what: 'read_ref', filePath: '/f', byteOffset: 0, byteLength: 10 })).body)
    + JSON.stringify((await call('mcp.view', { what: 'status' })).body)
    + JSON.stringify((await call('mcp.view', { what: 'check_server', name: 's', source: 'user' })).body);
  for (const leak of ['T1secret', 'T2tok', 'T3key', 'T4tok', 'T5tok']) expect(out, leak).not.toContain(leak);
});

test('with a cwd, CLAUDE.md is allowed under cwd or directly in HOME, not elsewhere under HOME', async () => {
  write('other/CLAUDE.md', 'other');
  write('CLAUDE.md', 'home');
  write('proj/sub/CLAUDE.md', 'deep');
  const call = setup({}, { cwd: path.join(HOME, 'proj') });
  const bad = await call('config.view', { what: 'read_text', path: path.join(HOME, 'other/CLAUDE.md') });
  expect(bad.body).toMatchObject({ error: 'op_failed', reason: 'path_not_allowed' });
  for (const rel of ['CLAUDE.md', 'proj/CLAUDE.md', 'proj/sub/CLAUDE.md']) {
    expect((await call('config.view', { what: 'read_text', path: path.join(HOME, rel) })).status, rel).toBe(200);
  }
});
