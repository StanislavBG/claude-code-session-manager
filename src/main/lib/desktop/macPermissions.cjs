'use strict';

/**
 * macPermissions.cjs — asks the installed Mac client which macOS permissions it
 * holds, and can make macOS show its prompts. The client must be the one asked:
 * macOS grants permissions per binary, so this app's own state says nothing.
 *
 * Client contract (one stdout line, kernel patch 0012):
 * {"screen_recording":bool,"accessibility":bool,"post_events":bool,"listen_input":bool}
 */

const TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 5000;
const KEYS = ['screen_recording', 'accessibility', 'post_events', 'listen_input'];

/** @typedef {{ok:true, screenRecording:boolean, accessibility:boolean, inputMonitoring:boolean}|{ok:false}} MacPermissionReport */

/** @returns {MacPermissionReport} */
function parseReport(stdout) {
  const last = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  let raw = null;
  try { raw = JSON.parse(last || ''); } catch { return { ok: false }; }
  if (!raw || KEYS.some((k) => typeof raw[k] !== 'boolean')) return { ok: false };
  return {
    ok: true,
    screenRecording: raw.screen_recording,
    // macOS lists event posting under Accessibility, so the owner fixes both in one place.
    accessibility: raw.accessibility && raw.post_events,
    inputMonitoring: raw.listen_input,
  };
}

/** @param {{execFile?:Function, now?:() => number}} [opts] */
function createMacPermissions(opts = {}) {
  const execFile = opts.execFile || require('node:child_process').execFile;
  const now = opts.now || (() => Date.now());
  const cache = new Map(); // clientPath -> { report, at }
  const inFlight = new Map(); // clientPath -> Promise<MacPermissionReport>

  /** env defaults to {}: the child must never inherit this app's own secrets. */
  function run(clientPath, args, env) {
    return new Promise((resolve) => {
      try {
        // SIGKILL: a client stuck in a system call could ignore SIGTERM and never call back.
        execFile(clientPath, args, { timeout: TIMEOUT_MS, killSignal: 'SIGKILL', env: env || {} },
          (err, stdout) => resolve(err ? { ok: false } : parseReport(stdout)));
      } catch { resolve({ ok: false }); }
    });
  }

  function forget(clientPath) {
    cache.delete(clientPath);
    inFlight.delete(clientPath);
  }

  /** @returns {Promise<MacPermissionReport>} */
  async function read({ clientPath, env } = {}) {
    const hit = cache.get(clientPath);
    if (hit) {
      const age = now() - hit.at;
      if (age >= 0 && age < CACHE_TTL_MS) return hit.report;
    }
    const running = inFlight.get(clientPath);
    if (running) return running;
    const p = run(clientPath, ['doctor', '--json'], env).then((report) => {
      // A request() that ran meanwhile dropped this read; its answer may be stale.
      if (inFlight.get(clientPath) === p) {
        inFlight.delete(clientPath);
        cache.set(clientPath, { report, at: now() });
      }
      return report;
    });
    inFlight.set(clientPath, p);
    return p;
  }

  /** Makes macOS show its prompts. @returns {Promise<MacPermissionReport>} */
  async function request({ clientPath, env } = {}) {
    forget(clientPath);
    const report = await run(clientPath, ['permissions', '--request'], env);
    forget(clientPath); // drop reads taken while the prompts were opening
    return report;
  }

  return { read, request };
}

/**
 * Refusal codes for what blocks `mode`, in the order the owner should fix them.
 * @param {MacPermissionReport} report
 * @param {string} mode dry-run | guide | background | drive
 * @returns {string[]}
 */
function problemsFor(report, mode) {
  if (!report || !report.ok) return ['mac-permissions-unreadable'];
  const drive = mode === 'drive';
  const problems = [];
  if (!report.screenRecording) problems.push('screen-recording-off');
  // Both modes post events: background to the target app, drive to the real pointer.
  if ((drive || mode === 'background') && !report.accessibility) problems.push('accessibility-off');
  if (drive && !report.inputMonitoring) problems.push('input-monitoring-off');
  return problems;
}

module.exports = { createMacPermissions, problemsFor };
