/**
 * freefallRuntime.test.cjs — FreeFall brain/client process owner with fakes.
 * Run: timeout 120 npx vitest run src/main/lib/desktop/__tests__/freefallRuntime.test.cjs
 */
'use strict';

import { test, expect, vi, afterEach } from 'vitest';
const { EventEmitter } = require('node:events');
const { createFreefallRuntime, MACOS_REASON } = require('../freefallRuntime.cjs');

const INST = { ok: true, tag: 'vTEST-fixture', dir: '/fx/ff', entry: '/fx/ff/FreeFall.AppImage' };
let nextPid = 100;

function fakeChild() {
  const c = new EventEmitter();
  c.pid = nextPid++;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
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
  const rt = createFreefallRuntime({
    platform: o.platform || 'linux',
    install: o.install || vi.fn(async () => (o.notInstalled ? { ok: false, reason: 'download-failed' } : INST)),
    isInstalled: vi.fn(() => (o.notInstalled ? { installed: false, tag: 'vTEST-fixture' } : { installed: true, tag: INST.tag })),
    controlCall: o.controlCall,
    macReadiness: async () => ({ provider: 'Local', running: true, launchedAt: 0, problems: [] }),
    prefsWrittenAt: () => null,
    spawnImpl,
    settings,
    connectProbe: vi.fn(async () => listening),
    isPortFree: o.isPortFree || (async (p) => !(o.busy || []).includes(p)),
    findFile: vi.fn(async (dir, name) => `${dir}/x/${name}`),
    kill: (pid, sig) => { kills.push({ pid: Math.abs(pid), sig }); },
    execFile: (f, a, op, cb) => { kills.push({ pid: Number(a[1]), sig: 'taskkill' }); cb(null); },
    sleep: async () => { t += 250; },
    now: () => t,
  });
  return { rt, spawns, kills, settings, st, setListening: (v) => { listening = v; } };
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
  const bad = createFreefallRuntime({ platform: 'linux', install: async () => INST, isInstalled: () => ({ installed: true, tag: INST.tag }), spawnImpl: () => { throw new Error('x'); },
    settings: () => ({ provider: 'ollama:a' }), connectProbe: async () => false, isPortFree: async () => true, findFile: async () => null });
  expect(await bad.start()).toEqual({ ok: false, reason: 'spawn-failed' });
});

test('ac-3 brain-exited when child exits before ready', async () => {
  let child;
  const rt = createFreefallRuntime({ platform: 'linux', install: async () => INST, isInstalled: () => ({ installed: true, tag: INST.tag }),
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
    { text: 'a', mode: 'guide', seconds: 301 }]) {
    expect((await h.rt.runTask(bad)).ok).toBe(false);
  }
  expect(h.spawns).toHaveLength(0);
  const r = await h.rt.runTask({ text: 'a', mode: 'guide' });
  expect(r).toMatchObject({ ok: false, outcome: 'error', output: 'boom' });
});

