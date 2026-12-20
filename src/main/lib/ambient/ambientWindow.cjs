'use strict';
// Ambient Agent floating widget window: always on top, every workspace, independent of the main window.
const path = require('node:path');
const fs = require('node:fs');

let win = null;

function openAmbientWindow(deps = {}) {
  if (win && !win.isDestroyed()) return win;
  const BrowserWindow = deps.BrowserWindow || require('electron').BrowserWindow;
  const env = deps.env || process.env;
  const exists = deps.existsSync || fs.existsSync;
  win = new BrowserWindow({
    width: 360,
    height: 420,
    frame: false,
    skipTaskbar: true,
    resizable: false,
    focusable: true,
    show: false,
    title: 'Ambient Agent',
    backgroundColor: '#0b0d10',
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
  w.on('closed', () => { if (win === w) win = null; });
  const distAmbient = path.join(__dirname, '..', '..', '..', '..', 'dist', 'ambient.html');
  if (env.SM_DEV === '1') w.loadURL('http://localhost:5173/ambient.html');
  else if (exists(distAmbient)) w.loadFile(distAmbient);
  else console.error('[ambient] dist/ambient.html missing; widget not loaded');
  return w;
}

function closeAmbientWindow() {
  const w = win;
  win = null;
  if (w && !w.isDestroyed()) w.destroy();
}

function getAmbientWindow() {
  return win && !win.isDestroyed() ? win : null;
}

module.exports = { openAmbientWindow, closeAmbientWindow, getAmbientWindow };
