const { refusalText } = require('../desktopContract.cjs');
/**
 * desktopAdminRoutes.test.cjs — /admin/desktop/* routes + desktopSettings against a temp HOME.
 * Run: timeout 120 npx vitest run src/main/lib/desktop/__tests__/desktopAdminRoutes.test.cjs
 */
'use strict';

import { test, expect, vi, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const settings = require('../desktopSettings.cjs');
const { registerAdminRoute, buildDesktopRuntime } = require('../desktopAdminRoutes.cjs');
const { readPin } = require('../freefallPin.cjs');

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

function enable(on) { expect(settings.writeDesktopSettings({ enabled: on }, home).ok).toBe(true); }

function fakeRuntime(over = {}) {
  return {
    status: vi.fn(async () => ({ installed: true, tag: 'vT', brainRunning: false, taskRunning: false, platform: 'linux', modes: ['dry-run'] })),
    start: vi.fn(async () => ({ ok: true })),
    stop: vi.fn(async () => ({ ok: true })),
    stopTask: vi.fn(() => ({ ok: true, stopped: false })),
    runTask: vi.fn(async () => ({ ok: true, outcome: 'done', output: 'x' })),
    ...over,
  };
}

function harness(rt = fakeRuntime(), install = vi.fn(async () => ({ ok: true, tag: 'vT' })), extra = {}) {
  const routes = new Map();
  registerAdminRoute({ registerRoute: (m, p, h) => routes.set(`${m} ${p}`, h) }, {
    runtime: rt,
    install,
    readSettings: () => settings.readDesktopSettings(home),
    audit: (e) => settings.appendDesktopAudit(e, home),
    now: () => 'T',
    ...extra,
  });
  async function call(method, p, body, headers = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
    req.headers = headers;
    let status; let out;
    const res = { headersSent: false, writeHead(s) { status = s; this.headersSent = true; }, end(b) { out = JSON.parse(b); } };
    await routes.get(`${method} ${p}`)(req, res, new URLSearchParams());
    return { status, body: out };
  }
  return { routes, call, rt, install };
}

function auditLines() {
  return fs.readFileSync(settings.auditPath(home), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

test('settings: a stored provider survives a changed default (merge over DEFAULTS)', () => {
  fs.mkdirSync(path.dirname(settings.settingsPath(home)), { recursive: true });
  fs.writeFileSync(settings.settingsPath(home), JSON.stringify({ provider: 'ollama:qwen2.5vl:7b' }));
  const got = settings.readDesktopSettings(home);
  expect(got.provider).toBe('ollama:qwen2.5vl:7b');
  expect(got.provider).not.toBe(settings.DEFAULTS.provider);
  expect(got.defaultMode).toBe(settings.DEFAULTS.defaultMode);
});

test('settings: defaults, malformed fallback, strict zod', () => {
  expect(settings.readDesktopSettings(home)).toEqual({ enabled: false, provider: 'ollama:qwen3-vl:4b-instruct', defaultMode: 'dry-run', hostedConsent: false });
  fs.mkdirSync(path.dirname(settings.settingsPath(home)), { recursive: true });
  fs.writeFileSync(settings.settingsPath(home), '{nope');
  expect(settings.readDesktopSettings(home).enabled).toBe(false);
  expect(settings.writeDesktopSettings({ bogus: 1 }, home).ok).toBe(false);
  expect(settings.writeDesktopSettings({ provider: 'x'.repeat(101) }, home).ok).toBe(false);
  expect(settings.writeDesktopSettings({ defaultMode: 'fly' }, home).ok).toBe(false);
  expect(settings.writeDesktopSettings({ defaultMode: 'drive' }, home).settings.defaultMode).toBe('drive');
});

test('registers six routes; status awaits runtime.status', async () => {
  const h = harness();
  expect([...h.routes.keys()].sort()).toEqual([
    'GET /admin/desktop/status', 'POST /admin/desktop/install', 'POST /admin/desktop/run-task',
    'POST /admin/desktop/start', 'POST /admin/desktop/stop', 'POST /admin/desktop/stop-task',
  ]);
  const r = await h.call('GET', '/admin/desktop/status');
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ ok: true, enabled: false, installed: true, tag: 'vT' });
  expect(h.rt.status).toHaveBeenCalledTimes(1);
});

test('off gate: start + run-task 409; install, stop, stop-task allowed while off', async () => {
  const h = harness();
  expect(await h.call('POST', '/admin/desktop/start')).toEqual({ status: 409, body: { ok: false, reason: 'desktop-control-off', message: refusalText('desktop-control-off') } });
  expect((await h.call('POST', '/admin/desktop/run-task', { text: 'hi', mode: 'guide' })).status).toBe(409);
  expect(h.rt.start).not.toHaveBeenCalled();
  expect(h.rt.runTask).not.toHaveBeenCalled();
  expect(await h.call('POST', '/admin/desktop/install')).toEqual({ status: 200, body: { ok: true, tag: 'vT' } });
  expect((await h.call('POST', '/admin/desktop/stop')).status).toBe(200);
  expect((await h.call('POST', '/admin/desktop/stop-task')).status).toBe(200);
});

test('enabled flipped on disk between calls takes effect', async () => {
  const h = harness();
  expect((await h.call('POST', '/admin/desktop/start')).status).toBe(409);
  enable(true);
  expect(await h.call('POST', '/admin/desktop/start')).toEqual({ status: 200, body: { ok: true } });
  enable(false);
  expect((await h.call('POST', '/admin/desktop/start')).status).toBe(409);
});

test('run-task happy path and drive passed unchanged', async () => {
  enable(true);
  const h = harness();
  const r = await h.call('POST', '/admin/desktop/run-task', { text: 'open files', mode: 'guide', app: 'Files' });
  expect(r).toEqual({ status: 200, body: { ok: true, outcome: 'done', output: 'x' } });
  expect(h.rt.runTask).toHaveBeenCalledWith({ text: 'open files', mode: 'guide', app: 'Files', supervised: false });
  h.rt.runTask.mockResolvedValueOnce({ ok: false, reason: 'drive-unsupported-headless', message: refusalText('drive-unsupported-headless') });
  const d = await h.call('POST', '/admin/desktop/run-task', { text: 'go', mode: 'drive' });
  expect(h.rt.runTask).toHaveBeenLastCalledWith({ text: 'go', mode: 'drive', supervised: false });
  expect(d).toEqual({ status: 200, body: { ok: false, reason: 'drive-unsupported-headless', message: refusalText('drive-unsupported-headless') } });
});

test('not-installed and busy answer 200 unchanged', async () => {
  enable(true);
  const h = harness(fakeRuntime(), vi.fn(async () => ({ ok: false, reason: 'download-failed', message: refusalText('download-failed') })));
  expect(await h.call('POST', '/admin/desktop/install')).toEqual({ status: 200, body: { ok: false, reason: 'download-failed', message: refusalText('download-failed') } });
  h.rt.runTask.mockResolvedValueOnce({ ok: false, reason: 'not-installed', message: refusalText('not-installed') });
  expect(await h.call('POST', '/admin/desktop/run-task', { text: 'a', mode: 'dry-run' })).toEqual({ status: 200, body: { ok: false, reason: 'not-installed', message: refusalText('not-installed') } });
  h.rt.runTask.mockResolvedValueOnce({ ok: false, reason: 'busy', message: refusalText('busy') });
  expect(await h.call('POST', '/admin/desktop/run-task', { text: 'a', mode: 'dry-run' })).toEqual({ status: 200, body: { ok: false, reason: 'busy', message: refusalText('busy') } });
});

test('a throw answers 500 internal', async () => {
  enable(true);
  const h = harness(fakeRuntime({ start: vi.fn(async () => { throw new Error('boom'); }), runTask: vi.fn(async () => { throw new Error('boom'); }) }));
  expect(await h.call('POST', '/admin/desktop/start')).toEqual({ status: 500, body: { ok: false, reason: 'internal', message: refusalText('internal') } });
  expect(await h.call('POST', '/admin/desktop/run-task', { text: 'a', mode: 'guide' })).toEqual({ status: 500, body: { ok: false, reason: 'internal', message: refusalText('internal') } });
});

test('bad body answers 400 invalid-input with zod detail', async () => {
  enable(true);
  const h = harness();
  const r = await h.call('POST', '/admin/desktop/run-task', { text: 'a', mode: 'fly' });
  expect(r.status).toBe(400);
  expect(r.body.ok).toBe(false);
  expect(r.body.reason).toBe('invalid-input');
  expect(r.body.detail).toMatch(/mode/);
  expect((await h.call('POST', '/admin/desktop/run-task', '{bad')).body.reason).toBe('invalid-input');
  expect(h.rt.runTask).not.toHaveBeenCalled();
});

test('every run-task call appends an audit line with origin, never the text', async () => {
  const h = harness();
  await h.call('POST', '/admin/desktop/run-task', { text: 'secret words', mode: 'guide' }, { 'x-sm-origin': 'mcp' });
  enable(true);
  await h.call('POST', '/admin/desktop/run-task', { text: 'x', mode: 'nope' });
  await h.call('POST', '/admin/desktop/run-task', { text: 'hello', mode: 'guide', app: 'Files' }, { 'x-sm-origin': 'renderer' });
  const lines = auditLines();
  expect(lines).toEqual([
    { ts: 'T', textLength: 12, mode: 'guide', app: null, outcome: 'refused', origin: 'mcp' },
    { ts: 'T', textLength: 1, mode: 'nope', app: null, outcome: 'refused', origin: 'unknown' },
    { ts: 'T', textLength: 5, mode: 'guide', app: 'Files', outcome: 'done', origin: 'renderer' },
  ]);
  expect(fs.readFileSync(settings.auditPath(home), 'utf8')).not.toMatch(/secret/);
});

test('audit line carries the runtime reason when it differs from outcome', async () => {
  const h = harness(fakeRuntime({ runTask: vi.fn(async () => ({ ok: false, outcome: 'error', reason: 'capture-backend-missing' })) }));
  enable(true);
  await h.call('POST', '/admin/desktop/run-task', { text: 'hello', mode: 'guide' });
  expect(auditLines().pop()).toEqual({ ts: 'T', textLength: 5, mode: 'guide', app: null, outcome: 'error', reason: 'capture-backend-missing', origin: 'unknown' });
});

test('audit rolls at 1 MB and never throws', () => {
  const file = settings.auditPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x'.repeat(settings.AUDIT_ROLL_BYTES));
  settings.appendDesktopAudit({ a: 1 }, home);
  expect(fs.statSync(path.join(path.dirname(file), 'desktop-audit.1.jsonl')).size).toBe(settings.AUDIT_ROLL_BYTES);
  expect(auditLines()).toEqual([{ a: 1 }]);
  expect(() => settings.appendDesktopAudit({ a: 1 }, '/proc/nonexistent/\0bad')).not.toThrow();
});

function realHarness(o = {}) {
  const fetchImpl = vi.fn(async () => { throw new Error('no network in test'); });
  const rt = buildDesktopRuntime({ home, platform: o.platform || 'linux', arch: o.arch || 'x64', osRelease: o.osRelease, fetchImpl, settings: () => settings.readDesktopSettings(home), probeRemoteInput: async () => true });
  const install = vi.fn(async () => require('../freefallInstall.cjs').ensureInstalled({ home, platform: 'linux', arch: 'x64', fetchImpl }));
  return { ...harness(rt, install), fetchImpl };
}
const ffDir = () => path.join(home, '.claude/session-manager/freefall');

test('real runtime: GET status never downloads or creates the freefall dir; reports pinnedTag', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const h = realHarness();
  const r = await h.call('GET', '/admin/desktop/status');
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ ok: true, installed: false, reason: 'not-installed', pinnedTag: readPin().tag, tag: readPin().smReleaseTag });
  expect(readPin()).toMatchObject({ kernelSource: 'sm', smReleaseTag: 'desktop-kernel-v0.3.0-sd3', smSupervisedDrive: true });
  expect(fs.existsSync(ffDir())).toBe(false);
  expect(h.fetchImpl).not.toHaveBeenCalled();
});

