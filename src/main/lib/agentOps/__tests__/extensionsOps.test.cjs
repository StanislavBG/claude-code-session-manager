'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { registerAgentOpsRoutes } = require('../agentOps.cjs');
const extensionsOps = require('../ops/extensions.cjs');
const { savePersonaAndNotify, deletePersonaAndNotify } = require('../../../agentsIpc.cjs');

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

const PERSONA = { name: 'ops-test-agent', description: 'd', tools: ['Read'], model: 'sonnet', color: 'blue', tags: [], body: 'hi' };

function setup(over = {}) {
  const routes = {};
  const calls = [];
  const sent = [];
  let macrosChanged = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extops-'));
  const rec = (name, ret) => async (...args) => { calls.push([name, ...args]); return typeof ret === 'function' ? ret(...args) : ret; };
  const extensionsImpl = {
    agentsDir: dir,
    savePersona: (p, emit, o) => savePersonaAndNotify(p, emit, { ...o, validatePath: (x) => x, writeTextAtomic: async (f, txt) => fs.writeFileSync(f, txt) }),
    deletePersona: (p, emit, o) => deletePersonaAndNotify(p, emit, { ...o, validatePath: (x) => x }),
    installPlugin: rec('installPlugin', { ok: true, exitCode: 0 }),
    setPluginEnabled: rec('setPluginEnabled', { ok: true }),
    uninstallPlugin: rec('uninstallPlugin', { ok: true, exitCode: 0 }),
    setMacroProject: rec('setMacroProject', { ok: true, macro: { id: 'm' } }),
    removeMacroFromProject: rec('removeMacroFromProject', { ok: true, deleted: false }),
    getRemoteStatus: rec('getRemoteStatus', { enabled: false }),
    setRemoteEnabled: rec('setRemoteEnabled', (v) => ({ enabled: v })),
    claudeHome: () => '/h/.claude',
    ...over,
  };
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: extensionsOps,
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findHumanPromptContaining: (s, q) => (q === 'yes' ? { text: q, at: 1 } : null),
    findAffirmedQuestion: () => null,
    appendAuditEvent: () => {},
    sendToRenderer: (ch, payload) => sent.push([ch, payload]),
    onMacrosChanged: () => { macrosChanged++; },
    extensionsImpl,
  });
  let n = 0;
  const call = async (kind, op, args, quote = 'yes') => {
    const res = mkRes();
    const body = { op, args, originClaudeSessionId: `s${n++}` };
    if (quote) body.humanRequestQuote = quote;
    await routes[`/admin/ops/${kind}`](mkReq(JSON.stringify(body)), res);
    return res;
  };
  return { call, calls, sent, dir, macros: () => macrosChanged };
}

