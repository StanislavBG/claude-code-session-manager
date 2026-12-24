/**
 * freefallRuntime.test.cjs — FreeFall brain/client process owner with fakes.
 * Run: timeout 120 npx vitest run src/main/lib/desktop/__tests__/freefallRuntime.test.cjs
 */
'use strict';

import { test, expect, vi, afterEach, describe } from 'vitest';
const { EventEmitter } = require('node:events');
const { createFreefallRuntime } = require('../freefallRuntime.cjs');

const INST = { ok: true, tag: 'vTEST-fixture', dir: '/fx/ff', entry: '/fx/ff/FreeFall.AppImage' };
let nextPid = 100;
const UPSTREAM_PIN = () => ({ kernelSource: 'upstream' });

function fakeChild() {
  const c = new EventEmitter();
  c.pid = nextPid++;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.stdin = new EventEmitter();
  c.stdin.writes = [];
  c.stdin.destroyed = false;
  c.stdin.write = (d) => { c.stdin.writes.push(String(d)); return true; };
  return c;
}

function harness(o = {}) {
  const spawns = [];
  const kills = [];
  let listening = o.listening || false;
  const st = { provider: 'ollama:llama3', hostedConsent: false, ...(o.settings || {}) };
  const settings = vi.fn(() => ({ ...st }));
  const spawnImpl = vi.fn((cmd, args, opts) => {
    const child = fakeChild();
    spawns.push({ cmd, args, opts, child });
    if (args[0] === 'brain' || args[0] === '-I') {
      if (o.brainBehavior === 'exit') setTimeout(() => child.emit('exit', 1), 0);
      else if (o.brainBehavior !== 'hang') listening = true;
    }
    if (o.onClient && (args[0] === 'client' || args[0] === '--brain')) o.onClient(child);
    return child;
  });
  let t = 0;
  const log = o.log || vi.fn();
  const rt = createFreefallRuntime({
    log,
    platform: o.platform || 'linux',
    install: o.install || vi.fn(async () => (o.notInstalled ? { ok: false, reason: 'download-failed' } : INST)),
    isInstalled: vi.fn(() => (o.notInstalled ? { installed: false, tag: 'vTEST-fixture' } : { installed: true, tag: o.installedTag || INST.tag })),
    spawnImpl,
    settings,
    connectProbe: vi.fn(async () => listening),
    isPortFree: o.isPortFree || (async (p) => !(o.busy || []).includes(p)),
    findFile: vi.fn(async (dir, name) => `${dir}/x/${name}`),
    kill: (pid, sig) => { kills.push({ pid: Math.abs(pid), sig }); },
    execFile: (f, a, op, cb) => { kills.push({ pid: Number(a[1]), sig: 'taskkill' }); cb(null); },
    sleep: async () => { t += 250; },
    now: o.now || (() => t),
    env: o.env || {},
    ...(o.probeRemoteInput === null ? {} : { probeRemoteInput: o.probeRemoteInput || (async () => true) }),
    ...(o.probeExecFile ? { probeExecFile: o.probeExecFile } : {}),
    ...(o.uinputWritable ? { uinputWritable: o.uinputWritable } : {}),
    ...(o.readPin ? { readPin: o.readPin } : {}),
    ...(o.arch ? { arch: o.arch } : {}),
    ...(o.ownerPresent ? { ownerPresent: o.ownerPresent } : {}),
    ...(o.onConfirm ? { onConfirm: o.onConfirm } : {}),
    ...(o.onConfirmAbandon ? { onConfirmAbandon: o.onConfirmAbandon } : {}),
  });
  return { rt, log, spawns, kills, settings, st, setListening: (v) => { listening = v; } };
}

afterEach(() => { vi.useRealTimers(); });

