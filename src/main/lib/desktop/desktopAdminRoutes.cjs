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
 * Only /install downloads. deps (tests): { runtime, install, readSettings, audit, now, readPin }.
 */

const { readBody, sendJson: rawSendJson } = require('../feedback-remote/localAdminHttp.cjs');
/** Every admin reply carrying a reason also carries its plain sentence. */
const sendJson = (res, code, body) => rawSendJson(res, code, require('./desktopContract.cjs').withMessage(body));
const desktopSettings = require('./desktopSettings.cjs');

const BODY_MAX = 64 * 1024;
const OFF = { ok: false, reason: 'desktop-control-off' };

const contract = require('./desktopContract.cjs');
const { RunTaskSchema, issueText, buildAuditEntry, outcomeOf, notInstalledCheck } = contract;

let runtime = null;

/**
 * Build the production runtime. o (tests): { home, platform, arch, fetchImpl, spawnImpl, settings, controlCall }.
 * install() may download (start/run-task, after the isInstalled pre-check); isInstalled() never does.
 */
function buildDesktopRuntime(o = {}) {
  const { createFreefallRuntime } = require('./freefallRuntime.cjs');
  const { ensureInstalled, isInstalled } = require('./freefallInstall.cjs');
  const net = require('node:net');
  const fsp = require('node:fs/promises');
  const path = require('node:path');
  const where = { home: o.home, platform: o.platform, arch: o.arch };
  return createFreefallRuntime({
      platform: o.platform,
      controlCall: o.controlCall,
      ...(o.macReadiness ? { macReadiness: o.macReadiness } : {}),
      install: () => ensureInstalled({ ...where, fetchImpl: o.fetchImpl, spawnImpl: o.spawnImpl }),
      isInstalled: () => isInstalled(where),
      spawnImpl: o.spawnImpl || require('node:child_process').spawn,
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
    socketUp: deps.socketUp,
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
 * always appends one audit line (origin as given). getBody() may throw (bad JSON -> 400).
 * @returns {Promise<{ status: number, out: any }>}
 */
async function runDesktopTask(d, getBody, origin) {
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
    const r = await d.runtime().runTask(p.data);
    status = 200; out = r;
    line.outcome = outcomeOf(r);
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
  adminHttp.registerRoute('POST', '/admin/desktop/stop-task', guarded(reply(() => d.runtime().stopTask())));
}

module.exports = { registerAdminRoute, runDesktopTask, desktopStatus, depsOf, getDesktopRuntime, buildDesktopRuntime, stopAllSync, RunTaskSchema };