describe('extensions agent ops', () => {
  it('declares the expected ops, kinds and humanQuote defaults', () => {
    const by = Object.fromEntries(extensionsOps.map((o) => [o.name, o]));
    for (const n of ['persona.save', 'persona.delete', 'plugin.install', 'plugin.set_enabled', 'plugin.uninstall', 'web_remote.set_enabled']) {
      expect(by[n].kind).toBe('set'); expect(by[n].humanQuote).toBe(true);
    }
    for (const n of ['macro.set_project', 'macro.remove_from_project']) {
      expect(by[n].kind).toBe('set'); expect(by[n].humanQuote).toBe(false);
    }
    expect(by['web_remote.status'].kind).toBe('get');
    expect(Object.keys(by).some((n) => /pair|revoke/.test(n))).toBe(false);
  });

  it('persona.save writes the persona and emits agents:changed once; persona.delete removes it', async () => {
    const t = setup();
    const r = await t.call('set', 'persona.save', PERSONA);
    expect(r.status).toBe(200);
    expect(fs.existsSync(path.join(t.dir, 'ops-test-agent.md'))).toBe(true);
    expect(t.sent).toEqual([['agents:changed', {}]]);
    const d = await t.call('set', 'persona.delete', { name: 'ops-test-agent' });
    expect(d.status).toBe(200);
    expect(fs.existsSync(path.join(t.dir, 'ops-test-agent.md'))).toBe(false);
    expect(t.sent.length).toBe(2);
  });

  it('invalid persona (strict schema) fails op_failed and writes nothing', async () => {
    const t = setup();
    const r = await t.call('set', 'persona.save', { ...PERSONA, bogus: 1 });
    expect(r.status).toBe(500);
    expect(r.body.error).toBe('op_failed');
    expect(fs.readdirSync(t.dir)).toEqual([]);
    expect(t.sent).toEqual([]);
  });

  it('unknown persona delete fails op_failed and emits nothing', async () => {
    const t = setup();
    const r = await t.call('set', 'persona.delete', { name: 'nobody-here' });
    expect(r.status).toBe(500);
    expect(r.body.error).toBe('op_failed');
    expect(t.sent).toEqual([]);
  });

  it('persona.save without a human quote is refused', async () => {
    const t = setup();
    const r = await t.call('set', 'persona.save', PERSONA, 'nope');
    expect(r.status).toBe(403);
    expect(fs.readdirSync(t.dir)).toEqual([]);
  });

  it.each([
    ['plugin.install', { slug: 'foo' }, 'installPlugin', '/h/.claude/plugins/installed_plugins.json'],
    ['plugin.set_enabled', { key: 'foo@bar', enabled: true }, 'setPluginEnabled', '/h/.claude/settings.json'],
    ['plugin.uninstall', { slug: 'foo', marketplaceName: 'bar' }, 'uninstallPlugin', '/h/.claude/plugins/installed_plugins.json'],
  ])('%s calls the shared function and emits config:changed once', async (op, args, fn, p) => {
    const t = setup();
    const r = await t.call('set', op, args);
    expect(r.status).toBe(200);
    expect(t.calls).toEqual([[fn, args]]);
    expect(t.sent.length).toBe(1);
    expect(t.sent[0][0]).toBe('config:changed');
    expect(t.sent[0][1]).toEqual({ path: '', mtimeMs: expect.any(Number), kind: 'change', area: 'plugins' });
    void p;
  });

  it('unreachable plugin source fails op_failed and emits nothing', async () => {
    const t = setup({ installPlugin: async () => ({ ok: false, exitCode: 1, error: 'marketplace unreachable' }) });
    const r = await t.call('set', 'plugin.install', { slug: 'foo', marketplace: { add: 'owner/repo', name: 'mk' } });
    expect(r.status).toBe(500);
    expect(r.body.error).toBe('op_failed');
    expect(r.body.reason).toContain('unreachable');
    expect(t.sent).toEqual([]);
  });

  it('plugin.install rejects unknown keys with invalid_args and never installs', async () => {
    const t = setup();
    const r = await t.call('set', 'plugin.install', { slug: 'foo', bogus: 1 });
    expect([r.status, r.body.error]).toEqual([400, 'invalid_args']);
    expect(t.calls).toEqual([]);
    expect(t.sent).toEqual([]);
  });

  it.each([
    ['macro.set_project', { id: 'm', cwd: '/p', enabled: true }, 'setMacroProject'],
    ['macro.remove_from_project', { id: 'm', cwd: '/p' }, 'removeMacroFromProject'],
  ])('%s needs no quote and fires onMacrosChanged once', async (op, args, fn) => {
    const t = setup();
    const r = await t.call('set', op, args, null);
    expect(r.status).toBe(200);
    expect(t.calls[0][0]).toBe(fn);
    expect(t.macros()).toBe(1);
  });

  it('macro failure is op_failed without a refresh', async () => {
    const t = setup({ setMacroProject: async () => ({ ok: false, error: 'macro not found: m' }) });
    const r = await t.call('set', 'macro.set_project', { id: 'm', cwd: '/p', enabled: true }, null);
    expect(r.status).toBe(500);
    expect(t.macros()).toBe(0);
  });

  it('web_remote.status reads; web_remote.set_enabled toggles and emits webRemote:status once', async () => {
    const t = setup();
    const g = await t.call('get', 'web_remote.status', {});
    expect(g.body.result).toEqual({ enabled: false });
    const s = await t.call('set', 'web_remote.set_enabled', { enabled: true });
    expect(s.status).toBe(200);
    expect(t.calls.at(-1)).toEqual(['setRemoteEnabled', true]);
    expect(t.sent).toEqual([['webRemote:status', { enabled: true }]]);
  });
});
