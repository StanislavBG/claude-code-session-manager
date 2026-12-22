'use strict';

/**
 * crashTelemetry.cjs — the electron-free tap crashDiagnostics.cjs's
 * render-process-gone / child-process-gone hooks and unclean-shutdown
 * postmortem call into. Split out so it's unit-testable under plain vitest —
 * crashDiagnostics.cjs itself requires 'electron' at module scope (it always
 * has; that's why it has never had a unit test), so the tap logic lives here
 * instead of inline in that file.
 *
 * Named 'crash.<reason>' so an OOM report (reason: 'oom'), a renderer segfault
 * (reason: 'crashed'), and the unclean-shutdown postmortem (reason:
 * 'unclean-shutdown:<likelyCause>', e.g. 'unclean-shutdown:os-restart') are distinguishable in aggregate without parsing free
 * text. telemetryClient.reportError already stamps the full attribution
 * (appVersion/platform/arch/machineDigest) on every record — that's the
 * whole reason this module exists: these reports are frequently the ONLY
 * thing ever received from a machine that just got OOM-killed, so losing the
 * build/spec attribution on them is close to useless.
 */

function reportCrash({ reason, meta, deps } = {}) {
  try {
    const telemetryClient = (deps && deps.telemetryClient) || require('./telemetryClient.cjs');
    // Returned (not awaited here) so callers/tests can await delivery
    // acceptance; telemetryClient.reportError is itself fail-inert, so a
    // rejected/throwing implementation still can't escape this try/catch.
    return telemetryClient.reportError({
      name: `crash.${reason || 'unknown'}`,
      msg: String(reason || 'unknown'),
      context: meta || {},
    });
  } catch {
    return undefined; // crash diagnostics must never break on a telemetry failure
  }
}

// A 10 s+ main-loop stall means the main thread was wedged (the 2026-10-19
// hang death showed 23 s stalls at 972 MB, far below any memory pressure), so
// a stall outranks memory when picking the likely cause.
const HANG_LOOP_DELAY_MS = 10000;
const MEMORY_PRESSURE_MB = 3000;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Turns the previous run's evidence into a likely cause. Launcher evidence
 * (stderr tail, exit record) outranks the sample-based rules. silentGapSec is
 * accepted for the caller's meta but does not change the verdict. When the
 * machine's uptime (bootUptimeSec) is shorter than the age of the last sample
 * (lastSampleAgeSec), the OS booted after the app last ran — a reboot or power
 * loss, not an app crash — so that is 'os-restart' (ranked below
 * memory-pressure, above 'unknown').
 * @param {{ lastLoopDelayMaxMs?: unknown, lastTotalMb?: unknown, silentGapSec?: unknown, bootUptimeSec?: unknown, lastSampleAgeSec?: unknown, exitRecord?: { signal?: unknown } | null, stderrTail?: unknown }} [sample]
 * @returns {string} 'compositor-disconnect' | `signal:<NAME>` | 'main-hang' | 'memory-pressure' | 'os-restart' | 'unknown'
 */
function classifyUncleanShutdown({ lastLoopDelayMaxMs, lastTotalMb, bootUptimeSec, lastSampleAgeSec, exitRecord, stderrTail } = {}) {
  if (typeof stderrTail === 'string' && stderrTail.includes('Fatal Wayland communication error')) return 'compositor-disconnect';
  const sig = exitRecord && exitRecord.signal;
  if (typeof sig === 'string' && /^[A-Z0-9]{2,16}$/.test(sig)) return `signal:${sig}`;
  if (isNum(lastLoopDelayMaxMs) && lastLoopDelayMaxMs >= HANG_LOOP_DELAY_MS) return 'main-hang';
  if (isNum(lastTotalMb) && lastTotalMb >= MEMORY_PRESSURE_MB) return 'memory-pressure';
  if (isNum(bootUptimeSec) && isNum(lastSampleAgeSec) && bootUptimeSec < lastSampleAgeSec) return 'os-restart';
  return 'unknown';
}

/**
 * Routes a Chromium child-process-gone event. Chromium restarts the Utility
 * 'Network Service' itself, so a non-oom exit there is a warn log line; all
 * else is a crash error via reportCrash. Fail-inert: never throws.
 */
function reportChildProcessGone({ details, lastTotalMb, deps } = {}) {
  try {
    const d = details || {};
    const type = d.type;
    const name = d.name || d.serviceName;
    if (type === 'Utility' && name === 'Network Service' && d.reason !== 'oom') {
      const telemetryClient = (deps && deps.telemetryClient) || require('./telemetryClient.cjs');
      return telemetryClient.logLine({
        level: 'warn',
        msg: 'crash.child-restartable',
        fields: { type, name, reason: d.reason, exitCode: d.exitCode, lastTotalMb },
      });
    }
    return reportCrash({
      reason: d.reason || 'unknown',
      meta: { type, name, exitCode: d.exitCode, lastTotalMb },
      deps,
    });
  } catch {
    return undefined;
  }
}

/**
 * Routes a render-process-gone event. A renderer our own hang recovery killed
 * (forcefullyCrashRenderer, exit 132 on Linux) is 'renderer-hang', not
 * 'crashed'. A clean-exit while quitting or with no live window is a normal
 * teardown, not a crash, so nothing is sent. Fail-inert: never throws.
 */
function reportRenderProcessGone({ reason, meta, forcedByRecovery = false, deps } = {}) {
  try {
    const m = meta || {};
    if (reason === 'clean-exit' && (m.quitting || m.windowAlive === false)) return undefined;
    if (forcedByRecovery) return reportCrash({ reason: 'renderer-hang', meta: { ...m, goneReason: reason }, deps });
    return reportCrash({ reason: reason || 'unknown', meta: m, deps });
  } catch {
    return undefined;
  }
}

// Last renderer breadcrumb per webContents id — evidence for hang recovery.
// Only the sanitized stage + numeric meta are kept (telemetry is anonymous).
const BREADCRUMB_MAX_KEYS = 16;
const breadcrumbs = new Map();

function noteBreadcrumb(key, payload, nowMs) {
  try {
    if (key === undefined || key === null || !payload || payload.scope !== 'renderer-breadcrumb') return;
    const stage = typeof payload.message === 'string' ? payload.message.slice(0, 40) : '';
    if (!/^[a-z0-9.:-]+$/.test(stage)) return;
    let heapMb = null;
    const counts = {};
    const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
    let n = 0;
    for (const [k, v] of Object.entries(meta)) {
      if (n >= 6) break;
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      if (k === 'heapMb') heapMb = v;
      else if (/^[A-Za-z0-9_]{1,32}$/.test(k)) counts[k] = v;
      else continue;
      n++;
    }
    breadcrumbs.delete(key);
    breadcrumbs.set(key, { stage, heapMb, counts, at: Number.isFinite(nowMs) ? nowMs : Date.now() });
    while (breadcrumbs.size > BREADCRUMB_MAX_KEYS) breadcrumbs.delete(breadcrumbs.keys().next().value);
  } catch { /* never throw */ }
}

function lastBreadcrumbMeta(key, nowMs) {
  try {
    const b = breadcrumbs.get(key);
    if (!b) return null;
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    return {
      lastStage: b.stage,
      lastHeapMb: b.heapMb,
      lastCounts: { ...b.counts },
      lastCrumbAgeSec: Math.max(0, Math.round((now - b.at) / 1000)),
    };
  } catch { return null; }
}

module.exports = { reportCrash, classifyUncleanShutdown, reportChildProcessGone, reportRenderProcessGone, noteBreadcrumb, lastBreadcrumbMeta };
