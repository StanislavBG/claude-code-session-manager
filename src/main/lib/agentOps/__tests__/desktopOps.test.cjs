'use strict';
const { refusalText } = require('../../desktop/desktopContract.cjs');
// desktop.status / desktop.run_task ops over the same functions as /admin/desktop/*.
import { test, expect, vi } from 'vitest';
const { EventEmitter } = require('events');
const { registerAgentOpsRoutes, listOps } = require('../agentOps.cjs');
const desktopOps = require('../ops/desktop.cjs');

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

const ARGS = { text: 'Open the Downloads folder', mode: 'dry-run', seconds: 30 };

function setup({ enabled = true, installed = true, platform = 'linux', runtimeStatus = { running: false } } = {}) {
  const routes = {};
  const audits = [];
  const runs = [];
  const desktopDeps = {
    runtime: { runTask: async (a) => { runs.push(a); return { ok: true, outcome: 'started' }; }, status: async () => ({ ...runtimeStatus }), probeRemoteInput: async () => true },
    readSettings: () => ({ enabled }),
    audit: (l) => audits.push(l),
    now: () => 'T',
    isInstalled: () => ({ installed }),
    platform,
    readPin: () => ({ tag: 'v1' }),
  };
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: desktopOps,
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findHumanPromptContaining: (s, q) => (q === 'yes' ? { text: q, at: 1 } : null),
    findAffirmedQuestion: () => null,
    appendAuditEvent: () => {},
    desktopDeps,
  });
  let n = 0;
  const call = async (kind, op, args) => {
    const res = mkRes();
    await routes[`/admin/ops/${kind}`](mkReq(JSON.stringify({ op, args, originClaudeSessionId: `s${n++}`, humanRequestQuote: 'yes' })), res);
    return res;
  };
  return { call, audits, runs };
}

test('ops are registered: status get, run_task set with humanQuote', () => {
  const ops = new Map(listOps().map((o) => [o.name, o]));
  expect(ops.get('desktop.status')).toMatchObject({ kind: 'get', humanQuote: false });
  expect(ops.get('desktop.run_task')).toMatchObject({ kind: 'set', humanQuote: true });
});

test('desktop.status returns the route status payload', async () => {
  const { call } = setup();
  const r = await call('get', 'desktop.status', {});
  expect(r.status).toBe(200);
  expect(r.body.result).toEqual({ ok: true, enabled: true, running: false, pinnedTag: 'v1' });
});

test('run_task runs and writes one audit line with op origin', async () => {
  const { call, audits, runs } = setup();
  const r = await call('set', 'desktop.run_task', ARGS);
  expect(r.status).toBe(200);
  expect(r.body.result).toEqual({ ok: true, outcome: 'started' });
  expect(runs).toEqual([{ ...ARGS, supervised: true }]);
  expect(audits).toEqual([{ ts: 'T', textLength: ARGS.text.length, mode: 'dry-run', app: null, outcome: 'started', origin: 'op:s0' }]);
});

test('owner switch off -> error, audited, no run', async () => {
  const { call, audits, runs } = setup({ enabled: false });
  const r = await call('set', 'desktop.run_task', ARGS);
  expect(r.status).toBe(500);
  expect(r.body).toMatchObject({ error: 'op_failed', reason: refusalText('desktop-control-off'), code: 'desktop-control-off' });
  expect(runs).toHaveLength(0);
  expect(audits).toHaveLength(1);
  expect(audits[0].outcome).toBe('refused');
  expect(JSON.stringify(audits)).not.toContain('message');
});

test('not installed -> not-installed result, audited, no run', async () => {
  const { call, audits, runs } = setup({ installed: false });
  const r = await call('set', 'desktop.run_task', ARGS);
  expect(r.body.result).toEqual({ ok: false, reason: 'not-installed', message: refusalText('not-installed') });
  expect(runs).toHaveLength(0);
  expect(audits[0].outcome).toBe('not-installed');
  expect(audits[0]).not.toHaveProperty('message');
});

test('schema reject -> 400 invalid_args, not audited, no run', async () => {
  const { call, audits, runs } = setup();
  const r = await call('set', 'desktop.run_task', { text: '', mode: 'fly' });
  expect(r.status).toBe(400);
  expect(r.body.error).toBe('invalid_args');
  expect(runs).toHaveLength(0);
  expect(audits).toHaveLength(0);
});

test('ops.list shows the RunTaskSchema fields, closed', () => {
  const op = listOps().find((o) => o.name === 'desktop.run_task');
  const js = JSON.stringify(op);
  for (const k of ['text', 'mode', 'app', 'seconds']) expect(js).toContain(`"${k}"`);
  expect(js).toContain('"additionalProperties":false');
});

test('provider-not-local refusal text names the refused provider (op message carries it)', async () => {
  expect(refusalText('provider-not-local', 'Freefall.app uses OpenAI')).toMatch(/OpenAI/);
  const r = await desktopOps.find((o) => o.name === 'desktop.run_task').run(ARGS, {
    originClaudeSessionId: 'S', deps: { desktopDeps: {
      runtime: { runTask: async () => ({ ok: false, reason: 'provider-not-local', detail: 'Freefall.app uses OpenAI' }) },
      readSettings: () => ({ enabled: true }), audit: () => {}, now: () => 'T',
      isInstalled: () => ({ installed: true }), platform: 'linux', readPin: () => ({ tag: 'v1' }),
    } },
  });
  expect(r.message).toMatch(/OpenAI/);
});

test('darwin: run_task answers mac-embedded-kernel-pending, never touches the control socket', async () => {
  const sock = require('../../desktop/freefallControlSocket.cjs');
  const spy = vi.spyOn(sock, 'call');
  const { call, runs } = setup({ installed: true, platform: 'darwin' });
  const r = await call('set', 'desktop.run_task', ARGS);
  expect(r.body.result).toMatchObject({ ok: false, reason: 'mac-embedded-kernel-pending' });
  expect(runs).toHaveLength(0);
  expect(spy).not.toHaveBeenCalled();
  spy.mockRestore();
});

test('desktop.status with driveRefusal remote-input-unavailable yields the cannot-click sentence', async () => {
  const { summarizeOpResult } = require('../../ambient/resultSay.cjs');
  const { call } = setup({ runtimeStatus: { installed: true, modes: ['dry-run', 'guide', 'background'], driveRefusal: 'remote-input-unavailable' } });
  const r = await call('get', 'desktop.status', {});
  expect(r.body.result.driveRefusal).toBe('remote-input-unavailable');
  expect(summarizeOpResult('desktop.status', r.body.result)).toBe('Desktop control is on, but it cannot click or type here: the desktop screen-sharing portal offers no remote keyboard or mouse (RemoteDesktop), so desktop control can watch but cannot click or type here. Known on Pop!_OS COSMIC.');
});
