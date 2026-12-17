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
    install: vi.fn(async () => (o.notInstalled ? { ok: false, reason: 'download-failed' } : INST)),
    spawnImpl,
    settings,
    connectProbe: vi.fn(async () => listening),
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
  expect(await harness({ listening: true }).rt.start()).toEqual({ ok: false, reason: 'port-in-use' });
  const hang = harness({ brainBehavior: 'hang' });
  expect(await hang.rt.start()).toEqual({ ok: false, reason: 'brain-not-ready' });
  expect(hang.kills).toEqual([{ pid: hang.spawns[0].child.pid, sig: 'SIGKILL' }]);
  const bad = createFreefallRuntime({ platform: 'linux', install: async () => INST, spawnImpl: () => { throw new Error('x'); },
    settings: () => ({ provider: 'ollama:a' }), connectProbe: async () => false, findFile: async () => null });
  expect(await bad.start()).toEqual({ ok: false, reason: 'spawn-failed' });
});

test('ac-3 brain-exited when child exits before ready', async () => {
  let child;
  const rt = createFreefallRuntime({ platform: 'linux', install: async () => INST,
    spawnImpl: () => { child = fakeChild(); return child; },
    settings: () => ({ provider: 'ollama:a' }),
    connectProbe: async () => false, findFile: async () => null,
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

test('ac-5 darwin', async () => {
  const h = harness({ platform: 'darwin' });
  expect((await h.rt.start()).ok).toBe(true);
  expect(h.spawns[0].cmd).toBe('open');
  expect(h.spawns[0].args).toEqual(['-a', '/fx/ff/Freefall.app']);
  expect(await h.rt.runTask({ text: 'a', mode: 'guide' })).toEqual({ ok: false, reason: MACOS_REASON });
  expect(MACOS_REASON).toBe('macos-use-freefall-app');
  const s = await h.rt.status();
  expect(s).toMatchObject({ installed: true, platform: 'darwin', reason: MACOS_REASON });
});

test('ac-6 status, stop, stopAllSync', async () => {
  const h = harness();
  const s0 = h.rt.status();
  expect(s0).toBeInstanceOf(Promise);
  expect(await s0).toEqual({ installed: true, tag: 'vTEST-fixture', brainRunning: false, taskRunning: false, platform: 'linux', modes: ['dry-run', 'guide', 'background'] });
  await h.rt.start();
  expect((await h.rt.status()).brainRunning).toBe(true);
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
