'use strict';

/**
 * desktopIpc.cjs — renderer IPC for desktop control (FreeFall). Same runtime
 * (getDesktopRuntime) and settings (desktopSettings.cjs) as /admin/desktop/*,
 * so the renderer needs no HTTP.
 *
 *   desktop:status        -> { ok:true, enabled, ...runtime.status(), pinnedTag? }  (never downloads)
 *   desktop:get-settings  -> { ok:true, settings }
 *   desktop:set-settings  {enabled?, provider?, defaultMode?, hostedConsent?} -> writeDesktopSettings result
 *   desktop:install       -> ensureInstalled() result (allowed while off)
 *   desktop:run-task      {text, mode, app?, seconds?} -> runtime.runTask(); 'desktop-control-off' while off.
 *                         Every call (done or refused) appends one audit line, origin 'ipc'.
 *   desktop:stop-task     -> runtime.stopTask()
 *   desktop:confirm-answer {confirmId, approved} -> {ok:true}; settles a pending drive confirm (unknown ids ignored)
 *   desktop:remove        -> desktopCleanup.removeDesktopControl() (allowed while off)
 *
 * Handlers never reject: a schema failure -> {ok:false, reason:'invalid-input'};
 * a throw -> {ok:false, reason:'internal-error'}.
 *
 * deps: { schemas } plus optional test overrides { runtime, install, readSettings, writeSettings, audit, now,
 *   isInstalled, platform, arch, osRelease, readPin }. run-task answers not-installed (desktopContract) without downloading.
 */

const desktopSettings = require('./desktopSettings.cjs');
const admin = require('./desktopAdminRoutes.cjs');
const contract = require('./desktopContract.cjs');
const { RunTaskSchema, issueText, buildAuditEntry, outcomeOf, notInstalledCheck } = contract;

const { z } = require('zod');
const ConfirmAnswerSchema = z.object({ confirmId: z.string().max(100), approved: z.boolean() }).strict();

const OFF = { ok: false, reason: 'desktop-control-off' };

function depsOf(deps) {
  return {
    runtime: () => deps.runtime || admin.getDesktopRuntime(),
    install: deps.install || (() => require('./freefallInstall.cjs').ensureInstalled()),
    readSettings: deps.readSettings || (() => desktopSettings.readDesktopSettings()),
    writeSettings: deps.writeSettings || ((p) => desktopSettings.applyDesktopSettings(p, deps.applyOpts || {})),
    audit: deps.audit || desktopSettings.appendDesktopAudit,
    now: deps.now || (() => new Date().toISOString()),
    isInstalled: contract.defaultIsInstalled(deps),
    remove: deps.remove || (() => require('./desktopCleanup.cjs').removeDesktopControl()),
    platform: deps.platform,
    arch: deps.arch,
    osRelease: deps.osRelease,
    readPin: deps.readPin,
    confirm: () => deps.confirmBroker || admin.getConfirmBroker(),
  };
}

/** Wrap so the handler never rejects. */
function safe(fn) {
  return async (_event, payload) => {
    try {
      return contract.withMessage(await fn(payload));
    } catch (e) {
      console.warn(`[desktopIpc] ${e && e.message}`);
      return contract.withMessage({ ok: false, reason: 'internal-error' });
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
    const st = await d.runtime().status();
    return { ok: true, enabled: d.readSettings().enabled, ...st, ...contract.pinnedTagOf(d.readPin) };
  }));
  ipcMain.handle('desktop:get-settings', safe(async () => ({ ok: true, settings: d.readSettings() })));
  ipcMain.handle('desktop:set-settings', safe(async (payload) => {
    const p = parse(schemas.desktopSetSettings, payload);
    if (p.err) return p.err;
    return await d.writeSettings(p.data);
  }));
  ipcMain.handle('desktop:install', safe(async () => d.install()));
  ipcMain.handle('desktop:run-task', safe(async (payload) => {
    const line = buildAuditEntry({ body: payload, origin: 'ipc', ts: d.now() });
    try {
      const p = parse(RunTaskSchema, payload);
      if (p.err) return p.err;
      if (!d.readSettings().enabled) return OFF;
      const ni = await notInstalledCheck(d);
      if (ni) { line.outcome = ni.reason; return ni; }
      // A human pressed a key or spoke `computer, ...`: supervised, set only after parsing.
      const r = await d.runtime().runTask({ ...p.data, supervised: true });
      line.outcome = outcomeOf(r);
      return r;
    } finally {
      d.audit(line);
    }
  }));
  ipcMain.handle('desktop:remove', safe(async () => d.remove()));
  ipcMain.handle('desktop:stop-task', safe(async () => { d.confirm().abandonAll(); return d.runtime().stopTask(); }));
  ipcMain.handle('desktop:confirm-answer', safe(async (payload) => {
    const p = parse(ConfirmAnswerSchema, payload);
    if (p.err) return p.err;
    d.confirm().answer({ ...p.data, source: 'window' }); // unknown or repeated ids are ignored
    return { ok: true };
  }));
}

/** App quit: kill FreeFall processes synchronously; never throws. */
function stopDesktopOnQuit(stopAll = admin.stopAllSync) {
  try { stopAll(); } catch { /* quit must proceed */ }
}

module.exports = { registerDesktopIpc, stopDesktopOnQuit };
