// Crash & OOM diagnostics for the main process.
//
// WHY THIS EXISTS: the app has been dying "silently" — its own logs end
// mid-stream with no error line. That signature is a *native* termination
// (kernel OOM-kill / SIGKILL / renderer segfault), which `process.on
// ('uncaughtException')` can NEVER catch because no JS exception is thrown;
// the process just disappears. System journal confirmed repeated
// `oom-kill` events against the Electron renderer (Chromium tags renderers
// with oom_score_adj:300, making them the kernel's first victim under
// memory pressure). Because the app holds a `powerSaveBlocker` suspend
// inhibitor, its death releases the org.freedesktop.login1 inhibitor and
// Pop!_OS idle-suspends — hence "app crashes -> machine falls asleep".
//
// This module adds the four things needed to catch the next occurrence:
//   1. Chromium crash-reason hooks — render-process-gone / child-process-gone
//      surface `reason: 'oom' | 'crashed' | 'killed'` and the dead process type.
//   2. A memory heartbeat — per-process working-set sampled on an interval and
//      persisted to a sentinel file, so the LAST sample before a SIGKILL
//      survives the crash and is logged at next boot.
//   3. An unclean-shutdown sentinel — if the previous run never marked a clean
//      exit, we log a WARN at boot with that last memory sample (the OOM
//      postmortem the app could not write while dying).
//   4. powerMonitor + blocker-state logging — ties suspend/resume events and
//      the inhibitor's health to the crash timeline.

const { app, powerSaveBlocker, powerMonitor, crashReporter } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { reportCrash, classifyUncleanShutdown, reportChildProcessGone, reportRenderProcessGone, lastBreadcrumbMeta } = require('./lib/telemetry/crashTelemetry.cjs');
const { maybeCaptureMainHeap } = require('./lib/telemetry/mainHeapSnapshot.cjs');
const { createLoopDelayMonitor, stallVerdict } = require('./lib/util/loopDelay.cjs');

let logs = null;
let getPowerBlockerId = () => -1;
let onSuspendWhileAlive = null;
let heartbeatTimer = null;
let loopMonitor = null;
let sentinelPath = null;
let startedAtIso = null;
let lastSample = null;
let lastLoop = null;

// Warn threshold for total working set across all Electron processes. The OOM
// journal showed a single renderer hitting ~900 MB anon-rss before the kernel
// stepped in; warning at 1.5 GB total gives an early signal in the app's own
// log BEFORE the kill, turning a silent death into a visible ramp. Override
// with SM_MEM_WARN_MB.
const MEM_WARN_MB = Number(process.env.SM_MEM_WARN_MB) || 1500;
// Heartbeat cadence. 30s is fine-grained enough to catch the last sample
// before an OOM yet cheap (getAppMetrics is O(numProcesses), ~5-10 procs).
const HEARTBEAT_MS = Number(process.env.SM_MEM_HEARTBEAT_MS) || 30_000;

function sentinelFile() {
  return path.join(app.getPath('userData'), 'logs', 'last-run.json');
}

// crashReporter collects local minidumps for renderer/GPU SIGSEGV/SIGABRT
// crashes (NOT OOM — a SIGKILL leaves no dump). Local-only, never uploaded.
// Must run before the app is ready, so call this at module require time from
// index.cjs's top level.
//
// On Windows Electron relaunches this exe as the crashpad handler with
// --database=<crashDumps path>; an empty path makes the handler exit with
// "--database is required" and the browser process self-terminates before any
// window opens. So we resolve a non-empty dir first, and skip start() entirely
// if we cannot — crash reporting must never be able to stop boot.
// `deps` is injectable for tests; the runtime call signature is unchanged.
function startCrashReporter(deps = {}) {
  const a = deps.app || app;
  const reporter = deps.crashReporter || crashReporter;
  const fsImpl = deps.fs || fs;
  const log = deps.log || ((msg) => console.warn(msg));
  try {
    const reasons = [];
    const getDir = (name) => {
      try {
        const d = a.getPath(name);
        if (typeof d === 'string') return d.trim();
        reasons.push(`${name}: non-string ${typeof d}`);
      } catch (err) {
        reasons.push(`${name}: ${err && err.message}`);
      }
      return '';
    };
    let dir = getDir('crashDumps');
    let fellBack = false;
    if (!dir) {
      const userData = getDir('userData');
      if (userData) { dir = path.join(userData, 'Crashpad'); fellBack = true; }
    }
    if (!dir) {
      log('[crash-diag] no crashDumps/userData path; crash reporter skipped' + (reasons.length ? ` (${reasons.join('; ')})` : ''));
      return;
    }
    fsImpl.mkdirSync(dir, { recursive: true });
    if (fellBack) a.setPath('crashDumps', dir);
    reporter.start({
      productName: 'claude-code-session-manager',
      companyName: 'session-manager',
      uploadToServer: false,
      compress: true,
    });
  } catch (err) {
    try { (deps.log || ((m) => console.warn(m)))(`[crash-diag] crash reporter skipped: ${err && err.message}`); } catch { /* ignore */ }
  }
}