test('real runtime: uninstalled start + run-task answer not-installed with zero fetches; install downloads', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  enable(true);
  const h = realHarness();
  expect(await h.call('POST', '/admin/desktop/run-task', { text: 'a', mode: 'dry-run' })).toEqual({ status: 200, body: { ok: false, reason: 'not-installed', message: refusalText('not-installed') } });
  expect(await h.call('POST', '/admin/desktop/start')).toEqual({ status: 200, body: { ok: false, reason: 'not-installed', message: refusalText('not-installed') } });
  expect(h.fetchImpl).not.toHaveBeenCalled();
  expect(fs.existsSync(ffDir())).toBe(false);
  const i = await h.call('POST', '/admin/desktop/install');
  expect(i.body).toEqual({ ok: false, reason: 'download-failed', message: refusalText('download-failed') });
  expect(h.fetchImpl).toHaveBeenCalledTimes(1);
});

test('real runtime darwin: start + run-task answer mac-embedded-kernel-pending; nothing downloaded', async () => {
  enable(true);
  const h = realHarness({ platform: 'darwin', arch: 'arm64', osRelease: '24.0.0' });
  expect((await h.call('POST', '/admin/desktop/start')).body).toMatchObject({ ok: false, reason: 'mac-embedded-kernel-pending' });
  expect((await h.call('GET', '/admin/desktop/status')).body).toMatchObject({ installed: false, ready: false, reason: 'mac-embedded-kernel-pending' });
  expect(h.fetchImpl).not.toHaveBeenCalled();
  const intel = realHarness({ platform: 'darwin', arch: 'x64', osRelease: '24.0.0' });
  expect((await intel.call('GET', '/admin/desktop/status')).body.reason).toBe('mac-intel-unsupported');
  const old = realHarness({ platform: 'darwin', arch: 'arm64', osRelease: '22.0.0' });
  expect((await old.call('GET', '/admin/desktop/status')).body.reason).toBe('mac-os-too-old');
});

