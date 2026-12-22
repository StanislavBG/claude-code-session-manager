const { refusalText } = require('../desktopContract.cjs');
/**
 * desktopContract.test.cjs — IPC and admin run-task share one schema, issue text, audit shape and not-installed rule.
 */
'use strict';

import { test, expect, vi } from 'vitest';
const { Readable } = require('node:stream');
const { schemas } = require('../../../ipcSchemas.cjs');
const contract = require('../desktopContract.cjs');
const { registerDesktopIpc } = require('../desktopIpc.cjs');
const { registerAdminRoute } = require('../desktopAdminRoutes.cjs');

function both({ isInstalled, platform } = {}) {
  const audits = [];
  const rt = { status: async () => ({}), runTask: vi.fn(async () => ({ ok: true, outcome: 'done' })), stopTask: async () => ({}), start: async () => ({}), stop: async () => ({}) };
  const install = vi.fn(async () => ({ ok: true }));
  const common = { runtime: rt, install, readSettings: () => ({ enabled: true }), audit: (l) => audits.push(l), now: () => 'T', isInstalled, platform };
  const ipc = {};
  registerDesktopIpc({ handle: (c, f) => { ipc[c] = f; } }, { schemas, ...common });
  const routes = new Map();
  registerAdminRoute({ registerRoute: (m, p, h) => routes.set(`${m} ${p}`, h) }, common);
  const viaIpc = (body) => ipc['desktop:run-task']({}, body);
  const viaHttp = async (body) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.headers = { 'x-sm-origin': 'mcp' };
    let out;
    await routes.get('POST /admin/desktop/run-task')(req, { headersSent: false, writeHead() { this.headersSent = true; }, end(b) { out = JSON.parse(b); } }, new URLSearchParams());
    return out;
  };
  return { audits, rt, install, viaIpc, viaHttp };
}

test('ipcSchemas re-exports the shared RunTaskSchema', () => {
  expect(schemas.desktopRunTask).toBe(contract.RunTaskSchema);
});

test('both paths reject the same invalid body with the same issueText and audit shape', async () => {
  const h = both();
  const bad = { text: 'hello', mode: 'fly', app: 'Files', extra: 1 };
  const a = await h.viaIpc(bad);
  const b = await h.viaHttp(bad);
  expect(a.reason).toBe('invalid-input');
  expect(a).toEqual(b);
  expect(a.detail).toBe(contract.issueText(contract.RunTaskSchema.safeParse(bad).error));
  const [la, lb] = h.audits;
  expect(la).toEqual({ ts: 'T', textLength: 5, mode: 'fly', app: 'Files', outcome: 'refused', origin: 'ipc' });
  expect({ ...lb, origin: 'ipc' }).toEqual(la);
  expect(lb.origin).toBe('mcp');
});

test('not installed: both paths answer not-installed without downloading or running', async () => {
  const h = both({ isInstalled: () => ({ installed: false }), platform: 'linux' });
  const ok = { text: 'x', mode: 'guide' };
  expect(await h.viaIpc(ok)).toEqual({ ok: false, reason: 'not-installed', message: refusalText('not-installed') });
  expect(await h.viaHttp(ok)).toEqual({ ok: false, reason: 'not-installed', message: refusalText('not-installed') });
  expect(h.install).not.toHaveBeenCalled();
  expect(h.rt.runTask).not.toHaveBeenCalled();
  expect(h.audits.map((l) => l.outcome)).toEqual(['not-installed', 'not-installed']);
});

test('notInstalledCheck: darwin answers mac-embedded-kernel-pending without probing the socket', async () => {
  const sock = require('../freefallControlSocket.cjs');
  const spy = vi.spyOn(sock, 'call');
  const yes = () => ({ installed: true });
  expect(await contract.notInstalledCheck({ isInstalled: yes, platform: 'darwin' })).toEqual({ ok: false, reason: 'mac-embedded-kernel-pending' });
  expect(await contract.notInstalledCheck({ isInstalled: () => ({ installed: false }), platform: 'linux' })).toEqual({ ok: false, reason: 'not-installed' });
  expect(await contract.notInstalledCheck({ isInstalled: yes, platform: 'linux' })).toBeNull();
  const h = both({ isInstalled: yes, platform: 'darwin' });
  const ok = { text: 'x', mode: 'guide' };
  const want = { ok: false, reason: 'mac-embedded-kernel-pending', message: contract.refusalText('mac-embedded-kernel-pending') };
  expect(await h.viaIpc(ok)).toEqual(want);
  expect(await h.viaHttp(ok)).toEqual(want);
  expect(h.rt.runTask).not.toHaveBeenCalled();
  expect(spy).not.toHaveBeenCalled();
  spy.mockRestore();
});

test('RunTaskSchema: strict, no supervised, 900 for drive only', () => {
  const { RunTaskSchema, DRIVE_MAX_SECONDS } = require('../desktopContract.cjs');
  expect(DRIVE_MAX_SECONDS).toBe(require('../freefallRuntime.cjs').DRIVE_MAX_SECONDS);
  expect(RunTaskSchema.safeParse({ text: 'x', mode: 'drive', seconds: 900 }).success).toBe(true);
  expect(RunTaskSchema.safeParse({ text: 'x', mode: 'drive', seconds: 901 }).success).toBe(false);
  expect(RunTaskSchema.safeParse({ text: 'x', mode: 'guide', seconds: 300 }).success).toBe(true);
  expect(RunTaskSchema.safeParse({ text: 'x', mode: 'guide', seconds: 301 }).success).toBe(false);
  expect(RunTaskSchema.safeParse({ text: 'x', mode: 'drive', supervised: true }).success).toBe(false);
});

test('refusalText kernel-failed detail suffix; remote-input-unavailable plain', () => {
  const base = 'The desktop control kernel stopped with an error';
  expect(refusalText('kernel-failed', 'boom')).toBe(`${base}: boom.`);
  expect(refusalText('kernel-failed', '  a\n\n  b\tc ')).toBe(`${base}: a b c.`);
  expect(refusalText('kernel-failed', '')).toBe(`${base}.`);
  expect(refusalText('kernel-failed', ' \n ')).toBe(`${base}.`);
  expect(refusalText('kernel-failed')).toBe(`${base}.`);
  const long = refusalText('kernel-failed', 'z'.repeat(300));
  expect(long.slice(base.length + 2, -1).length).toBeLessThanOrEqual(120);
  const home = require('os').homedir();
  expect(refusalText('kernel-failed', `bad ${home}/f`)).toBe(`${base}: bad ~/f.`);
  const plain = refusalText('remote-input-unavailable');
  expect(refusalText('remote-input-unavailable', 'org.freedesktop.portal.RemoteDesktop')).toBe(plain);
});

test('mac-embedded-kernel-pending says not available yet and not a setting', () => {
  const t = contract.refusalText('mac-embedded-kernel-pending');
  expect(t).toMatch(/Mac is not available yet/);
  expect(t).toMatch(/not a setting/);
});
