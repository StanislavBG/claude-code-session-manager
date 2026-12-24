'use strict';

/**
 * desktopAdminRoutes.cjs — FreeFall desktop control on the loopback admin API,
 * so the MCP server and the renderer reach ONE runtime (freefallRuntime.cjs).
 *
 *   GET  /admin/desktop/status     -> runtime.status() + pinnedTag (marker read only; never downloads)
 *   POST /admin/desktop/install    -> ensureInstalled() (allowed while off)
 *   POST /admin/desktop/start      -> runtime.start()     409 while off; not-installed instead of downloading
 *   POST /admin/desktop/stop       -> runtime.stop()
 *   POST /admin/desktop/run-task   {text, mode, app?, seconds?} -> runtime.runTask()  409 while off
 *   POST /admin/desktop/stop-task  -> runtime.stopTask()
 *
 * Runtime/install {ok:false} answers 200 unchanged; a throw answers 500
 * {ok:false, reason:'internal'}; a bad body 400 {ok:false, reason:'invalid-input', detail}.
 * Every run-task call appends one audit line (desktopSettings.appendDesktopAudit);
 * the task text itself is never logged, only its length.
 *
 * Only /install downloads. deps (tests): { runtime, install, readSettings, audit, now, isInstalled, platform, arch, osRelease, readPin }.
 */

const { readBody, sendJson: rawSendJson } = require('../feedback-remote/localAdminHttp.cjs');
/** Every admin reply carrying a reason also carries its plain sentence. */
const sendJson = (res, code, body) => rawSendJson(res, code, require('./desktopContract.cjs').withMessage(body));
const desktopSettings = require('./desktopSettings.cjs');
const { sendToWindow } = require('../sendToRenderer.cjs');

const BODY_MAX = 64 * 1024;
const OFF = { ok: false, reason: 'desktop-control-off' };

const contract = require('./desktopContract.cjs');
const { RunTaskSchema, issueText, buildAuditEntry, outcomeOf, notInstalledCheck } = contract;

let runtime = null;

/**
 * Build the production runtime. o (tests): { home, platform, arch, osRelease, fetchImpl, spawnImpl, settings, macPermissions }.
 * install() may download (start/run-task, after the isInstalled pre-check); isInstalled() never does.
 */
function buildDesktopRuntime(o = {}) {
  const { createFreefallRuntime } = require('./freefallRuntime.cjs');
  const { ensureInstalled, isInstalled } = require('./freefallInstall.cjs');
  const net = require('node:net');
  const fsp = require('node:fs/promises');
  const path = require('node:path');
  const where = { home: o.home, platform: o.platform, arch: o.arch, osRelease: o.osRelease };
  return createFreefallRuntime({
      platform: o.platform,
      arch: o.arch,
      osRelease: o.osRelease,
      macPermissions: o.macPermissions || require('./macPermissions.cjs').createMacPermissions(),
      ...(o.probeRemoteInput ? { probeRemoteInput: o.probeRemoteInput } : {}),
      ...(o.env ? { env: o.env } : {}),
      install: () => ensureInstalled({ ...where, fetchImpl: o.fetchImpl, spawnImpl: o.spawnImpl }),
      isInstalled: () => isInstalled(where),
      spawnImpl: o.spawnImpl || require('node:child_process').spawn,
      ownerPresent: o.ownerPresent || (() => ownerPresentFrom(require('electron').powerMonitor)),
      onConfirm: o.onConfirm || ((r) => getConfirmBroker().request(r)),
      onConfirmAbandon: o.onConfirmAbandon || ((id) => getConfirmBroker().abandon(id)),
      settings: o.settings || (() => desktopSettings.readDesktopSettings()),
      connectProbe: (host, port) => new Promise((resolve) => {
        const s = net.connect({ host, port });
        const done = (v) => { s.destroy(); resolve(v); };
        s.setTimeout(500, () => done(false));
        s.once('connect', () => done(true));
        s.once('error', () => done(false));
      }),
      findFile: async (dir, name) => {
        const walk = async (d, depth) => {
          let ents;
          try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return null; }
          for (const e of ents) if (e.isFile() && e.name === name) return path.join(d, e.name);
          if (depth <= 0) return null;
          for (const e of ents) {
            if (!e.isDirectory()) continue;
            const hit = await walk(path.join(d, e.name), depth - 1);
            if (hit) return hit;
          }
          return null;
        };
        return walk(dir, 4);
      },
    });
}

/** Owner at the keyboard in the last 60 s. idle, locked, unknown (Wayland) or a throw -> false. */
function ownerPresentFrom(powerMonitor) {
  try { return !!powerMonitor && powerMonitor.getSystemIdleState(60) === 'active'; } catch { return false; }
}

