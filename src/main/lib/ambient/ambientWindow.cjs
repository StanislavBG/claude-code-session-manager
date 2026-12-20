'use strict';
// Ambient Agent floating widget window: always on top, every workspace, independent of the main window.
const path = require('node:path');
const fs = require('node:fs');

let win = null;
let ctx = null; // { screen, readSettings, writeSettings, refresh, setTimeout, clearTimeout, snapping, timer }

const SNAP_OFFSET = 24;
const DRAG_DEBOUNCE_MS = 250;
// Linux fires 'move' asynchronously after setBounds, so our own fits arrive as moves later.
// Each programmatic setBounds raises a guard for this long; any move inside it is ignored.
// Trade-off (accepted): a genuine user drag that starts within 600 ms of a fit is dropped.
const PROGRAMMATIC_GUARD_MS = 600;
const MINI = { width: 240, height: 56 };

function workAreaFor(screen, point) {
  try {
    const d = screen.getDisplayNearestPoint(point || screen.getCursorScreenPoint());
    if (d && d.workArea) return d.workArea;
  } catch { /* fall through */ }
  return screen.getPrimaryDisplay().workArea;
}

/** Window bounds for corner+offsets inside workArea; offsets clamped to keep it fully inside. */
function placeAt(area, size, widget) {
  const w = Math.min(size.width, area.width);
  const h = Math.min(size.height, area.height);
  const ox = Math.max(0, Math.min(widget.offsetX, area.width - w));
  const oy = Math.max(0, Math.min(widget.offsetY, area.height - h));
  const right = widget.corner.endsWith('right');
  const bottom = widget.corner.startsWith('bottom');
  return {
    x: Math.round(right ? area.x + area.width - w - ox : area.x + ox),
    y: Math.round(bottom ? area.y + area.height - h - oy : area.y + oy),
    width: w,
    height: h,
  };
}

/** Nearest workArea corner to the window's centre. */
function nearestCorner(area, b) {
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  const v = cy < area.y + area.height / 2 ? 'top' : 'bottom';
  const h = cx < area.x + area.width / 2 ? 'left' : 'right';
  return `${v}-${h}`;
}

function widgetOf(c) {
  const DEF = require('./ambientSettings.cjs').WIDGET_DEFAULTS;
  let s = null;
  try { s = c.readSettings(); } catch { s = null; }
  return { ...DEF, ...((s && s.widget) || {}) };
}

function defaultRefresh() {
  try {
    const rt = require('./ambientBoot.cjs').getAmbientRuntime();
    if (rt && rt.service && typeof rt.service.refresh === 'function') rt.service.refresh();
  } catch { /* runtime not up */ }
}

function makeCtx(deps) {
  const settings = require('./ambientSettings.cjs');
  return {
    screen: deps.screen || require('electron').screen,
    readSettings: deps.readSettings || (() => settings.readAmbientSettings()),
    writeSettings: deps.writeSettings || ((p) => settings.writeAmbientSettings(p)),
    refresh: deps.refresh || defaultRefresh,
    setTimeout: deps.setTimeout || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: deps.clearTimeout || ((t) => clearTimeout(t)),
    snapping: false,
    timer: null,
    guard: false,
    guardTimer: null,
    lastSet: null,
  };
}

function centreOf(b) { return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }; }

/** setBounds under the re-entrancy guard, so our own move events never schedule a snap. */
function guardedSetBounds(w, c, b) {
  c.snapping = true;
  c.lastSet = { x: b.x, y: b.y };
  c.guard = true;
  if (c.guardTimer != null) c.clearTimeout(c.guardTimer);
  c.guardTimer = c.setTimeout(() => { c.guardTimer = null; c.guard = false; }, PROGRAMMATIC_GUARD_MS);
  try { w.setBounds(b); } finally { c.snapping = false; }
}

