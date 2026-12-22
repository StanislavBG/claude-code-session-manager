'use strict';
import { test, expect } from 'vitest';
const { EventEmitter } = require('events');
const { registerAgentOpsRoutes, listOps } = require('../agentOps.cjs');
const remainingOps = require('../ops/remaining.cjs');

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

function setup(remainingImpl, extra = {}) {
  const routes = {};
  const sent = [];
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: remainingOps,
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findHumanPromptContaining: (s, q) => (q === 'yes' ? { text: q, at: 1 } : null),
    findAffirmedQuestion: () => null,
    appendAuditEvent: () => {},
    sendToRenderer: (ch, p) => sent.push([ch, p]),
    remainingImpl,
    ...extra,
  });
  let n = 0;
  const call = async (op, args) => {
    const res = mkRes();
    await routes['/admin/ops/set'](mkReq(JSON.stringify({ op, args, originClaudeSessionId: `s${n++}`, humanRequestQuote: 'yes' })), res);
    return res;
  };
  return { call, sent };
}

const NO_QUOTE = ['persona.dismiss_upgrade', 'persona.dismiss_retire', 'telemetry.flush', 'updater.check', 'updater.cancel_deferred', 'plugin.abort'];
const QUOTE = ['persona.take_bundled', 'persona.retire', 'persona.reset_default_config', 'feedback.customer_set_status', 'feedback.customer_submit', 'epic.refresh_snapshot', 'updater.install',
  'voice.set_engine', 'voice.install_engine', 'voice.set_tts', 'voice.set_turn_detector', 'voice.set_submit', 'voice.wizard_complete',
  'doc.edit_in_session', 'epic.create_worktree', 'hook.test_fire', 'desktop.install', 'desktop.set_settings', 'desktop.remove'];

test('every remaining op is registered with its humanQuote', () => {
  const ops = new Map(listOps().map((o) => [o.name, o]));
  for (const n of NO_QUOTE) expect(ops.get(n) && ops.get(n).humanQuote, n).toBe(false);
  for (const n of QUOTE) expect(ops.get(n) && ops.get(n).humanQuote, n).toBe(true);
  expect(remainingOps.length).toBe(NO_QUOTE.length + QUOTE.length);
});

// [op, args, impl fn]
const CASES = [
  ['persona.take_bundled', { name: 'dev-lead' }, 'takeBundledPersona'],
  ['persona.dismiss_upgrade', { name: 'dev-lead', bundledVersion: 2 }, 'dismissPersonaUpgrade'],
  ['persona.retire', { name: 'dev-lead' }, 'retirePersona'],
  ['persona.dismiss_retire', { name: 'dev-lead' }, 'dismissPersonaRetire'],
  ['persona.reset_default_config', {}, 'resetDefaultConfig'],
  ['telemetry.flush', {}, 'telemetryFlush'],
  ['feedback.customer_set_status', { id: 'f1', status: 'resolved' }, 'feedbackSetStatus'],
  ['epic.refresh_snapshot', { cwd: '/p', epicId: 'ps_abc' }, 'refreshAgentSnapshot'],
  ['epic.create_worktree', { cwd: '/p', epicId: 'ps_abc' }, 'createWorktree'],
  ['updater.check', {}, 'updaterCheck'],
  ['updater.cancel_deferred', {}, 'updaterCancelDeferred'],
  ['plugin.abort', { slug: 'foo' }, 'pluginAbort'],
  ['voice.set_engine', { engine: 'parakeet' }, 'voiceSetEngine'],
  ['voice.install_engine', {}, 'voiceInstallEngine'],
  ['voice.set_tts', { enabled: true }, 'voiceSetTts'],
  ['voice.set_turn_detector', { enabled: true, mode: 'audio' }, 'voiceSetTurnDetector'],
  ['voice.wizard_complete', {}, 'voiceWizardComplete'],
  ['doc.edit_in_session', null, 'docEditInSession'],
  ['hook.test_fire', { command: 'echo hi' }, 'testFireHook'],
  ['desktop.install', {}, 'desktopInstall'],
  ['desktop.set_settings', { enabled: true }, 'desktopSetSettings'],
  ['desktop.remove', {}, 'desktopRemove'],
];
const DOC_ARGS = { before: 'b', instruction: 'x', documentText: 'y', tabId: 't', sessionId: 's', cwd: '/p', requestId: 'r' };
const argsOf = (op, a) => (op === 'doc.edit_in_session' ? DOC_ARGS : a);
const base = { validatePath: (p) => p };

test.each(CASES)('%s calls its handler function and returns its result', async (op, args, fn) => {
  const calls = [];
  const okResult = fn === 'testFireHook' ? { exitCode: 0, stdout: 'hi', stderr: '', durationMs: 3 } : { ok: true, v: 1 };
  const { call } = setup({ ...base, [fn]: (...a) => { calls.push(a); return okResult; } });
  const res = await call(op, argsOf(op, args));
  if (res.status !== 200 && op === 'doc.edit_in_session') throw new Error(JSON.stringify(res.body));
  expect(res.status).toBe(200);
  expect(calls.length).toBe(1);
  expect(res.body.result).toEqual(op === 'doc.edit_in_session' ? { ok: true } : okResult);
});

