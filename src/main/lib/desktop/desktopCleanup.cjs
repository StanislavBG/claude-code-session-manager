'use strict';

/**
 * desktopCleanup.cjs — Remove desktop control: stop every kernel process, then
 * delete everything the kernel or the old Freefall.app left on this machine.
 *
 * removeDesktopControl({ platform, home, rm, execFile, stopAll, sleep, isRunning })
 *   -> { ok, removed: [paths], failed: [{ path, error }] } | { ok:false, reason:'invalid-input', ... }
 * Never throws. Works while desktop control is off. execFile always gets an argv array.
 * Afterwards desktop.json keeps the owner's settings with enabled:false and no macPrefsWrittenAt.
 *
 * Unverified (checked by the embedded-kernel build PRD): the Keychain entry name
 * (service ai.freefall.app), the Linux portal permission (app id ai.freefall.app — not
 * reset here) and any Windows leftovers beyond ~/.freefall and ~/.config/freefall.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAC_ID = 'ai.freefall.app';
const QUIT_WAIT_MS = 3000;
const QUIT_STEP_MS = 250;

function targetsFor(platform, home) {
  const t = [
    path.join(home, '.claude', 'session-manager', 'freefall'),
    path.join(home, '.claude', 'session-manager', 'desktop'),
    path.join(home, '.freefall'),
    path.join(home, '.config', 'freefall'),
  ];
  if (platform === 'darwin') {
    t.push(
      path.join(home, 'Library', 'Application Support', 'Freefall'),
      path.join(home, 'Library', 'Logs', 'Freefall'),
      path.join(home, 'Library', 'Caches', MAC_ID),
    );
  }
  return t;
}

function inside(home, p) {
  const rel = path.relative(home, path.resolve(p));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function defaultExecFile(cmd, args) {
  return new Promise((resolve, reject) => {
    require('node:child_process').execFile(cmd, args, { timeout: 5000 }, (err, out) => (err ? reject(err) : resolve(String(out))));
  });
}

function defaultStopAll() {
  return require('./desktopAdminRoutes.cjs').getDesktopRuntime().stopAll();
}

/** pgrep -x Freefall: exit 0 = running. */
async function defaultIsRunning(execFile) {
  try { await execFile('pgrep', ['-x', 'Freefall']); return true; } catch { return false; }
}

const errText = (e) => String((e && e.message) || e).slice(0, 200);

async function removeDesktopControl(opts = {}) {
  try {
    const platform = opts.platform || process.platform;
    const home = opts.home === undefined ? os.homedir() : opts.home;
    if (typeof home !== 'string' || !home || !path.isAbsolute(home)) {
      return { ok: false, reason: 'invalid-input', detail: 'home must be an absolute path', removed: [], failed: [] };
    }
    const rm = opts.rm || ((p, o) => fs.promises.rm(p, o));
    const exists = opts.exists || ((p) => fs.existsSync(p));
    const execFile = opts.execFile || defaultExecFile;
    const stopAll = opts.stopAll || defaultStopAll;
    const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const isRunning = opts.isRunning || (() => defaultIsRunning(execFile));
    const settingsHome = opts.settingsHome === undefined ? opts.home : opts.settingsHome;

    try { await stopAll(); } catch { /* keep going */ }

    if (platform === 'darwin') {
      try { await execFile('osascript', ['-e', 'quit app "Freefall"']); } catch { /* not running */ }
      for (let waited = 0; waited < QUIT_WAIT_MS; waited += QUIT_STEP_MS) {
        let running = false;
        try { running = await isRunning(); } catch { running = false; }
        if (!running) break;
        await sleep(QUIT_STEP_MS);
      }
    }

    const removed = [];
    const failed = [];
    for (const p of targetsFor(platform, home)) {
      if (!inside(home, p)) { failed.push({ path: p, error: 'outside-home' }); continue; }
      let present = true;
      try { present = exists(p); } catch { present = true; }
      try {
        await rm(p, { recursive: true, force: true });
        if (present) removed.push(p);
      } catch (e) {
        failed.push({ path: p, error: errText(e) });
      }
    }

    if (platform === 'darwin') {
      // A missing domain / item exits non-zero: not a failure.
      const cmds = [
        ['defaults', ['delete', MAC_ID]],
        ['tccutil', ['reset', 'All', MAC_ID]],
        ['security', ['delete-generic-password', '-s', MAC_ID]], // Unverified: Keychain service name
      ];
      for (const [cmd, args] of cmds) {
        try { await execFile(cmd, args); } catch { /* missing item */ }
      }
    }

    try {
      const ds = require('./desktopSettings.cjs');
      const w = ds.writeDesktopSettings({ enabled: false }, settingsHome);
      ds.clearMacPrefsWrittenAt(settingsHome);
      if (!w.ok) failed.push({ path: ds.settingsPath(settingsHome), error: w.reason });
    } catch (e) {
      failed.push({ path: 'desktop.json', error: errText(e) });
    }

    return { ok: failed.length === 0, removed, failed };
  } catch (e) {
    return { ok: false, reason: 'internal-error', detail: errText(e), removed: [], failed: [] };
  }
}

module.exports = { removeDesktopControl, targetsFor, MAC_ID };
