'use strict';
/**
 * Real macOS readiness of Freefall.app, read from Freefall's own state (Freefall v0.3.0).
 *
 * Upstream facts (~/Projects/freefall, tag v0.3.0):
 * - readiness.json path: app/Sources/FreefallCore/InputReadiness.swift:178
 *   (~/Library/Application Support/Freefall/readiness.json); keys version, checked_at,
 *   screen_recording, accessibility, microphone: InputReadiness.swift:153-156.
 * - Prefs domain ai.freefall.app (bundle id, app/Tests/FreefallCoreTests/UpdateInstallTests.swift:52);
 *   `onboarded` bool: app/Sources/FreefallApp/AppState.swift:211; `provider` name:
 *   AppState.swift:157/467; 'Demo' provider: app/Sources/FreefallApp/SelfTest.swift:39.
 */
const nodeFs = require('node:fs');
const nodeCp = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const DOMAIN = 'ai.freefall.app';
const FIX = {
  'app-not-running': 'Open Freefall.app from your Applications folder.',
  'onboarding-incomplete': 'Open Freefall.app and finish its setup steps.',
  'accessibility-off': 'Turn on Freefall in System Settings > Privacy & Security > Accessibility.',
  'screen-recording-off': 'Turn on Freefall in System Settings > Privacy & Security > Screen Recording.',
  'demo-provider': 'Pick a real model provider in Freefall.app settings instead of Demo.',
  'readiness-stale': 'Open the Freefall.app window once so it re-checks its permissions.',
  'readiness-unreadable': 'Open Freefall.app so it writes its readiness file, then check again.',
};

function defaultExecFile(cmd, args) {
  return new Promise((resolve, reject) => {
    nodeCp.execFile(cmd, args, { timeout: 3000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

async function run(execFile, cmd, args) {
  try {
    const out = await execFile(cmd, args);
    return String(out && typeof out === 'object' && 'stdout' in out ? out.stdout : out).trim();
  } catch {
    return null;
  }
}

function parseReadiness(text) {
  try {
    const j = JSON.parse(text);
    if (!j || j.version !== 1) return null;
    if (typeof j.checked_at !== 'string' || typeof j.screen_recording !== 'boolean'
      || typeof j.accessibility !== 'boolean' || typeof j.microphone !== 'string') return null;
    const t = Date.parse(j.checked_at);
    if (!Number.isFinite(t)) return null;
    return { checkedAt: t, screenRecording: j.screen_recording, accessibility: j.accessibility };
  } catch {
    return null;
  }
}

async function readMacReadiness(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'darwin') return null;
  const problems = [];
  const add = (code) => problems.push({ code, fix: FIX[code] });
  const out = {
    ready: false, running: false, onboarded: null, accessibility: null, screenRecording: null,
    provider: null, providerLocal: false, model: null, launchedAt: null, problems,
  };
  try {
    const home = opts.home || os.homedir();
    const readFile = opts.readFile || ((p) => nodeFs.promises.readFile(p, 'utf8'));
    const execFile = opts.execFile || defaultExecFile;

    const pidOut = await run(execFile, 'pgrep', ['-x', 'Freefall']);
    const pid = pidOut ? pidOut.split(/\s+/)[0] : '';
    if (/^\d+$/.test(pid)) {
      const lstart = await run(execFile, 'ps', ['-o', 'lstart=', '-p', pid]);
      const t = lstart ? Date.parse(lstart) : NaN;
      out.running = true;
      out.launchedAt = Number.isFinite(t) ? t : null;
    }

    const onb = await run(execFile, 'defaults', ['read', DOMAIN, 'onboarded']);
    out.onboarded = onb === '1' ? true : onb === '0' ? false : null;
    const prov = await run(execFile, 'defaults', ['read', DOMAIN, 'provider']);
    out.provider = prov || null;
    out.providerLocal = out.provider === 'Local';
    const model = await run(execFile, 'defaults', ['read', DOMAIN, 'model']);
    out.model = model || null;

    let rd = null;
    try {
      rd = parseReadiness(String(await readFile(path.join(home, 'Library', 'Application Support', 'Freefall', 'readiness.json'))));
    } catch { rd = null; }
    if (rd) { out.accessibility = rd.accessibility; out.screenRecording = rd.screenRecording; }

    if (!out.running) add('app-not-running');
    if (out.onboarded !== true) add('onboarding-incomplete');
    if (!rd) add('readiness-unreadable');
    else {
      if (!rd.accessibility) add('accessibility-off');
      if (!rd.screenRecording) add('screen-recording-off');
      if (out.running && out.launchedAt !== null && rd.checkedAt < out.launchedAt) add('readiness-stale');
    }
    if (out.provider === 'Demo') add('demo-provider');
  } catch {
    if (!problems.length) add('readiness-unreadable');
  }
  out.ready = problems.length === 0;
  return out;
}

module.exports = { readMacReadiness, FIX };
