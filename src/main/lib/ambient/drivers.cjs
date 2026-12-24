'use strict';
// Registry of Ambient Agent drivers. A new capability = one driver file + one registerDriver call.
// No Electron imports; concrete drivers live elsewhere (ambient-builtin-drivers).

/**
 * @typedef {Object} AmbientDriverAction
 * @property {string} name
 * @property {string} summary
 * @property {import('zod').ZodTypeAny} args  zod schema for the action's arguments
 */

/**
 * @typedef {Object} AmbientRunContext
 * @property {string} turnId
 * @property {AbortSignal} signal
 * @property {(summary: string) => Promise<boolean>} confirm
 * @property {(text: string) => void} say
 */

/**
 * @typedef {Object} AmbientDriver
 * @property {string} id  matches /^[a-z][a-z0-9-]{0,31}$/
 * @property {string} title
 * @property {() => AmbientDriverAction[]} actions
 * @property {() => Promise<{ready: boolean, reason?: string, modes?: string[], driveNote?: string, permissionNote?: string}>} status
 * @property {(action: {name: string, args: any}, ctx: AmbientRunContext) => Promise<{ok: boolean, say: string, detail?: any}>} run
 * @property {() => Promise<void>} stop
 */

const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const STATUS_TIMEOUT_MS = 2000;
const STOP_TIMEOUT_MS = 1000;
/** Fits the longest permission sentence in desktopRefusals.json, whose last words matter. */
const PERMISSION_NOTE_MAX = 500;

function withTimeout(fn, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    Promise.resolve()
      .then(fn)
      .then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

function createDriverRegistry() {
  /** @type {Map<string, AmbientDriver>} */
  const drivers = new Map();

  /** @param {AmbientDriver} d */
  function registerDriver(d) {
    if (!d || typeof d !== 'object') throw new TypeError('driver: must be an object');
    if (typeof d.id !== 'string' || !ID_RE.test(d.id)) throw new TypeError('driver.id: must match ' + ID_RE);
    if (typeof d.title !== 'string') throw new TypeError('driver.title: must be a string');
    for (const f of ['actions', 'status', 'run', 'stop']) {
      if (typeof d[f] !== 'function') throw new TypeError(`driver.${f}: must be a function`);
    }
    if (drivers.has(d.id)) throw new Error(`driver.id: duplicate id '${d.id}'`);
    drivers.set(d.id, d);
  }

  function getDriver(id) {
    return drivers.get(id) || null;
  }

  async function listDrivers() {
    return Promise.all([...drivers.values()].map(async (d) => {
      try {
        const s = await withTimeout(() => d.status(), STATUS_TIMEOUT_MS);
        const out = { id: d.id, title: d.title, ready: !!(s && s.ready) };
        if (s && s.reason !== undefined) out.reason = s.reason;
        if (s && Array.isArray(s.modes)) out.modes = s.modes.filter((m) => typeof m === 'string').slice(0, 5);
        if (s && typeof s.driveNote === 'string') out.driveNote = s.driveNote.slice(0, 200);
        if (s && typeof s.permissionNote === 'string') out.permissionNote = s.permissionNote.slice(0, PERMISSION_NOTE_MAX);
        return out;
      } catch {
        return { id: d.id, title: d.title, ready: false, reason: 'status-failed' };
      }
    }));
  }

  async function stopAll() {
    const stopped = [];
    const failed = [];
    await Promise.all([...drivers.values()].map(async (d) => {
      try {
        await withTimeout(() => d.stop(), STOP_TIMEOUT_MS);
        stopped.push(d.id);
      } catch {
        failed.push(d.id);
      }
    }));
    return { stopped, failed };
  }

  return { registerDriver, getDriver, listDrivers, stopAll };
}

module.exports = { createDriverRegistry };
