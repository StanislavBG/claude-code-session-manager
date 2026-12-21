'use strict';

/**
 * freefallRuntime.cjs — the single owner of FreeFall's processes in the main
 * process: starts the brain on loopback with a fresh owner token and the safe
 * flags, runs one headless desktop task through the per-OS client, reports
 * status, and stops everything on demand or app quit.
 *
 * All side effects are injected (spawnImpl, install, connectProbe, findFile)
 * so tests run with fakes. No spawn uses shell:true.
 */

const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const { cleanChildEnv } = require('../process/cleanEnv.cjs');
const { killTree, detachedSpawnOpts } = require('../process/killTree.cjs');
const freefallControlSocket = require('./freefallControlSocket.cjs');
const { readMacReadiness } = require('./freefallMacReadiness.cjs');
const desktopSettings = require('./desktopSettings.cjs');
const { binsFor } = require('./smArchiveLayout.cjs');
const { withMessage, TASK_MAX_SECONDS, DRIVE_MAX_SECONDS } = require('./desktopContract.cjs');
const freefallPin = require('./freefallPin.cjs');

/** Wire prefix of a confirm request from the --supervised client (patch 0008). */
const CONFIRM_PREFIX = 'SM-CONFIRM ';
/** Kernel stdout line (patch 0010): the screen-share portal picker is waiting for the owner. */
const PORTAL_WAIT_LINE = 'SM-PORTAL-WAIT';
/** Kill-timer floor after the wait line (s): the client's 120 s portal window + slack. */
const PORTAL_WAIT_FLOOR_S = 130;
/** Countdown clamp (s); non-finite or missing -> default. */
function clampCountdown(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 60;
  return Math.min(120, Math.max(1, Math.round(v)));
}

// The pipewire line that means the capture format is unsupported (non-global, so exec is stateless).
const NO_OUTPUT_FORMATS_LINE = /^.*no more output formats.*$/m;
// A kernel built without --features pipewire cannot capture a Wayland screen.
const NO_PIPEWIRE_LINE = /^.*no PipeWire support.*$/m;
// The portal has no RemoteDesktop interface (Pop!_OS COSMIC): no remote keyboard/mouse.
const NO_REMOTE_DESKTOP_LINE = /^.*org\.freedesktop\.portal\.RemoteDesktop.*$/m;
/** Last non-empty line of s, or ''. */
const lastLine = (s) => String(s || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || '';
const { MAC_PROVIDERS, LOCAL_MAC_PROVIDERS } = desktopSettings;

const HOST = '127.0.0.1';
const PORT = 8765;
const FALLBACK_PORTS = [18765, 18800];
const brainUrl = (port) => `ws://${HOST}:${port}/v1/session`;
const BRAIN_URL = brainUrl(PORT);
const VENDOR_KEYS = {
  anthropic: ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  gemini: ['GEMINI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  ollama: [], lmstudio: [], vllm: [],
};
const READY_TIMEOUT_MS = 15000;
const PROBE_INTERVAL_MS = 250;
const OUTPUT_CAP = 8 * 1024;
const MODES = ['dry-run', 'guide', 'background', 'drive'];
const MACOS_REASON = 'macos-use-freefall-app';
const LOCAL_PROVIDER_RE = /^(ollama|lmstudio|vllm):/;
const MAC_POLL_MS = 500;
const MAC_READY_MS = 15000;
const APP_RE = /^[\w .+-]{1,80}$/;
const SM_APP_ID = 'run.bilko.session-manager.desktop';
/** Root names from the archive contract; python as a native path. */
const SM_BINS = {
  win32: { ...binsFor('win32'), python: path.join(...binsFor('win32').python.split('/')) },
  linux: { ...binsFor('linux'), python: path.join(...binsFor('linux').python.split('/')) },
};
const smBins = (platform) => SM_BINS[platform === 'win32' ? 'win32' : 'linux'];

/**
 * The doc-listed FREEFALL_* vars (desktop-control-embedded.md § Rename list), set to SM dirs.
 * @param {{platform:string, home:string, dir:string, token:string}} o
 */
function smKernelEnv({ platform, home, dir, token }) {
  const root = path.join(home, '.claude', 'session-manager', 'desktop');
  const b = smBins(platform);
  return {
    // Read by the 0005-consent-file patch (brain + client).
    SM_DESKTOP_HOME: root,
    FREEFALL_APP_ID: SM_APP_ID,
    FREEFALL_CONFIG: root,
    FREEFALL_DATA_DIR: path.join(root, 'data'),
    FREEFALL_INSTALL_DIR: dir,
    FREEFALL_MODELS_DIR: path.join(root, 'models'),
    FREEFALL_MCP_TOKEN: token,
    FREEFALL_KEYCHAIN_SERVICE: SM_APP_ID,
    FREEFALL_PYTHON: path.join(dir, b.python),
    FREEFALL_CLIENT: path.join(dir, b.client),
  };
}

const PY_MAIN = 'from freefall.cli import main; import sys; sys.exit(main())';

function capTail(s) {
  return s.length > OUTPUT_CAP ? s.slice(s.length - OUTPUT_CAP) : s;
}

/** Production port check: bind 127.0.0.1:<port> briefly. */
function defaultIsPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, HOST, () => srv.close(() => resolve(true)));
  });
}

