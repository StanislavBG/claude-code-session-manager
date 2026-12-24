'use strict';

/**
 * freefallRuntime.cjs — the single owner of FreeFall's processes in the main
 * process: starts the brain on loopback with a fresh owner token and the safe
 * flags, runs one headless desktop task through the per-OS client, reports
 * status, and stops everything on demand or app quit.
 *
 * All side effects are injected (spawnImpl, install, connectProbe, findFile, macPermissions)
 * so tests run with fakes. No spawn uses shell:true.
 */

const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const { cleanChildEnv } = require('../process/cleanEnv.cjs');
const { killTree, detachedSpawnOpts } = require('../process/killTree.cjs');
const { binsFor } = require('./smArchiveLayout.cjs');
const { withMessage, TASK_MAX_SECONDS, DRIVE_MAX_SECONDS } = require('./desktopContract.cjs');
const freefallPin = require('./freefallPin.cjs');
const { problemsFor } = require('./macPermissions.cjs');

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
const LOCAL_PROVIDER_RE = /^(ollama|lmstudio|vllm):/;
const APP_RE = /^[\w .+-]{1,80}$/;
const SM_APP_ID = 'run.bilko.session-manager.desktop';
/** Root names from the archive contract; python as a native path. */
const SM_BINS = {
  win32: { ...binsFor('win32'), python: path.join(...binsFor('win32').python.split('/')) },
  linux: { ...binsFor('linux'), python: path.join(...binsFor('linux').python.split('/')) },
  darwin: { ...binsFor('darwin'), python: path.join(...binsFor('darwin').python.split('/')) },
};
const smBins = (platform) => SM_BINS[platform === 'win32' || platform === 'darwin' ? platform : 'linux'];

/** Linux/Windows (Rust) client args. v: a validated task. */
function rustClientArgs(url, v) {
  const args = ['--brain', url, '--mode', v.mode, '--text', v.text];
  if (v.app) args.push('--private', v.app);
  args.push('--seconds', String(v.seconds));
  if (v.mode === 'drive') args.push('--supervised');
  args.push('--yes');
  return args;
}

/** Mac (Swift) client args. Caller text goes in as --key=value: its parser reads a separate value starting with -- as an option. */
function swiftClientArgs(url, v) {
  const args = ['connect', '--brain', url, '--mode', v.mode, `--text=${v.text}`, '--once', String(v.seconds), '--exit-on-task-end'];
  if (v.app) args.push('--capture', 'app', `--target-app=${v.app}`);
  if (v.mode === 'drive') args.push('--supervised', '--drive-consent');
  return args;
}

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

