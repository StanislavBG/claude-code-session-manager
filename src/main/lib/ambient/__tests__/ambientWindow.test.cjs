'use strict';
import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const { openAmbientWindow, closeAmbientWindow, getAmbientWindow } = require('../ambientWindow.cjs');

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
  const w = openAmbientWindow({ BrowserWindow: FakeBW, env: { SM_DEV: '1' } });
  const o = w.opts;
  expect(o).toMatchObject({ width: 360, height: 420, frame: false, skipTaskbar: true, resizable: false, show: false });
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
  const w = openAmbientWindow({ BrowserWindow: FakeBW, env: {}, existsSync: () => true });
  expect(w.loaded.endsWith(path.join('dist', 'ambient.html'))).toBe(true);
});

test('identical window setup on darwin, win32 and linux', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  const seen = [];
  try {
    for (const platform of ['darwin', 'win32', 'linux']) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      const { FakeBW } = fake();
      const w = openAmbientWindow({ BrowserWindow: FakeBW, env: {}, existsSync: () => true });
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