/**
 * Confirm broker: asks every live renderer window ('desktop:confirm-request'), resolves from the
 * first matching answer. The entry ends on answer, on its countdown (the runtime abandons it then),
 * on abandon/abandonAll (child exit, task stop) or when the last live window it was sent to closes; an end without an owner answer
 * sends 'desktop:confirm-cancel'. deps (tests): { BrowserWindow }.
 */
function createConfirmBroker(deps = {}) {
  const BW = () => deps.BrowserWindow || require('electron').BrowserWindow;
  /** @type {Map<string, {resolve: (v: boolean) => void, timer: any, wins: any[], offs: (() => void)[]}>} */
  const pending = new Map();
  /** @type {Set<(req: {confirmId: string, summary: string, countdownS: number}) => void>} */
  const reqListeners = new Set();
  /** @type {Set<(ev: {confirmId: string, approved: boolean, answered: boolean}) => void>} */
  const settleListeners = new Set();
  const fire = (set, ev) => { for (const fn of [...set]) { try { fn(ev); } catch { /* listener bug never breaks the broker */ } } };
  const live = () => { try { return BW().getAllWindows().filter((w) => { try { return !!w && !w.isDestroyed(); } catch { return false; } }); } catch { return []; } };
  function end(id, value, answered, cancelAll = !answered) {
    const e = pending.get(id);
    if (!e) return false;
    pending.delete(id);
    clearTimeout(e.timer);
    for (const off of e.offs) { try { off(); } catch { /* window gone */ } }
    // Not settled by a window's own dialog -> close every dialog now; one bad window never stops the rest.
    if (cancelAll) for (const w of live()) { try { sendToWindow(w, 'desktop:confirm-cancel', { confirmId: id }); } catch { /* window gone */ } }
    e.resolve(value);
    fire(settleListeners, { confirmId: id, approved: value, answered });
    return true;
  }
  return {
    pending,
    /** Listen to every new request ({confirmId, summary, countdownS}); returns an unsubscribe. */
    onRequest(fn) { if (typeof fn === 'function') reqListeners.add(fn); return () => { reqListeners.delete(fn); }; },
    /** Listen to every settle ({confirmId, approved, answered}); returns an unsubscribe. */
    onSettle(fn) { if (typeof fn === 'function') settleListeners.add(fn); return () => { settleListeners.delete(fn); }; },
    request({ confirmId, summary, countdownS }) {
      const wins = live();
      if (!wins.length || pending.has(confirmId)) return Promise.resolve(false);
      return new Promise((resolve) => {
        const e = { resolve, timer: null, wins, offs: [] };
        pending.set(confirmId, e);
        e.timer = setTimeout(() => end(confirmId, false, false), require('./freefallRuntime.cjs').clampCountdown(countdownS) * 1000);
        for (const w of wins) {
          const onClosed = () => {
            if (pending.get(confirmId) !== e) return;
            e.wins = e.wins.filter((x) => x !== w);
            if (!e.wins.some((x) => { try { return !x.isDestroyed(); } catch { return false; } })) end(confirmId, false, false);
          };
          try { w.once('closed', onClosed); e.offs.push(() => w.removeListener('closed', onClosed)); } catch { /* no events */ }
          // Per-window only: a phone client cannot answer a desktop confirm.
          sendToWindow(w, 'desktop:confirm-request', { confirmId, summary, countdownS });
        }
        fire(reqListeners, { confirmId, summary, countdownS });
      });
    },
    /**
     * source 'window' = the window's own dialog (no cancel broadcast); any other source (ambient
     * voice/widget) sends 'desktop:confirm-cancel' to every live window so its dialog closes.
     * @returns {boolean} true when it settled a pending entry; unknown or repeated ids -> false.
     */
    answer({ confirmId, approved, source }) { return end(confirmId, approved === true, true, source !== 'window'); },
    /** Runtime gave up on a confirm (child exit / stop): end with false + cancel. Unknown id -> false. */
    abandon(id) { return end(id, false, false); },
    abandonAll() { for (const id of [...pending.keys()]) end(id, false, false); },
  };
}

let confirmBroker = null;
function getConfirmBroker() {
  if (!confirmBroker) confirmBroker = createConfirmBroker();
  return confirmBroker;
}

function getDesktopRuntime() {
  if (!runtime) runtime = buildDesktopRuntime();
  return runtime;
}

/** App quit: kill every FreeFall process synchronously (no-op if never built). */
function stopAllSync() {
  if (runtime) runtime.stopAllSync();
}

function depsOf(deps) {
  return {
    runtime: () => deps.runtime || getDesktopRuntime(),
    install: deps.install || (() => require('./freefallInstall.cjs').ensureInstalled()),
    readSettings: deps.readSettings || (() => desktopSettings.readDesktopSettings()),
    audit: deps.audit || desktopSettings.appendDesktopAudit,
    now: deps.now || (() => new Date().toISOString()),
    isInstalled: contract.defaultIsInstalled(deps),
    platform: deps.platform,
    arch: deps.arch,
    osRelease: deps.osRelease,
    readPin: deps.readPin || (() => require('./freefallPin.cjs').readPin()),
  };
}