test('ac-1/2/3 linux start: argv, detached, env, idempotent', async () => {
  const h = harness();
  expect(await h.rt.start()).toEqual({ ok: true });
  expect(h.spawns).toHaveLength(1);
  const s = h.spawns[0];
  expect(s.cmd).toBe(INST.entry);
  expect(s.args).toEqual(['brain', '--port', '8765', '--only-named-hosted', '--decider', 'local', '--provider', 'ollama:llama3']);
  expect(s.opts.detached).toBe(true);
  expect(s.opts.shell).toBeUndefined();
  expect(s.opts.env.FREEFALL_OWNER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
  expect(s.opts.env.APPIMAGE_EXTRACT_AND_RUN).toBe('1');
  expect(await h.rt.start()).toEqual({ ok: true });
  expect(h.spawns).toHaveLength(1);
  expect(h.settings).toHaveBeenCalledTimes(2);
});

test('ac-3 win32 brain uses found python', async () => {
  const h = harness({ platform: 'win32' });
  expect((await h.rt.start()).ok).toBe(true);
  const s = h.spawns[0];
  expect(s.cmd).toBe('/fx/ff/x/python.exe');
  expect(s.args).toEqual(['-I', '-c', 'from freefall.cli import main; import sys; sys.exit(main())', 'serve', '--host', '127.0.0.1',
    '--port', '8765', '--only-named-hosted', '--decider', 'local', '--provider', 'ollama:llama3']);
  expect(s.opts).toMatchObject({ detached: true, windowsHide: true });
});

test('ac-3 provider change restarts brain', async () => {
  const h = harness();
  await h.rt.start();
  h.st.provider = 'vllm:x';
  h.setListening(false);
  await h.rt.start();
  expect(h.spawns).toHaveLength(2);
  expect(h.spawns[1].args.at(-1)).toBe('vllm:x');
  expect(h.kills[0].pid).toBe(h.spawns[0].child.pid);
});

test('ac-3 failures', async () => {
  expect(await harness({ notInstalled: true }).rt.start()).toEqual({ ok: false, reason: 'not-installed' });
  const all = [8765]; for (let p = 18765; p <= 18800; p++) all.push(p);
  expect(await harness({ busy: all }).rt.start()).toEqual({ ok: false, reason: 'port-in-use' });
  expect(await harness({ isPortFree: async () => { throw new Error('x'); } }).rt.start()).toEqual({ ok: false, reason: 'port-in-use' });
  const hang = harness({ brainBehavior: 'hang' });
  expect(await hang.rt.start()).toEqual({ ok: false, reason: 'brain-not-ready' });
  expect(hang.kills).toEqual([{ pid: hang.spawns[0].child.pid, sig: 'SIGKILL' }]);
  const bad = createFreefallRuntime({ log: vi.fn(), platform: 'linux', install: async () => INST, isInstalled: () => ({ installed: true, tag: INST.tag }), spawnImpl: () => { throw new Error('x'); },
    settings: () => ({ provider: 'ollama:a' }), connectProbe: async () => false, isPortFree: async () => true, findFile: async () => null });
  expect(await bad.start()).toEqual({ ok: false, reason: 'spawn-failed' });
});

test('ac-3 brain-exited when child exits before ready', async () => {
  let child;
  const rt = createFreefallRuntime({ log: vi.fn(), platform: 'linux', install: async () => INST, isInstalled: () => ({ installed: true, tag: INST.tag }),
    spawnImpl: () => { child = fakeChild(); return child; },
    settings: () => ({ provider: 'ollama:a' }),
    connectProbe: async () => false, isPortFree: async () => true, findFile: async () => null,
    kill: () => {}, sleep: async () => { child.emit('exit', 1); }, now: () => 0 });
  expect(await rt.start()).toEqual({ ok: false, reason: 'brain-exited' });
});

function clientHarness(o = {}) {
  return harness({ ...o, onClient: (c) => setTimeout(() => {
    if (o.clientBehavior === 'hang') return;
    if (o.clientBehavior === 'fail') { c.stderr.emit('data', 'boom'); c.emit('exit', 2); return; }
    c.stdout.emit('data', 'x'.repeat(9000) + 'END'); c.emit('exit', 0);
  }, 0) });
}

test('ac-4 linux client argv; --yes text stays text; output capped', async () => {
  const h = clientHarness();
  const r = await h.rt.runTask({ text: '--yes', mode: 'background', app: 'Text Editor' });
  expect(r.ok).toBe(true);
  expect(r.outcome).toBe('done');
  expect(r.output.length).toBe(8192);
  expect(r.output.endsWith('END')).toBe(true);
  const c = h.spawns[1];
  expect(c.cmd).toBe(INST.entry);
  expect(c.args).toEqual(['client', '--brain', 'ws://127.0.0.1:8765/v1/session', '--mode', 'background', '--text', '--yes',
    '--private', 'Text Editor', '--seconds', '60', '--yes']);
  expect(c.opts.detached).toBe(true);
  expect(c.opts.env.FREEFALL_OWNER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
});

test('ac-4 win32 client', async () => {
  const h = clientHarness({ platform: 'win32' });
  expect((await h.rt.runTask({ text: 'hi', mode: 'dry-run', seconds: 5 })).ok).toBe(true);
  expect(h.spawns[1].cmd).toBe('/fx/ff/x/freefall-windows.exe');
  expect(h.spawns[1].args).toEqual(['--brain', 'ws://127.0.0.1:8765/v1/session', '--mode', 'dry-run', '--text', 'hi', '--seconds', '5', '--yes']);
});

test('ac-4 validation + non-zero exit', async () => {
  const h = clientHarness({ clientBehavior: 'fail' });
  for (const bad of [{ text: '', mode: 'guide' }, { text: 'x'.repeat(501), mode: 'guide' }, { text: 'a', mode: 'fly' },
    { text: 'a', mode: 'background' }, { text: 'a', mode: 'guide', app: 'a;rm' }, { text: 'a', mode: 'guide', seconds: 4 },
    { text: 'a', mode: 'guide', seconds: 301 }, { text: 'a', mode: 'drive', seconds: 901 }]) {
    expect((await h.rt.runTask(bad)).ok).toBe(false);
  }
  expect(h.spawns).toHaveLength(0);
  const r = await h.rt.runTask({ text: 'a', mode: 'guide' });
  expect(r).toMatchObject({ ok: false, outcome: 'error', reason: 'kernel-failed', detail: 'boom', output: 'boom' });
  expect(h.log).toHaveBeenCalledTimes(1);
  expect(h.log).toHaveBeenCalledWith({ level: 'warn', scope: 'desktop', message: 'kernel exit', meta: { exitCode: 2, reason: 'kernel-failed', detail: 'boom' } });
});

test('ac-5 refusals, consent, busy, timeout', async () => {
  // Upstream fixture pin: drive still refused.
  const h = clientHarness({ readPin: UPSTREAM_PIN });
  expect((await h.rt.runTask({ text: 'a', mode: 'drive' })).reason).toBe('drive-unsupported-headless');
  // Shipped lock is the sm kernel with 0008: drive passes the kernel gate on linux-x64 (owner check next).
  expect((await clientHarness().rt.runTask({ text: 'a', mode: 'drive' })).reason).toBe('drive-needs-owner');
  const ni = harness({ notInstalled: true });
  expect((await ni.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('not-installed');
  expect(ni.spawns).toHaveLength(0);
  const hosted = clientHarness({ settings: { provider: 'openai:gpt' } });
  expect((await hosted.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('hosted-provider-needs-consent');
  hosted.st.hostedConsent = true; // settings getter read per call
  expect((await hosted.rt.runTask({ text: 'a', mode: 'guide' })).ok).toBe(true);
  expect(hosted.spawns.at(-1).args.at(-1)).toBe('--yes');
  for (const p of ['lmstudio:m', 'vllm:m']) {
    const l = clientHarness({ settings: { provider: p } });
    expect((await l.rt.runTask({ text: 'a', mode: 'guide' })).ok).toBe(true);
  }

  vi.useFakeTimers();
  const t = clientHarness({ clientBehavior: 'hang' });
  const p = t.rt.runTask({ text: 'a', mode: 'guide', seconds: 5 });
  await vi.advanceTimersByTimeAsync(1);
  expect((await t.rt.runTask({ text: 'b', mode: 'guide' })).reason).toBe('busy');
  expect((await t.rt.status()).taskRunning).toBe(true);
  await vi.advanceTimersByTimeAsync(15000);
  const client = t.spawns[1].child;
  expect(t.kills).toContainEqual({ pid: client.pid, sig: 'SIGKILL' });
  client.emit('exit', null);
  expect((await p).outcome).toBe('timeout');
});

test('ac-6 status, stop, stopAllSync', async () => {
  const h = harness({ readPin: UPSTREAM_PIN });
  const s0 = h.rt.status();
  expect(s0).toBeInstanceOf(Promise);
  expect(await s0).toEqual({ installed: true, tag: 'vTEST-fixture', brainRunning: false, taskRunning: false, platform: 'linux', port: null, modes: ['dry-run', 'guide', 'background'], driveRefusal: 'drive-unsupported-headless' });
  // Shipped lock (sm kernel, smSupervisedDrive) offers drive on linux-x64.
  expect((await harness().rt.status()).modes).toEqual(['dry-run', 'guide', 'background', 'drive']);
  await h.rt.start();
  expect(await h.rt.status()).toMatchObject({ brainRunning: true, port: 8765 });
  h.rt.stopAllSync();
  expect(h.kills.at(-1)).toEqual({ pid: h.spawns[0].child.pid, sig: 'SIGKILL' });
  expect((await h.rt.status()).brainRunning).toBe(false);
  h.setListening(false);
  await h.rt.start();
  expect(h.rt.stopAll).toBe(h.rt.stop);
  await h.rt.stop();
  expect(h.kills.at(-1)).toEqual({ pid: h.spawns[1].child.pid, sig: 'SIGTERM' });
  expect((await harness({ notInstalled: true }).rt.status())).toMatchObject({ installed: false, reason: 'not-installed' });
});

test('owner token + brain URL shared with client; fallback port', async () => {
  const h = clientHarness({ busy: [8765, 18765] });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).ok).toBe(true);
  const [b, c] = h.spawns;
  expect(b.args.slice(0, 3)).toEqual(['brain', '--port', '18766']);
  expect(c.opts.env.FREEFALL_OWNER_TOKEN).toBe(b.opts.env.FREEFALL_OWNER_TOKEN);
  const url = c.args[c.args.indexOf('--brain') + 1];
  expect(url).toBe('ws://127.0.0.1:18766/v1/session');
  expect(c.opts.env.FREEFALL_OWNER_BRAIN).toBe(url);
  expect(b.opts.env.FREEFALL_OWNER_BRAIN).toBeUndefined();
  expect(await h.rt.status()).toMatchObject({ port: 18766 });
});

test('env: only the vendor key reaches the brain, none reaches the client', async () => {
  const keys = { OPENAI_API_KEY: 'o', ANTHROPIC_API_KEY: 'a', CLAUDE_API_KEY: 'c', GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'r' };
  for (const [k, v] of Object.entries(keys)) vi.stubEnv(k, v);
  try {
    const h = clientHarness({ settings: { provider: 'OpenAI:gpt', hostedConsent: true } });
    expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).ok).toBe(true);
    const [b, c] = h.spawns;
    expect(b.opts.env.OPENAI_API_KEY).toBe('o');
    for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY']) expect(b.opts.env[k]).toBeUndefined();
    for (const k of Object.keys(keys)) expect(c.opts.env[k]).toBeUndefined();
    const a = harness({ settings: { provider: 'anthropic:x' } });
    await a.rt.start();
    expect(a.spawns[0].opts.env).toMatchObject({ ANTHROPIC_API_KEY: 'a', CLAUDE_API_KEY: 'c' });
    expect(a.spawns[0].opts.env.OPENAI_API_KEY).toBeUndefined();
    for (const p of ['mystery:x', 'nocolon', 'ollama:m']) {
      const u = harness({ settings: { provider: p } });
      await u.rt.start();
      for (const k of Object.keys(keys)) expect(u.spawns[0].opts.env[k]).toBeUndefined();
    }
  } finally { vi.unstubAllEnvs(); }
});

test('status() never calls install; start/runTask refuse not-installed without install', async () => {
  const install = vi.fn(async () => INST);
  const h = harness({ install, notInstalled: true });
  expect(await h.rt.status()).toMatchObject({ installed: false, tag: 'vTEST-fixture', reason: 'not-installed' });
  expect(install).toHaveBeenCalledTimes(0);
  expect(await h.rt.start()).toEqual({ ok: false, reason: 'not-installed' });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('not-installed');
  expect(install).toHaveBeenCalledTimes(0);
  const ok = harness({ install });
  expect(await ok.rt.status()).toMatchObject({ installed: true, tag: 'vTEST-fixture' });
  expect(install).toHaveBeenCalledTimes(0);
});



test('client capture-format failure maps to capture-format-unsupported; other errors stay unmapped', async () => {
  const LINE = 'error: pipewire: the capture stream failed (no more output formats)...';
  const run = async (stdout, code) => {
    const h = harness({ listening: true, onClient: (c) => setTimeout(() => { if (stdout) c.stdout.emit('data', stdout); c.stderr.emit('data', 'boom'); c.emit('exit', code); }, 0) });
    const r = await h.rt.runTask({ text: 'a', mode: 'guide' });
    expect(h.log).toHaveBeenCalledTimes(1);
    return r;
  };
  const r = await run(LINE + '\nmore', 1);
  expect(r).toMatchObject({ ok: false, reason: 'capture-format-unsupported', detail: LINE });
  expect(r.message).toMatch(/^Screen capture failed/);
  const other = await run('error: something else', 1);
  expect(other).toMatchObject({ ok: false, outcome: 'error', reason: 'kernel-failed', detail: 'boom', output: 'boom' });
});

test('no PipeWire support line maps to capture-backend-missing, checked before capture-format', async () => {
  const PW = 'error: this build has no PipeWire support (Wayland capture); rebuild with --features pipewire';
  const FMT = 'error: pipewire: the capture stream failed (no more output formats)';
  const run = async (stdout, stderr) => {
    const h = harness({ listening: true, onClient: (c) => setTimeout(() => { if (stdout) c.stdout.emit('data', stdout); if (stderr) c.stderr.emit('data', stderr); c.emit('exit', 1); }, 0) });
    const r = await h.rt.runTask({ text: 'a', mode: 'guide' });
    expect(h.log).toHaveBeenCalledTimes(1);
    return r;
  };
  for (const r of [await run(PW + '\n', ''), await run('', PW + '\n'), await run(FMT + '\n', PW + '\n')]) {
    expect(r).toMatchObject({ ok: false, outcome: 'error', reason: 'capture-backend-missing', detail: PW });
    expect(r.message).toMatch(/PipeWire/);
  }
  const g = await run('out line', 'first\nlast err line\n\n');
  expect(g).toMatchObject({ reason: 'kernel-failed', detail: 'last err line' });
  expect(g.message).toMatch(/kernel stopped/);
  expect((await run('only stdout\n', '')).detail).toBe('only stdout');
});


// ---- supervised drive (patch 0008) ----
const { DRIVE_MAX_SECONDS } = require('../freefallRuntime.cjs');
const FIXTURE = 'SM-CONFIRM {"confirm_id":"c1","summary":"press #2 (button \\"Delete\\")","countdown_s":60}';
const SM_PIN = (extra = {}) => ({ kernelSource: 'sm', smSupervisedDrive: true, ...extra });

function driveHarness(o = {}) {
  let client = null;
  const h = harness({
    listening: true, arch: 'x64', readPin: () => SM_PIN(o.pin || {}), ownerPresent: o.ownerPresent || (() => true), onConfirm: o.onConfirm, onConfirmAbandon: o.onConfirmAbandon,
    platform: o.platform, ...(o.noConfirm ? {} : {}),
    env: o.env, probeRemoteInput: o.probeRemoteInput, probeExecFile: o.probeExecFile, now: o.now, uinputWritable: o.uinputWritable, installedTag: o.installedTag,
    onClient: (c) => { client = c; if (o.onClient) o.onClient(c); },
  });
  return { ...h, client: () => client };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const DRIVE = { text: 'a', mode: 'drive', supervised: true };

test('drive gate refusals in order', async () => {
  const mk = (o) => harness({ listening: true, ...o });
  expect((await mk({ arch: 'arm64', readPin: () => SM_PIN() }).rt.runTask(DRIVE)).reason).toBe('drive-unsupported-headless');
  expect((await mk({ platform: 'win32', arch: 'x64', readPin: () => SM_PIN() }).rt.runTask(DRIVE)).reason).toBe('drive-unsupported-headless');
  expect((await mk({ arch: 'x64', readPin: () => ({ kernelSource: 'upstream' }) }).rt.runTask(DRIVE)).reason).toBe('drive-unsupported-headless');
  expect((await mk({ arch: 'x64', readPin: () => { throw new Error('x'); } }).rt.runTask(DRIVE)).reason).toBe('drive-unsupported-headless');
  expect((await mk({ arch: 'x64', readPin: () => ({ kernelSource: 'sm' }) }).rt.runTask(DRIVE)).reason).toBe('kernel-needs-update');
  expect((await mk({ arch: 'x64', readPin: () => SM_PIN(), ownerPresent: () => true }).rt.runTask({ text: 'a', mode: 'drive' })).reason).toBe('drive-needs-owner');
  expect((await mk({ arch: 'x64', readPin: () => SM_PIN() }).rt.runTask(DRIVE)).reason).toBe('drive-needs-owner');
  const thr = mk({ arch: 'x64', readPin: () => SM_PIN(), ownerPresent: () => { throw new Error('x'); } });
  expect((await thr.rt.runTask(DRIVE)).reason).toBe('drive-needs-owner');
  expect(thr.spawns).toHaveLength(0);
});

test('drive spawn args + stdin pipe; other modes unchanged; 900/300 limits', async () => {
  const h = driveHarness({ onClient: (c) => setTimeout(() => c.emit('exit', 0), 0) });
  expect((await h.rt.runTask({ ...DRIVE, seconds: DRIVE_MAX_SECONDS })).ok).toBe(true);
  const c = h.spawns.at(-1);
  expect(c.args.slice(-4)).toEqual(['--seconds', '900', '--supervised', '--yes']);
  expect(c.args).toContain('drive');
  expect(c.opts.stdio).toEqual(['pipe', 'pipe', 'pipe']);
  expect(c.child.stdin.listenerCount('error')).toBe(1);
  expect(DRIVE_MAX_SECONDS).toBe(900);
  expect((await h.rt.runTask({ text: 'a', mode: 'guide', seconds: 301 })).reason).toBe('invalid-seconds');
  expect((await h.rt.runTask({ ...DRIVE, seconds: 901 })).reason).toBe('invalid-seconds');
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).ok).toBe(true);
  const g = h.spawns.at(-1);
  expect(g.opts.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  expect(g.args).not.toContain('--supervised');
  expect(g.args.at(-1)).toBe('--yes');
});

async function runConfirm(o, emit) {
  const h = driveHarness(o);
  const p = h.rt.runTask(DRIVE);
  while (!h.client()) await tick();
  const c = h.client();
  await emit(c);
  return { h, c, p };
}

test('approve: onConfirm gets clamped args, answer written, line stripped from output', async () => {
  const onConfirm = vi.fn(async () => true);
  const { c, p } = await runConfirm({ onConfirm }, async (c) => {
    c.stdout.emit('data', 'before\n' + FIXTURE.slice(0, 20)); c.stdout.emit('data', FIXTURE.slice(20) + '\nafter\n');
    await tick(); await tick();
    c.emit('exit', 0);
  });
  expect(onConfirm).toHaveBeenCalledWith({ confirmId: 'c1', summary: 'press #2 (button "Delete")', countdownS: 60 });
  expect(c.stdin.writes).toEqual(['{"confirm_id":"c1","approved":true}\n']);
  const r = await p;
  expect(r.output).toBe('before\nafter\n');
});

test('deny paths: false, throw, reject, no onConfirm, owner absent, malformed', async () => {
  const cases = [
    { onConfirm: async () => false },
    { onConfirm: async () => 'yes' },
    { onConfirm: () => { throw new Error('x'); } },
    { onConfirm: async () => { throw new Error('x'); } },
    {},
    { onConfirm: async () => true, ownerPresent: (() => { let n = 0; return () => n++ === 0; })() },
  ];
  for (const o of cases) {
    const { c, p } = await runConfirm(o, async (c) => { c.stdout.emit('data', FIXTURE + '\n'); await tick(); await tick(); c.emit('exit', 0); });
    expect(c.stdin.writes).toEqual(['{"confirm_id":"c1","approved":false}\n']);
    await p;
  }
  const onConfirm = vi.fn(async () => true);
  const { c, p } = await runConfirm({ onConfirm }, async (c) => {
    c.stdout.emit('data', 'SM-CONFIRM {"confirm_id":"c9","summary":broken\nSM-CONFIRM garbage\n');
    await tick(); c.emit('exit', 0);
  });
  expect(onConfirm).not.toHaveBeenCalled();
  expect(c.stdin.writes).toEqual(['{"confirm_id":"c9","approved":false}\n']);
  expect((await p).output).toBe('');
});

test('countdown clamp + timeout answers false', async () => {
  vi.useFakeTimers();
  const seen = [];
  const { c, p } = await (async () => {
    const h = driveHarness({ onConfirm: (a) => { seen.push(a.countdownS); return new Promise(() => {}); } });
    const p = h.rt.runTask(DRIVE);
    while (!h.client()) await vi.advanceTimersByTimeAsync(1);
    const c = h.client();
    c.stdout.emit('data', 'SM-CONFIRM {"confirm_id":"a","summary":"s","countdown_s":999}\n');
    c.stdout.emit('data', 'SM-CONFIRM {"confirm_id":"b","summary":"s","countdown_s":0}\n');
    c.stdout.emit('data', 'SM-CONFIRM {"confirm_id":"d","summary":"s"}\n');
    c.stdout.emit('data', 'SM-CONFIRM {"confirm_id":"e","summary":"s","countdown_s":"x"}\n');
    return { c, p };
  })();
  expect(seen).toEqual([120, 1, 60, 60]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(c.stdin.writes).toEqual(['{"confirm_id":"b","approved":false}\n']);
  await vi.advanceTimersByTimeAsync(60000);
  expect(c.stdin.writes).toHaveLength(3);
  c.emit('exit', 0);
  await p;
  await vi.advanceTimersByTimeAsync(120000);
  expect(c.stdin.writes).toHaveLength(3);
});

test('stopTask during pending confirm SIGTERMs and answers false; late answer after exit throws nothing', async () => {
  let release;
  const h = driveHarness({ onConfirm: () => new Promise((r) => { release = r; }) });
  const p = h.rt.runTask(DRIVE);
  while (!h.client()) await tick();
  const c = h.client();
  c.stdout.emit('data', FIXTURE + '\n');
  await tick();
  expect(h.rt.stopTask()).toEqual({ ok: true, stopped: true });
  expect(h.kills).toContainEqual({ pid: c.pid, sig: 'SIGTERM' });
  expect(c.stdin.writes).toEqual(['{"confirm_id":"c1","approved":false}\n']);
  c.emit('exit', null);
  expect((await p).outcome).toBe('stopped');
  release(true); await tick();
  expect(c.stdin.writes).toHaveLength(1);
});

test('EPIPE after exit: stdin destroyed skips writes, error listener swallows', async () => {
  let release;
  const h = driveHarness({ onConfirm: () => new Promise((r) => { release = r; }) });
  const p = h.rt.runTask(DRIVE);
  while (!h.client()) await tick();
  const c = h.client();
  c.stdout.emit('data', FIXTURE + '\n');
  await tick();
  c.stdin.destroyed = true;
  expect(() => c.stdin.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))).not.toThrow();
  release(true); await tick();
  expect(c.stdin.writes).toEqual([]);
  c.emit('exit', 0);
  await p;
});

test('status().modes includes drive only on linux-x64 sm kernel with smSupervisedDrive', async () => {
  const m = async (o) => (await harness(o).rt.status()).modes;
  expect(await m({ arch: 'x64', readPin: () => SM_PIN() })).toEqual(['dry-run', 'guide', 'background', 'drive']);
  expect(await m({ arch: 'arm64', readPin: () => SM_PIN() })).not.toContain('drive');
  expect(await m({ arch: 'x64', readPin: () => ({ kernelSource: 'sm' }) })).not.toContain('drive');
  expect(await m({ platform: 'win32', arch: 'x64', readPin: () => SM_PIN() })).not.toContain('drive');
});

test('onConfirmAbandon: plain exit with a pending confirm calls it once per id; a throw is swallowed', async () => {
  const ab = vi.fn(() => { throw new Error('x'); });
  const { c, p } = await runConfirm({ onConfirm: () => new Promise(() => {}), onConfirmAbandon: ab }, async (c) => {
    c.stdout.emit('data', FIXTURE + '\nSM-CONFIRM {"confirm_id":"c2","summary":"s"}\n');
    await tick();
    c.emit('exit', 0);
  });
  expect((await p).ok).toBe(true);
  expect(ab.mock.calls).toEqual([['c1'], ['c2']]);
  expect(c.stdin.writes).toEqual([]);
});

test('onConfirmAbandon: stopTask then exit calls it exactly once per id', async () => {
  const ab = vi.fn();
  const h = driveHarness({ onConfirm: () => new Promise(() => {}), onConfirmAbandon: ab });
  const p = h.rt.runTask(DRIVE);
  while (!h.client()) await tick();
  const c = h.client();
  c.stdout.emit('data', FIXTURE + '\n');
  await tick();
  h.rt.stopTask();
  expect(c.stdin.writes).toEqual(['{"confirm_id":"c1","approved":false}\n']);
  c.emit('exit', null);
  await p;
  expect(ab.mock.calls).toEqual([['c1']]);
});

test('onConfirmAbandon: owner answer and timer expiry never call it', async () => {
  const ab = vi.fn();
  const { p } = await runConfirm({ onConfirm: async () => true, onConfirmAbandon: ab }, async (c) => {
    c.stdout.emit('data', FIXTURE + '\n'); await tick(); await tick(); c.emit('exit', 0);
  });
  await p;
  vi.useFakeTimers();
  const h = driveHarness({ onConfirm: () => new Promise(() => {}), onConfirmAbandon: ab });
  const p2 = h.rt.runTask(DRIVE);
  while (!h.client()) await vi.advanceTimersByTimeAsync(1);
  const c = h.client();
  c.stdout.emit('data', 'SM-CONFIRM {"confirm_id":"t","summary":"s","countdown_s":1}\n');
  await vi.advanceTimersByTimeAsync(1000);
  expect(c.stdin.writes).toEqual(['{"confirm_id":"t","approved":false}\n']);
  c.emit('exit', 0);
  await p2;
  expect(ab).not.toHaveBeenCalled();
});

{
  const COSMIC = 'Error: portal: org.freedesktop.DBus.Error.UnknownMethod: No such interface “org.freedesktop.portal.RemoteDesktop” on object at path /org/freedesktop/portal/desktop';
  const PW = 'error: this build has no PipeWire support (Wayland capture); rebuild with --features pipewire';
  const run = async (stdout, stderr, o = {}) => {
    const h = harness({ ...o, listening: true, onClient: (c) => setTimeout(() => { if (stdout) c.stdout.emit('data', stdout); if (stderr) c.stderr.emit('data', stderr); c.emit('exit', 1); }, 0) });
    return { h, r: await h.rt.runTask({ text: 'secret task', mode: 'guide' }) };
  };
  test('COSMIC RemoteDesktop line maps to remote-input-unavailable and is logged once', async () => {
    const { h, r } = await run('', COSMIC + '\n');
    expect(r).toMatchObject({ ok: false, outcome: 'error', reason: 'remote-input-unavailable', detail: COSMIC.slice(0, 200) });
    expect(r.message).toMatch(/^The desktop screen-sharing portal offers no remote keyboard/);
    expect(h.log).toHaveBeenCalledTimes(1);
    const p = h.log.mock.calls[0][0];
    expect(p).toEqual({ level: 'warn', scope: 'desktop', message: 'kernel exit', meta: { exitCode: 1, reason: 'remote-input-unavailable', detail: COSMIC.slice(0, 200) } });
    expect(JSON.stringify(p)).not.toContain('secret task');
  });
  test('PipeWire line beats RemoteDesktop line', async () => {
    expect((await run('', PW + '\n' + COSMIC + '\n')).r.reason).toBe('capture-backend-missing');
  });
  test('generic failure: kernel-failed with suffix, capped, home as ~, empty gives none', async () => {
    const g = (await run('', 'segfault in thing\n')).r;
    expect(g.message).toBe('The desktop control kernel stopped with an error: segfault in thing.');
    const long = (await run('', 'y'.repeat(300))).r;
    expect(long.detail).toHaveLength(200);
    const suffix = long.message.slice('The desktop control kernel stopped with an error: '.length, -1);
    expect(suffix.length).toBeLessThanOrEqual(120);
    const home = require('os').homedir();
    const hp = (await run('', `cannot open ${home}/x/y\n`)).r;
    expect(hp.message).toBe('The desktop control kernel stopped with an error: cannot open ~/x/y.');
    expect(hp.detail).toContain(home);
    const e = (await run('', '')).r;
    expect(e).toMatchObject({ reason: 'kernel-failed', detail: '' });
    expect(e.message).toBe('The desktop control kernel stopped with an error.');
  });
  test('owner stop writes no log line', async () => {
    const h = harness({ listening: true, onClient: () => {} });
    const p = h.rt.runTask({ text: 'a', mode: 'guide' });
    await new Promise((r) => setTimeout(r, 5));
    h.rt.stopTask();
    h.spawns.at(-1).child.emit('exit', null);
    expect((await p).outcome).toBe('stopped');
    expect(h.log).not.toHaveBeenCalled();
  });
  test('default writer resolves logs.cjs lazily', async () => {
    const logsPath = require('node:path').resolve(__dirname, '../../../logs.cjs');
    const spy = vi.fn();
    const prev = require.cache[logsPath];
    require.cache[logsPath] = { id: logsPath, filename: logsPath, loaded: true, exports: { writeLine: spy } };
    try {
      const { createFreefallRuntime: mk } = require('../freefallRuntime.cjs');
      let child;
      const rt = mk({ platform: 'linux', install: async () => INST, isInstalled: () => ({ installed: true, tag: INST.tag }),
        spawnImpl: (cmd, args) => { child = fakeChild(); if (args[0] === 'client' || args[0] === '--brain') setTimeout(() => { child.stderr.emit('data', COSMIC); child.emit('exit', 1); }, 0); return child; },
        settings: () => ({ provider: 'ollama:a' }), connectProbe: async () => true, isPortFree: async () => true,
        findFile: async (d, n) => `${d}/x/${n}`, kill: () => {}, sleep: async () => {}, now: () => 0 });
      expect((await rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('remote-input-unavailable');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toMatchObject({ message: 'kernel exit', meta: { reason: 'remote-input-unavailable' } });
    } finally { if (prev) require.cache[logsPath] = prev; else delete require.cache[logsPath]; }
  });
}


// ---- remote-input probe (portal RemoteDesktop) ----
const WL = { WAYLAND_DISPLAY: 'wayland-1' };
test('wayland + probe false: no drive mode, driveRefusal, drive run refused with zero spawns', async () => {
  const probe = vi.fn(async () => false);
  const h = driveHarness({ env: WL, probeRemoteInput: probe });
  const st = await h.rt.status();
  expect(st.modes).not.toContain('drive');
  expect(st.driveRefusal).toBe('remote-input-unavailable');
  const r = await h.rt.runTask(DRIVE);
  expect(r).toMatchObject({ ok: false, reason: 'remote-input-unavailable' });
  expect(r.message).toMatch(/RemoteDesktop/);
  expect(h.spawns).toHaveLength(0);
});
test('wayland + probe true keeps drive', async () => {
  const h = driveHarness({ env: { XDG_SESSION_TYPE: 'wayland' }, probeRemoteInput: async () => true });
  const st = await h.rt.status();
  expect(st.modes).toContain('drive');
  expect(st.driveRefusal).toBeUndefined();
});
test('X11 never probes', async () => {
  const probe = vi.fn(async () => false);
  const h = driveHarness({ env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }, probeRemoteInput: probe });
  expect((await h.rt.status()).modes).toContain('drive');
  expect(probe).not.toHaveBeenCalled();
});
test('not installed: no probe, no driveRefusal', async () => {
  const probe = vi.fn(async () => false);
  const h = harness({ notInstalled: true, arch: 'x64', readPin: () => SM_PIN(), env: WL, probeRemoteInput: probe });
  const st = await h.rt.status();
  expect(st.driveRefusal).toBeUndefined();
  expect(probe).not.toHaveBeenCalled();
});
test('false result cached for 60 s, then re-probed', async () => {
  let t = 0;
  const probe = vi.fn(async () => false);
  const h = driveHarness({ env: WL, probeRemoteInput: probe, now: () => t });
  await h.rt.status(); t = 59999; await h.rt.status();
  expect(probe).toHaveBeenCalledTimes(1);
  t = 60000; await h.rt.status();
  expect(probe).toHaveBeenCalledTimes(2);
});
test('true result cached for life', async () => {
  let t = 0;
  const probe = vi.fn(async () => true);
  const h = driveHarness({ env: WL, probeRemoteInput: probe, now: () => t });
  await h.rt.status(); t = 1e9; await h.rt.status();
  expect(probe).toHaveBeenCalledTimes(1);
});
test('two concurrent status() calls share one probe', async () => {
  let release;
  const probe = vi.fn(() => new Promise((r) => { release = r; }));
  const h = driveHarness({ env: WL, probeRemoteInput: probe });
  const a = h.rt.status(); const b = h.rt.status();
  await tick(); await tick();
  release(false);
  const [sa, sb] = await Promise.all([a, b]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(sa.driveRefusal).toBe('remote-input-unavailable');
  expect(sb.driveRefusal).toBe('remote-input-unavailable');
});
test('non-null driveKernelRefusal skips the probe', async () => {
  const probe = vi.fn(async () => false);
  const h = driveHarness({ env: WL, probeRemoteInput: probe, pin: { smSupervisedDrive: false } });
  const st = await h.rt.status();
  expect(st.driveRefusal).toBe('kernel-needs-update');
  expect((await h.rt.runTask(DRIVE)).reason).toBe('kernel-needs-update');
  expect(probe).not.toHaveBeenCalled();
});
test('remote-input refusal comes before drive-needs-owner', async () => {
  const h = driveHarness({ env: WL, probeRemoteInput: async () => false, ownerPresent: () => false });
  expect((await h.rt.runTask({ text: 'a', mode: 'drive' })).reason).toBe('remote-input-unavailable');
});
test('non-drive modes never probe', async () => {
  const probe = vi.fn(async () => false);
  const h = driveHarness({ env: WL, probeRemoteInput: probe });
  h.rt.runTask({ text: 'a', mode: 'guide' }).catch(() => {});
  for (let i = 0; i < 5; i++) await tick();
  expect(probe).not.toHaveBeenCalled();
  h.rt.stopAllSync();
});
test('unknown then, after 60 s, no -> drive refused on the second status()', async () => {
  let t = 0;
  const results = ['unknown', 'no'];
  const probe = vi.fn(async () => results.shift());
  const h = driveHarness({ env: WL, probeRemoteInput: probe, now: () => t });
  expect((await h.rt.status()).modes).toContain('drive');
  t = 60000;
  expect((await h.rt.status()).driveRefusal).toBe('remote-input-unavailable');
  expect(probe).toHaveBeenCalledTimes(2);
});
test('unknown within 60 s -> one probe', async () => {
  let t = 0;
  const probe = vi.fn(async () => 'unknown');
  const h = driveHarness({ env: WL, probeRemoteInput: probe, now: () => t });
  await h.rt.status(); t = 59999; await h.rt.status();
  expect(probe).toHaveBeenCalledTimes(1);
});
test('yes string cached for life', async () => {
  let t = 0;
  const probe = vi.fn(async () => 'yes');
  const h = driveHarness({ env: WL, probeRemoteInput: probe, now: () => t });
  await h.rt.status(); t = 1e9; await h.rt.status();
  expect(probe).toHaveBeenCalledTimes(1);
});
describe('default busctl probe', () => {
  const run = async (errOf, stderr, t0 = () => 0) => {
    const calls = [];
    const probeExecFile = (f, a, op, cb) => { calls.push({ f, a, op }); setTimeout(() => cb(errOf(), '', stderr), 0); };
    const h = driveHarness({ env: WL, probeRemoteInput: null, probeExecFile, now: t0 });
    return { st: await h.rt.status(), h, calls };
  };
  test('non-zero + No such interface -> false; busctl args + 1500 ms timeout', async () => {
    const { st, calls } = await run(() => Object.assign(new Error('x'), { code: 1 }), 'Failed to get property version: No such interface "org.freedesktop.portal.RemoteDesktop"');
    expect(st.driveRefusal).toBe('remote-input-unavailable');
    expect(calls[0].f).toBe('busctl');
    expect(calls[0].a).toEqual(['--user', 'get-property', 'org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop', 'org.freedesktop.portal.RemoteDesktop', 'version']);
    expect(calls[0].op.timeout).toBe(1500);
  });
  test('ENOENT -> unknown: drive allowed, cached only 60 s', async () => {
    let t = 0;
    const { st, h, calls } = await run(() => Object.assign(new Error('x'), { code: 'ENOENT' }), '', () => t);
    expect(st.modes).toContain('drive');
    t = 59999; await h.rt.status();
    expect(calls).toHaveLength(1);
    t = 60000; await h.rt.status();
    expect(calls).toHaveLength(2);
  });
  test('exit 0 -> yes, never re-probed', async () => {
    let t = 0;
    const { st, h, calls } = await run(() => null, '', () => t);
    expect(st.modes).toContain('drive');
    t = 1e9; await h.rt.status();
    expect(calls).toHaveLength(1);
  });
  test('timeout -> true, not refused', async () => {
    const { st } = await run(() => Object.assign(new Error('x'), { code: null, killed: true, signal: 'SIGTERM' }), '');
    expect(st.driveRefusal).toBeUndefined();
  });
  test('other non-zero failure -> true', async () => {
    const { st } = await run(() => Object.assign(new Error('x'), { code: 1 }), 'Failed to connect to bus');
    expect(st.modes).toContain('drive');
  });
});


// ---- uinput drive input (patch 0009) ----
describe('uinput fallback when the portal lacks RemoteDesktop', () => {
  const SD4 = 'desktop-kernel-v0.3.0-sd4';
  const mk = (o = {}) => driveHarness({ env: WL, probeRemoteInput: async () => false, installedTag: SD4,
    pin: { smUinputInput: true, smReleaseTag: SD4, ...(o.pin || {}) }, uinputWritable: () => true, ...o });
  test('flag + writable + installed sd4 keeps drive and the run proceeds', async () => {
    const h = mk();
    const st = await h.rt.status();
    expect(st.modes).toContain('drive');
    expect(st.driveRefusal).toBeUndefined();
    const p = h.rt.runTask(DRIVE);
    await new Promise((r) => setTimeout(r, 5));
    expect(h.spawns.length).toBeGreaterThan(0);
    h.rt.stopTask();
    for (const s of h.spawns) s.child.emit('exit', null);
    const r = await p;
    expect(r.reason).not.toBe('remote-input-unavailable');
  });
  // Each test asserts in its own body (lint:test-smells no-assert): the helper only gathers.
  const refusalOf = async (h) => ({
    driveRefusal: (await h.rt.status()).driveRefusal,
    runReason: (await h.rt.runTask(DRIVE)).reason,
    spawns: h.spawns.length,
  });
  const REFUSED = { driveRefusal: 'remote-input-unavailable', runReason: 'remote-input-unavailable', spawns: 0 };
  test('flag + not writable → refused', async () => { expect(await refusalOf(mk({ uinputWritable: () => false }))).toEqual(REFUSED); });
  test('no flag → refused', async () => { expect(await refusalOf(mk({ pin: { smUinputInput: undefined } }))).toEqual(REFUSED); });
  test('uinputWritable throwing → refused', async () => { expect(await refusalOf(mk({ uinputWritable: () => { throw new Error('EACCES'); } }))).toEqual(REFUSED); });
  // Deliberate older installed kernels (not the shipped pin): an installed tag below the pin must refuse uinput drive.
  test('installed sd1 with pin sd4 → refused', async () => { expect(await refusalOf(mk({ installedTag: 'desktop-kernel-v0.3.0-sd1' }))).toEqual(REFUSED); });
  test('installed sd2 with pin sd4 → refused', async () => { expect(await refusalOf(mk({ installedTag: 'desktop-kernel-v0.3.0-sd2' }))).toEqual(REFUSED); });
  test('installed sd3 with pin sd4 → refused', async () => { expect(await refusalOf(mk({ installedTag: 'desktop-kernel-v0.3.0-sd3' }))).toEqual(REFUSED); });
});

describe('portal wait line (SM-PORTAL-WAIT)', () => {
  const { PORTAL_WAIT_LINE } = require('../freefallRuntime.cjs');
  const emitHarness = (emit, o = {}) => harness({ ...o, onClient: (c) => setTimeout(() => emit(c), 0) });

  test('exported literal', () => { expect(PORTAL_WAIT_LINE).toBe('SM-PORTAL-WAIT'); });

  test.each(['dry-run', 'guide'])('%s: line consumed, callback once, throwing callback ignored', async (mode) => {
    const cb = vi.fn(() => { throw new Error('x'); });
    const h = emitHarness((c) => {
      c.stdout.emit('data', 'a\nSM-PORTAL-WAIT\n'); c.stdout.emit('data', 'SM-PORTAL-WAIT\nb\n'); c.emit('exit', 0);
    });
    const r = await h.rt.runTask({ text: 'a', mode, onPortalWait: cb });
    expect(r.ok).toBe(true);
    expect(r.output).toBe('a\nb\n');
    expect(cb).toHaveBeenCalledTimes(1);
  });

  test('split across two chunks', async () => {
    const cb = vi.fn();
    const h = emitHarness((c) => { c.stdout.emit('data', 'SM-PORT'); c.stdout.emit('data', 'AL-WAIT\nok'); c.emit('exit', 0); });
    const r = await h.rt.runTask({ text: 'a', mode: 'guide', onPortalWait: cb });
    expect(r.output).toBe('ok');
    expect(cb).toHaveBeenCalledTimes(1);
  });

  test('non-function onPortalWait ignored', async () => {
    const h = emitHarness((c) => { c.stdout.emit('data', 'SM-PORTAL-WAIT\n'); c.emit('exit', 0); });
    expect((await h.rt.runTask({ text: 'a', mode: 'guide', onPortalWait: 'x' })).ok).toBe(true);
  });

  const timeoutRun = async (after) => {
    vi.useFakeTimers();
    const log = vi.fn();
    const h = emitHarness((c) => { c.stdout.emit('data', 'SM-PORTAL-WAIT\n'); if (after) after(c); }, { log });
    const p = h.rt.runTask({ text: 'a', mode: 'guide', seconds: 5 });
    await vi.advanceTimersByTimeAsync(20000);
    const client = h.spawns[1].child;
    // Rearmed to 130 s: not killed at the original 15 s.
    expect(h.kills.some((k) => k.pid === client.pid)).toBe(false);
    await vi.advanceTimersByTimeAsync(115000);
    expect(h.kills).toContainEqual({ pid: client.pid, sig: 'SIGKILL' });
    client.emit('exit', null);
    return { r: await p, log };
  };

  test('timer rearmed; timeout after the line -> portal-dialog-unanswered', async () => {
    const { r, log } = await timeoutRun();
    expect(r.ok).toBe(false);
    expect(r.outcome).toBe('timeout');
    expect(r.reason).toBe('portal-dialog-unanswered');
    expect(r.message).toMatch(/screen-share dialog was not answered/);
    expect(log.mock.calls.some(([e]) => e.meta && e.meta.reason === 'portal-dialog-unanswered')).toBe(true);
  });

  test('stderr after the line keeps plain timeout', async () => {
    const { r } = await timeoutRun((c) => c.stderr.emit('data', 'working'));
    expect(r.outcome).toBe('timeout');
    expect(r.reason).toBeUndefined();
  });

  test('stdout after the line keeps plain timeout', async () => {
    const { r } = await timeoutRun((c) => c.stdout.emit('data', 'step 1\n'));
    expect(r.reason).toBeUndefined();
  });

  test('no line keeps today timeout', async () => {
    vi.useFakeTimers();
    const h = emitHarness(() => {});
    const p = h.rt.runTask({ text: 'a', mode: 'guide', seconds: 5 });
    await vi.advanceTimersByTimeAsync(15100);
    const client = h.spawns[1].child;
    expect(h.kills).toContainEqual({ pid: client.pid, sig: 'SIGKILL' });
    client.emit('exit', null);
    expect(await p).toEqual({ ok: false, outcome: 'timeout', output: '' });
  });
});

describe('darwin', () => {
  const MAC_DIR = '/fx/mac';
  const MAC_CLIENT = '/fx/mac/sm-desktop-mac';
  const MAC_INST = { ok: true, tag: 'vMAC', dir: MAC_DIR, entry: MAC_DIR, kernelSource: 'sm' };
  const MAC_PIN = { kernelSource: 'sm', smSupervisedDrive: true, smRepo: 'o/r', smReleaseTag: 'vMAC', smAssets: { 'darwin-arm64': { name: 'sm-desktop-darwin-arm64.tar.gz', sha256: 'a' } } };
  const GRANTED = { ok: true, screenRecording: true, accessibility: true, inputMonitoring: true };
  const URL = 'ws://127.0.0.1:8765/v1/session';

  function mac(o = {}) {
    const spawns = []; const kills = [];
    const clock = { t: 0 };
    let listening = false;
    let report = o.report || GRANTED;
    const macPermissions = o.macPermissions || { read: vi.fn(async () => report), request: vi.fn(async () => report) };
    const install = vi.fn(async () => MAC_INST);
    const probeRemoteInput = vi.fn(async () => false);
    const rt = createFreefallRuntime({
      log: vi.fn(), platform: 'darwin', arch: o.arch || 'arm64', osRelease: o.osRelease || '24.1.0', home: '/h',
      readPin: () => (o.pin === undefined ? MAC_PIN : o.pin),
      install, isInstalled: () => (o.notInstalled ? { installed: false, tag: 'vMAC' } : { installed: true, tag: 'vMAC', dir: MAC_DIR }),
      spawnImpl: (cmd, args, opts) => {
        const child = fakeChild();
        spawns.push({ cmd, args, opts, child });
        if (cmd === MAC_CLIENT) { if (o.onClient) o.onClient(child); } else listening = true;
        return child;
      },
      settings: () => ({ provider: 'ollama:m', hostedConsent: false }),
      connectProbe: async () => listening, isPortFree: async () => true,
      kill: (pid, sig) => { kills.push({ pid: Math.abs(pid), sig }); },
      sleep: async () => {}, now: () => clock.t, env: { WAYLAND_DISPLAY: 'x' }, probeRemoteInput,
      ownerPresent: o.ownerPresent || (() => true), onConfirm: o.onConfirm, onConfirmAbandon: o.onConfirmAbandon,
      macPermissions,
    });
    const client = () => spawns.find((s) => s.cmd === MAC_CLIENT);
    return { rt, spawns, kills, clock, macPermissions, install, probeRemoteInput, client, setReport: (r) => { report = r; } };
  }
  const exit0 = (c) => setTimeout(() => c.emit('exit', 0), 0);
  const waitClient = async (h) => { while (!h.client()) await tick(); return h.client().child; };

  test.each([
    [{ text: 'hi', mode: 'dry-run' }, ['connect', '--brain', URL, '--mode', 'dry-run', '--text=hi', '--once', '60', '--exit-on-task-end']],
    [{ text: '--drive-consent', mode: 'guide', seconds: 30 }, ['connect', '--brain', URL, '--mode', 'guide', '--text=--drive-consent', '--once', '30', '--exit-on-task-end']],
    [{ text: 'hi', mode: 'background', app: '--supervised' }, ['connect', '--brain', URL, '--mode', 'background', '--text=hi', '--once', '60', '--exit-on-task-end', '--capture', 'app', '--target-app=--supervised']],
    [{ text: 'hi', mode: 'drive', supervised: true, seconds: 900 }, ['connect', '--brain', URL, '--mode', 'drive', '--text=hi', '--once', '900', '--exit-on-task-end', '--supervised', '--drive-consent']],
  ])('client args for %j', async (input, args) => {
    const h = mac({ onClient: exit0 });
    expect(await h.rt.runTask(input)).toMatchObject({ ok: true, outcome: 'done' });
    expect(h.spawns[0].cmd).toBe('/fx/mac/sm-desktop-brain');
    expect(h.client().args).toEqual(args);
    expect(h.client().opts.stdio[0]).toBe(input.mode === 'drive' ? 'pipe' : 'ignore');
    expect(h.client().opts.env.FREEFALL_CLIENT).toBe(MAC_CLIENT);
    expect(h.probeRemoteInput).not.toHaveBeenCalled();
    expect(h.macPermissions.request).not.toHaveBeenCalled();
  });

  test('drive needs supervised input and a present owner', async () => {
    const h = mac();
    expect(await h.rt.runTask({ text: 'a', mode: 'drive' })).toEqual({ ok: false, reason: 'drive-needs-owner' });
    const away = mac({ ownerPresent: () => false });
    expect(await away.rt.runTask(DRIVE)).toEqual({ ok: false, reason: 'drive-needs-owner' });
    expect([...h.spawns, ...away.spawns]).toEqual([]);
  });

  test.each([[true, true], [false, false]])('drive confirm answered %s', async (answer, approved) => {
    const onConfirm = vi.fn(async () => answer);
    const h = mac({ onConfirm });
    const p = h.rt.runTask(DRIVE);
    const c = await waitClient(h);
    c.stdout.emit('data', FIXTURE + '\n');
    await tick();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(c.stdin.writes).toEqual([`{"confirm_id":"c1","approved":${approved}}\n`]);
    c.emit('exit', 0);
    expect((await p).ok).toBe(true);
  });

  test('an expired confirm writes approved false', async () => {
    vi.useFakeTimers();
    const h = mac({ onConfirm: () => new Promise(() => {}) });
    const p = h.rt.runTask(DRIVE);
    while (!h.client()) await vi.advanceTimersByTimeAsync(1);
    const c = h.client().child;
    c.stdout.emit('data', 'SM-CONFIRM {"confirm_id":"b","summary":"s","countdown_s":1}\n');
    await vi.advanceTimersByTimeAsync(1000);
    expect(c.stdin.writes).toEqual(['{"confirm_id":"b","approved":false}\n']);
    c.emit('exit', 0);
    await p;
  });

  test('stopTask abandons the confirm with approved false and SIGTERMs; stop kills the brain', async () => {
    const onConfirmAbandon = vi.fn();
    const h = mac({ onConfirm: () => new Promise(() => {}), onConfirmAbandon });
    const p = h.rt.runTask(DRIVE);
    const c = await waitClient(h);
    c.stdout.emit('data', FIXTURE + '\n');
    expect(h.rt.stopTask()).toEqual({ ok: true, stopped: true });
    expect(onConfirmAbandon).toHaveBeenCalledWith('c1');
    expect(c.stdin.writes).toEqual(['{"confirm_id":"c1","approved":false}\n']);
    expect(h.kills).toEqual([{ pid: c.pid, sig: 'SIGTERM' }]);
    c.emit('exit', null);
    expect((await p).outcome).toBe('stopped');
    await h.rt.stop();
    expect(h.kills.at(-1)).toEqual({ pid: h.spawns[0].child.pid, sig: 'SIGTERM' });
  });

  test('stopTask during the permission read starts no client', async () => {
    let release;
    const read = vi.fn(() => new Promise((r) => { release = r; }));
    const h = mac({ macPermissions: { read, request: vi.fn() } });
    const p = h.rt.runTask({ text: 'a', mode: 'guide' });
    while (!release) await tick();
    expect(h.rt.stopTask()).toEqual({ ok: true, stopped: true });
    release(GRANTED);
    expect(await p).toMatchObject({ ok: false, outcome: 'stopped' });
    expect(h.spawns).toEqual([]);
  });

  test('timeout kills the client; a failed run carries its last stderr line', async () => {
    vi.useFakeTimers();
    const h = mac();
    const p = h.rt.runTask({ text: 'a', mode: 'guide', seconds: 5 });
    while (!h.client()) await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(15000);
    const c = h.client().child;
    expect(h.kills).toEqual([{ pid: c.pid, sig: 'SIGKILL' }]);
    c.emit('exit', null);
    expect((await p).outcome).toBe('timeout');
    vi.useRealTimers();
    const f = mac({ onClient: (k) => setTimeout(() => { k.stderr.emit('data', 'log\ntask failed: x\n'); k.emit('exit', 1); }, 0) });
    expect(await f.rt.runTask({ text: 'a', mode: 'guide' })).toMatchObject({ ok: false, reason: 'kernel-failed', detail: 'task failed: x' });
  });

  test.each([
    ['guide', { ...GRANTED, screenRecording: false }, 'screen-recording-off'],
    ['background', { ...GRANTED, accessibility: false }, 'accessibility-off'],
    ['drive', { ...GRANTED, inputMonitoring: false }, 'input-monitoring-off'],
    ['drive', { ok: true, screenRecording: false, accessibility: false, inputMonitoring: false }, 'screen-recording-off'],
    ['guide', { ok: false }, 'mac-permissions-unreadable'],
  ])('%s with %j -> %s, asks macOS once per 60 s', async (mode, report, reason) => {
    const h = mac({ report });
    const input = { text: 'a', mode, app: 'Notes', supervised: true };
    expect(await h.rt.runTask(input)).toEqual({ ok: false, reason });
    expect(await h.rt.runTask(input)).toEqual({ ok: false, reason });
    expect(h.macPermissions.request).toHaveBeenCalledTimes(1);
    h.clock.t = 59999;
    await h.rt.runTask(input);
    expect(h.macPermissions.request).toHaveBeenCalledTimes(1);
    h.clock.t = 60000;
    await h.rt.runTask(input);
    expect(h.macPermissions.request).toHaveBeenCalledTimes(2);
    expect(h.spawns).toEqual([]);
  });

  test('a different missing set asks again; a throwing reader is unreadable', async () => {
    const h = mac({ report: { ...GRANTED, screenRecording: false } });
    await h.rt.runTask({ text: 'a', mode: 'guide' });
    h.setReport({ ...GRANTED, accessibility: false });
    await h.rt.runTask(DRIVE);
    expect(h.macPermissions.request).toHaveBeenCalledTimes(2);
    const boom = () => { throw new Error('x'); };
    expect(await mac({ macPermissions: { read: boom, request: boom } }).rt.runTask({ text: 'a', mode: 'guide' })).toEqual({ ok: false, reason: 'mac-permissions-unreadable' });
  });

  test('the permission child gets the installed client path and no owner token', async () => {
    vi.stubEnv('FREEFALL_OWNER_TOKEN', 'secret');
    try {
      const h = mac({ report: { ...GRANTED, screenRecording: false } });
      await h.rt.runTask({ text: 'a', mode: 'guide' });
      await h.rt.status();
      const calls = [...h.macPermissions.read.mock.calls, ...h.macPermissions.request.mock.calls];
      expect(calls).toHaveLength(3);
      for (const [a] of calls) {
        expect(a.clientPath).toBe(MAC_CLIENT);
        expect(a.env.PATH).toBe(process.env.PATH);
        expect(a.env).not.toHaveProperty('FREEFALL_OWNER_TOKEN');
      }
      expect(h.install).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  test.each([
    ['mac-intel-unsupported', { arch: 'x64' }],
    ['mac-os-too-old', { osRelease: '22.6.0' }],
    ['mac-embedded-kernel-pending', { pin: { ...MAC_PIN, smAssets: {} } }],
    ['mac-embedded-kernel-pending', { pin: { ...MAC_PIN, smSupervisedDrive: false } }],
  ])('refused Mac: %s %j', async (reason, o) => {
    const h = mac(o);
    expect(await h.rt.start()).toEqual({ ok: false, reason });
    expect(await h.rt.runTask(DRIVE)).toEqual({ ok: false, reason });
    expect(await h.rt.status()).toMatchObject({ installed: false, ready: false, modes: [], reason, platform: 'darwin' });
    expect(h.rt.stopTask()).toEqual({ ok: true, stopped: false });
    expect(await h.rt.stop()).toEqual({ ok: true });
    expect(h.spawns).toEqual([]);
    expect(h.install).not.toHaveBeenCalled();
    expect(h.macPermissions.read).not.toHaveBeenCalled();
  });

  test('allowed Mac, not installed: not-installed, no doctor, no download', async () => {
    const h = mac({ notInstalled: true });
    expect(await h.rt.status()).toMatchObject({ installed: false, ready: false, reason: 'not-installed' });
    expect(await h.rt.runTask({ text: 'a', mode: 'guide' })).toEqual({ ok: false, reason: 'not-installed' });
    expect(h.install).not.toHaveBeenCalled();
    expect(h.macPermissions.read).not.toHaveBeenCalled();
  });

  test('status: modes, drive problems and ready; never requests', async () => {
    const h = mac();
    expect(await h.rt.status()).toEqual({ installed: true, tag: 'vMAC', brainRunning: false, taskRunning: false, platform: 'darwin', port: null, modes: ['dry-run', 'guide', 'background', 'drive'], readiness: { problems: [] }, ready: true });
    h.setReport({ ...GRANTED, accessibility: false, inputMonitoring: false });
    expect(await h.rt.status()).toMatchObject({ ready: false, readiness: { problems: [{ code: 'accessibility-off' }, { code: 'input-monitoring-off' }] } });
    expect(h.macPermissions.request).not.toHaveBeenCalled();
  });

  test('status waits at most 1000 ms for a late read, which then serves the next call', async () => {
    vi.useFakeTimers();
    let cb; const execFile = vi.fn((_c, _a, _o, done) => { cb = done; });
    const macPermissions = require('../macPermissions.cjs').createMacPermissions({ execFile, now: () => 0 });
    const h = mac({ macPermissions });
    let st = null;
    h.rt.status().then((r) => { st = r; });
    await vi.advanceTimersByTimeAsync(999);
    expect(st).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(st).toMatchObject({ installed: true, ready: false });
    expect(st).not.toHaveProperty('readiness');
    cb(null, '{"screen_recording":true,"accessibility":true,"post_events":true,"listen_input":true}\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.rt.status()).toMatchObject({ ready: true, readiness: { problems: [] } });
    expect(execFile).toHaveBeenCalledTimes(1);
  });
});

describe('drive task stopped while its remote-input check runs', () => {
  test.each([['stopTask', true], ['stopTask', false], ['stop', true], ['stopAllSync', true]])('%s (check answers %s): stopped, nothing spawned', async (stopName, answer) => {
    let release = null;
    const h = driveHarness({ env: WL, probeRemoteInput: () => new Promise((r) => { release = r; }) });
    const p = h.rt.runTask(DRIVE);
    while (!release) await tick();
    expect((await h.rt.runTask({ text: 'b', mode: 'guide' })).reason).toBe('busy');
    await h.rt[stopName]();
    release(answer);
    expect(await p).toEqual({ ok: false, outcome: 'stopped', output: '' });
    expect(h.spawns).toHaveLength(0);
  });
});

describe('stopTask while the brain is installing or starting', () => {
  const PIN = { kernelSource: 'sm', smSupervisedDrive: true, smRepo: 'o/r', smReleaseTag: 'vT', smAssets: { 'darwin-arm64': { name: 'x.tar.gz', sha256: 'a' } } };
  /** Holds the first await at `point` open until release(); brain and client are fakes. */
  function held(platform, point) {
    const mac = platform === 'darwin';
    const inst = mac ? { ...INST, kernelSource: 'sm' } : INST;
    const spawns = [];
    const h = { spawns, release: null, failBrain: () => spawns[0].child.emit('exit', 1) };
    let used = false;
    const gate = (at) => {
      if (at !== point || used) return Promise.resolve();
      used = true;
      return new Promise((r) => { h.release = r; });
    };
    h.rt = createFreefallRuntime({
      log: vi.fn(), platform, arch: mac ? 'arm64' : 'x64', osRelease: '24.1.0', home: '/h', env: {},
      ...(mac ? { readPin: () => PIN } : {}),
      install: async () => { await gate('install'); return inst; },
      isInstalled: () => ({ installed: true, tag: inst.tag, dir: inst.dir }),
      findFile: async (dir, name) => { if (name === 'freefall-windows.exe') await gate('findFile'); return `${dir}/x/${name}`; },
      connectProbe: async () => { await gate('start'); return true; },
      spawnImpl: (cmd, args) => {
        const child = fakeChild();
        const isClient = args.includes('--text') || args.includes('--text=a');
        spawns.push({ child, isClient });
        if (isClient) setTimeout(() => child.emit('exit', 0), 0);
        return child;
      },
      settings: () => ({ provider: 'ollama:m' }), isPortFree: async () => true,
      kill: () => {}, execFile: () => {}, sleep: async () => {}, now: () => 0,
      macPermissions: { read: async () => ({ ok: true, screenRecording: true, accessibility: true, inputMonitoring: true }), request: async () => {} },
    });
    h.clients = () => spawns.filter((s) => s.isClient).length;
    return h;
  }
  const TASK = { text: 'a', mode: 'guide' };
  const STOPPED = { ok: false, outcome: 'stopped', output: '' };

  test.each([
    ['linux', 'install'], ['linux', 'start'],
    ['win32', 'install'], ['win32', 'start'], ['win32', 'findFile'],
    ['darwin', 'install'], ['darwin', 'start'],
  ])('%s, stop during %s: stopped, no client, next run works', async (platform, point) => {
    const h = held(platform, point);
    const p = h.rt.runTask(TASK);
    while (!h.release) await tick();
    expect(h.rt.stopTask()).toEqual({ ok: true, stopped: true });
    h.release();
    expect(await p).toEqual(STOPPED);
    expect(h.clients()).toBe(0);
    expect(await h.rt.runTask(TASK)).toMatchObject({ ok: true, outcome: 'done' });
    expect(h.clients()).toBe(1);
  });

  test('a brain that exits after the stop still reads as stopped', async () => {
    const h = held('linux', 'start');
    const p = h.rt.runTask(TASK);
    while (!h.release) await tick();
    await h.rt.stop();
    h.failBrain();
    h.release();
    expect(await p).toEqual(STOPPED);
    expect(h.clients()).toBe(0);
  });
});

describe('stop cancels a brain start in progress', () => {
  const PIN = { kernelSource: 'sm', smSupervisedDrive: true, smRepo: 'o/r', smReleaseTag: 'vT', smAssets: { 'darwin-arm64': { name: 'x.tar.gz', sha256: 'a' } } };
  const CANCELLED = { ok: false, reason: 'stopped' };
  /** Holds the first call at `point` open until release(); o.fail makes that held step fail. */
  function held(platform, point, o = {}) {
    const mac = platform === 'darwin';
    const inst = mac ? { ...INST, kernelSource: 'sm' } : INST;
    const spawns = []; const kills = [];
    const h = { spawns, kills, release: null, up: true };
    let used = false;
    const gate = async (at, value, failed) => {
      if (at !== point || used) return value;
      used = true;
      await new Promise((r) => { h.release = r; });
      return o.fail ? failed : value;
    };
    h.rt = createFreefallRuntime({
      log: vi.fn(), platform, arch: mac ? 'arm64' : 'x64', osRelease: '24.1.0', home: '/h', env: {},
      ...(mac ? { readPin: () => PIN } : {}),
      isInstalled: () => gate('checkInstalled', { installed: true, tag: inst.tag, dir: inst.dir }, { installed: false }),
      install: () => gate('install', inst, { ok: false }),
      isPortFree: () => gate('pickPort', true, false),
      findFile: (dir, name) => gate('findFile', `${dir}/x/${name}`, null),
      connectProbe: async () => { await gate('probe'); return h.up; },
      spawnImpl: (cmd, args) => {
        const child = fakeChild();
        const isClient = args.includes('--text') || args.includes('--text=a');
        spawns.push({ child, isClient });
        return child;
      },
      settings: () => ({ provider: 'ollama:m' }),
      kill: (pid, sig) => { kills.push({ pid: Math.abs(pid), sig }); },
      execFile: (f, a, op, cb) => { kills.push({ pid: Number(a[1]), sig: 'taskkill' }); cb(null); },
      // Frozen clock: only a cancel can end the ready loop, never its timeout.
      sleep: async () => { await gate('sleep'); await tick(); }, now: () => 0,
      macPermissions: { read: async () => ({ ok: true, screenRecording: true, accessibility: true, inputMonitoring: true }), request: async () => {} },
    });
    h.reached = async () => { while (!h.release) await tick(); };
    return h;
  }
  const STOPS = [['stop', (rt) => rt.stop()], ['stopAllSync', (rt) => rt.stopAllSync()]];
  const BEFORE_SPAWN = [
    ...['linux', 'win32', 'darwin'].flatMap((p) => ['checkInstalled', 'install', 'pickPort'].map((at) => [p, at])),
    ['win32', 'findFile'],
  ];

  describe.each(STOPS)('%s', (_name, halt) => {
    test.each(BEFORE_SPAWN)('%s during %s: stopped, no brain; a start right after is a new one', async (platform, point) => {
      const h = held(platform, point);
      const p = h.rt.start();
      await h.reached();
      await halt(h.rt);
      const next = h.rt.start();
      expect(await next).toEqual({ ok: true });
      expect(h.spawns).toHaveLength(1);
      h.release();
      expect(await p).toEqual(CANCELLED);
      expect(h.spawns).toHaveLength(1);
      // The late end of the cancelled start leaves the new brain in place.
      expect(await h.rt.start()).toEqual({ ok: true });
      expect(h.spawns).toHaveLength(1);
      expect(h.kills).toEqual([]);
    });

    test.each(BEFORE_SPAWN)('%s, %s fails after the stop: still stopped, never an install failure', async (platform, point) => {
      const h = held(platform, point, { fail: true });
      const p = h.rt.start();
      await h.reached();
      await halt(h.rt);
      h.release();
      expect(await p).toEqual(CANCELLED);
      expect(h.spawns).toHaveLength(0);
    });

    test.each(['linux', 'win32', 'darwin'].flatMap((p) => [[p, 'probe'], [p, 'sleep']]))('%s, spawned but not ready (%s): killed, stopped, next start is new', async (platform, point) => {
      const h = held(platform, point);
      h.up = false;
      const p = h.rt.start();
      await h.reached();
      await halt(h.rt);
      expect(h.kills.map((k) => k.pid)).toContain(h.spawns[0].child.pid);
      h.spawns[0].child.emit('exit', null);
      h.up = true;
      h.release();
      expect(await p).toEqual(CANCELLED);
      expect(await h.rt.start()).toEqual({ ok: true });
      expect(h.spawns).toHaveLength(2);
      expect(h.kills.map((k) => k.pid)).not.toContain(h.spawns[1].child.pid);
    });

    test.each(['install', 'pickPort'])('a task held at %s starts no brain and reads as stopped', async (point) => {
      const h = held('linux', point);
      const p = h.rt.runTask({ text: 'a', mode: 'guide' });
      await h.reached();
      await halt(h.rt);
      h.release();
      expect(await p).toEqual({ ok: false, outcome: 'stopped', output: '' });
      expect(h.spawns).toHaveLength(0);
    });
  });

  test.each(['pickPort', 'probe'])('stopTask during %s does not cancel the brain start', async (point) => {
    const h = held('linux', point);
    const p = h.rt.start();
    await h.reached();
    expect(h.rt.stopTask()).toEqual({ ok: true, stopped: false });
    h.release();
    expect(await p).toEqual({ ok: true });
    expect(h.spawns).toHaveLength(1);
    expect(h.kills).toEqual([]);
  });

  test('stopTask on a running task leaves its brain start going', async () => {
    const h = held('linux', 'pickPort');
    const p = h.rt.runTask({ text: 'a', mode: 'guide' });
    await h.reached();
    expect(h.rt.stopTask()).toEqual({ ok: true, stopped: true });
    h.release();
    expect((await p).outcome).toBe('stopped');
    expect(h.spawns.map((s) => s.isClient)).toEqual([false]);
    expect(h.kills).toEqual([]);
  });
});