test('status omits pinnedTag when the lock is unreadable', async () => {
  const h = harness(fakeRuntime(), undefined, { readPin: () => { throw new Error('bad'); } });
  const r = await h.call('GET', '/admin/desktop/status');
  expect(r.body.pinnedTag).toBeUndefined();
});

test('a body can never set supervised: it answers invalid-input and never reaches the runtime', async () => {
  enable(true);
  const h = harness();
  const r = await h.call('POST', '/admin/desktop/run-task', { text: 'go', mode: 'drive', supervised: true });
  expect(r.status).toBe(400);
  expect(r.body.reason).toBe('invalid-input');
  expect(h.rt.runTask).not.toHaveBeenCalled();
});

const { ownerPresentFrom, createConfirmBroker } = require('../desktopAdminRoutes.cjs');

test('ownerPresentFrom: only active counts; idle, locked, unknown, a throw and no monitor are absent', () => {
  const pm = (v) => ({ getSystemIdleState: (s) => { expect(s).toBe(60); return v; } });
  expect(ownerPresentFrom(pm('active'))).toBe(true);
  expect(ownerPresentFrom(pm('idle'))).toBe(false);
  expect(ownerPresentFrom(pm('locked'))).toBe(false);
  expect(ownerPresentFrom(pm('unknown'))).toBe(false);
  expect(ownerPresentFrom({ getSystemIdleState: () => { throw new Error('x'); } })).toBe(false);
  expect(ownerPresentFrom(undefined)).toBe(false);
});