/** Vendor = lowercase text before the first colon; unknown/no colon → no keys. */
function vendorKeys(provider) {
  const i = String(provider || '').indexOf(':');
  if (i < 0) return [];
  const v = provider.slice(0, i).toLowerCase();
  return Object.prototype.hasOwnProperty.call(VENDOR_KEYS, v) ? VENDOR_KEYS[v] : [];
}

const LOG_TAIL_BYTES = 64 * 1024;

/** Last `bytes` of a file as utf8 text; throws when unreadable. */
async function defaultReadTail(file, bytes) {
  const fh = await require('node:fs/promises').open(file, 'r');
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally { await fh.close(); }
}

const READINESS_CACHE_MS = 2000;
const REMOTE_INPUT_PROBE_MS = 1500;
const REMOTE_INPUT_FALSE_TTL_MS = 60000;
// busctl stderr that means the portal really lacks the RemoteDesktop interface.
const MISSING_IFACE_RE = /No such interface|Unknown interface|UnknownInterface|UnknownMethod|UnknownObject/;

/** Default probe: 'yes' on exit 0, 'no' when busctl proves the portal has no RemoteDesktop, else 'unknown'. */
function defaultProbeRemoteInput(execFileImpl) {
  const ef = execFileImpl || require('node:child_process').execFile;
  return new Promise((resolve) => {
    try {
      ef('busctl', ['--user', 'get-property', 'org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop', 'org.freedesktop.portal.RemoteDesktop', 'version'],
        { timeout: REMOTE_INPUT_PROBE_MS }, (err, _stdout, stderr) => {
          if (!err) return resolve('yes');
          const nonZero = typeof err.code === 'number' && err.code !== 0 && !err.killed;
          resolve(nonZero && MISSING_IFACE_RE.test(String(stderr || '')) ? 'no' : 'unknown');
        });
    } catch { resolve('unknown'); }
  });
}

