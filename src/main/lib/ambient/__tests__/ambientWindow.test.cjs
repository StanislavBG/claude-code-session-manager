'use strict';
import { test, expect, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const { openAmbientWindow, closeAmbientWindow, getAmbientWindow, fitAmbientWindow } = require('../ambientWindow.cjs');

const AREA = { x: 0, y: 0, width: 1920, height: 1040 };
const AREA2 = { x: 1920, y: 0, width: 1280, height: 1000 };
function fakeScreen({ throws = false } = {}) {
  return {
    getCursorScreenPoint: () => ({ x: 10, y: 10 }),
    getDisplayNearestPoint: (p) => { if (throws) throw new Error('x'); return { workArea: p.x >= 1920 ? AREA2 : AREA }; },
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 800, height: 600 } }),
  };
}
function base(over = {}) {
  let settings = { widget: { corner: 'bottom-right', offsetX: 24, offsetY: 24, mode: 'mini' } };
  const writes = []; const timers = []; let refreshes = 0;
  const deps = {
    env: {}, existsSync: () => true, screen: fakeScreen(),
    readSettings: () => settings,
    writeSettings: async (p) => { writes.push(p); settings = { ...settings, widget: { ...settings.widget, ...p.widget } }; return { ok: true }; },
    refresh: () => { refreshes += 1; },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t) => { t.cleared = true; },
    ...over,
  };
  return { deps, writes, timers, refreshes: () => refreshes, set: (w) => { settings = { widget: { ...settings.widget, ...w } }; } };
}