/** Longest status() wait for the Mac permission read: below the Ambient readiness budget of 1500 ms. */
const MAC_STATUS_READ_MS = 1000;
/** macOS is not asked again for the same missing permissions within this time. */
const MAC_REQUEST_TTL_MS = 60000;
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
  /** Why this Mac cannot use desktop control, or null (allowed, or not a Mac). */
  const macRefusalNow = () => freefallPin.macRefusalFromLock({ platform, arch, osRelease: opts.osRelease, readPin: readPinImpl });
  /** Drive gate reason for the current pin/host, or null when the kernel can drive. */
  function driveKernelRefusal() {
    const pin = pinNow();
    const host = (platform === 'linux' && arch === 'x64') || (platform === 'darwin' && macRefusalNow() === null);
    if (!host || freefallPin.kernelSourceOf(pin) !== 'sm') return 'drive-unsupported-headless';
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
  /** read/request arguments: the installed client, and an env that never holds the owner token. */
  function macPermissionArgs(dir) {
    const childEnvironment = cleanChildEnv();
    delete childEnvironment.FREEFALL_OWNER_TOKEN;
    return { clientPath: path.join(dir, smBins(platform).client), env: childEnvironment };
  }
  /** Permission codes blocking `mode` on this Mac; a reader that throws counts as unreadable. */
  async function macProblems(dir, mode) {
    let report = null;
    try { report = await opts.macPermissions.read(macPermissionArgs(dir)); } catch { /* unreadable */ }
    return problemsFor(report, mode);
  }
  const macRequestedAt = new Map(); // missing set -> time macOS was last asked
  /** Makes macOS ask for what is missing. Not awaited: the owner gets the sentence while the prompts open. */
  function requestMacPermissions(dir, problems) {
    const key = problems.join(',');
    const age = now() - macRequestedAt.get(key);
    if (age >= 0 && age < MAC_REQUEST_TTL_MS) return;
    macRequestedAt.set(key, now());
    Promise.resolve().then(() => opts.macPermissions.request(macPermissionArgs(dir))).catch(() => {});
  }
  /** { readiness, ready } for status(); a late read leaves readiness out and fills the reader's cache for the next call. */
  async function macReadiness(dir) {
    let t;
    const late = new Promise((resolve) => { t = setTimeout(() => resolve(null), MAC_STATUS_READ_MS); });
    const problems = await Promise.race([macProblems(dir, 'drive'), late]);
    clearTimeout(t);
    if (!problems) return { ready: false };
    return { readiness: { problems: problems.map((code) => ({ code })) }, ready: problems.length === 0 };
  }
  const readyTimeoutMs = opts.readyTimeoutMs || READY_TIMEOUT_MS;
  const isPortFree = opts.isPortFree || defaultIsPortFree;
  const kill = (pid, sig) => killTree(pid, sig, { platform, kill: opts.kill, execFile: opts.execFile });

  let brain = null; // { child, provider, exited }
  let task = null; // { child }
  let lastInstall = null;
  let starting = null;
  let stopGen = 0; // bumped by every stop; a start begun under an older value is cancelled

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

  /** Read-only marker check; never downloads. dir is null unless installed. */
  async function checkInstalled() {
    try {
      const r = await isInstalledImpl();
      return r && typeof r === 'object' ? { installed: r.installed === true, tag: r.tag || null, dir: r.dir || null } : { installed: false, tag: null, dir: null };
    } catch { return { installed: false, tag: null, dir: null }; }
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

  async function startInner() {
    const refused = macRefusalNow();
    if (refused) return { ok: false, reason: refused };
    const { provider } = readSettings();
    if (brain && !brain.exited) {
      if (brain.provider === provider) return { ok: true };
      killBrain();
    }
    // Checked after every await, ahead of the step's own failure, so a cancelled start never reads as a broken install.
    const gen = stopGen;
    const cancelled = () => stopGen !== gen;
    const CANCELLED = { ok: false, reason: 'stopped' };
    const found = await checkInstalled();
    if (cancelled()) return CANCELLED;
    if (!found.installed) return { ok: false, reason: 'not-installed' };
    const inst = await doInstall();
    if (cancelled()) return CANCELLED;
    if (!inst) return { ok: false, reason: 'not-installed' };
    const port = await pickPort();
    if (cancelled()) return CANCELLED;
    if (port === null) return { ok: false, reason: 'port-in-use' };
    const c = await brainCommand(inst, provider, port);
    if (cancelled()) return CANCELLED;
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
      if (cancelled()) return CANCELLED; // the stop already killed this brain
      if (b.exited) {
        if (child.pid) kill(child.pid, 'SIGKILL');
        return { ok: false, reason: b.spawnError ? 'spawn-failed' : 'brain-exited' };
      }
      const up = await probe(port);
      if (b.exited || cancelled()) continue;
      if (up) return { ok: true };
      if (now() >= deadline) {
        if (child.pid) kill(child.pid, 'SIGKILL');
        if (brain === b) brain = null;
        return { ok: false, reason: 'brain-not-ready' };
      }
      await sleep(PROBE_INTERVAL_MS);
    }
  }

  function start() {
    if (starting) return starting;
    const p = startInner().finally(() => { if (starting === p) starting = null; });
    starting = p;
    return p;
  }

  /** Cancel a start in progress; the next start() begins a new one instead of joining it. */
  function cancelStart() {
    stopGen += 1;
    starting = null;
  }

  function stopTask() {
    if (!task) return { ok: true, stopped: false };
    if (task.child && task.child.pid) kill(task.child.pid, 'SIGTERM');
    task.stopped = true;
    if (typeof task.denyAll === 'function') task.denyAll();
    return { ok: true, stopped: true };
  }

  async function stop() {
    stopTask();
    cancelStart();
    killBrain('SIGTERM');
    return { ok: true };
  }

  function stopAllSync() {
    if (task) {
      if (task.child && task.child.pid) kill(task.child.pid, 'SIGKILL');
      task.stopped = true; // a task still installing must not start a brain afterwards
    }
    task = null;
    cancelStart();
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
    const refused = macRefusalNow();
    if (refused) return { ok: false, reason: refused };
    const drive = v.mode === 'drive';
    if (drive) {
      const kr = driveKernelRefusal();
      if (kr) return { ok: false, reason: kr };
    }
    if (task) return { ok: false, reason: 'busy' };
    // Claimed before the first await, so a stop during any check below cancels this task.
    const slot = { child: null };
    task = slot;
    // Before the client exists stopTask can only mark the slot, so every await below checks it, ahead of
    // the step's own failure: stop() also kills the brain, which would otherwise read as 'brain-exited'.
    const stoppedEarly = () => ({ ok: false, outcome: 'stopped', output: '' });
    try {
      if (drive) {
        if ((await checkInstalled()).installed) {
          const rr = slot.stopped ? null : await remoteInputRefusal();
          if (!slot.stopped && rr) return withMessage({ ok: false, reason: rr });
        }
        if (slot.stopped) return stoppedEarly();
        // `supervised` is not a schema field: only trusted callers set it after parsing.
        if (!input || input.supervised !== true || !isOwnerPresent()) return { ok: false, reason: 'drive-needs-owner' };
      }
      const { provider, hostedConsent } = readSettings();
      const yes = LOCAL_PROVIDER_RE.test(provider) || hostedConsent === true;
      if (!yes) return { ok: false, reason: 'hosted-provider-needs-consent' };
      const found = await checkInstalled();
      if (slot.stopped) return stoppedEarly();
      if (!found.installed) return { ok: false, reason: 'not-installed' };
      if (platform === 'darwin') {
        const problems = await macProblems(found.dir, v.mode);
        // Stopped while the read ran: ask macOS nothing and start nothing.
        if (slot.stopped) return stoppedEarly();
        if (problems.length) {
          requestMacPermissions(found.dir, problems);
          return { ok: false, reason: problems[0] };
        }
      }
      const inst = await doInstall();
      if (slot.stopped) return stoppedEarly();
      if (!inst) return { ok: false, reason: 'not-installed' };
      const st = await start();
      if (slot.stopped) return stoppedEarly();
      if (!st.ok) return { ok: false, reason: st.reason };
      let cmd; let pre;
      if (inst.kernelSource === 'sm') {
        cmd = path.join(inst.dir, smBins(platform).client);
        pre = [];
      } else if (platform === 'win32') {
        cmd = await findFile(inst.dir, 'freefall-windows.exe');
        if (slot.stopped) return stoppedEarly();
        if (!cmd) return { ok: false, reason: 'not-installed' };
        pre = [];
      } else {
        cmd = inst.entry;
        pre = ['client'];
      }
      const b = brain;
      if (!b || b.exited) return { ok: false, reason: 'brain-exited' };
      const url = brainUrl(b.port);
      const args = platform === 'darwin' ? swiftClientArgs(url, v) : [...pre, ...rustClientArgs(url, v)];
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
    const refused = macRefusalNow();
    if (refused) {
      return { installed: false, tag: null, brainRunning: false, taskRunning: false, platform, port: null, modes: [], tasks: [], ready: false, reason: refused };
    }
    const inst = await checkInstalled();
    const base = {
      installed: inst.installed,
      tag: inst.tag,
      brainRunning: false,
      taskRunning: !!task,
      platform,
      port: null,
      modes: MODES.filter((m) => m !== 'drive' || driveKernelRefusal() === null),
    };
    const kr = driveKernelRefusal();
    if (kr) base.driveRefusal = kr;
    else if (inst.installed) {
      const rr = await remoteInputRefusal();
      if (rr) { base.modes = base.modes.filter((m) => m !== 'drive'); base.driveRefusal = rr; }
    }
    const mac = platform === 'darwin';
    if (!inst.installed) return { ...base, ...(mac ? { ready: false } : {}), reason: 'not-installed' };
    // Started before the brain probe, so the two waits do not add up.
    const readiness = mac ? macReadiness(inst.dir) : null;
    const b = brain && !brain.exited ? brain : null;
    base.port = b ? b.port : null;
    base.brainRunning = !!b && (await probe(b.port));
    return mac ? { ...base, ...(await readiness) } : base;
  }

  return { start, stop, stopAll: stop, stopAllSync, status, runTask, stopTask };
}

module.exports = { PORTAL_WAIT_LINE, lastLine, DRIVE_MAX_SECONDS, clampCountdown, smKernelEnv, SM_APP_ID, createFreefallRuntime, BRAIN_URL, PORT, defaultIsPortFree, vendorKeys };
