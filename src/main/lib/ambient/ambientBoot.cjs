'use strict';

/**
 * ambientBoot.cjs — builds the Ambient Agent runtime once at app boot: turn
 * ledger, driver registry with the builtin drivers, intent judge, settings and
 * the service; registers it as the process singleton (setAmbientService).
 *
 * Pushes (ambient:state / ambient:speak / ambient:stop-speaking) go through a
 * push function attached by ambientIpc.cjs (attachPush); before that they drop.
 *
 * mainDeps (all optional; tests inject fakes):
 *   getWindows, enqueueExternalPrompt, startExternalNewSession, runDesktopTask,
 *   desktopDeps, runOpForAmbient, judgeTurn, readAmbientSettings,
 *   writeAmbientSettings, listSessions, openProjects, readActiveIndex, listOps,
 *   ledger, now, setTimeout, driverDeps
 *
 * Without mainDeps.listSessions the project-cwd cache is warmed once at creation
 * (async, via openProjects — never activeSessions allProjectCwds). A turn judged
 * before the warm-up resolves sees the sessions loaded so far (possibly none).
 */

const { createTurnLedger } = require('./turnLedger.cjs');
const { createDriverRegistry } = require('./drivers.cjs');
const { createBuiltinDrivers } = require('./builtinDrivers.cjs');
const { createAmbientService, setAmbientService } = require('./ambientService.cjs');
const settingsMod = require('./ambientSettings.cjs');
const path = require('path');
const os = require('os');
const fs = require('fs');

/** @type {any} */
let currentRuntime = null;
function setAmbientRuntime(r) { currentRuntime = r || null; }
function getAmbientRuntime() { return currentRuntime; }

/** The one persisted enable path (IPC + agent op): write ambient.json, then applyEnabled. */
async function persistAndApplyEnabled(runtime, enabled, opts) {
  let w;
  try { w = await runtime.writeSettings({ enabled }); } catch { w = null; }
  if (!w || w.ok !== true) return { ok: false, reason: 'settings-write-failed' };
  return { ok: true, status: opts ? runtime.applyEnabled(enabled, opts) : runtime.applyEnabled(enabled) };
}

/** Known project cwds, refreshed in the background (openProjects is async). */
function createProjectCwdCache(openProjects) {
  let cwds = [];
  let inflight = false;
  let warned = false;
  function refresh() {
    if (inflight) return;
    inflight = true;
    Promise.resolve()
      .then(() => openProjects())
      .then((ps) => { cwds = (ps || []).map((p) => p && p.cwd).filter(Boolean); })
      .catch((e) => {
        if (!warned) { warned = true; console.warn('[ambient] session warm-up failed', e && e.message ? e.message : e); }
      })
      .finally(() => { inflight = false; });
  }
  return { refresh, get: () => { refresh(); return cwds; } };
}

/** Sessions from each open project's prompt-sessions active index; warms the cwd cache at creation. */
function defaultListSessions({ cache, readActiveIndex }) {
  cache.refresh();
  return () => {
    const out = [];
    for (const cwd of cache.get()) {
      let sessions = {};
      try { sessions = readActiveIndex(cwd).sessions || {}; } catch { sessions = {}; }
      for (const [epicId, s] of Object.entries(sessions)) {
        const title = s && typeof s === 'object' ? (s.title || (s.session && s.session.title) || '') : '';
        out.push({ epicId, title: String(title), cwd });
      }
    }
    return out;
  };
}

/**
 * Where new projects go: settings.projectsDir; else the parent shared by most
 * known project cwds; else ~/Projects if it exists. Each candidate must pass
 * validatePath (same rule as projectCreate.cjs) and be a directory. -> string | null.
 */
function resolveNewProjectParentDir({ projectsDir, cwds, homedir, validatePath, isDir }) {
  const ok = (p) => {
    if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) return null;
    try { validatePath(p); } catch { return null; }
    try { return isDir(p) ? path.resolve(p) : null; } catch { return null; }
  };
  const a = ok(projectsDir);
  if (a) return a;
  const counts = new Map();
  for (const c of Array.isArray(cwds) ? cwds : []) {
    if (typeof c !== 'string' || !path.isAbsolute(c)) continue;
    const parent = path.dirname(path.resolve(c));
    counts.set(parent, (counts.get(parent) || 0) + 1);
  }
  const ranked = [...counts.entries()].sort((x, y) => y[1] - x[1]);
  if (ranked.length) { const b = ok(ranked[0][0]); if (b) return b; }
  return ok(path.join(homedir, 'Projects'));
}