function fakeWin() {
  const sent = []; const ls = {};
  return {
    sent, destroyed: false,
    isDestroyed() { return this.destroyed; },
    once(ev, fn) { ls[ev] = fn; }, removeListener(ev) { delete ls[ev]; },
    close() { this.destroyed = true; if (ls.closed) ls.closed(); },
    webContents: { isDestroyed: () => false, send: (ch, p) => sent.push([ch, p]) },
  };
}
const brokerWith = (wins) => createConfirmBroker({ BrowserWindow: { getAllWindows: () => wins } });
const REQ = { confirmId: 'c1', summary: 'click OK', countdownS: 20 };

test('confirm broker: no window -> false at once', async () => {
  expect(await brokerWith([]).request(REQ)).toBe(false);
});

test('confirm broker: sends to every window, first answer wins, a second is ignored, entry deleted', async () => {
  const a = fakeWin(); const b = fakeWin();
  const br = brokerWith([a, b]);
  const p = br.request(REQ);
  expect(a.sent).toEqual([['desktop:confirm-request', REQ]]);
  expect(b.sent).toEqual([['desktop:confirm-request', REQ]]);
  expect(br.answer({ confirmId: 'nope', approved: true })).toBe(false);
  expect(br.answer({ confirmId: 'c1', approved: true, source: 'window' })).toBe(true);
  expect(br.answer({ confirmId: 'c1', approved: false })).toBe(false);
  expect(await p).toBe(true);
  expect(br.pending.size).toBe(0);
  expect(a.sent.some(([ch]) => ch === 'desktop:confirm-cancel')).toBe(false);
});

