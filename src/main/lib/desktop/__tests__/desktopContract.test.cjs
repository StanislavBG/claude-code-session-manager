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

function both({ isInstalled, ...host } = {}) {
  const audits = [];
  const rt = { status: async () => ({}), runTask: vi.fn(async () => ({ ok: true, outcome: 'done' })), stopTask: async () => ({}), start: async () => ({}), stop: async () => ({}) };
  const install = vi.fn(async () => ({ ok: true }));
  const common = { runtime: rt, install, readSettings: () => ({ enabled: true }), audit: (l) => audits.push(l), now: () => 'T', isInstalled, ...host };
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

const MAC_PIN = { tag: 'v9.9.9', kernelSource: 'sm', smSupervisedDrive: true, smAssets: { 'darwin-arm64': { name: 'x', sha256: 'a' } } };
const MAC = { platform: 'darwin', arch: 'arm64', osRelease: '23.0.0', readPin: () => MAC_PIN };
const throwingPin = () => { throw new Error('bad lock'); };
const REFUSED_MACS = [
  ['mac-intel-unsupported', { arch: 'x64' }],
  ['mac-intel-unsupported', { arch: 'x64', readPin: throwingPin }],
  ['mac-os-too-old', { osRelease: '22.6.0' }],
  ['mac-embedded-kernel-pending', { readPin: () => ({ ...MAC_PIN, smAssets: {} }) }],
  ['mac-embedded-kernel-pending', { readPin: throwingPin }],
];

test('notInstalledCheck off darwin: the installed check alone, never the pin', async () => {
  const readPin = vi.fn(throwingPin);
  expect(await contract.notInstalledCheck({ isInstalled: () => ({ installed: false }), platform: 'linux', readPin })).toEqual({ ok: false, reason: 'not-installed' });
  expect(await contract.notInstalledCheck({ isInstalled: () => ({ installed: true }), platform: 'linux', readPin })).toBeNull();
  expect(readPin).not.toHaveBeenCalled();
});

test('the shipped lock allows darwin-arm64: only the installed check decides', async () => {
  const shipped = { ...MAC, readPin: undefined };
  expect(await contract.notInstalledCheck({ isInstalled: () => ({ installed: true }), ...shipped })).toBeNull();
  expect(await contract.notInstalledCheck({ isInstalled: () => ({ installed: false }), ...shipped })).toEqual({ ok: false, reason: 'not-installed' });
});

test.each(REFUSED_MACS)('refused Mac: %s %o on the check and both entry points, without probing or running', async (reason, over) => {
  const isInstalled = vi.fn(() => ({ installed: true }));
  expect(await contract.notInstalledCheck({ isInstalled, ...MAC, ...over })).toEqual({ ok: false, reason });
  const h = both({ isInstalled, ...MAC, ...over });
  const ok = { text: 'x', mode: 'guide' };
  const want = { ok: false, reason, message: contract.refusalText(reason) };
  expect(await h.viaIpc(ok)).toEqual(want);
  expect(await h.viaHttp(ok)).toEqual(want);
  expect(isInstalled).not.toHaveBeenCalled();
  expect(h.rt.runTask).not.toHaveBeenCalled();
});

test('allowed darwin-arm64 through both depsOf: same installed check as other platforms', async () => {
  const ok = { text: 'x', mode: 'guide' };
  const no = both({ isInstalled: () => ({ installed: false }), ...MAC });
  const want = { ok: false, reason: 'not-installed', message: refusalText('not-installed') };
  expect(await no.viaIpc(ok)).toEqual(want);
  expect(await no.viaHttp(ok)).toEqual(want);
  expect(no.rt.runTask).not.toHaveBeenCalled();
  const yes = both({ isInstalled: () => ({ installed: true }), ...MAC });
  expect(await yes.viaIpc(ok)).toMatchObject({ ok: true });
  expect(await yes.viaHttp(ok)).toMatchObject({ ok: true });
  expect(yes.rt.runTask).toHaveBeenCalledTimes(2);
});

test('Mac refusals name what the Mac needs', () => {
  expect(refusalText('mac-intel-unsupported')).toMatch(/Apple Silicon/);
  expect(refusalText('mac-os-too-old')).toMatch(/macOS 14 or later/);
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
  expect(long.slice(base.length + 2).length).toBeLessThanOrEqual(240);
  expect(long.endsWith("…")).toBe(true);
  const real = "error: drive mode needs a way to stop the agent (Esc twice on X11, a bound stop shortcut on Wayland), and none is available";
  expect(refusalText("kernel-failed", real)).toBe(`${base}: ${real}.`);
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