test('ac-5 refusals, consent, busy, timeout', async () => {
  const h = clientHarness();
  expect((await h.rt.runTask({ text: 'a', mode: 'drive' })).reason).toBe('drive-unsupported-headless');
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

function macHarness(o = {}) {
  const calls = [];
  const spawns = [];
  let t = 0;
  const controlCall = vi.fn(async (op, args) => {
    calls.push({ op, args });
    return o.answer(op, args, calls);
  });
  const rt = createFreefallRuntime({
    platform: 'darwin',
    install: async () => INST, isInstalled: () => ({ installed: true, tag: INST.tag }),
    spawnImpl: (cmd, args) => { const c = fakeChild(); spawns.push({ cmd, args }); return c; },
    settings: () => ({ provider: 'anthropic:x', hostedConsent: o.hostedConsent === true }),
    connectProbe: async () => false,
    isPortFree: async () => true,
    controlCall,
    macReadiness: o.readiness || (async () => ({ provider: 'Local', running: true, launchedAt: 0, problems: [] })),
    prefsWrittenAt: o.prefsWrittenAt || (() => null),
    clearPrefsWrittenAt: o.clearPrefsWrittenAt || (() => {}),
    ...(o.settingsGeneration ? { settingsGeneration: o.settingsGeneration } : {}),
    sleep: async (ms) => { t += ms; },
    now: () => t,
    ...(o.readTail ? { readTail: o.readTail } : {}),
  });
  return { rt, calls, spawns };
}
const off = () => { const e = new Error('brain-not-running'); e.reason = 'brain-not-running'; throw e; };

test('darwin start reuses a running app (never re-opens)', async () => {
  const h = macHarness({ answer: () => [] });
  expect(await h.rt.start()).toEqual({ ok: true });
  expect(h.spawns).toHaveLength(0);
});

test('darwin start opens the app and succeeds on the third poll', async () => {
  let n = 0;
  const h = macHarness({ answer: (op) => { if (op === 'tasks' && ++n < 4) off(); return []; } });
  expect(await h.rt.start()).toEqual({ ok: true });
  expect(h.spawns).toEqual([{ cmd: 'open', args: ['-a', '/fx/ff/Freefall.app'] }]);
  expect(n).toBe(4);
});

test('darwin start gives up after 15 s', async () => {
  const h = macHarness({ answer: off });
  expect(await h.rt.start()).toEqual({ ok: false, reason: 'control-socket-closed' });
  expect(MACOS_REASON).toBe('macos-use-freefall-app');
});

test('darwin runTask sends only text+mode, accepts drive', async () => {
  const h = macHarness({ answer: (op) => (op === 'run_task' ? { task_id: 't1' } : []) });
  const r = await h.rt.runTask({ text: 'open notes', mode: 'drive', app: 'Notes', seconds: 30 });
  expect(r).toEqual({ ok: true, outcome: 'started', taskId: 't1' });
  const req = h.calls.find((c) => c.op === 'run_task');
  expect(req.args).toEqual({ text: 'open notes', mode: 'drive' });
  expect('provider' in req.args).toBe(false);
});

test('darwin runTask: one tasks call when running, one open when closed', async () => {
  const h = macHarness({ answer: (op) => (op === 'run_task' ? { task_id: 't1' } : []) });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).ok).toBe(true);
  expect(h.calls.map((c) => c.op)).toEqual(['tasks', 'run_task']);
  expect(h.spawns).toHaveLength(0);
  let n = 0;
  const c = macHarness({ answer: (op) => { if (op === 'tasks' && ++n < 3) off(); return op === 'run_task' ? { task_id: 't2' } : []; } });
  expect(await c.rt.runTask({ text: 'a', mode: 'guide' })).toEqual({ ok: true, outcome: 'started', taskId: 't2' });
  expect(c.spawns).toEqual([{ cmd: 'open', args: ['-a', '/fx/ff/Freefall.app'] }]);
  expect(c.calls.filter((x) => x.op === 'run_task')).toHaveLength(1);
});

test('darwin runTask: missing task_id, refused detail, offline', async () => {
  const bad = macHarness({ answer: (op) => (op === 'run_task' ? {} : []) });
  expect(await bad.rt.runTask({ text: 'a', mode: 'guide' })).toEqual({ ok: false, reason: 'bad-response' });
  const ref = macHarness({ answer: (op) => { if (op === 'run_task') throw new Error('x'.repeat(300)); return []; } });
  const r = await ref.rt.runTask({ text: 'a', mode: 'guide' });
  expect(r.reason).toBe('freefall-refused');
  expect(r.detail).toHaveLength(200);
  const dead = macHarness({ answer: (op) => { if (op === 'run_task') off(); return []; } });
  expect(await dead.rt.runTask({ text: 'a', mode: 'guide' })).toEqual({ ok: false, reason: 'control-socket-closed' });
});