function createAmbientRuntime(mainDeps = {}) {
  const m = mainDeps;
  const getWindows = m.getWindows || (() => []);
  const ledger = m.ledger || createTurnLedger();
  const desktopRoutes = () => require('../desktop/desktopAdminRoutes.cjs');

  /** @type {(channel: string, payload?: any) => void} */
  let push = (channel, payload) => {
    for (const w of safeList(getWindows)) {
      // ambient:* is desktop-only (remote 'deny' in apiSurface.json) — sendToWindow, never sendIfAlive.
      try { require('../sendToRenderer.cjs').sendToWindow(w, channel, payload); } catch { /* window gone */ }
    }
  };

  const driverDeps = {
    ledger,
    sendToRenderer: (channel, payload) => push(channel, payload),
    enqueueExternalPrompt: m.enqueueExternalPrompt || ((...a) => require('../../chatRunner.cjs').enqueueExternalPrompt(...a)),
    startExternalNewSession: m.startExternalNewSession || ((p) => require('../../chatRunner.cjs').startExternalNewSession(p)),
    runDesktopTask: m.runDesktopTask || ((body, origin, opts) => desktopRoutes().runDesktopTask(desktopRoutes().depsOf(m.desktopDeps || {}), () => body, origin, opts)),
    desktopDeps: m.desktopDeps || {},
    runOpForAmbient: m.runOpForAmbient || ((...a) => require('../agentOps/agentOps.cjs').runOpForAmbient(...a)),
    newProjectParentDir: () => newProjectParentDir(),
    validateParentDir: m.validatePath || ((abs) => require('../../config.cjs').validatePath(abs)),
    ...(m.driverDeps || {}),
  };
  const registry = createDriverRegistry();
  for (const d of createBuiltinDrivers(driverDeps)) registry.registerDriver(d);

  const readSettings = m.readAmbientSettings || (() => settingsMod.readAmbientSettings());
  const writeSettings = m.writeAmbientSettings || ((p) => settingsMod.writeAmbientSettings(p));

  const openProjectsFn = m.openProjects || (() => require('../../agentLibrary.cjs').openProjects());
  const cwdCache = createProjectCwdCache(openProjectsFn);
  /** @returns {Promise<string|null>} */
  async function newProjectParentDir() {
    let s = null;
    try { s = readSettings(); } catch { s = null; }
    let cwds = [];
    try { cwds = ((await openProjectsFn()) || []).map((p) => p && p.cwd).filter(Boolean); } catch { cwds = []; }
    return resolveNewProjectParentDir({
      projectsDir: s && s.projectsDir,
      cwds,
      homedir: (m.homedir || (() => os.homedir()))(),
      validatePath: m.validatePath || ((abs) => require('../../config.cjs').validatePath(abs)),
      isDir: m.isDir || ((p) => fs.statSync(p).isDirectory()),
    });
  }
  const service = createAmbientService({
    newProjectParentDir,
    ledger,
    registry,
    judgeTurn: m.judgeTurn || ((...a) => require('./intent.cjs').judgeTurn(...a)),
    parseTurn: (t) => require('./turnParse.cjs').parseTurn(t),
    knownProjectCwds: m.knownProjectCwds || (() => safeList(() => cwdCache.get())),
    listSessions: m.listSessions || defaultListSessions({
      cache: cwdCache,
      readActiveIndex: m.readActiveIndex || ((cwd) => require('../epic/epicMint.cjs').readActiveIndex(cwd)),
    }),
    listOps: m.listOps || (() => require('../agentOps/agentOps.cjs').listOps()),
    isAmbientAllowed: (...a) => require('./ambientOps.cjs').isAmbientAllowed(...a),
    readSettings,
    emit: (_channel, payload) => push('ambient:state', payload),
    speak: (text) => push('ambient:speak', { text }),
    stopSpeaking: () => push('ambient:stop-speaking', {}),
    now: m.now || (() => Date.now()),
    setTimeout: m.setTimeout || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: (t) => clearTimeout(t),
  });
  setAmbientService(service);

  /** @type {Array<(enabled: boolean) => void>} */
  const listeners = [];
  function onEnabledChanged(fn) { if (typeof fn === 'function') listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; }

  /** The one enable path (IPC + boot): service state, then listeners. */
  let offFired = false;
  function applyEnabled(on, opts = {}) {
    const st = service.setEnabled(on === true, opts);
    // off listeners fire once per on->off edge: a plain off racing a pending farewell must not double-fire
    const fire = () => {
      if (on !== true && offFired) return;
      offFired = on !== true;
      for (const fn of listeners.slice()) { try { fn(on === true); } catch { /* listener bug */ } }
    };
    const done = on !== true && opts && opts.farewell && st && st.offDone;
    if (done && typeof done.then === 'function') {
      // farewell: close the TTS widget etc. only once 'Ambient is off.' has played (false = cancelled by re-enable)
      done.then((off) => { if (off !== false) fire(); }, () => {});
      const { offDone: _d, ...rest } = st;
      return rest;
    }
    fire();
    return st;
  }

  /** At boot: ambient.json enabled:true runs the same enable path, silently. */
  function bootEnable() {
    let s = null;
    try { s = readSettings(); } catch { s = null; }
    if (s && s.enabled === true) applyEnabled(true, { silent: true });
  }

  function attachPush(fn) { if (typeof fn === 'function') push = fn; }

  const runtime = { newProjectParentDir, service, ledger, registry, readSettings, writeSettings, applyEnabled, bootEnable, onEnabledChanged, attachPush };
  setAmbientRuntime(runtime);
  return runtime;
}

function safeList(fn) { try { const l = fn(); return Array.isArray(l) ? l : []; } catch { return []; } }

module.exports = { resolveNewProjectParentDir, createAmbientRuntime, setAmbientRuntime, getAmbientRuntime, persistAndApplyEnabled };
