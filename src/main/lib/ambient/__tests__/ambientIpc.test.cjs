'use strict';
import { test, expect, vi } from 'vitest';
const { registerAmbientIpc } = require('../ambientIpc.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

function mk(over = {}) {
  const handlers = {};
  const ipcMain = { handle: (c, fn) => { handlers[c] = fn; } };
  const service = {
    handleTurn: vi.fn(() => ({ ok: true, turnId: 't1' })),
    stop: vi.fn(async () => {}),
    answer: vi.fn(() => ({ ok: true })),
    status: vi.fn(() => ({ enabled: false, state: 'off' })),
    reportFocus: vi.fn(),
    speakState: vi.fn(),
    refresh: vi.fn(),
  };
  let push = null;
  const runtime = {
    service,
    writeSettings: vi.fn(async (p) => ({ ok: true, settings: p })),
    applyEnabled: vi.fn((on) => ({ enabled: on })),
    attachPush: (fn) => { push = fn; },
    ...over,
  };
  const live = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } };
  const dead = { isDestroyed: () => true, webContents: { isDestroyed: () => false, send: vi.fn() } };
  const widget = { win: { id: 'w' } };
  const mainWin = { win: { isDestroyed: () => false, isMinimized: () => true, show: vi.fn(), restore: vi.fn(), focus: vi.fn(), webContents: { isDestroyed: () => false, send: vi.fn() } } };
  const fitWindow = vi.fn((_w, size) => ({ x: 1, y: 2, ...size }));
  registerAmbientIpc(ipcMain, { schemas, getWindows: () => [live, dead], runtime, onNeedsInput: () => () => {}, getWidgetWindow: () => widget.win, fitWindow, getMainWindow: () => mainWin.win });
  const call = (c, p) => handlers[c]({}, p);
  return { call, mainWin, service, runtime, live, dead, widget, fitWindow, push: (...a) => push(...a) };
}

test('set-enabled persists then applies', async () => {
  const t = mk();
  expect(await t.call('ambient:set-enabled', { enabled: true })).toEqual({ ok: true, status: { enabled: true } });
  expect(t.runtime.writeSettings).toHaveBeenCalledWith({ enabled: true });
  expect(t.runtime.writeSettings.mock.invocationCallOrder[0]).toBeLessThan(t.runtime.applyEnabled.mock.invocationCallOrder[0]);
});

test('set-enabled write failure leaves service unchanged', async () => {
  for (const w of [async () => ({ ok: false, reason: 'write-failed' }), async () => { throw new Error('x'); }]) {
    const t = mk({ writeSettings: vi.fn(w) });
    expect(await t.call('ambient:set-enabled', { enabled: true })).toEqual({ ok: false, reason: 'settings-write-failed' });
    expect(t.runtime.applyEnabled).not.toHaveBeenCalled();
  }
});

test('turn, stop, answer, status, focus-report', async () => {
  const t = mk();
  expect(await t.call('ambient:turn', { source: 'typed', text: 'hi' })).toEqual({ ok: true, turnId: 't1' });
  expect(t.service.handleTurn).toHaveBeenCalledWith({ source: 'typed', text: 'hi' });
  expect(await t.call('ambient:stop', {})).toEqual({ ok: true });
  expect(t.service.stop).toHaveBeenCalled();
  expect(await t.call('ambient:answer', { confirmId: 'c1', approved: true })).toEqual({ ok: true });
  expect(t.service.answer).toHaveBeenCalledWith({ confirmId: 'c1', approved: true });
  expect(await t.call('ambient:status', {})).toEqual({ ok: true, status: { enabled: false, state: 'off' } });
  expect(await t.call('ambient:focus-report', { epicId: 'e1' })).toEqual({ ok: true });
  expect(t.service.reportFocus).toHaveBeenCalledWith('e1');
});