async function readJson(req) {
  const raw = await readBody(req, BODY_MAX);
  return raw ? JSON.parse(raw) : {};
}

/** Wrap a handler: a throw answers 500 {ok:false, reason:'internal'}. */
function guarded(fn) {
  return async (req, res, query) => {
    try {
      await fn(req, res, query);
    } catch (e) {
      console.warn(`[desktopAdminRoutes] ${e && e.message}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, reason: 'internal' });
    }
  };
}

/**
 * The ONE run-task path for POST /admin/desktop/run-task and the desktop.run_task op.
 * Checks in order: body, RunTaskSchema, the owner's enabled switch, notInstalledCheck;
 * always appends one audit line (origin as given). supervised is merged AFTER parsing (a body
 * can never set it; same for onPortalWait); only trusted callers (IPC, the quoted op) pass true — the admin route never does. getBody() may throw (bad JSON -> 400).
 * @returns {Promise<{ status: number, out: any }>}
 */
async function runDesktopTask(d, getBody, origin, { supervised = false, onPortalWait } = {}) {
  let line = buildAuditEntry({ body: null, origin, ts: d.now() });
  let status = 500; let out = { ok: false, reason: 'internal' };
  try {
    let body;
    try { body = await getBody(); } catch (e) {
      status = 400; out = { ok: false, reason: 'invalid-input', detail: (e && e.message) || 'invalid JSON body' };
      return { status, out };
    }
    line = buildAuditEntry({ body, origin, ts: line.ts });
    const p = RunTaskSchema.safeParse(body);
    if (!p.success) { status = 400; out = { ok: false, reason: 'invalid-input', detail: issueText(p.error) }; return { status, out }; }
    if (!d.readSettings().enabled) { status = 409; out = OFF; return { status, out }; }
    const ni = await notInstalledCheck(d);
    if (ni) { status = 200; out = ni; line.outcome = ni.reason; return { status, out }; }
    const input = { ...p.data, supervised: supervised === true };
    if (typeof onPortalWait === 'function') input.onPortalWait = onPortalWait;
    const r = await d.runtime().runTask(input);
    status = 200; out = r;
    line.outcome = outcomeOf(r);
    if (r && typeof r.reason === 'string' && r.reason !== line.outcome) line.reason = String(r.reason).slice(0, 60);
    return { status, out };
  } finally {
    d.audit(line);
  }
}

/** GET /admin/desktop/status and the desktop.status op. */
async function desktopStatus(d) {
  const st = await d.runtime().status();
  return { ok: true, enabled: d.readSettings().enabled, ...st, ...contract.pinnedTagOf(d.readPin) };
}

function runTaskHandler(d) {
  return async (req, res) => {
    const h = req.headers || {};
    const origin = typeof h['x-sm-origin'] === 'string' && h['x-sm-origin'] ? h['x-sm-origin'].slice(0, 100) : 'unknown';
    let r = { status: 500, out: { ok: false, reason: 'internal' } };
    try { r = await runDesktopTask(d, () => readJson(req), origin); } finally { sendJson(res, r.status, r.out); }
  };
}

function registerAdminRoute(adminHttp, deps = {}) {
  const d = depsOf(deps);
  const gated = (fn) => async (req, res) => {
    if (!d.readSettings().enabled) { sendJson(res, 409, OFF); return; }
    await fn(req, res);
  };
  const reply = (fn) => async (_req, res) => { sendJson(res, 200, await fn()); };
  adminHttp.registerRoute('GET', '/admin/desktop/status', guarded(async (_req, res) => {
    sendJson(res, 200, await desktopStatus(d));
  }));
  adminHttp.registerRoute('POST', '/admin/desktop/install', guarded(reply(() => d.install())));
  adminHttp.registerRoute('POST', '/admin/desktop/start', guarded(gated(reply(() => d.runtime().start()))));
  adminHttp.registerRoute('POST', '/admin/desktop/stop', guarded(reply(() => d.runtime().stop())));
  adminHttp.registerRoute('POST', '/admin/desktop/run-task', guarded(runTaskHandler(d)));
  adminHttp.registerRoute('POST', '/admin/desktop/stop-task', guarded(reply(() => { getConfirmBroker().abandonAll(); return d.runtime().stopTask(); })));
}

module.exports = { ownerPresentFrom, createConfirmBroker, getConfirmBroker, registerAdminRoute, runDesktopTask, desktopStatus, depsOf, getDesktopRuntime, buildDesktopRuntime, stopAllSync, RunTaskSchema };
