'use strict';

/**
 * memoryScope.cjs — wrap a command in a transient systemd user scope with
 * memory limits so a runaway process hits its own cgroup limit instead of the
 * machine's global OOM. Degrades to a plain spawn wherever scopes are
 * unavailable (callers use scopeSupported()).
 *
 * `systemd-run --scope` execs the command in place, so the spawned pid stays
 * the job's own pid and detached process groups keep working.
 */

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_CAP_MB = 10240;
const DEFAULT_MAX_FRACTION = 0.45;
const HIGH_FRACTION = 0.85;
const DEFAULT_SWAP_MAX_MB = 4096;

// Fixed caps for every scheduler job's scope. MemoryHigh throttles (reclaim
// pressure) above 6 GB; MemoryMax OOM-kills inside the scope at 10 GB. The
// largest recorded job peak is 9,142 MB, so 10 GB kills only true runaways —
// what makes the lower per-job reservations in the memory gate safe.
const JOB_MEMORY_HIGH_MB = 6144;
const JOB_MEMORY_MAX_MB = 10240;

/**
 * @param {{ totalRamMb?: number, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ memoryMaxMb: number, memoryHighMb: number, swapMaxMb: number } | null} null = disabled
 */
function memoryLimitsFor(opts = {}) {
  const env = opts.env || process.env;
  const raw = env.SM_JOB_MEMORY_MAX_MB;
  let max;
  if (raw !== undefined && raw !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
    max = Math.floor(Number(raw));
  } else {
    const total = Number(opts.totalRamMb);
    if (!Number.isFinite(total) || total <= 0) return null;
    max = Math.min(DEFAULT_MAX_CAP_MB, Math.floor(total * DEFAULT_MAX_FRACTION));
  }
  if (max <= 0) return null;
  return {
    memoryMaxMb: max,
    memoryHighMb: Math.floor(HIGH_FRACTION * max),
    swapMaxMb: DEFAULT_SWAP_MAX_MB,
  };
}

/**
 * Limits for a scheduler job's scope: JOB_MEMORY_HIGH_MB / JOB_MEMORY_MAX_MB.
 * SM_JOB_MEMORY_MAX_MB still overrides (0 disables), via memoryLimitsFor.
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 * @returns {{ memoryMaxMb: number, memoryHighMb: number, swapMaxMb: number } | null}
 */
function schedulerJobMemoryLimits(opts = {}) {
  const env = opts.env || process.env;
  const raw = env.SM_JOB_MEMORY_MAX_MB;
  if (raw !== undefined && raw !== '') return memoryLimitsFor({ env });
  return { memoryMaxMb: JOB_MEMORY_MAX_MB, memoryHighMb: JOB_MEMORY_HIGH_MB, swapMaxMb: DEFAULT_SWAP_MAX_MB };
}

/** systemd size: whole GiB as `<n>G`, otherwise `<n>M`. @param {number} mb */
function sizeArg(mb) {
  return mb > 0 && mb % 1024 === 0 ? `${mb / 1024}G` : `${mb}M`;
}

/** @type {boolean | null} */
let cachedSupport = null;

/** Test hook: forget the cached probe result. */
function _resetScopeSupportCache() {
  cachedSupport = null;
}

/**
 * @param {{ platform?: string, spawnSync?: typeof childProcess.spawnSync, fs?: { existsSync: (p: string) => boolean }, env?: Record<string, string | undefined> }} [deps]
 * @returns {boolean}
 */
function scopeSupported(deps = {}) {
  if (cachedSupport !== null) return cachedSupport;
  const platform = deps.platform || process.platform;
  const spawnSync = deps.spawnSync || childProcess.spawnSync;
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  let ok = false;
  try {
    if (platform === 'linux') {
      const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
      const found = dirs.some((d) => fsImpl.existsSync(path.join(d, 'systemd-run')));
      if (found) {
        const r = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], {
          stdio: 'ignore',
          timeout: 5000,
        });
        ok = !!r && !r.error && r.status === 0;
      }
    }
  } catch {
    ok = false;
  }
  cachedSupport = ok;
  return ok;
}

/** @param {string} unit */
function sanitizeUnit(unit) {
  const s = String(unit == null ? '' : unit).replace(/[^A-Za-z0-9:_.\\-]/g, '-').replace(/\.scope$/, '');
  return s || 'sm-job';
}