test('invalid payload per channel', async () => {
  const t = mk();
  const bad = {
    'ambient:set-enabled': { enabled: 'yes' },
    'ambient:turn': { source: 'agent', text: 'hi' },
    'ambient:stop': { extra: 1 },
    'ambient:answer': { confirmId: 'c', approved: 1 },
    'ambient:status': { x: 1 },
    'ambient:focus-report': { epicId: '' },
  };
  for (const [c, p] of Object.entries(bad)) expect(await t.call(c, p)).toEqual({ ok: false, reason: 'invalid-input' });
  expect(await t.call('ambient:turn', { source: 'typed', text: 'x'.repeat(2001) })).toEqual({ ok: false, reason: 'invalid-input' });
  expect(t.service.handleTurn).not.toHaveBeenCalled();
});

test('handler throw -> internal-error', async () => {
  const t = mk();
  t.service.status.mockImplementation(() => { throw new Error('boom'); });
  expect(await t.call('ambient:status', {})).toEqual({ ok: false, reason: 'internal-error' });
});

test('push fans out to live windows only', () => {
  const t = mk();
  t.push('ambient:speak', { text: 'x' });
  expect(t.live.webContents.send).toHaveBeenCalledWith('ambient:speak', { text: 'x' });
  expect(t.dead.webContents.send).not.toHaveBeenCalled();
});

function mkNeeds({ enabled = true, title = 'Fix login' } = {}) {
  let fire = null;
  let clock = 1000;
  const service = { status: vi.fn(() => ({ enabled, state: enabled ? 'listening' : 'off' })), say: vi.fn() };
  const runtime = { service, attachPush: () => {} };
  registerAmbientIpc({ handle: () => {} }, {
    schemas, runtime,
    onNeedsInput: (fn) => { fire = fn; return () => {}; },
    getEpicTitle: vi.fn(async () => title),
    now: () => clock,
  });
  return { service, fire: (e) => fire(e), tick: (ms) => { clock += ms; } };
}

test('needs-input announces "<title> needs you." while on', async () => {
  const t = mkNeeds();
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.service.say).toHaveBeenCalledWith('Fix login needs you.');
});

test('needs-input falls back to "A session"', async () => {
  const t = mkNeeds({ title: '' });
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.service.say).toHaveBeenCalledWith('A session needs you.');
});

test('needs-input rate limit: one per sessionId per 60 s', async () => {
  const t = mkNeeds();
  await t.fire({ sessionId: 's1', cwd: '/p' });
  t.tick(30_000);
  await t.fire({ sessionId: 's1', cwd: '/p' });
  await t.fire({ sessionId: 's2', cwd: '/p' });
  expect(t.service.say).toHaveBeenCalledTimes(2);
  t.tick(31_000);
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.service.say).toHaveBeenCalledTimes(3);
});

test('needs-input is silent while Ambient is off', async () => {
  const t = mkNeeds({ enabled: false });
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.service.say).not.toHaveBeenCalled();
});

const { createAmbientService } = require('../ambientService.cjs');
const { createConfirmBroker } = require('../../desktop/desktopAdminRoutes.cjs');

function mkDesk() {
  const win = { isDestroyed: () => false, once() {}, removeListener() {}, webContents: { isDestroyed: () => false, send: vi.fn() } };
  const broker = createConfirmBroker({ BrowserWindow: { getAllWindows: () => [win] } });
  const spoken = [];
  const service = createAmbientService({
    ledger: { recordTurn: vi.fn(() => 't' + Math.random()), audit: vi.fn() },
    registry: { listDrivers: () => [], getDriver: () => null, stopAll: () => {} },
    judgeTurn: vi.fn(), parseTurn: require('../turnParse.cjs').parseTurn,
    listSessions: () => [], listOps: () => [], isAmbientAllowed: () => false, readSettings: () => ({}),
    emit: () => {}, speak: (t) => spoken.push(t), stopSpeaking: () => {},
    now: () => 0, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
  });
  const ls = [];
  const runtime = {
    service, attachPush: () => {},
    writeSettings: vi.fn(async () => ({ ok: true })),
    onEnabledChanged: (fn) => { ls.push(fn); return () => {}; },
    applyEnabled: (on) => { const st = service.setEnabled(on, { silent: true }); for (const f of ls) f(on); return st; },
  };
  const handlers = {};
  registerAmbientIpc({ handle: (c, fn) => { handlers[c] = fn; } }, { schemas, runtime, onNeedsInput: () => () => {}, getConfirmBroker: () => broker });
  return { broker, service, spoken, call: (c, p) => handlers[c]({}, p), win };
}
const DREQ = { confirmId: 'd1', summary: 'Click Send', countdownS: 20 };