test.each(CASES)('%s: a throwing function -> op_failed', async (op, args, fn) => {
  const { call } = setup({ ...base, [fn]: () => { throw new Error('boom'); } });
  const res = await call(op, argsOf(op, args));
  expect(res.status).toBe(500);
  expect(res.body.error).toBe('op_failed');
  expect(res.body.reason).toBe('boom');
});

test.each(CASES.filter(([op]) => op !== 'doc.edit_in_session'))('%s: { ok:false } -> op throws with the reason', async (op, args, fn) => {
  const bad = fn === 'testFireHook' ? { exitCode: -1, stdout: '', stderr: 'window not focused', durationMs: 0 } : { ok: false, reason: 'nope' };
  const { call } = setup({ ...base, [fn]: () => bad });
  const res = await call(op, argsOf(op, args));
  expect(res.status).toBe(500);
  expect(res.body.error).toBe('op_failed');
  expect(res.body.reason).toBe(fn === 'testFireHook' ? 'window not focused' : 'nope');
});

test('updater.install replies { ok, quitting } before installing on the next tick', async () => {
  const calls = [];
  const { call } = setup({ updaterInstall: (o) => calls.push(o) });
  const res = await call('updater.install', { force: true });
  expect(res.status).toBe(200);
  expect(res.body.result).toEqual({ ok: true, quitting: true });
  await new Promise((r) => setImmediate(r));
  expect(calls).toEqual([{ force: true }]);
});

test('updater.install: a throwing install is logged, not crashed', async () => {
  const { call } = setup({ updaterInstall: () => { throw new Error('boom'); } });
  const res = await call('updater.install', {});
  expect(res.body.result).toEqual({ ok: true, quitting: true });
  await new Promise((r) => setImmediate(r));
});

test('persona ops emit agents:changed through the shared notify body', async () => {
  const { call, sent } = setup({ takeBundledPersona: (n, emit) => { emit('agents:changed', {}); return { ok: true }; } });
  await call('persona.take_bundled', { name: 'dev-lead' });
  expect(sent).toEqual([['agents:changed', {}]]);
});

test('desktop.set_settings on darwin only writes desktop.json: zero execFile calls, no restart', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opsapply-'));
  const execCalls = [];
  const { call } = setup({}, { desktopApplyOpts: { home, platform: 'darwin', execFile: async (c, a) => { execCalls.push([c, ...a]); return ''; }, macReadiness: async () => ({ running: true }) } });
  const res = await call('desktop.set_settings', { provider: 'ollama:llava:7b' });
  expect(res.status).toBe(200);
  expect(res.body.result).toMatchObject({ ok: true, restartNeeded: false, settings: { provider: 'ollama:llava:7b' } });
  expect(execCalls).toEqual([]);
});

test('desktop.set_settings {enabled:false} calls stopAll once; enabled:true and defaultMode do not', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opsstop-'));
  let n = 0;
  const { call } = setup({}, { desktopApplyOpts: { home, platform: 'linux', stopAll: async () => { n += 1; throw new Error('x'); } } });
  expect((await call('desktop.set_settings', { enabled: false })).status).toBe(200);
  expect(n).toBe(1);
  await call('desktop.set_settings', { enabled: true });
  await call('desktop.set_settings', { defaultMode: 'guide' });
  expect(n).toBe(1);
});

test('desktop.remove runs the cleanup with injected opts', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opsrm-'));
  const { call } = setup({}, { desktopRemoveOpts: { home, platform: 'linux', stopAll: async () => {}, rm: async () => {}, execFile: async () => '' } });
  const res = await call('desktop.remove', {});
  expect(res.status).toBe(200);
  expect(res.body.result).toEqual({ ok: true, removed: [], failed: [] });
});

test('feedback.customer_submit validates, redacts home, sends text only', async () => {
  const home = require('os').homedir();
  const seen = [];
  const { call } = setup({ submitFeedback: async (p) => { seen.push(p); return { ok: true, item: { id: 'f1' } }; } });
  expect((await call('feedback.customer_submit', { goal: '', description: 'd', tag: 'bug' })).status).not.toBe(200);
  expect((await call('feedback.customer_submit', { goal: 'g'.repeat(121), description: 'd', tag: 'bug' })).status).not.toBe(200);
  expect((await call('feedback.customer_submit', { goal: 'g', description: 'd', tag: 'nope' })).status).not.toBe(200);
  expect(seen).toHaveLength(0);
  const res = await call('feedback.customer_submit', { goal: 'Broken', description: `see ${home}/x`, tag: 'bug' });
  expect(res.status).toBe(200);
  expect(seen).toEqual([{ title: 'Broken', body: 'see ~/x', tag: 'bug', imagePaths: [] }]);
  expect(res.body.result.say).toBe('Sent to the Session Manager maintainers.');
  const fail = setup({ submitFeedback: async () => ({ ok: false, error: 'offline' }) });
  expect((await fail.call('feedback.customer_submit', { goal: 'g', description: 'd', tag: 'bug' })).status).toBe(500);
  const op = remainingOps.find((o) => o.name === 'feedback.customer_submit');
  for (const w of ['goal', 'description', 'tag']) expect(op.summary).toContain(w);
});