/**
 * @param {{ command: string, args?: string[], unit: string, limits: { memoryMaxMb: number, memoryHighMb: number, swapMaxMb: number }, systemdRunPath?: string }} o
 * @returns {{ command: string, args: string[] }}
 */
function wrapInMemoryScope(o) {
  const { command, args = [], unit, limits, systemdRunPath } = o;
  return {
    command: systemdRunPath || 'systemd-run',
    args: [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      `--unit=${sanitizeUnit(unit)}.scope`,
      '-p', `MemoryHigh=${sizeArg(limits.memoryHighMb)}`,
      '-p', `MemoryMax=${sizeArg(limits.memoryMaxMb)}`,
      '-p', `MemorySwapMax=${sizeArg(limits.swapMaxMb)}`,
      '-p', 'OOMPolicy=continue',
      '--',
      command,
      ...args,
    ],
  };
}

/**
 * Stop a scope by unit name, fire-and-forget. `--no-block` returns at once so a
 * SIGTERM-ignoring straggler cannot stall the main thread. Never throws.
 * @param {string} unit
 * @param {{ spawn?: typeof childProcess.spawn }} [deps]
 * @returns {void}
 */
function stopScope(unit, deps = {}) {
  try {
    const spawn = deps.spawn || childProcess.spawn;
    const child = spawn('systemctl', ['--user', 'stop', '--no-block', `${sanitizeUnit(unit)}.scope`], {
      stdio: 'ignore',
      detached: true,
    });
    if (child && typeof child.on === 'function') child.on('error', () => { /* systemctl missing */ });
    if (child && typeof child.unref === 'function') child.unref();
  } catch { /* never throw */ }
}

// systemd's message id for "<unit>: A process of this unit has been killed by the OOM killer."
const OOM_KILL_MESSAGE_ID = 'fe6faa94e7774663a0da52717891d8ef';
const JOURNAL_TIMEOUT_MS = 1500;
// The line can reach the journal a moment after the process is reaped.
const JOURNAL_RETRY_DELAYS_MS = [300, 700];

/**
 * True when only systemd can still say whether a finished run hit its own cap: it died
 * by SIGKILL (stored as 137), and memory.events was gone at the last read, so the last
 * sampled oom_kill may be older than the kill.
 * @param {{ unit?: string | null, eventsRead?: boolean, oomKills?: number | null } | null} state
 * @param {number | null} exitCode
 * @returns {boolean}
 */
function scopeOomUnknown(state, exitCode) {
  return !!state && !!state.unit && exitCode === 137 && !state.eventsRead && !(Number(state.oomKills) > 0);
}

/**
 * Asks the user journal whether the kernel OOM-killed a process of this scope. The
 * journal is asked, not `systemctl show`, because --collect drops the unit as soon as
 * it ends. Asynchronous and bounded (JOURNAL_TIMEOUT_MS per query). Never rejects.
 * @param {string} unit
 * @param {{ execFile?: Function, delaysMs?: number[] }} [deps]
 * @returns {Promise<boolean | null>} null = no answer
 */
async function wasScopeOomKilled(unit, deps = {}) {
  const execFile = deps.execFile || childProcess.execFile;
  const scope = `${sanitizeUnit(unit)}.scope`;
  const args = ['--user', '--quiet', '--no-pager', '--output=cat', '--lines=1', `MESSAGE_ID=${OOM_KILL_MESSAGE_ID}`, `USER_UNIT=${scope}`];
  try {
    for (const delay of [0, ...(deps.delaysMs || JOURNAL_RETRY_DELAYS_MS)]) {
      if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
      const out = await new Promise((resolve, reject) => {
        execFile('journalctl', args, { timeout: JOURNAL_TIMEOUT_MS, killSignal: 'SIGKILL', encoding: 'utf8' },
          (/** @type {Error | null} */ err, /** @type {string} */ stdout) => (err ? reject(err) : resolve(String(stdout))));
      });
      if (out.startsWith(`${scope}:`)) return true;
    }
    return false;
  } catch {
    return null;
  }
}

module.exports = {
  JOB_MEMORY_HIGH_MB,
  JOB_MEMORY_MAX_MB,
  memoryLimitsFor,
  schedulerJobMemoryLimits,
  scopeSupported,
  wrapInMemoryScope,
  stopScope,
  scopeOomUnknown,
  wasScopeOomKilled,
  sanitizeUnit,
  _resetScopeSupportCache,
};