test('desktop confirm: spoken confirm approves the broker request', async () => {
  const t = mkDesk();
  await t.call('ambient:set-enabled', { enabled: true });
  const p = t.broker.request(DREQ);
  expect(t.spoken).toContain('Click Send — confirm?');
  t.service.handleTurn({ source: 'voice', text: 'yes' });
  expect(await p).toBe(true);
});

test('desktop confirm: spoken deny and widget answer settle the broker', async () => {
  const t = mkDesk();
  await t.call('ambient:set-enabled', { enabled: true });
  const p = t.broker.request(DREQ);
  t.service.handleTurn({ source: 'voice', text: 'no' });
  expect(await p).toBe(false);
  expect(t.broker.pending.size).toBe(0);
  const p2 = t.broker.request({ ...DREQ, confirmId: 'd2' });
  expect(await t.call('ambient:answer', { confirmId: 'd2', approved: true })).toEqual({ ok: true });
  expect(await p2).toBe(true);
});

test('desktop confirm: answered in the main window clears the widget pending entry', async () => {
  const t = mkDesk();
  await t.call('ambient:set-enabled', { enabled: true });
  const p = t.broker.request(DREQ);
  expect(t.broker.answer({ confirmId: 'd1', approved: true })).toBe(true);
  expect(await p).toBe(true);
  expect(t.service.answer({ confirmId: 'd1', approved: false })).toEqual({ ok: false, reason: 'no-pending' });
});

test('desktop confirm: silence until countdown is a deny', async () => {
  vi.useFakeTimers();
  try {
    const t = mkDesk();
    await t.call('ambient:set-enabled', { enabled: true });
    const p = t.broker.request({ ...DREQ, countdownS: 5 });
    await vi.advanceTimersByTimeAsync(5001);
    expect(await p).toBe(false);
    expect(t.service.answer({ confirmId: 'd1', approved: true })).toEqual({ ok: false, reason: 'no-pending' });
  } finally { vi.useRealTimers(); }
});

test('desktop confirm: unsubscribed while Ambient is off', async () => {
  const t = mkDesk();
  await t.call('ambient:set-enabled', { enabled: true });
  await t.call('ambient:set-enabled', { enabled: false });
  t.spoken.length = 0;
  const p = t.broker.request(DREQ);
  expect(t.spoken).toEqual([]);
  t.broker.abandon('d1');
  expect(await p).toBe(false);
});

const { wireNeedsYou } = require('../ambientIpc.cjs');

function mkWire({ getEpicTitle, say = vi.fn() } = {}) {
  let fire = null;
  let clock = 1000;
  const stamps = new Map();
  const svc = { status: () => ({ enabled: true }), say };
  wireNeedsYou({ svc, onNeedsInput: (fn) => { fire = fn; return () => {}; }, getEpicTitle, now: () => clock, stamps });
  return { svc, stamps, fire: (e) => fire(e), tick: (ms) => { clock += ms; } };
}