test('confirm broker: countdown timeout -> false, cancel sent, entry deleted', async () => {
  vi.useFakeTimers();
  try {
    const a = fakeWin(); const br = brokerWith([a]);
    const p = br.request({ ...REQ, countdownS: 5 });
    vi.advanceTimersByTime(5000);
    expect(await p).toBe(false);
    expect(br.pending.size).toBe(0);
    expect(a.sent.at(-1)).toEqual(['desktop:confirm-cancel', { confirmId: 'c1' }]);
  } finally { vi.useRealTimers(); }
});

test.each([
  ['NaN', NaN, 60], ['undefined', undefined, 60], ['0', 0, 1], ['999', 999, 120],
])('confirm broker: countdownS %s ends at the clamped 1..120 s (non-finite -> 60)', async (_n, countdownS, endS) => {
  vi.useFakeTimers();
  try {
    const a = fakeWin(); const br = brokerWith([a]);
    let settled = false;
    const p = br.request({ ...REQ, countdownS });
    p.then(() => { settled = true; });
    if (endS > 1) {
      vi.advanceTimersByTime((endS - 1) * 1000);
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(br.pending.size).toBe(1);
      vi.advanceTimersByTime(1000);
    } else {
      vi.advanceTimersByTime(999);
      await Promise.resolve();
      expect(settled).toBe(false);
      vi.advanceTimersByTime(1);
    }
    expect(await p).toBe(false);
    expect(br.pending.size).toBe(0);
    expect(a.sent.at(-1)).toEqual(['desktop:confirm-cancel', { confirmId: 'c1' }]);
  } finally { vi.useRealTimers(); }
});

test('confirm broker: stop (abandonAll) ends with a cancel; window close ends only on the last live window', async () => {
  const a = fakeWin(); const b = fakeWin(); const br = brokerWith([a, b]);
  const p1 = br.request(REQ);
  br.abandonAll();
  expect(await p1).toBe(false);
  expect(a.sent.at(-1)).toEqual(['desktop:confirm-cancel', { confirmId: 'c1' }]);
  const p2 = br.request({ ...REQ, confirmId: 'c2' });
  let settled = false; p2.then(() => { settled = true; });
  a.close();
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(br.pending.has('c2')).toBe(true);
  expect(br.pending.get('c2').wins).toEqual([b]);
  b.close();
  expect(await p2).toBe(false);
  expect(br.pending.size).toBe(0);
});

test('confirm broker: one of two windows closing keeps the entry answerable', async () => {
  const a = fakeWin(); const b = fakeWin(); const br = brokerWith([a, b]);
  const p = br.request(REQ);
  b.close();
  expect(br.pending.has('c1')).toBe(true);
  expect(a.sent.some(([ch]) => ch === 'desktop:confirm-cancel')).toBe(false);
  expect(br.answer({ confirmId: 'c1', approved: true, source: 'window' })).toBe(true);
  expect(await p).toBe(true);
});

test('confirm broker: abandon ends with false + cancel; unknown id is a no-op', async () => {
  const a = fakeWin(); const br = brokerWith([a]);
  expect(br.abandon('nope')).toBe(false);
  expect(a.sent).toEqual([]);
  const p = br.request(REQ);
  expect(br.abandon('c1')).toBe(true);
  expect(await p).toBe(false);
  expect(a.sent.at(-1)).toEqual(['desktop:confirm-cancel', { confirmId: 'c1' }]);
  const n = a.sent.length;
  expect(br.abandon('c1')).toBe(false);
  expect(a.sent).toHaveLength(n);
  expect(br.pending.size).toBe(0);
});

test('confirm broker: onRequest listeners get {confirmId, summary, countdownS}; unsubscribe stops them', async () => {
  const a = fakeWin(); const br = brokerWith([a]);
  const seen = [];
  const off = br.onRequest((r) => seen.push(r));
  const p = br.request(REQ);
  expect(seen).toEqual([REQ]);
  expect(a.sent).toEqual([['desktop:confirm-request', REQ]]);
  br.answer({ confirmId: 'c1', approved: true });
  expect(await p).toBe(true);
  off();
  const p2 = br.request({ ...REQ, confirmId: 'c2' });
  expect(seen.length).toBe(1);
  br.abandon('c2');
  expect(await p2).toBe(false);
});