test('darwin busy, freed slot, status, stopTask', async () => {
  let tasks = [{ task_id: 'a', state: 'running', outcome: null }];
  const h = macHarness({ answer: (op) => (op === 'run_task' ? { task_id: 'b' } : op === 'stop' ? true : tasks) });
  expect(await h.rt.runTask({ text: 'a', mode: 'guide' })).toEqual({ ok: false, reason: 'busy' });
  const s = await h.rt.status();
  expect(s).toMatchObject({ taskRunning: true, brainRunning: true, modes: ['dry-run', 'guide', 'background', 'drive'], tasks });
  tasks = [{ task_id: 'a', state: 'done', outcome: 'success' }];
  expect((await h.rt.status()).taskRunning).toBe(false);
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).taskId).toBe('b');
  expect(await h.rt.stopTask()).toEqual({ ok: true, stopped: true });
  expect(h.calls.at(-1).op).toBe('stop');
  const d = macHarness({ answer: off });
  expect(await d.rt.status()).toMatchObject({ modes: [], tasks: [], taskRunning: false });
});

test('ac-6 status, stop, stopAllSync', async () => {
  const h = harness();
  const s0 = h.rt.status();
  expect(s0).toBeInstanceOf(Promise);
  expect(await s0).toEqual({ installed: true, tag: 'vTEST-fixture', brainRunning: false, taskRunning: false, platform: 'linux', port: null, modes: ['dry-run', 'guide', 'background'] });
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

test('darwin: reachable control socket skips the install pre-check', async () => {
  const install = vi.fn(async () => INST);
  const controlCall = vi.fn(async (op) => (op === 'tasks' ? [] : { task_id: 't1' }));
  const h = harness({ platform: 'darwin', install, notInstalled: true, controlCall });
  expect(await h.rt.start()).toEqual({ ok: true });
  expect(await h.rt.runTask({ text: 'a', mode: 'guide' })).toEqual({ ok: true, outcome: 'started', taskId: 't1' });
  const down = harness({ platform: 'darwin', install, notInstalled: true, controlCall: vi.fn(async () => { throw new Error('down'); }) });
  expect(await down.rt.start()).toEqual({ ok: false, reason: 'not-installed' });
  expect(install).toHaveBeenCalledTimes(0);
});

test('darwin status: socket up + ready readiness → ready true', async () => {
  const h = macHarness({ answer: () => [] });
  expect(await h.rt.status()).toMatchObject({ ready: true, readiness: { problems: [] } });
});

test('darwin status: socket up but problems → ready false', async () => {
  const rd = { problems: [{ code: 'accessibility-off', fix: 'x' }] };
  const h = macHarness({ answer: () => [], readiness: async () => rd });
  expect(await h.rt.status()).toMatchObject({ ready: false, readiness: rd });
});

test('darwin status: socket down + onboarding-incomplete → ready false, reason kept', async () => {
  const rd = { problems: [{ code: 'onboarding-incomplete', fix: 'x' }] };
  const h = macHarness({ answer: off, readiness: async () => rd });
  const s = await h.rt.status();
  expect(s).toMatchObject({ ready: false, reason: 'app-not-running', readiness: rd });
  expect(s.readiness.problems.length).toBeGreaterThan(0);
});

const okAnswer = (op) => (op === 'run_task' ? { task_id: 't1' } : []);
const rdOf = (x) => async () => ({ running: true, launchedAt: 0, problems: [], ...x });

test('darwin provider guard: refusal order unknown -> Demo -> not-local -> restart-needed', async () => {
  const W = () => 100;
  // unreadable provider wins over everything
  let h = macHarness({ answer: okAnswer, hostedConsent: true, prefsWrittenAt: W, readiness: rdOf({ provider: null }) });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('provider-unknown');
  h = macHarness({ answer: okAnswer, readiness: async () => { throw new Error('x'); } });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('provider-unknown');
  // Demo refused even with consent, before restart check
  h = macHarness({ answer: okAnswer, hostedConsent: true, prefsWrittenAt: W, readiness: rdOf({ provider: 'Demo' }) });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('demo-provider');
  // hosted without consent, before restart check, names the provider
  h = macHarness({ answer: okAnswer, prefsWrittenAt: W, readiness: rdOf({ provider: 'OpenAI' }) });
  const r = await h.rt.runTask({ text: 'a', mode: 'guide' });
  expect(r).toMatchObject({ ok: false, reason: 'provider-not-local', provider: 'OpenAI' });
  expect(r.detail).toContain('OpenAI');
  // restart pending last
  h = macHarness({ answer: okAnswer, prefsWrittenAt: W, readiness: rdOf({ provider: 'Local', launchedAt: 50 }) });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('restart-needed');
  expect(h.calls).toHaveLength(0);
});

test('darwin provider guard: Local allowed, hosted with consent allowed, unknown name refused', async () => {
  let h = macHarness({ answer: okAnswer, readiness: rdOf({ provider: 'Local' }) });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).ok).toBe(true);
  h = macHarness({ answer: okAnswer, hostedConsent: true, readiness: rdOf({ provider: 'Anthropic' }) });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).ok).toBe(true);
  for (const name of ['local', 'Ollama', 'SomethingNew']) {
    h = macHarness({ answer: okAnswer, hostedConsent: true, readiness: rdOf({ provider: name }) });
    expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('provider-unknown');
  }
});