test('needs-input: concurrent events for one session -> one say', async () => {
  let resolve;
  const gate = new Promise((r) => { resolve = r; });
  const t = mkWire({ getEpicTitle: vi.fn(() => gate.then(() => 'T')) });
  const a = t.fire({ sessionId: 's1', cwd: '/p' });
  const b = t.fire({ sessionId: 's1', cwd: '/p' });
  resolve();
  await Promise.all([a, b]);
  expect(t.svc.say).toHaveBeenCalledTimes(1);
  expect(t.svc.say).toHaveBeenCalledWith('T needs you.');
});

test('needs-input: failed lookup still announces once and stamps', async () => {
  const t = mkWire({ getEpicTitle: vi.fn(async () => { throw new Error('x'); }) });
  await t.fire({ sessionId: 's1', cwd: '/p' });
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.svc.say).toHaveBeenCalledTimes(1);
  expect(t.svc.say).toHaveBeenCalledWith('A session needs you.');
  expect(t.stamps.has('s1')).toBe(true);
});

test('needs-input: failed say does not stamp and clears in-flight', async () => {
  const say = vi.fn(() => { throw new Error('tts'); });
  const t = mkWire({ getEpicTitle: async () => 'T', say });
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.stamps.has('s1')).toBe(false);
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(say).toHaveBeenCalledTimes(2);
});

test('needs-input: stamps older than 60 s are pruned on each event', async () => {
  const t = mkWire({ getEpicTitle: async () => 'T' });
  await t.fire({ sessionId: 's1', cwd: '/p' });
  await t.fire({ sessionId: 's2', cwd: '/p' });
  expect([...t.stamps.keys()]).toEqual(['s1', 's2']);
  t.tick(60_000);
  await t.fire({ sessionId: 's3', cwd: '/p' });
  expect([...t.stamps.keys()]).toEqual(['s3']);
});

test('needs-input: addNeeds gets title and question trimmed to 140', async () => {
  let fire;
  const addNeeds = vi.fn();
  const svc = { status: () => ({ enabled: true }), say: vi.fn(), addNeeds };
  wireNeedsYou({ svc, onNeedsInput: (fn) => { fire = fn; return () => {}; }, getEpicTitle: async () => 'Fix login', now: () => 0, stamps: new Map() });
  await fire({ sessionId: 's9', cwd: '/p', text: '  ' + 'w'.repeat(200) });
  expect(addNeeds).toHaveBeenCalledWith({ epicId: 's9', title: 'Fix login', question: 'w'.repeat(140) });
  expect(svc.say).toHaveBeenCalledWith('Fix login needs you.');
});

test('needs-input: epicId names the session, sessionId keys the 60 s limit', async () => {
  const t = mkDesk();
  t.service.setEnabled(true, { silent: true });
  let fire;
  const stamps = new Map();
  const getEpicTitle = vi.fn(async (_cwd, id) => (id === 'epic-1' ? 'Fix login' : ''));
  wireNeedsYou({ svc: t.service, onNeedsInput: (fn) => { fire = fn; return () => {}; }, getEpicTitle, now: () => 0, stamps });
  await fire({ sessionId: 'chat-1', epicId: 'epic-1', cwd: '/p', text: 'A or B?' });
  expect(getEpicTitle).toHaveBeenCalledWith('/p', 'epic-1');
  expect(t.spoken).toContain('Fix login needs you.');
  expect(t.service.status().needs).toEqual([{ epicId: 'epic-1', title: 'Fix login', question: 'A or B?' }]);
  expect([...stamps.keys()]).toEqual(['chat-1']);
  t.service.reportFocus('epic-1');
  expect(t.service.status().needs).toEqual([]);
});