test('confirm broker: a throwing onRequest listener never breaks the request', async () => {
  const a = fakeWin(); const br = brokerWith([a]);
  const ok = vi.fn();
  br.onRequest(() => { throw new Error('boom'); });
  br.onRequest(ok);
  const p = br.request(REQ);
  expect(ok).toHaveBeenCalledWith(REQ);
  expect(a.sent).toEqual([['desktop:confirm-request', REQ]]);
  expect(br.answer({ confirmId: 'c1', approved: false })).toBe(true);
  expect(await p).toBe(false);
});

test('confirm broker: onSettle fires on answer and timeout-style abandon', async () => {
  const a = fakeWin(); const br = brokerWith([a]);
  const ev = [];
  br.onSettle((e) => ev.push(e));
  br.onSettle(() => { throw new Error('x'); });
  const p = br.request(REQ); br.answer({ confirmId: 'c1', approved: true }); await p;
  const p2 = br.request({ ...REQ, confirmId: 'c2' }); br.abandon('c2'); await p2;
  expect(ev).toEqual([{ confirmId: 'c1', approved: true, answered: true }, { confirmId: 'c2', approved: false, answered: false }]);
});

const cancels = (w) => w.sent.filter(([ch]) => ch === 'desktop:confirm-cancel');

test('confirm broker: window-source answer sends no cancel', async () => {
  const a = fakeWin(); const b = fakeWin(); const br = brokerWith([a, b]);
  const p = br.request(REQ);
  expect(br.answer({ confirmId: 'c1', approved: true, source: 'window' })).toBe(true);
  expect(await p).toBe(true);
  expect(cancels(a).length + cancels(b).length).toBe(0);
});

test('confirm broker: answer without source cancels once per live window, skips destroyed', async () => {
  const a = fakeWin(); const b = fakeWin(); const c = fakeWin(); const br = brokerWith([a, b, c]);
  const p = br.request(REQ);
  c.destroyed = true;
  expect(br.answer({ confirmId: 'c1', approved: false })).toBe(true);
  expect(await p).toBe(false);
  expect(cancels(a)).toEqual([['desktop:confirm-cancel', { confirmId: 'c1' }]]);
  expect(cancels(b)).toEqual([['desktop:confirm-cancel', { confirmId: 'c1' }]]);
  expect(cancels(c)).toEqual([]);
});

test('confirm broker: a throwing window does not stop the broadcast or the resolve', async () => {
  const bad = fakeWin(); const a = fakeWin(); const br = brokerWith([bad, a]);
  const p = br.request(REQ);
  bad.isDestroyed = () => { throw new Error('boom'); };
  bad.webContents.send = () => { throw new Error('boom'); };
  expect(br.answer({ confirmId: 'c1', approved: true })).toBe(true);
  expect(await p).toBe(true);
  expect(cancels(a)).toEqual([['desktop:confirm-cancel', { confirmId: 'c1' }]]);
});

test('a body can never set onPortalWait; the trusted option is forwarded', async () => {
  enable(true);
  const h = harness();
  const r = await h.call('POST', '/admin/desktop/run-task', { text: 'go', mode: 'guide', onPortalWait: 'x' });
  expect(r.status).toBe(400);
  expect(h.rt.runTask).not.toHaveBeenCalled();
  const { runDesktopTask } = require('../desktopAdminRoutes.cjs');
  const cb = () => {};
  const rt = { runTask: vi.fn(async () => ({ ok: true, outcome: 'done' })) };
  const d = { now: () => 1, audit: () => {}, readSettings: () => ({ enabled: true }), runtime: () => rt, isInstalled: () => ({ installed: true }), platform: 'linux' };
  await runDesktopTask(d, () => ({ text: 'go', mode: 'guide' }), 'ipc', { onPortalWait: cb });
  expect(rt.runTask).toHaveBeenCalledWith({ text: 'go', mode: 'guide', supervised: false, onPortalWait: cb });
});
