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
const path = require('node:path');
const { killTree, detachedSpawnOpts } = require('../process/killTree.cjs');
const freefallControlSocket = require('./freefallControlSocket.cjs');

const HOST = '127.0.0.1';
const PORT = 8765;
const BRAIN_URL = `ws://${HOST}:${PORT}/v1/session`;
const READY_TIMEOUT_MS = 15000;
const PROBE_INTERVAL_MS = 250;
const OUTPUT_CAP = 8 * 1024;
const MODES = ['dry-run', 'guide', 'background', 'drive'];
const MACOS_REASON = 'macos-use-freefall-app';
const LOCAL_PROVIDER_RE = /^(ollama|lmstudio|vllm):/;
const MAC_POLL_MS = 500;
const MAC_READY_MS = 15000;
const APP_RE = /^[\w .+-]{1,80}$/;
const PY_MAIN = 'from freefall.cli import main; import sys; sys.exit(main())';

function capTail(s) {
  return s.length > OUTPUT_CAP ? s.slice(s.length - OUTPUT_CAP) : s;
}

function createFreefallRuntime(opts = {}) {
  const platform = opts.platform || process.platform;
  const { install, spawnImpl, settings, connectProbe, findFile } = opts;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || (() => Date.now());
  const readyTimeoutMs = opts.readyTimeoutMs || READY_TIMEOUT_MS;
  const controlCall = opts.controlCall || ((op, args) => freefallControlSocket.call(op, args));
  const kill = (pid, sig) => killTree(pid, sig, { platform, kill: opts.kill, execFile: opts.execFile });

  let brain = null; // { child, provider, exited }
  let task = null; // { child }
  let lastInstall = null;
  let starting = null;

  function readSettings() {
    const s = (typeof settings === 'function' ? settings() : null) || {};
    return { provider: String(s.provider || ''), hostedConsent: s.hostedConsent === true };
  }

  function childEnv(token) {
    return { ...process.env, FREEFALL_OWNER_TOKEN: token, APPIMAGE_EXTRACT_AND_RUN: '1' };
  }

  function spawnOpts(token) {
    return { ...detachedSpawnOpts({ platform }), env: childEnv(token), stdio: ['ignore', 'pipe', 'pipe'] };
  }

  async function doInstall() {
    let r;
    try { r = await install(); } catch { r = { ok: false }; }
    lastInstall = r && r.ok ? r : null;
    return lastInstall;
  }

  async function probe() {
    try { return !!(await connectProbe(HOST, PORT)); } catch { return false; }
  }

  async function brainCommand(inst, provider) {
    const flags = ['--port', String(PORT), '--only-named-hosted', '--decider', 'local', '--provider', provider];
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

  async function macRunTask(v) {
    const st = await start();
    if (!st.ok) return { ok: false, reason: st.reason };
    if (macBusy(await macTasks())) return { ok: false, reason: 'busy' };
    try {
      const value = await controlCall('run_task', { text: v.text, mode: v.mode });
      if (!value || typeof value.task_id !== 'string' && typeof value.task_id !== 'number') return { ok: false, reason: 'bad-response' };
      return { ok: true, outcome: 'started', taskId: value.task_id };
    } catch (e) {
      const reason = e && e.reason;
      if (reason === 'brain-not-running') return { ok: false, reason: MACOS_REASON };
      return { ok: false, reason: 'freefall-refused', detail: String((e && e.message) || reason || 'error').slice(0, 200) };
    }
  }

  async function startInner() {
    const { provider } = readSettings();
    if (platform === 'darwin') {
      if (await macTasks()) return { ok: true };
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
        if (now() >= deadline) return { ok: false, reason: MACOS_REASON };
      }
    }
    if (brain && !brain.exited) {
      if (brain.provider === provider) return { ok: true };
      killBrain();
    }
    const inst = await doInstall();
    if (!inst) return { ok: false, reason: 'not-installed' };
    if (await probe()) return { ok: false, reason: 'port-in-use' };
    const c = await brainCommand(inst, provider);
    if (!c) return { ok: false, reason: 'not-installed' };
    const token = crypto.randomBytes(32).toString('hex');
    let child;
    try { child = spawnImpl(c.cmd, c.args, spawnOpts(token)); } catch { return { ok: false, reason: 'spawn-failed' }; }
    if (!child) return { ok: false, reason: 'spawn-failed' };
    const b = { child, provider, exited: false, spawnError: false };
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
      if (await probe()) {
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
    if (platform === 'darwin') {
      return controlCall('stop', {}).then(() => ({ ok: true, stopped: true }), () => ({ ok: true, stopped: false }));
    }
    if (!task) return { ok: true, stopped: false };
    if (task.child && task.child.pid) kill(task.child.pid, 'SIGTERM');
    task.stopped = true;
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
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 300) return { error: 'invalid-seconds' };
    return { text, mode, app: hasApp ? app : null, seconds };
  }

  async function runTask(input) {
    const v = validate(input);
    if (v.error) return { ok: false, reason: v.error };
    if (platform === 'darwin') {
      try { return await macRunTask(v); } catch { return { ok: false, reason: MACOS_REASON }; }
    }
    if (v.mode === 'drive') return { ok: false, reason: 'drive-unsupported-headless' };
    if (task) return { ok: false, reason: 'busy' };
    const { provider, hostedConsent } = readSettings();
    const yes = LOCAL_PROVIDER_RE.test(provider) || hostedConsent === true;
    if (!yes) return { ok: false, reason: 'hosted-provider-needs-consent' };
    const slot = { child: null };
    task = slot;
    try {
      const inst = await doInstall();
      if (!inst) return { ok: false, reason: 'not-installed' };
      const st = await start();
      if (!st.ok) return { ok: false, reason: st.reason };
      let cmd; let pre;
      if (platform === 'win32') {
        cmd = await findFile(inst.dir, 'freefall-windows.exe');
        if (!cmd) return { ok: false, reason: 'not-installed' };
        pre = [];
      } else {
        cmd = inst.entry;
        pre = ['client'];
      }
      const args = [...pre, '--brain', BRAIN_URL, '--mode', v.mode, '--text', v.text];
      if (v.app) args.push('--private', v.app);
      args.push('--seconds', String(v.seconds), '--yes');
      const token = crypto.randomBytes(32).toString('hex');
      let child;
      try { child = spawnImpl(cmd, args, spawnOpts(token)); } catch { return { ok: false, reason: 'spawn-failed' }; }
      slot.child = child;
      return await new Promise((resolve) => {
        let out = ''; let err = ''; let timedOut = false; let done = false;
        if (child.stdout) child.stdout.on('data', (d) => { out = capTail(out + d); });
        if (child.stderr) child.stderr.on('data', (d) => { err = capTail(err + d); });
        const timer = setTimeout(() => { timedOut = true; if (child.pid) kill(child.pid, 'SIGKILL'); }, (v.seconds + 10) * 1000);
        const finish = (code, spawnErr) => {
          if (done) return; done = true; clearTimeout(timer);
          if (timedOut) return resolve({ ok: false, outcome: 'timeout', output: capTail(out) });
          if (spawnErr) return resolve({ ok: false, outcome: 'error', reason: 'spawn-failed', output: capTail(err) });
          if (slot.stopped) return resolve({ ok: false, outcome: 'stopped', output: capTail(out) });
          if (code !== 0) return resolve({ ok: false, outcome: 'error', output: capTail(err) });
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
    const inst = await doInstall();
    const base = {
      installed: !!inst,
      tag: inst ? inst.tag : null,
      brainRunning: false,
      taskRunning: !!task,
      platform,
      modes: platform === 'darwin' ? [] : MODES.filter((m) => m !== 'drive'),
    };
    if (platform === 'darwin') {
      const tasks = await macTasks();
      if (!tasks) return { ...base, tasks: [], reason: MACOS_REASON };
      return {
        ...base,
        brainRunning: true,
        taskRunning: macBusy(tasks),
        tasks: tasks.map((t) => ({ task_id: t && t.task_id, state: t && t.state, outcome: t && t.outcome !== undefined ? t.outcome : null })),
        modes: MODES.slice(),
      };
    }
    if (!inst) return { ...base, reason: 'not-installed' };
    base.brainRunning = !!(brain && !brain.exited) && (await probe());
    return base;
  }

  return { start, stop, stopAll: stop, stopAllSync, status, runTask, stopTask };
}

module.exports = { createFreefallRuntime, MACOS_REASON, BRAIN_URL, PORT };
