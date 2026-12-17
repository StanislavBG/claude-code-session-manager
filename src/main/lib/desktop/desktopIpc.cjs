'use strict';

/**
 * desktopIpc.cjs — renderer IPC for desktop control (FreeFall). Same runtime
 * (getDesktopRuntime) and settings (desktopSettings.cjs) as /admin/desktop/*,
 * so the renderer needs no HTTP.
 *
 *   desktop:status        -> { ok:true, enabled, ...runtime.status() }  (never downloads)
 *   desktop:get-settings  -> { ok:true, settings }
 *   desktop:set-settings  {enabled?, provider?, defaultMode?, hostedConsent?} -> writeDesktopSettings result
 *   desktop:install       -> ensureInstalled() result (allowed while off)
 *   desktop:run-task      {text, mode, app?, seconds?} -> runtime.runTask(); 'desktop-control-off' while off.
 *                         Every call (done or refused) appends one audit line, origin 'ipc'.
 *   desktop:stop-task     -> runtime.stopTask()
 *
 * Handlers never reject: a schema failure -> {ok:false, reason:'invalid-input'};
 * a throw -> {ok:false, reason:'internal-error'}.
 *
 * deps: { schemas } plus optional test overrides { runtime, install, readSettings, writeSettings, audit, now }.
 */

const desktopSettings = require('./desktopSettings.cjs');
const admin = require('./desktopAdminRoutes.cjs');

const OFF = { ok: false, reason: 'desktop-control-off' };

function depsOf(deps) {
  return {
    runtime: () => deps.runtime || admin.getDesktopRuntime(),
    install: deps.install || (() => require('./freefallInstall.cjs').ensureInstalled()),
    readSettings: deps.readSettings || (() => desktopSettings.readDesktopSettings()),
    writeSettings: deps.writeSettings || ((p) => desktopSettings.writeDesktopSettings(p)),
    audit: deps.audit || desktopSettings.appendDesktopAudit,
    now: deps.now || (() => new Date().toISOString()),
    noDownload: deps.runtime ? (fn) => fn() : admin.withNoDownload,
  };
}

function issueText(err) {
  return err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

/** Wrap so the handler never rejects. */
function safe(fn) {
  return async (_event, payload) => {
    try {
      return await fn(payload);
    } catch (e) {
      console.warn(`[desktopIpc] ${e && e.message}`);
      return { ok: false, reason: 'internal-error' };
    }
  };
}

function registerDesktopIpc(ipcMain, deps = {}) {
  const { schemas } = deps;
  const d = depsOf(deps);
  const parse = (schema, payload) => {
    const p = schema.safeParse(payload);
    return p.success ? { data: p.data } : { err: { ok: false, reason: 'invalid-input', detail: issueText(p.error) } };
  };

  ipcMain.handle('desktop:status', safe(async () => {
    const st = await d.noDownload(() => d.runtime().status());
    return { ok: true, enabled: d.readSettings().enabled, ...st };
  }));
  ipcMain.handle('desktop:get-settings', safe(async () => ({ ok: true, settings: d.readSettings() })));
  ipcMain.handle('desktop:set-settings', safe(async (payload) => {
    const p = parse(schemas.desktopSetSettings, payload);
    if (p.err) return p.err;
    return d.writeSettings(p.data);
  }));
  ipcMain.handle('desktop:install', safe(async () => d.install()));
  ipcMain.handle('desktop:run-task', safe(async (payload) => {
    const line = { ts: d.now(), textLength: 0, mode: null, app: null, outcome: 'refused', origin: 'ipc' };
    try {
      if (payload && typeof payload === 'object') {
        if (typeof payload.text === 'string') line.textLength = payload.text.length;
        if (typeof payload.mode === 'string') line.mode = payload.mode.slice(0, 20);
        if (typeof payload.app === 'string') line.app = payload.app.slice(0, 80);
      }
      const p = parse(schemas.desktopRunTask, payload);
      if (p.err) return p.err;
      if (!d.readSettings().enabled) return OFF;
      const r = await d.runtime().runTask(p.data);
      line.outcome = r && r.ok ? (r.outcome || 'done') : (r && (r.outcome || r.reason)) || 'error';
      return r;
    } finally {
      d.audit(line);
    }
  }));
  ipcMain.handle('desktop:stop-task', safe(async () => d.runtime().stopTask()));
}

/** App quit: kill FreeFall processes synchronously; never throws. */
function stopDesktopOnQuit(stopAll = admin.stopAllSync) {
  try { stopAll(); } catch { /* quit must proceed */ }
}

module.exports = { registerDesktopIpc, stopDesktopOnQuit };
