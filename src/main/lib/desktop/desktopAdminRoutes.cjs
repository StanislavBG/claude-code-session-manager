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

const { z } = require('zod');
const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');
const desktopSettings = require('./desktopSettings.cjs');

const BODY_MAX = 64 * 1024;
const OFF = { ok: false, reason: 'desktop-control-off' };

const RunTaskSchema = z.object({
  text: z.string().min(1).max(500),
  mode: z.enum(desktopSettings.MODES),
  app: z.string().max(80).nullable().optional(),
  seconds: z.number().int().min(5).max(300).optional(),
}).strict();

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
    readPin: deps.readPin || (() => require('./freefallPin.cjs').readPin()),
  };
}

function issueText(err) {
  return err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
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

function runTaskHandler(d) {
  return async (req, res) => {
    const h = req.headers || {};
    const origin = typeof h['x-sm-origin'] === 'string' && h['x-sm-origin'] ? h['x-sm-origin'].slice(0, 100) : 'unknown';
    const line = { ts: d.now(), textLength: 0, mode: null, app: null, outcome: 'refused', origin };
    let status = 500; let out = { ok: false, reason: 'internal' };
    try {
      let body;
      try { body = await readJson(req); } catch (e) {
        status = 400; out = { ok: false, reason: 'invalid-input', detail: (e && e.message) || 'invalid JSON body' };
        return;
      }
      if (body && typeof body === 'object') {
        if (typeof body.text === 'string') line.textLength = body.text.length;
        if (typeof body.mode === 'string') line.mode = body.mode.slice(0, 20);
        if (typeof body.app === 'string') line.app = body.app.slice(0, 80);
      }
      const p = RunTaskSchema.safeParse(body);
      if (!p.success) { status = 400; out = { ok: false, reason: 'invalid-input', detail: issueText(p.error) }; return; }
      if (!d.readSettings().enabled) { status = 409; out = OFF; return; }
      const r = await d.runtime().runTask(p.data);
      status = 200; out = r;
      line.outcome = r && r.ok ? (r.outcome || 'done') : (r && (r.outcome || r.reason)) || 'error';
    } finally {
      d.audit(line);
      sendJson(res, status, out);
    }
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
    const st = await d.runtime().status();
    let pinnedTag;
    try { pinnedTag = d.readPin().tag; } catch { pinnedTag = undefined; }
    sendJson(res, 200, { ok: true, enabled: d.readSettings().enabled, ...st, ...(pinnedTag ? { pinnedTag } : {}) });
  }));
  adminHttp.registerRoute('POST', '/admin/desktop/install', guarded(reply(() => d.install())));
  adminHttp.registerRoute('POST', '/admin/desktop/start', guarded(gated(reply(() => d.runtime().start()))));
  adminHttp.registerRoute('POST', '/admin/desktop/stop', guarded(reply(() => d.runtime().stop())));
  adminHttp.registerRoute('POST', '/admin/desktop/run-task', guarded(runTaskHandler(d)));
  adminHttp.registerRoute('POST', '/admin/desktop/stop-task', guarded(reply(() => d.runtime().stopTask())));
}

module.exports = { registerAdminRoute, getDesktopRuntime, buildDesktopRuntime, stopAllSync, RunTaskSchema };