/** Resize to the renderer's capsule/panel, keeping the saved corner anchored. */
function fitAmbientWindow(w, size, c = ctx) {
  if (!w || w.isDestroyed() || !c) return null;
  const area = workAreaFor(c.screen, centreOf(w.getBounds()));
  const b = placeAt(area, size, widgetOf(c));
  guardedSetBounds(w, c, b);
  return b;
}

/** Snap to the nearest corner of the window's display with a 24 px offset; persist + refresh. */
async function snapAmbientWindow(w, c = ctx) {
  if (!w || w.isDestroyed() || !c) return null;
  const cur = w.getBounds();
  const area = workAreaFor(c.screen, centreOf(cur));
  const widget = { ...widgetOf(c), corner: nearestCorner(area, cur), offsetX: SNAP_OFFSET, offsetY: SNAP_OFFSET };
  guardedSetBounds(w, c, placeAt(area, cur, widget));
  try { await c.writeSettings({ widget: { corner: widget.corner, offsetX: widget.offsetX, offsetY: widget.offsetY } }); } catch { /* */ }
  try { c.refresh(); } catch { /* */ }
  return widget;
}

function openAmbientWindow(deps = {}) {
  if (win && !win.isDestroyed()) return win;
  const BrowserWindow = deps.BrowserWindow || require('electron').BrowserWindow;
  const env = deps.env || process.env;
  const exists = deps.existsSync || fs.existsSync;
  const c = makeCtx(deps);
  ctx = c;
  const b = placeAt(workAreaFor(c.screen, null), MINI, widgetOf(c));
  win = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    frame: false,
    transparent: true,
    hasShadow: false,
    skipTaskbar: true,
    resizable: false,
    focusable: true,
    show: false,
    title: 'Ambient Agent',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', '..', '..', 'preload', 'index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const w = win;
  w.setAlwaysOnTop(true, 'floating');
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  const wc = w.webContents;
  wc.on('will-navigate', (e) => { e.preventDefault(); });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.once('ready-to-show', () => { if (!w.isDestroyed()) w.showInactive(); });
  // 'move' is cross-platform ('moved' never fires on Linux); debounce then snap.
  w.on('move', () => {
    if (c.snapping || c.guard) return;
    const cur = w.getBounds();
    if (c.lastSet && cur.x === c.lastSet.x && cur.y === c.lastSet.y) return;
    if (c.timer != null) c.clearTimeout(c.timer);
    c.timer = c.setTimeout(() => { c.timer = null; snapAmbientWindow(w, c); }, DRAG_DEBOUNCE_MS);
  });
  w.on('closed', () => {
    if (c.timer != null) { c.clearTimeout(c.timer); c.timer = null; }
    if (c.guardTimer != null) { c.clearTimeout(c.guardTimer); c.guardTimer = null; }
    if (win === w) { win = null; ctx = null; }
  });
  const distAmbient = path.join(__dirname, '..', '..', '..', '..', 'dist', 'ambient.html');
  if (env.SM_DEV === '1') w.loadURL('http://localhost:5173/ambient.html');
  else if (exists(distAmbient)) w.loadFile(distAmbient);
  else console.error('[ambient] dist/ambient.html missing; widget not loaded');
  return w;
}

function closeAmbientWindow() {
  const w = win;
  win = null;
  if (ctx && ctx.timer != null) ctx.clearTimeout(ctx.timer);
  if (ctx && ctx.guardTimer != null) ctx.clearTimeout(ctx.guardTimer);
  ctx = null;
  if (w && !w.isDestroyed()) w.destroy();
}

function getAmbientWindow() {
  return win && !win.isDestroyed() ? win : null;
}

module.exports = { openAmbientWindow, closeAmbientWindow, getAmbientWindow, fitAmbientWindow, snapAmbientWindow, placeAt, nearestCorner, workAreaFor, DRAG_DEBOUNCE_MS, SNAP_OFFSET, PROGRAMMATIC_GUARD_MS };