test('darwin: write while running -> restart-needed; relaunch after the write -> allowed when Local', async () => {
  let written = 1000;
  let launchedAt = 500;
  let gen = 0; // readiness is cached 2 s; bump the generation to force a fresh read
  const h = macHarness({
    answer: okAnswer,
    settingsGeneration: () => gen,
    prefsWrittenAt: () => written,
    clearPrefsWrittenAt: () => { written = null; },
    readiness: async () => ({ provider: 'Local', running: true, launchedAt, problems: [] }),
  });
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe('restart-needed');
  launchedAt = 2000; gen += 1;
  expect((await h.rt.runTask({ text: 'a', mode: 'guide' })).ok).toBe(true);
  expect(written).toBe(null);
});

const RD_OK = { provider: 'Local', running: true, launchedAt: 0, problems: [] };
test('darwin unreachable app: cause picked in order, never macos-use-freefall-app', async () => {
  const cases = [
    [{ ...RD_OK, running: false, problems: [{ code: 'app-not-running' }] }, 'app-not-running'],
    [{ ...RD_OK, problems: [{ code: 'onboarding-incomplete' }] }, 'onboarding-incomplete'],
    [RD_OK, 'control-socket-closed'],
  ];
  for (const [rd, want] of cases) {
    // runTask: guard reads readiness too, so the provider must stay valid
    const dead = macHarness({ answer: (op) => { if (op === 'run_task') off(); return []; }, readiness: async () => rd });
    expect((await dead.rt.runTask({ text: 'a', mode: 'guide' })).reason).toBe(want);
    const st = await macHarness({ answer: off, readiness: async () => rd }).rt.status();
    expect(st.reason).toBe(want);
    expect(await macHarness({ answer: off, readiness: async () => rd }).rt.start()).toEqual({ ok: false, reason: want });
  }
});

test('darwin: mode unavailable on this client -> mode-unavailable-for-provider', async () => {
  const h = macHarness({ answer: (op) => { if (op === 'run_task') throw new Error('freefall-refused: mode unavailable on this client'); return []; } });
  expect(await h.rt.runTask({ text: 'a', mode: 'drive' })).toEqual({ ok: false, reason: 'mode-unavailable-for-provider' });
});

test('darwin status: stopped task cause from brain.log tail', async () => {
  const tasks = [{ task_id: 1, state: 'x', outcome: 'stopped' }, { task_id: 2, state: 'x', outcome: 'done' }];
  const mk = (readTail) => macHarness({ answer: () => tasks, readTail }).rt.status();
  const seen = [];
  const s1 = await mk(async (p, n) => { seen.push([p, n]); return 'blah\nAccessibility is off\n'; });
  expect(seen[0][0]).toMatch(/Library\/Logs\/Freefall\/brain\.log$/);
  expect(seen[0][1]).toBe(64 * 1024);
  expect(s1.tasks[0].cause).toBe('accessibility-off');
  expect(s1.tasks[1].cause).toBeUndefined();
  expect((await mk(async () => 'no frames captured')).tasks[0].cause).toBe('accessibility-off');
  expect((await mk(async () => 'all good')).tasks[0].cause).toBeUndefined();
  const missing = await mk(async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; });
  expect(missing.tasks[0].cause).toBeUndefined();
});