function createFreefallRuntime(opts = {}) {
  const platform = opts.platform || process.platform;
  const { install, spawnImpl, settings, connectProbe, findFile } = opts;
  const arch = opts.arch || process.arch;
  // Lazy default writer: logs.cjs needs Electron, so it is required only on a failure path.
  const log = typeof opts.log === 'function' ? opts.log : (p) => { try { require('../../logs.cjs').writeLine(p); } catch {} };
  const logExit = (exitCode, reason, detail) => {
    try { log({ level: 'warn', scope: 'desktop', message: 'kernel exit', meta: { exitCode: exitCode ?? null, reason, detail: detail || '' } }); } catch {}
  };
  const ownerPresent = typeof opts.ownerPresent === 'function' ? opts.ownerPresent : () => false;
  const onConfirm = typeof opts.onConfirm === 'function' ? opts.onConfirm : null;
  const onConfirmAbandon = typeof opts.onConfirmAbandon === 'function' ? opts.onConfirmAbandon : null;
  const readPinImpl = opts.readPin || (() => freefallPin.readPin());
  function pinNow() { try { return readPinImpl(); } catch { return null; } }
  function isOwnerPresent() { try { return ownerPresent() === true; } catch { return false; } }
  /** Drive gate reason for the current pin/host, or null when the kernel can drive. */
  function driveKernelRefusal() {
    const pin = pinNow();
    if (platform !== 'linux' || arch !== 'x64' || freefallPin.kernelSourceOf(pin) !== 'sm') return 'drive-unsupported-headless';
    if (!freefallPin.smSupervisedDriveOf(pin)) return 'kernel-needs-update';
    return null;
  }
  const isInstalledImpl = opts.isInstalled || (() => ({ installed: false, tag: null }));
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || (() => Date.now());
  const env = opts.env || process.env;
  const isWayland = () => !!(env && (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland'));
  const probeRemoteInput = typeof opts.probeRemoteInput === 'function' ? opts.probeRemoteInput : () => defaultProbeRemoteInput(opts.probeExecFile);
  /** Normalize a probe result to 'yes' | 'no' | 'unknown' (booleans from injected probes map to yes/no). */
  const triState = (v) => (v === true || v === 'yes' ? 'yes' : v === false || v === 'no' ? 'no' : 'unknown');
  let riCache = null; // { state, at }
  let riInFlight = null;
  /** true unless the portal is known to lack RemoteDesktop. yes cached forever; no and unknown for 60 s (unknown allows drive). */
  function remoteInputOk() {
    if (riCache) {
      if (riCache.state === 'yes') return Promise.resolve(true);
      const age = now() - riCache.at;
      if (age >= 0 && age < REMOTE_INPUT_FALSE_TTL_MS) return Promise.resolve(riCache.state !== 'no');
      riCache = null;
    }
    if (riInFlight) return riInFlight;
    const p = Promise.resolve().then(probeRemoteInput).then(triState, () => 'unknown').then((state) => {
      riCache = { state, at: now() };
      return state !== 'no';
    }).finally(() => { if (riInFlight === p) riInFlight = null; });
    riInFlight = p;
    return p;
  }
  /** 'remote-input-unavailable' when a Wayland portal lacks RemoteDesktop, else null. */
  async function remoteInputRefusal() {
    if (platform !== 'linux' || !isWayland()) return null;
    if (await remoteInputOk()) return null;
    return (await uinputDriveOk()) ? null : 'remote-input-unavailable';
  }
  const uinputWritable = typeof opts.uinputWritable === 'function' ? opts.uinputWritable : () => {
    const fs = require('node:fs');
    fs.accessSync('/dev/uinput', fs.constants.W_OK);
    return true;
  };
  /** Portal missing but the pinned sm kernel drives /dev/uinput, it is writable, and that kernel is installed. */
  async function uinputDriveOk() {
    const pin = pinNow();
    if (!freefallPin.smUinputInputOf(pin)) return false;
    let w = false;
    try { w = uinputWritable() === true; } catch { w = false; }
    if (!w) return false;
    const inst = await checkInstalled();
    return !!pin && inst.installed && inst.tag === pin.smReleaseTag;
  }
  const readyTimeoutMs = opts.readyTimeoutMs || READY_TIMEOUT_MS;
  const controlCall = opts.controlCall || ((op, args) => freefallControlSocket.call(op, args));
  const isPortFree = opts.isPortFree || defaultIsPortFree;
  const macReadinessRaw = opts.macReadiness || (() => readMacReadiness({ platform, execFile: opts.execFile }));
  const settingsGeneration = opts.settingsGeneration || desktopSettings.getSettingsGeneration;
  // readMacReadiness spawns 5 processes; status() and the run_task guard share one result for 2 s.
  // A settings write (generation bump) invalidates it.
  let rdCache = null; // { at, gen, promise }
  function macReadiness() {
    const t = now(); const gen = settingsGeneration();
    if (rdCache && rdCache.gen === gen && t - rdCache.at >= 0 && t - rdCache.at < READINESS_CACHE_MS) return rdCache.promise;
    const promise = Promise.resolve().then(macReadinessRaw);
    const entry = { at: t, gen, promise };
    rdCache = entry;
    promise.catch(() => { if (rdCache === entry) rdCache = null; });
    return promise;
  }
  const readTail = opts.readTail || defaultReadTail;
  const brainLogPath = opts.brainLogPath || path.join(require('node:os').homedir(), 'Library', 'Logs', 'Freefall', 'brain.log');
  const kill = (pid, sig) => killTree(pid, sig, { platform, kill: opts.kill, execFile: opts.execFile });

  let brain = null; // { child, provider, exited }
  let task = null; // { child }
  let lastInstall = null;
  let starting = null;

  function readSettings() {
    const s = (typeof settings === 'function' ? settings() : null) || {};
    return { provider: String(s.provider || ''), hostedConsent: s.hostedConsent === true };
  }

  /** role 'brain' gets only its vendor key; 'client' gets no key plus the brain URL. */
  function childEnv(role, token, port, provider, inst) {
    const env = cleanChildEnv();
    if (inst && inst.kernelSource === 'sm') {
      // Never forward a user's own FREEFALL_*; set SM's values instead.
      for (const k of Object.keys(env)) if (k.startsWith('FREEFALL_')) delete env[k];
      Object.assign(env, smKernelEnv({ platform, home: opts.home || require('node:os').homedir(), dir: inst.dir, token }));
      if (role === 'brain') env.PYTHONPATH = path.join(inst.dir, 'brain', 'site-packages');
    }
    env.FREEFALL_OWNER_TOKEN = token;
    env.APPIMAGE_EXTRACT_AND_RUN = '1';
    if (role === 'client') env.FREEFALL_OWNER_BRAIN = brainUrl(port);
    else {
      for (const k of vendorKeys(provider)) {
        if (process.env[k] !== undefined) env[k] = process.env[k];
      }
    }
    return env;
  }

  function spawnOpts(env, stdinPipe = false) {
    return { ...detachedSpawnOpts({ platform }), env, stdio: [stdinPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'] };
  }

  async function pickPort() {
    const free = async (p) => { try { return (await isPortFree(p)) === true; } catch { return false; } };
    if (await free(PORT)) return PORT;
    for (let p = FALLBACK_PORTS[0]; p <= FALLBACK_PORTS[1]; p++) if (await free(p)) return p;
    return null;
  }

  async function doInstall() {
    let r;
    try { r = await install(); } catch { r = { ok: false }; }
    lastInstall = r && r.ok ? r : null;
    return lastInstall;
  }

  /** Read-only marker check; never downloads. */
  async function checkInstalled() {
    try {
      const r = await isInstalledImpl();
      return r && typeof r === 'object' ? { installed: r.installed === true, tag: r.tag || null } : { installed: false, tag: null };
    } catch { return { installed: false, tag: null }; }
  }

  async function probe(port) {
    try { return !!(await connectProbe(HOST, port)); } catch { return false; }
  }

  async function brainCommand(inst, provider, port) {
    const flags = ['--port', String(port), '--only-named-hosted', '--decider', 'local', '--provider', provider];
    if (inst.kernelSource === 'sm') {
      // Node cannot spawn the win32 .cmd launcher without a shell: run the bundled python the way the launcher does.
      if (platform === 'win32') return { cmd: path.join(inst.dir, smBins(platform).python), args: ['-c', PY_MAIN, 'serve', '--host', HOST, ...flags] };
      return { cmd: path.join(inst.dir, smBins(platform).brain), args: ['serve', '--host', HOST, ...flags] };
    }
    if (platform === 'win32') {
      const py = await findFile(inst.dir, 'python.exe');
      if (!py) return null;
      return { cmd: py, args: ['-I', '-c', PY_MAIN, 'serve', '--host', HOST, ...flags] };
    }
    return { cmd: inst.entry, args: ['brain', ...flags] };
  }

  function killBrain(sig = 'SIGTERM') {
    if (brain && brain.child && brain.child.pid) kill(brain.child.pid, sig);
    brain = null;
  }

  /** Returns the app's task list, or null when the control socket fails. */
  async function macTasks() {
    try {
      const v = await controlCall('tasks', {});
      return Array.isArray(v) ? v : (v && Array.isArray(v.tasks) ? v.tasks : []);
    } catch { return null; }
  }

  function macBusy(tasks) {
    return !!tasks && tasks.some((t) => t && (t.outcome === null || t.outcome === undefined));
  }

  const prefsWrittenAt = opts.prefsWrittenAt || (() => desktopSettings.getMacPrefsWrittenAt(opts.home));
  const clearPrefsWrittenAt = opts.clearPrefsWrittenAt || (() => desktopSettings.clearMacPrefsWrittenAt(opts.home));

  /** Provider guard, in order: unknown/unreadable, Demo, hosted w/o consent, restart pending. */
  async function macProviderGuard() {
    let rd = null;
    try { rd = await macReadiness(); } catch { rd = null; }
    const name = rd && typeof rd.provider === 'string' && rd.provider ? rd.provider : null;
    if (!name || !MAC_PROVIDERS.includes(name)) return { ok: false, reason: 'provider-unknown', ...(name ? { detail: name.slice(0, 80) } : {}) };
    if (name === 'Demo') return { ok: false, reason: 'demo-provider' };
    if (!LOCAL_MAC_PROVIDERS.includes(name) && !readSettings().hostedConsent) {
      return { ok: false, reason: 'provider-not-local', detail: `Freefall.app uses ${name}`, provider: name };
    }
    const w = prefsWrittenAt();
    if (w !== null && w !== undefined) {
      if (rd.running && typeof rd.launchedAt === 'number' && rd.launchedAt > w) clearPrefsWrittenAt();
      else if (rd.running) return { ok: false, reason: 'restart-needed' };
    }
    return null;
  }

  /** The real reason Freefall.app cannot be reached, in order: not running, onboarding, socket closed. */
  async function macCause() {
    let rd = null;
    try { rd = await macReadiness(); } catch { rd = null; }
    if (!rd || !rd.running) return 'app-not-running';
    if (Array.isArray(rd.problems) && rd.problems.some((p) => p && p.code === 'onboarding-incomplete')) return 'onboarding-incomplete';
    return 'control-socket-closed';
  }

  /** Cause of a stopped task from the tail of Freefall's brain.log, or null; never throws. */
  async function stoppedCause() {
    try {
      const t = String(await readTail(brainLogPath, LOG_TAIL_BYTES));
      if (/Accessibility is off|no frames captured/.test(t)) return 'accessibility-off';
    } catch { /* unreadable: no cause */ }
    return null;
  }

  async function macRunTask(v) {
    const refused = await macProviderGuard();
    if (refused) return refused;
    let tasks = await macTasks();
    if (!tasks) {
      const st = await start();
      if (!st.ok) return { ok: false, reason: st.reason };
      tasks = await macTasks();
    }
    if (macBusy(tasks)) return { ok: false, reason: 'busy' };
    try {
      const value = await controlCall('run_task', { text: v.text, mode: v.mode });
      if (!value || typeof value.task_id !== 'string' && typeof value.task_id !== 'number') return { ok: false, reason: 'bad-response' };
      return { ok: true, outcome: 'started', taskId: value.task_id };
    } catch (e) {
      const reason = e && e.reason;
      if (reason === 'brain-not-running') return { ok: false, reason: await macCause() };
      const msg = String((e && e.message) || '');
      if (/mode unavailable on this client/i.test(msg)) return { ok: false, reason: 'mode-unavailable-for-provider' };
      return { ok: false, reason: 'freefall-refused', detail: String((e && e.message) || reason || 'error').slice(0, 200) };
    }
  }

  async function startInner() {
    if (platform === 'darwin') return { ok: false, reason: 'mac-embedded-kernel-pending' };
    const { provider } = readSettings();
    if (platform === 'darwin') {
      if (await macTasks()) return { ok: true };
      if (!(await checkInstalled()).installed) return { ok: false, reason: 'not-installed' };
      const inst = await doInstall();
      if (!inst) return { ok: false, reason: 'not-installed' };
      try {
        const child = spawnImpl('open', ['-a', path.join(inst.dir, 'Freefall.app')], { ...detachedSpawnOpts({ platform }), stdio: 'ignore' });
        if (child && typeof child.unref === 'function') child.unref();
      } catch { return { ok: false, reason: 'spawn-failed' }; }
      const deadline = now() + MAC_READY_MS;
      for (;;) {
        await sleep(MAC_POLL_MS);
        if (await macTasks()) return { ok: true };
        if (now() >= deadline) return { ok: false, reason: await macCause() };
      }
    }
    if (brain && !brain.exited) {
      if (brain.provider === provider) return { ok: true };
      killBrain();
    }
    if (!(await checkInstalled()).installed) return { ok: false, reason: 'not-installed' };
    const inst = await doInstall();
    if (!inst) return { ok: false, reason: 'not-installed' };
    const port = await pickPort();
    if (port === null) return { ok: false, reason: 'port-in-use' };
    const c = await brainCommand(inst, provider, port);
    if (!c) return { ok: false, reason: 'not-installed' };
    const token = crypto.randomBytes(32).toString('hex');
    let child;
    try { child = spawnImpl(c.cmd, c.args, spawnOpts(childEnv('brain', token, port, provider, inst))); } catch { return { ok: false, reason: 'spawn-failed' }; }
    if (!child) return { ok: false, reason: 'spawn-failed' };
    const b = { child, provider, port, token, inst, exited: false, spawnError: false };
    brain = b;
    child.on('exit', () => { b.exited = true; if (brain === b) brain = null; });
    child.on('error', () => { b.exited = true; b.spawnError = true; if (brain === b) brain = null; });
    if (child.stdout) child.stdout.on('data', () => {});
    if (child.stderr) child.stderr.on('data', () => {});
    const deadline = now() + readyTimeoutMs;
    for (;;) {
      if (b.exited) {
        if (child.pid) kill(child.pid, 'SIGKILL');
        return { ok: false, reason: b.spawnError ? 'spawn-failed' : 'brain-exited' };
      }
      if (await probe(port)) {
        if (b.exited) continue;
        return { ok: true };
      }
      if (now() >= deadline) {
        if (child.pid) kill(child.pid, 'SIGKILL');
        if (brain === b) brain = null;
        return { ok: false, reason: 'brain-not-ready' };
      }
      await sleep(PROBE_INTERVAL_MS);
    }
  }

  function start() {
    if (!starting) starting = startInner().finally(() => { starting = null; });
    return starting;
  }

  function stopTask() {
    if (platform === 'darwin') return { ok: true, stopped: false };
    if (platform === 'darwin') {
      return controlCall('stop', {}).then(() => ({ ok: true, stopped: true }), () => ({ ok: true, stopped: false }));
    }
    if (!task) return { ok: true, stopped: false };
    if (task.child && task.child.pid) kill(task.child.pid, 'SIGTERM');
    task.stopped = true;
    if (typeof task.denyAll === 'function') task.denyAll();
    return { ok: true, stopped: true };
  }

  async function stop() {
    if (platform === 'darwin') return { ok: true };
    stopTask();
    killBrain('SIGTERM');
    return { ok: true };
  }

  function stopAllSync() {
    if (task && task.child && task.child.pid) kill(task.child.pid, 'SIGKILL');
    task = null;
    killBrain('SIGKILL');
  }

  function validate(input) {
    const { text, mode, app } = input || {};
    const seconds = input && input.seconds !== undefined ? input.seconds : 60;
    if (typeof text !== 'string' || text.length < 1 || text.length > 500) return { error: 'invalid-text' };
    if (!MODES.includes(mode)) return { error: 'invalid-mode' };
    if (app !== undefined && app !== null && app !== '' && (typeof app !== 'string' || !APP_RE.test(app))) return { error: 'invalid-app' };
    const hasApp = typeof app === 'string' && app !== '';
    if (mode === 'background' && !hasApp) return { error: 'app-required' };
    const max = mode === 'drive' ? DRIVE_MAX_SECONDS : TASK_MAX_SECONDS;
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > max) return { error: 'invalid-seconds' };
    return { text, mode, app: hasApp ? app : null, seconds };
  }

  async function runTask(input) {
    const v = validate(input);
    if (v.error) return { ok: false, reason: v.error };
    if (platform === 'darwin') return { ok: false, reason: 'mac-embedded-kernel-pending' };
    if (platform === 'darwin') {
      try { return await macRunTask(v); } catch { return { ok: false, reason: await macCause().catch(() => 'app-not-running') }; }
    }
    const drive = v.mode === 'drive';
    if (drive) {
      const kr = driveKernelRefusal();
      if (kr) return { ok: false, reason: kr };
      if ((await checkInstalled()).installed) {
        const rr = await remoteInputRefusal();
        if (rr) return withMessage({ ok: false, reason: rr });
      }
      // `supervised` is not a schema field: only trusted callers set it after parsing.
      if (!input || input.supervised !== true || !isOwnerPresent()) return { ok: false, reason: 'drive-needs-owner' };
    }
    if (task) return { ok: false, reason: 'busy' };
    const { provider, hostedConsent } = readSettings();
    const yes = LOCAL_PROVIDER_RE.test(provider) || hostedConsent === true;
    if (!yes) return { ok: false, reason: 'hosted-provider-needs-consent' };
    const slot = { child: null };
    task = slot;
    try {
      if (!(await checkInstalled()).installed) return { ok: false, reason: 'not-installed' };
      const inst = await doInstall();
      if (!inst) return { ok: false, reason: 'not-installed' };
      const st = await start();
      if (!st.ok) return { ok: false, reason: st.reason };
      let cmd; let pre;
      if (inst.kernelSource === 'sm') {
        cmd = path.join(inst.dir, smBins(platform).client);
        pre = [];
      } else if (platform === 'win32') {
        cmd = await findFile(inst.dir, 'freefall-windows.exe');
        if (!cmd) return { ok: false, reason: 'not-installed' };
        pre = [];
      } else {
        cmd = inst.entry;
        pre = ['client'];
      }
      const b = brain;
      if (!b || b.exited) return { ok: false, reason: 'brain-exited' };
      const url = brainUrl(b.port);
      const args = [...pre, '--brain', url, '--mode', v.mode, '--text', v.text];
      if (v.app) args.push('--private', v.app);
      args.push('--seconds', String(v.seconds));
      if (drive) args.push('--supervised');
      args.push('--yes');
      let child;
      try { child = spawnImpl(cmd, args, spawnOpts(childEnv('client', b.token, b.port, '', inst), drive)); } catch { return { ok: false, reason: 'spawn-failed' }; }
      slot.child = child;
      if (drive && child.stdin) child.stdin.on('error', () => {});
      return await new Promise((resolve) => {
        let out = ''; let err = ''; let timedOut = false; let done = false;
        /** confirmId -> { timer } */
        const pending = new Map();
        const answer = (id, approved) => {
          const p = pending.get(id);
          if (p) { clearTimeout(p.timer); pending.delete(id); }
          const s = child.stdin;
          if (done || !s || s.destroyed || s.writableFinished || s.writableEnded) return;
          try { s.write(JSON.stringify({ confirm_id: id, approved: approved === true }) + '\n'); } catch { /* child gone */ }
        };
        /** Take every pending id out, clear its timer, tell the broker once. Returns the ids. */
        const abandonPending = () => {
          const ids = [...pending.keys()];
          for (const id of ids) {
            const p = pending.get(id);
            if (p) clearTimeout(p.timer);
            pending.delete(id);
            if (onConfirmAbandon) { try { onConfirmAbandon(id); } catch { /* broker gone */ } }
          }
          return ids;
        };
        slot.denyAll = () => { for (const id of abandonPending()) answer(id, false); };
        const handleConfirm = (raw) => {
          let msg = null;
          try { msg = JSON.parse(raw); } catch { msg = null; }
          let id = msg && typeof msg === 'object' && typeof msg.confirm_id === 'string' ? msg.confirm_id : null;
          if (!id) {
            const m = /"confirm_id"\s*:\s*"([^"\\]{1,200})"/.exec(raw);
            if (m) answer(m[1], false);
            return;
          }
          if (msg.summary !== undefined && typeof msg.summary !== 'string') return answer(id, false);
          if (pending.has(id)) return;
          const countdownS = clampCountdown(msg.countdown_s);
          if (!onConfirm || !isOwnerPresent()) return answer(id, false);
          const timer = setTimeout(() => answer(id, false), countdownS * 1000);
          pending.set(id, { timer });
          let pr;
          try { pr = Promise.resolve(onConfirm({ confirmId: id, summary: String(msg.summary || '').slice(0, 500), countdownS })); } catch { return answer(id, false); }
          pr.then((ok) => { if (pending.has(id)) answer(id, ok === true && isOwnerPresent()); }, () => { if (pending.has(id)) answer(id, false); });
        };
        let lineBuf = '';
        // Portal wait: seen once per run; any later kernel output means the picker was answered.
        let portalWaiting = false; let portalSeen = false;
        const onPortalWait = input && typeof input.onPortalWait === 'function' ? input.onPortalWait : null;
        const onWaitLine = () => {
          portalWaiting = true;
          if (portalSeen) return;
          portalSeen = true;
          const remaining = deadline - Date.now();
          clearTimeout(timer);
          deadline = Date.now() + Math.max(remaining, PORTAL_WAIT_FLOOR_S * 1000);
          timer = setTimeout(onTimeout, deadline - Date.now());
          if (onPortalWait) { try { onPortalWait(); } catch { /* caller's cue only */ } }
        };
        const onOut = (d) => {
          lineBuf += String(d);
          let i;
          while ((i = lineBuf.indexOf('\n')) >= 0) {
            const line = lineBuf.slice(0, i + 1); lineBuf = lineBuf.slice(i + 1);
            const t = line.replace(/\r?\n$/, '');
            if (t.trim() === PORTAL_WAIT_LINE) { onWaitLine(); continue; }
            if (t.trim()) portalWaiting = false;
            if (drive && t.startsWith(CONFIRM_PREFIX)) handleConfirm(t.slice(CONFIRM_PREFIX.length));
            else out = capTail(out + line);
          }
          if (lineBuf.length > OUTPUT_CAP && !(drive && lineBuf.startsWith(CONFIRM_PREFIX.slice(0, lineBuf.length)))) { out = capTail(out + lineBuf); lineBuf = ''; portalWaiting = false; }
        };
        const flushOut = () => {
          if (!lineBuf) return;
          const t = lineBuf.trim();
          if (t === PORTAL_WAIT_LINE) onWaitLine();
          else if (!(drive && lineBuf.startsWith(CONFIRM_PREFIX))) { out = capTail(out + lineBuf); if (t) portalWaiting = false; }
          lineBuf = '';
        };
        if (child.stdout) child.stdout.on('data', onOut);
        if (child.stderr) child.stderr.on('data', (d) => { if (String(d).trim()) portalWaiting = false; err = capTail(err + d); });
        const onTimeout = () => { timedOut = true; if (child.pid) kill(child.pid, 'SIGKILL'); };
        let deadline = Date.now() + (v.seconds + 10) * 1000;
        let timer = setTimeout(onTimeout, deadline - Date.now());
        const finish = (code, spawnErr) => {
          if (done) return;
          flushOut();
          abandonPending();
          pending.clear();
          done = true; clearTimeout(timer);
          if (timedOut && portalWaiting) {
            logExit(code, 'portal-dialog-unanswered', '');
            return resolve(withMessage({ ok: false, outcome: 'timeout', reason: 'portal-dialog-unanswered', output: capTail(out) }));
          }
          if (timedOut) { logExit(code, 'timeout', ''); return resolve({ ok: false, outcome: 'timeout', output: capTail(out) }); }
          if (spawnErr) { logExit(code, 'spawn-failed', lastLine(err).slice(0, 200)); return resolve({ ok: false, outcome: 'error', reason: 'spawn-failed', output: capTail(err) }); }
          if (slot.stopped) return resolve({ ok: false, outcome: 'stopped', output: capTail(out) });
          if (code !== 0) {
            // One match per exit: the matched line feeds reason, message and detail.
            let reason = 'kernel-failed'; let detail;
            const pw = NO_PIPEWIRE_LINE.exec(out) || NO_PIPEWIRE_LINE.exec(err);
            const fmt = !pw && (NO_OUTPUT_FORMATS_LINE.exec(out) || NO_OUTPUT_FORMATS_LINE.exec(err));
            const rd = !pw && !fmt && (NO_REMOTE_DESKTOP_LINE.exec(out) || NO_REMOTE_DESKTOP_LINE.exec(err));
            if (pw) { reason = 'capture-backend-missing'; detail = pw[0].trim().slice(0, 200); }
            else if (fmt) { reason = 'capture-format-unsupported'; detail = fmt[0].trim().slice(0, 200); }
            else if (rd) { reason = 'remote-input-unavailable'; detail = rd[0].trim().slice(0, 200); }
            else detail = (lastLine(err) || lastLine(out)).slice(0, 200);
            logExit(code, reason, detail);
            if (reason === 'kernel-failed') return resolve(withMessage({ ok: false, outcome: 'error', reason, detail, output: capTail(err) }));
            return resolve(withMessage({ ok: false, outcome: 'error', reason, detail }));
          }
          resolve({ ok: true, outcome: 'done', output: capTail(out) });
        };
        child.on('exit', (code) => finish(code));
        child.on('error', () => finish(null, true));
      });
    } finally {
      if (task === slot) task = null;
    }
  }

  async function status() {
    if (platform === 'darwin') {
      return { installed: false, tag: null, brainRunning: false, taskRunning: false, platform, port: null, modes: [], tasks: [], ready: false, reason: 'mac-embedded-kernel-pending' };
    }
    const inst = await checkInstalled();
    const base = {
      installed: inst.installed,
      tag: inst.tag,
      brainRunning: false,
      taskRunning: !!task,
      platform,
      port: null,
      modes: platform === 'darwin' ? [] : MODES.filter((m) => m !== 'drive' || driveKernelRefusal() === null),
    };
    if (platform !== 'darwin') {
      const kr = driveKernelRefusal();
      if (kr) base.driveRefusal = kr;
      else if (inst.installed) {
        const rr = await remoteInputRefusal();
        if (rr) { base.modes = base.modes.filter((m) => m !== 'drive'); base.driveRefusal = rr; }
      }
    }
    if (platform === 'darwin') {
      const [tasks, readiness] = await Promise.all([macTasks(), Promise.resolve().then(macReadiness).catch(() => null)]);
      const rdOk = !!readiness && Array.isArray(readiness.problems) && readiness.problems.length === 0;
      if (!tasks) {
        const has = (c) => !!readiness && Array.isArray(readiness.problems) && readiness.problems.some((p) => p && p.code === c);
        const reason = !readiness || !readiness.running ? 'app-not-running' : has('onboarding-incomplete') ? 'onboarding-incomplete' : 'control-socket-closed';
        return { ...base, tasks: [], reason, readiness, ready: false };
      }
      const mapped = tasks.map((t) => ({ task_id: t && t.task_id, state: t && t.state, outcome: t && t.outcome !== undefined ? t.outcome : null }));
      if (mapped.some((t) => t.outcome === 'stopped')) {
        const cause = await stoppedCause();
        if (cause) for (const t of mapped) if (t.outcome === 'stopped') t.cause = cause;
      }
      return {
        ...base,
        readiness,
        ready: rdOk,
        brainRunning: true,
        taskRunning: macBusy(tasks),
        tasks: mapped,
        modes: MODES.slice(),
      };
    }
    if (!inst.installed) return { ...base, reason: 'not-installed' };
    const b = brain && !brain.exited ? brain : null;
    base.port = b ? b.port : null;
    base.brainRunning = !!b && (await probe(b.port));
    return base;
  }

  return { start, stop, stopAll: stop, stopAllSync, status, runTask, stopTask };
}

module.exports = { PORTAL_WAIT_LINE, lastLine, DRIVE_MAX_SECONDS, clampCountdown, smKernelEnv, SM_APP_ID, createFreefallRuntime, MACOS_REASON, BRAIN_URL, PORT, defaultIsPortFree, vendorKeys };