// Snapshot per-process memory. app.getAppMetrics() returns one entry per
// Electron process (Browser/GPU/Tab/Utility) with workingSetSize in KB.
function sampleMemory() {
  let metrics = [];
  try { metrics = app.getAppMetrics(); } catch { /* not ready yet */ }
  const procs = metrics.map((m) => ({
    pid: m.pid,
    type: m.type,
    name: m.name || m.serviceName || undefined,
    // workingSetSize is in KB; normalize to MB for readability.
    mb: Math.round((m.memory?.workingSetSize || 0) / 1024),
  }));
  const totalMb = procs.reduce((s, p) => s + p.mb, 0);
  const mu = process.memoryUsage();
  return {
    ts: new Date().toISOString(),
    totalMb,
    main: {
      rssMb: Math.round(mu.rss / 1048576),
      heapUsedMb: Math.round(mu.heapUsed / 1048576),
      heapTotalMb: Math.round(mu.heapTotal / 1048576),
      externalMb: Math.round(mu.external / 1048576),
    },
    powerBlockerHeld: (() => {
      try { return powerSaveBlocker.isStarted(getPowerBlockerId()); } catch { return null; }
    })(),
    procs,
  };
}

function persistSentinel(clean) {
  if (!sentinelPath) return;
  const payload = {
    open: !clean,            // true while running; flipped false on clean quit
    pid: process.pid,
    startedAt: startedAtIso,
    closedAt: clean ? new Date().toISOString() : undefined,
    lastSample,
    loop: lastLoop ? { loopDelayMaxMs: lastLoop.loopDelayMaxMs, loopDelayP99Ms: lastLoop.loopDelayP99Ms } : null,
  };
  try {
    fs.mkdirSync(path.dirname(sentinelPath), { recursive: true });
    fs.writeFileSync(sentinelPath, JSON.stringify(payload), { mode: 0o600 });
    // `mode` only applies on CREATE; re-assert 0600 so a pre-existing file (or
    // one created under a looser umask) can't keep world-readable perms.
    fs.chmodSync(sentinelPath, 0o600);
  } catch { /* best-effort */ }
}

let heapSkipLogged = false;
function tryMainHeapSnapshot() {
  try {
    const t0 = Date.now();
    const heapUsedMb = process.memoryUsage().heapUsed / 1048576;
    const r = maybeCaptureMainHeap({ heapUsedMb });
    if (r.captured) {
      logs?.writeLine({ scope: 'crash-diag', level: 'warn', message: '[crash-diag] main heap snapshot',
        meta: { filePath: r.filePath, ms: Date.now() - t0, heapUsedMb: Math.round(heapUsedMb) } });
    } else if (r.reason !== 'below-threshold' && r.reason !== 'already-captured' && !heapSkipLogged) {
      heapSkipLogged = true;
      logs?.writeLine({ scope: 'crash-diag', level: 'warn', message: '[crash-diag] main heap snapshot skipped',
        meta: { reason: r.reason, heapUsedMb: Math.round(heapUsedMb) } });
    }
  } catch (err) {
    try { logs?.writeLine({ scope: 'crash-diag', level: 'error', message: `[crash-diag] main heap snapshot failed: ${err && err.message}` }); } catch { /* ignore */ }
  }
}

function heartbeat() {
  lastSample = sampleMemory();
  const loop = loopMonitor ? loopMonitor.snapshot() : null;
  lastLoop = loop;
  // Persist every tick so the final pre-crash sample survives a SIGKILL.
  persistSentinel(false);
  const top = [...lastSample.procs].sort((a, b) => b.mb - a.mb).slice(0, 4);
  const level = lastSample.totalMb >= MEM_WARN_MB ? 'warn' : 'debug';
  logs?.writeLine({
    scope: 'crash-diag',
    level,
    message: level === 'warn' ? 'memory high' : 'memory heartbeat',
    meta: {
      totalMb: lastSample.totalMb,
      mainRssMb: lastSample.main.rssMb,
      mainHeapUsedMb: lastSample.main.heapUsedMb,
      mainHeapTotalMb: lastSample.main.heapTotalMb,
      powerBlockerHeld: lastSample.powerBlockerHeld,
      top: top.map((p) => `${p.type}:${p.mb}MB`),
      ...loop,
    },
  });
  tryMainHeapSnapshot();
  const stall = loop && stallVerdict(loop);
  if (stall) logs?.writeLine({ scope: 'crash-diag', ...stall, meta: { ...loop } });
}