function fake() {
  const made = [];
  class FakeBW {
    constructor(opts) {
      this.opts = opts; this.calls = []; this.destroyed = false; this.handlers = {}; this.wcHandlers = {};
      const self = this;
      this.webContents = {
        on: (ev, fn) => { self.wcHandlers[ev] = fn; },
        setWindowOpenHandler: (fn) => { self.openHandler = fn; },
      };
      made.push(this);
    }
    setAlwaysOnTop(...a) { this.calls.push(['setAlwaysOnTop', ...a]); }
    setVisibleOnAllWorkspaces(...a) { this.calls.push(['setVisibleOnAllWorkspaces', ...a]); }
    once(ev, fn) { this.handlers[ev] = fn; }
    on(ev, fn) { this.handlers[ev] = fn; }
    showInactive() { this.calls.push(['showInactive']); }
    show() { this.calls.push(['show']); }
    getBounds() { return this.bounds || { x: this.opts.x, y: this.opts.y, width: this.opts.width, height: this.opts.height }; }
    setBounds(b) { this.bounds = b; this.calls.push(['setBounds', b]); if (this.syncMove && this.handlers.move) this.handlers.move(); }
    loadURL(u) { this.loaded = u; }
    loadFile(f) { this.loaded = f; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  return { FakeBW, made };
}

afterEach(() => closeAmbientWindow());

test('options, showInactive, always-on-top, denial, idempotence', () => {
  const { FakeBW, made } = fake();
  const w = openAmbientWindow({ ...base().deps, BrowserWindow: FakeBW, env: { SM_DEV: '1' } });
  const o = w.opts;
  expect(o).toMatchObject({ frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, skipTaskbar: true, resizable: false, show: false });
  expect(o.focusable).not.toBe(false);
  expect(o.webPreferences).toMatchObject({ contextIsolation: true, sandbox: true });
  expect(o.webPreferences.preload.endsWith(path.join('preload', 'index.cjs'))).toBe(true);
  expect(fs.existsSync(o.webPreferences.preload)).toBe(true);
  expect(w.loaded).toBe('http://localhost:5173/ambient.html');
  expect(w.calls).toContainEqual(['setAlwaysOnTop', true, 'floating']);
  expect(w.calls).toContainEqual(['setVisibleOnAllWorkspaces', true, { visibleOnFullScreen: true }]);
  w.handlers['ready-to-show']();
  expect(w.calls).toContainEqual(['showInactive']);
  expect(w.calls).not.toContainEqual(['show']);
  let prevented = false;
  w.wcHandlers['will-navigate']({ preventDefault: () => { prevented = true; } });
  expect(prevented).toBe(true);
  expect(w.openHandler({ url: 'https://x' })).toEqual({ action: 'deny' });
  expect(openAmbientWindow({ BrowserWindow: FakeBW })).toBe(w);
  expect(made.length).toBe(1);
  expect(getAmbientWindow()).toBe(w);
  closeAmbientWindow();
  expect(w.destroyed).toBe(true);
  expect(getAmbientWindow()).toBe(null);
});

test('prod loads dist/ambient.html', () => {
  const { FakeBW } = fake();
  const w = openAmbientWindow({ ...base().deps, BrowserWindow: FakeBW });
  expect(w.loaded.endsWith(path.join('dist', 'ambient.html'))).toBe(true);
});

test('identical window setup on darwin, win32 and linux', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  const seen = [];
  try {
    for (const platform of ['darwin', 'win32', 'linux']) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      const { FakeBW } = fake();
      const w = openAmbientWindow({ ...base().deps, BrowserWindow: FakeBW });
      w.handlers['ready-to-show']();
      seen.push({ opts: w.opts, calls: w.calls, loaded: w.loaded });
      closeAmbientWindow();
    }
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
  expect(seen[1]).toEqual(seen[0]);
  expect(seen[2]).toEqual(seen[0]);
});

test('placed at saved corner + offsets in the cursor display workArea', () => {
  const corners = {
    'bottom-right': { x: 1920 - 240 - 30, y: 1040 - 56 - 40 },
    'bottom-left': { x: 30, y: 1040 - 56 - 40 },
    'top-right': { x: 1920 - 240 - 30, y: 40 },
    'top-left': { x: 30, y: 40 },
  };
  for (const [corner, pos] of Object.entries(corners)) {
    const t = base(); t.set({ corner, offsetX: 30, offsetY: 40 });
    const { FakeBW } = fake();
    const w = openAmbientWindow({ ...t.deps, BrowserWindow: FakeBW });
    expect(w.opts).toMatchObject({ ...pos, width: 240, height: 56 });
    closeAmbientWindow();
  }
});

test('offsets clamp so the window stays inside; primary fallback when lookup throws', () => {
  const t = base({ screen: fakeScreen({ throws: true }) }); t.set({ corner: 'top-left', offsetX: 400, offsetY: 400 });
  const { FakeBW } = fake();
  const w = openAmbientWindow({ ...t.deps, BrowserWindow: FakeBW });
  // primary 800x600: x clamped to 800-240, y = 400 fits
  expect(w.opts).toMatchObject({ x: 400, y: 400 });
  const b = fitAmbientWindow(w, { width: 480, height: 680 });
  expect(b).toEqual({ x: 320, y: 0, width: 480, height: 600 });
});

test('fit keeps the saved corner anchored and does not snap', () => {
  const t = base();
  const { FakeBW } = fake();
  const w = openAmbientWindow({ ...t.deps, BrowserWindow: FakeBW });
  const b = fitAmbientWindow(w, { width: 400, height: 600 });
  expect(b).toEqual({ x: 1920 - 400 - 24, y: 1040 - 600 - 24, width: 400, height: 600 });
  expect(t.timers.filter((x) => x.ms === 250).length).toBe(0);
});

test('several move events -> one snap after 250 ms, no loop', async () => {
  const t = base();
  const { FakeBW } = fake();
  const w = openAmbientWindow({ ...t.deps, BrowserWindow: FakeBW });
  w.bounds = { x: 100, y: 100, width: 240, height: 56 };
  for (let i = 0; i < 5; i++) w.handlers.move();
  expect(t.timers.length).toBe(5);
  expect(t.timers.filter((x) => !x.cleared).length).toBe(1);
  const live = t.timers.find((x) => !x.cleared);
  expect(live.ms).toBe(250);
  live.fn();
  await new Promise((r) => setTimeout(r, 0));
  expect(w.bounds).toEqual({ x: 24, y: 24, width: 240, height: 56 });
  expect(t.timers.filter((x) => x.ms === 250).length).toBe(5); // own setBounds scheduled no snap
  expect(t.writes).toEqual([{ widget: { corner: 'top-left', offsetX: 24, offsetY: 24 } }]);
  expect(t.refreshes()).toBe(1);
});

test('snap per quadrant, on the display under the window', async () => {
  const cases = [
    [{ x: 100, y: 100 }, 'top-left', { x: 24, y: 24 }],
    [{ x: 1500, y: 100 }, 'top-right', { x: 1920 - 240 - 24, y: 24 }],
    [{ x: 100, y: 900 }, 'bottom-left', { x: 24, y: 1040 - 56 - 24 }],
    [{ x: 1500, y: 900 }, 'bottom-right', { x: 1920 - 240 - 24, y: 1040 - 56 - 24 }],
    [{ x: 3000, y: 900 }, 'bottom-right', { x: 1920 + 1280 - 240 - 24, y: 1000 - 56 - 24 }],
  ];
  for (const [pos, corner, want] of cases) {
    const t = base();
    const { FakeBW } = fake();
    const w = openAmbientWindow({ ...t.deps, BrowserWindow: FakeBW });
    w.bounds = { ...pos, width: 240, height: 56 };
    w.handlers.move();
    t.timers[0].fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.bounds).toMatchObject(want);
    expect(t.writes[0].widget.corner).toBe(corner);
    closeAmbientWindow();
  }
});

test('async Linux moves after fit never snap; a real drag at +601 ms snaps once', async () => {
  vi.useFakeTimers();
  try {
    const t = base({ setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) });
    const { FakeBW } = fake();
    const w = openAmbientWindow({ ...t.deps, BrowserWindow: FakeBW });
    const move = () => setTimeout(() => w.handlers.move(), 10);
    fitAmbientWindow(w, { width: 400, height: 600 }); move();
    await vi.advanceTimersByTimeAsync(300);
    fitAmbientWindow(w, { width: 240, height: 56 }); move();
    await vi.advanceTimersByTimeAsync(2000);
    // late echo of our own position, after the guard: still ignored
    w.handlers.move();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.writes).toEqual([]);
    expect(t.refreshes()).toBe(0);
    fitAmbientWindow(w, { width: 240, height: 56 });
    await vi.advanceTimersByTimeAsync(601);
    w.bounds = { x: 100, y: 100, width: 240, height: 56 };
    w.handlers.move();
    await vi.advanceTimersByTimeAsync(250);
    expect(t.writes).toEqual([{ widget: { corner: 'top-left', offsetX: 24, offsetY: 24 } }]);
    expect(w.bounds).toEqual({ x: 24, y: 24, width: 240, height: 56 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.writes.length).toBe(1);
  } finally { vi.useRealTimers(); }
});