test('fit, set-mode, speak-state', async () => {
  const t = mk();
  expect(await t.call('ambient:fit', { width: 300, height: 400 })).toEqual({ ok: true, bounds: { x: 1, y: 2, width: 300, height: 400 } });
  expect(t.fitWindow).toHaveBeenCalledWith(t.widget.win, { width: 300, height: 400 });
  t.widget.win = null;
  expect(await t.call('ambient:fit', { width: 300, height: 400 })).toEqual({ ok: false, reason: 'no-window' });
  expect(await t.call('ambient:set-mode', { mode: 'panel' })).toEqual({ ok: true, mode: 'panel' });
  expect(t.runtime.writeSettings).toHaveBeenCalledWith({ widget: { mode: 'panel' } });
  expect(t.service.refresh).toHaveBeenCalledTimes(1);
  expect(await t.call('ambient:speak-state', { speaking: false })).toEqual({ ok: true });
  expect(t.service.speakState).toHaveBeenCalledWith(false);
});

test('set-mode write failure does not refresh', async () => {
  const t = mk({ writeSettings: vi.fn(async () => ({ ok: false })) });
  expect(await t.call('ambient:set-mode', { mode: 'mini' })).toEqual({ ok: false, reason: 'settings-write-failed' });
  expect(t.service.refresh).not.toHaveBeenCalled();
});

test('fit, set-mode, speak-state bad payloads', async () => {
  const t = mk();
  const bad = [
    ['ambient:fit', { width: 159, height: 100 }], ['ambient:fit', { width: 481, height: 100 }],
    ['ambient:fit', { width: 200, height: 39 }], ['ambient:fit', { width: 200, height: 681 }],
    ['ambient:fit', { width: 200 }], ['ambient:fit', { width: 200, height: 100, x: 1 }],
    ['ambient:set-mode', { mode: 'big' }], ['ambient:set-mode', {}],
    ['ambient:speak-state', { speaking: 'no' }], ['ambient:speak-state', undefined],
  ];
  for (const [c, p] of bad) expect(await t.call(c, p)).toEqual({ ok: false, reason: 'invalid-input' });
  expect(t.fitWindow).not.toHaveBeenCalled();
  expect(t.service.speakState).not.toHaveBeenCalled();
});

test('open-session: shows/focuses main window, pushes focus-epic to it only, reports focus', async () => {
  const t = mk();
  const w = t.mainWin.win;
  expect(await t.call('ambient:open-session', { epicId: 'e1' })).toEqual({ ok: true });
  expect(w.show).toHaveBeenCalled();
  expect(w.restore).toHaveBeenCalled();
  expect(w.focus).toHaveBeenCalled();
  expect(w.webContents.send).toHaveBeenCalledWith('ambient:focus-epic', { epicId: 'e1' });
  expect(t.live.webContents.send).not.toHaveBeenCalled();
  expect(t.dead.webContents.send).not.toHaveBeenCalled();
  expect(t.service.reportFocus).toHaveBeenCalledWith('e1');
});

test('open-session: bad payload, no window, destroyed window', async () => {
  const t = mk();
  for (const p of [{}, { epicId: '' }, { epicId: 1 }, { epicId: 'a', x: 1 }]) {
    expect(await t.call('ambient:open-session', p)).toEqual({ ok: false, reason: 'invalid-input' });
  }
  t.mainWin.win = null;
  expect(await t.call('ambient:open-session', { epicId: 'e1' })).toEqual({ ok: false, reason: 'no-window' });
  t.mainWin.win = { isDestroyed: () => true, show: vi.fn(), focus: vi.fn(), restore: vi.fn() };
  expect(await t.call('ambient:open-session', { epicId: 'e1' })).toEqual({ ok: false, reason: 'no-window' });
  expect(t.mainWin.win.show).not.toHaveBeenCalled();
  expect(t.service.reportFocus).not.toHaveBeenCalled();
});

test('open-session: throwing push still ok; epicId not in needs still ok', async () => {
  const t = mk();
  t.mainWin.win.webContents.send = vi.fn(() => { throw new Error('boom'); });
  expect(await t.call('ambient:open-session', { epicId: 'not-in-needs' })).toEqual({ ok: true });
  expect(t.service.reportFocus).toHaveBeenCalledWith('not-in-needs');
});
