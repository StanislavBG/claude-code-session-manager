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

function both({ isInstalled, platform, socketUp } = {}) {
  const audits = [];
  const rt = { status: async () => ({}), runTask: vi.fn(async () => ({ ok: true, outcome: 'done' })), stopTask: async () => ({}), start: async () => ({}), stop: async () => ({}) };
  const install = vi.fn(async () => ({ ok: true }));
  const common = { runtime: rt, install, readSettings: () => ({ enabled: true }), audit: (l) => audits.push(l), now: () => 'T', isInstalled, platform, socketUp };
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

test('notInstalledCheck: darwin socket carve-out', async () => {
  const no = () => ({ installed: false });
  expect(await contract.notInstalledCheck({ isInstalled: no, platform: 'darwin', socketUp: async () => true })).toBeNull();
  expect(await contract.notInstalledCheck({ isInstalled: no, platform: 'darwin', socketUp: async () => { throw new Error('x'); } })).toEqual({ ok: false, reason: 'not-installed' });
  expect(await contract.notInstalledCheck({ isInstalled: no, platform: 'linux', socketUp: async () => true })).toEqual({ ok: false, reason: 'not-installed' });
  expect(await contract.notInstalledCheck({ isInstalled: () => ({ installed: true }), platform: 'linux' })).toBeNull();
});