const STDERR_TAIL_BYTES = 16 * 1024;

// Last 16 KB of the launcher's saved stderr. Best-effort: '' when missing.
function readStderrTail(dir) {
  let fd = null;
  try {
    fd = fs.openSync(path.join(dir, 'electron-stderr.log'), 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, STDERR_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch { return ''; } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

// Newest main-exit.jsonl line for `pid` (format owned by bin/supervise.cjs).
// Only enum-ish fields are kept: no paths, no message text.
function readExitRecord(dir, pid) {
  if (!Number.isInteger(pid)) return null;
  try {
    const lines = fs.readFileSync(path.join(dir, 'main-exit.jsonl'), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      let rec = null;
      try { rec = JSON.parse(lines[i]); } catch { continue; }
      if (rec && rec.pid === pid) {
        return {
          code: typeof rec.code === 'number' ? rec.code : null,
          signal: typeof rec.signal === 'string' ? rec.signal : null,
          uptimeMs: typeof rec.uptimeMs === 'number' ? rec.uptimeMs : undefined,
        };
      }
    }
  } catch { /* missing or unreadable */ }
  return null;
}

// systemd's verdict on the previous run's scope. Linux only; any failure = no data.
function readScopeResult(pid, deps) {
  if ((deps.platform || process.platform) !== 'linux' || !Number.isInteger(pid)) return null;
  try {
    const spawnSync = deps.spawnSync || require('node:child_process').spawnSync;
    const r = spawnSync('systemctl', ['--user', 'show', `app-claude-code-session-manager-${pid}.scope`, '-p', 'Result', '--value'],
      { encoding: 'utf8', timeout: 2000 });
    if (!r || r.error || r.status !== 0) return null;
    const out = String(r.stdout || '').trim();
    return out || null;
  } catch { return null; }
}

// Read the previous run's sentinel. If it was still `open`, the app died
// without a clean quit — almost certainly the OOM-kill we're hunting. Log it
// as the postmortem the dying process couldn't write, including its last
// memory sample so we can see the footprint at time of death. `deps` is
// injectable for tests.
function checkPreviousRun(deps = {}) {
  const sPath = deps.sentinelPath || sentinelPath;
  const log = deps.logs !== undefined ? deps.logs : logs;
  const report = deps.reportCrash || reportCrash;
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(sPath, 'utf8')); } catch { return; }
  if (!prev) return;
  const dir = path.dirname(sPath);
  // A systemd SIGTERM runs will-quit and marks the sentinel clean, so the scope
  // result is the only witness to an oom-kill in that case.
  const scopeResult = readScopeResult(prev.pid, deps);
  if (scopeResult === 'oom-kill') {
    log?.writeLine({
      scope: 'crash-diag',
      level: 'error',
      message: 'previous session was killed by systemd (oom-scope-stop; scope Result=oom-kill)',
      meta: { prevPid: prev.pid, sentinelOpen: prev.open === true, likelyCause: 'oom-scope-stop' },
    });
    report({ reason: 'oom-scope-stop', meta: { likelyCause: 'oom-scope-stop', sentinelOpen: prev.open === true } });
  }
  if (prev.open !== true) return;
  const s = prev.lastSample;
  const lastTop = s && Array.isArray(s.procs) ? [...s.procs].sort((a, b) => b.mb - a.mb).slice(0, 4).map((p) => `${p.type}:${p.mb}MB`) : undefined;
  const lastLoopDelayMaxMs = prev.loop?.loopDelayMaxMs;
  const sampleMs = s?.ts ? Date.parse(s.ts) : NaN;
  const silentGapSec = Number.isFinite(sampleMs) ? Math.round((Date.now() - sampleMs) / 1000) : undefined;
  // Machine uptime vs. last-sample age: booted after the last sample = os-restart.
  let bootUptimeSec;
  try { bootUptimeSec = Math.round((deps.uptime || os.uptime)()); } catch { bootUptimeSec = undefined; }
  const lastSampleAgeSec = silentGapSec;
  const exitRecord = readExitRecord(dir, prev.pid);
  const stderrTail = readStderrTail(dir);
  const likelyCause = classifyUncleanShutdown({ lastLoopDelayMaxMs, lastTotalMb: s?.totalMb, silentGapSec, bootUptimeSec, lastSampleAgeSec, exitRecord, stderrTail });
  log?.writeLine({
    scope: 'crash-diag',
    level: 'error',
    message: `previous session ended UNCLEANLY (likelyCause=${likelyCause}; no graceful quit)`,
    meta: {
      prevPid: prev.pid,
      startedAt: prev.startedAt,
      lastSampleTs: s?.ts,
      lastTotalMb: s?.totalMb,
      lastMainRssMb: s?.main?.rssMb,
      lastTop,
      powerBlockerHeldAtDeath: s?.powerBlockerHeld,
      lastLoopDelayMaxMs,
      silentGapSec,
      bootUptimeSec,
      likelyCause,
      exitRecord,
      scopeResult,
      hint: 'Check `journalctl -k | grep -i oom` around lastSampleTs to confirm the kernel OOM-killer, and the "main-loop stall" heartbeats before lastSampleTs to confirm a wedged main thread.',
    },
  });
  // The unclean-shutdown postmortem is the report most likely to be the ONLY
  // thing ever received from a machine that just OOM-killed the app — the
  // dying process couldn't write it itself. See crashTelemetry.cjs header.
  // The cause is in the name so the dashboard splits OOM from reboots.
  report({
    reason: `unclean-shutdown:${likelyCause}`,
    meta: {
      lastSampleTs: s?.ts,
      lastTotalMb: s?.totalMb,
      lastMainRssMb: s?.main?.rssMb,
      lastTop,
      powerBlockerHeldAtDeath: s?.powerBlockerHeld,
      lastLoopDelayMaxMs,
      silentGapSec,
      bootUptimeSec,
      likelyCause,
      exitRecord,
    },
  });
}

// Single app-quitting flag: set once before-quit/will-quit fires. Read by the
// crash report meta and by rendererRecovery (a clean-exit during quit is a
// normal teardown; one while running is a dead renderer that must reload).
let appQuitting = false;
function isAppQuitting() { return appQuitting; }

// webContents whose owning window has started closing (or that were destroyed).
// One owner for the "closing" state: on macOS closing the window does not quit
// the app, and a closing window still reports !isDestroyed(), so a renderer's
// clean exit during the close must not be mistaken for a dead renderer.
const closingContents = new WeakSet();
const watchedContents = new WeakSet();

const resolveFrom = (fromWebContents) => fromWebContents || require('electron').BrowserWindow.fromWebContents;

/** Record the owning window's 'close' and wc 'destroyed'. Idempotent per wc. */
function watchWindowClosing(wc, fromWebContents) {
  if (!wc || watchedContents.has(wc)) return;
  watchedContents.add(wc);
  const mark = () => closingContents.add(wc);
  try { wc.once('destroyed', mark); } catch { /* fake/partial wc */ }
  try {
    const win = resolveFrom(fromWebContents)(wc);
    if (win && typeof win.once === 'function') win.once('close', mark);
  } catch { /* no window yet */ }
}

// webContents whose renderer our own hang recovery is about to kill, so the
// resulting render-process-gone is reported as a hang, not a crash.
const recoveryKilled = new WeakSet();
/** Mark `wc` as about to be killed by rendererRecovery's hang path. */
function markRecoveryKill(wc) { if (wc) recoveryKilled.add(wc); }

/** Has the window owning `wc` started closing (or wc been destroyed)? */
function isWindowClosing(wc) { return !!wc && closingContents.has(wc); }

/** Does the BrowserWindow owning `wc` exist, not destroyed, and not closing? */
function windowAliveFor(wc, fromWebContents) {
  try {
    if (isWindowClosing(wc)) return false;
    const win = wc ? resolveFrom(fromWebContents)(wc) : null;
    return !!win && !win.isDestroyed();
  } catch { return false; }
}

/** render-process-gone telemetry meta. Booleans/integers only — nothing identifying. */
function buildRenderGoneMeta(details, { lastTotalMb, quitting, windowAlive, uptimeSec }) {
  return {
    type: 'render',
    exitCode: details?.exitCode,
    lastTotalMb,
    quitting: !!quitting,
    windowAlive: !!windowAlive,
    uptimeSec: Math.floor(Number(uptimeSec) || 0),
  };
}

/** render-process-gone handler body; deps injected so it is testable without electron. */
function handleRenderProcessGone(wc, details, deps = {}) {
  const { logs: log, lastSample: sample, quitting, windowAlive, uptimeSec, now = Date.now, report = reportRenderProcessGone } = deps;
  let meta = buildRenderGoneMeta(details, { lastTotalMb: sample?.totalMb, quitting, windowAlive, uptimeSec });
  const forcedByRecovery = !!wc && recoveryKilled.has(wc);
  if (forcedByRecovery) {
    recoveryKilled.delete(wc);
    meta = { ...meta, ...(lastBreadcrumbMeta(wc.id, now()) || {}) };
  }
  log?.writeLine({
    scope: 'crash-diag',
    level: 'error',
    message: 'render-process-gone',
    meta: { reason: details?.reason, forcedByRecovery, ...meta },
  });
  report({ reason: details?.reason, meta, forcedByRecovery });
}

function registerCrashHooks() {
  app.on('before-quit', () => { appQuitting = true; });
  app.on('will-quit', () => { appQuitting = true; });

  // Renderer death — reason is the prize: 'oom' | 'crashed' | 'killed' |
  // 'launch-failed' | 'integrity-failure'. This fires even when the kernel
  // OOM-kills only the renderer (main process survives to log it).
  app.on('render-process-gone', (_e, wc, details) => {
    handleRenderProcessGone(wc, details, {
      logs, lastSample, quitting: appQuitting, windowAlive: windowAliveFor(wc), uptimeSec: process.uptime(), now: Date.now,
    });
  });

  // GPU / Utility / Pepper / network-service child death.
  app.on('child-process-gone', (_e, details) => {
    logs?.writeLine({
      scope: 'crash-diag',
      level: 'error',
      message: 'child-process-gone',
      meta: {
        type: details?.type,
        name: details?.name || details?.serviceName,
        reason: details?.reason,
        exitCode: details?.exitCode,
        lastTotalMb: lastSample?.totalMb,
      },
    });
    reportChildProcessGone({ details, lastTotalMb: lastSample?.totalMb });
  });

  // powerMonitor ties the suspend story to the crash timeline. If we ever log
  // a 'suspend' while the app is alive, the inhibitor failed; if the app dies
  // first, the unclean-shutdown postmortem at next boot is the trail instead.
  try {
    powerMonitor.on('suspend', () => {
      logs?.writeLine({ scope: 'crash-diag', level: 'warn', message: 'system suspend (powerMonitor) — inhibitor did NOT hold while app alive', meta: { powerBlockerHeld: lastSample?.powerBlockerHeld } });
      // Self-heal: a suspend firing while we're alive means the OS-level lock
      // lapsed (e.g. our systemd-inhibit child died, or Electron's blocker is a
      // no-op under COSMIC). Re-assert it on resume so the NEXT idle window is
      // covered instead of silently leaving the machine unprotected.
      try { onSuspendWhileAlive?.(); } catch { /* never let a heal attempt break logging */ }
    });
    powerMonitor.on('resume', () => {
      logs?.writeLine({ scope: 'crash-diag', level: 'info', message: 'system resume (powerMonitor)' });
    });
  } catch { /* powerMonitor needs a ready app on some platforms */ }
}

function init(opts) {
  logs = opts.logs;
  if (typeof opts.getPowerBlockerId === 'function') getPowerBlockerId = opts.getPowerBlockerId;
  if (typeof opts.onSuspendWhileAlive === 'function') onSuspendWhileAlive = opts.onSuspendWhileAlive;
  sentinelPath = sentinelFile();
  startedAtIso = new Date().toISOString();

  checkPreviousRun();       // postmortem for the previous (possibly OOM'd) run
  persistSentinel(false);   // mark this run as open
  registerCrashHooks();

  loopMonitor = createLoopDelayMonitor();
  loopMonitor.enable();
  heartbeat();              // immediate baseline sample
  heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
  if (heartbeatTimer.unref) heartbeatTimer.unref(); // don't keep the loop alive
}

// Call from will-quit so a graceful exit is distinguishable from an OOM-kill.
function markCleanShutdown() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  if (loopMonitor) { loopMonitor.disable(); loopMonitor = null; }
  persistSentinel(true);
}

module.exports = { startCrashReporter, init, markCleanShutdown, checkPreviousRun, isAppQuitting, windowAliveFor, watchWindowClosing, isWindowClosing, markRecoveryKill, buildRenderGoneMeta, handleRenderProcessGone };
